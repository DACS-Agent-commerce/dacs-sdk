import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { sweepCommitments, trackCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { replacementIdOf } from '../src/devnet-demo/retained-create-recovery.mjs';
import { anchorFixture, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { releaseUsedNumbers } from './helpers/transport-tries.mjs';

const first = '01ARZ3NDEKTSV4RRFFQ69G5FAW', next = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

test('publication reuses the number of a closed replacement while the wallet still names the original CREATE', async () => {
  const w = await anchorFixture();
  const { journal, source, sourceJournal, controls } = w;
  const wallet = 'demo/wallet/lane', lane = nativeWalletLaneKey(source.pins, w.owner);
  const included = new Set();
  source.observeBinding = async () => {};
  source.binding = async ({ hash }) => ({ disposition: included.has(hash) ? 'included' : 'pending' });
  const { use } = releaseUsedNumbers(w);
  controls.reader.read = async (address) => {
    const { input } = [...journal.rows.values()].find((row) => row.input?.logicalAddress === address);
    return { status: 'present', artifact: input.artifact, receipt: { contentHash: input.receiptContentHash, transactionRef: { value: 'a'.repeat(64) } }, demosEvidence: {} };
  };
  controls.reader.verifyReceipt = async () => 'valid';
  let original, replacement;
  controls.request = async ({ transaction, jobId }) => {
    if (jobId === first && original) transaction.content.reference_block = 99;
    const tx = await signSdkCreate(transaction);
    if (jobId === first && original) {
      replacement = tx;
      throw new Error('TEST stop after confirmation');
    }
    const row = { stage: 'broadcast-started', hash: tx.hash, signedTransaction: tx };
    await journal.put(wallet, row);
    await sourceJournal.put('source/' + tx.hash, row);
    if (jobId === first) {
      original = tx;
      return { success: false, error: { code: 'broadcast_rejected' } };
    }
    included.add(tx.hash);
    return { success: true, data: { hash: tx.hash } };
  };
  await w.publish(w.open(), first);
  use(1);
  await assert.rejects(w.publish(w.open(), first), /stop after confirmation/);
  const key = commitmentKey(replacement.content), intent = await journal.get(key);
  const bytes = Buffer.from(JSON.stringify(replacement)), artifactHash = sha256Hex(bytes);
  const signed = { lane, operationId: replacementIdOf(original.hash), kind: 'create', passId: 'p1', artifactHash };
  for (const state of ['signed', 'confirm-started', 'confirm-unknown']) {
    await sourceJournal.put(`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/${state}`,
      { ...signed, state, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : {}) });
  }
  // Reopen between the proof save and the final artifact save.
  await journal.put(key, { ...intent, commitmentClose: { hash: replacement.hash, nonce: 2, proven: true,
    closingBlock: { number: 100, hash: sha256Hex('100') }, head: 116, needed: 116 } });
  trackCommitments({ session: { transport: source, artifactJournal: journal, address: w.owner }, claim: w.seller,
    stateLock: { held: () => true }, approve: {}, authenticate: async () => ({ request: intent.input }) });
  await sweepCommitments(journal);
  assert.equal((await journal.get(key)).stage, 'expired');
  assert.equal((await journal.get(wallet)).hash, original.hash);
  await assert.rejects(w.open().readRetained(intent.input), { code: 'agreement_deadline_passed' });
  assert.equal((await w.publish(w.open(), next)).status, 'present');
  assert.deepEqual(w.captured.map(({ transaction }) => transaction.content.nonce), [1, 2, 2]);
});

test('a read of an archived commitment without a transaction reports its Agreement deadline', async () => {
  const w = await anchorFixture();
  const input = { artifact: await w.artifact(first), logicalAddress: 'dacs3:commit:' + first, artifactKind: 'FinalityCommitmentRecord', writer: w.seller };
  const key = 'demo/artifact/' + sha256Hex(JSON.stringify([w.source.pins.network, w.source.pins.chainIdentity, w.seller, input.logicalAddress]));
  await w.journal.put(key, { input, stage: 'expired', commitmentClose: { proven: true } });
  await assert.rejects(w.open().readRetained(input), { code: 'agreement_deadline_passed' });
  assert.equal(w.captured.length, 0);
});
