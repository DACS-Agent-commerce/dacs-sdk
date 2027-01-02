import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { sweepCommitments, trackCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { bindCommitmentWindow, commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { replacementIdOf } from '../src/devnet-demo/retained-create-recovery.mjs';
import { anchorFixture, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { WINDOW_BUILD, scriptedChain } from './helpers/asked-line-world.mjs';
import { provableEnds } from './helpers/transport-tries.mjs';

const first = '01ARZ3NDEKTSV4RRFFQ69G5FAW', next = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

test('publication reuses the number of a closed replacement while the wallet still names the original CREATE', async () => {
  let clock = 1800000000000;
  const w = await anchorFixture({ now: () => clock });
  const { journal, source, sourceJournal, controls } = w;
  const wallet = 'demo/wallet/lane', lane = nativeWalletLaneKey(source.pins, w.owner);
  const included = new Set();
  source.observeBinding = async () => {};
  source.binding = async ({ hash }) => ({ disposition: included.has(hash) ? 'included' : 'pending' });
  const { over } = provableEnds(w, { identifyUsed: true });
  controls.reader.read = async (address) => {
    const { input } = [...journal.rows.values()].find((row) => row.input?.logicalAddress === address);
    return { status: 'present', artifact: input.artifact, receipt: { contentHash: input.receiptContentHash, transactionRef: { value: 'a'.repeat(64) } }, demosEvidence: {} };
  };
  controls.reader.verifyReceipt = async () => 'valid';
  let original, replacement;
  controls.request = async ({ transaction, jobId }) => {
    const tx = await signSdkCreate(transaction, { referenceBlock: jobId === first && original ? 99 : 1 });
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
  await over();
  clock += 600_000; // The saved wait until the signed bytes may be confirmed again.
  await assert.rejects(w.publish(w.open(), first), /stop after confirmation/);
  const key = commitmentKey(replacement.content), intent = await journal.get(key);
  const bytes = Buffer.from(JSON.stringify(replacement)), artifactHash = sha256Hex(bytes);
  const signed = { lane, operationId: replacementIdOf(original.hash), kind: 'create', passId: 'p1', artifactHash };
  for (const state of ['signed', 'confirm-started', 'confirm-unknown']) {
    await sourceJournal.put(`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/${state}`,
      { ...signed, state, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : {}) });
  }
  // Reopen between the proof save and the final artifact save.
  const node = scriptedChain({ head: 128 });
  node.identity = source.pins.chainIdentity;
  node.connectionId = 'TEST-reopened'; // Another build than the first node's, so another connection.
  const read = node.proof.source.fetchImpl;
  // A transaction the node did not find names the last block it searched.
  const notFound = (options) => {
    const message = typeof options?.body === 'string' ? JSON.parse(options.body).params?.[0]?.message : null;
    if (message !== 'getTransactionStatus' && message !== 'getTxByHash') return null;
    const checkedThroughBlock = node.head, status = message === 'getTransactionStatus';
    return new Response(JSON.stringify({ result: 404, response: status ? { state: 'unknown', checkedThroughBlock } : null,
      extra: { reason: 'not_found', ...(status ? {} : { checkedThroughBlock }) }, require_reply: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  node.proof.source.fetchImpl = (url, options) => String(url).includes('/storage-program/')
    ? new Response(null, { status: 404 }) : notFound(options) ?? read(url, options);
  node.answer = message => message === 'searchStoragePrograms' ? [] : undefined;
  bindCommitmentWindow(journal, jobId => ({ agreementHash: intent.input.artifact.agreementHash,
    agreement: { terms: { deadline: jobId === first ? 60_000 : 120_000 } } }), () => 0);
  // confirm-started means possibly sent. The seller closed at head 111,
  // checked that block itself and proved the window from 112 through 128.
  await journal.put(key, { ...intent, commitmentClose: { hash: replacement.hash, nonce: 1, proven: true, sent: true,
    closingBlock: { number: 111, hash: node.blockHash(111), build: WINDOW_BUILD }, head: 128, needed: 128 } });
  let time = 0;
  trackCommitments({ session: { transport: source, artifactJournal: journal, address: w.owner }, claim: w.seller,
    chain: node.proof, stateLock: { held: () => true }, approve: {}, authenticate: async () => ({ request: intent.input }) }, () => time);
  node.head = 127;
  await sweepCommitments(journal);
  assert.equal((await journal.get(key)).stage, intent.stage);
  assert.equal((await journal.get(wallet)).hash, original.hash);
  node.head = 128;
  time += 120_000;
  await sweepCommitments(journal);
  assert.equal((await journal.get(key)).stage, 'expired');
  assert.equal((await journal.get(wallet)).hash, original.hash);
  await assert.rejects(w.open().readRetained(intent.input), { code: 'agreement_deadline_passed' });
  assert.equal((await w.publish(w.open(), next)).status, 'present');
  assert.deepEqual(w.captured.map(({ transaction }) => transaction.content.nonce), [1, 1, 1]);
});

test('a read of an archived commitment without a transaction reports its Agreement deadline', async () => {
  const w = await anchorFixture();
  const input = { artifact: await w.artifact(first), logicalAddress: 'dacs3:commit:' + first, artifactKind: 'FinalityCommitmentRecord', writer: w.seller };
  const key = 'demo/artifact/' + sha256Hex(JSON.stringify([w.source.pins.network, w.source.pins.chainIdentity, w.seller, input.logicalAddress]));
  await w.journal.put(key, { input, stage: 'expired', commitmentClose: { proven: true } });
  await assert.rejects(w.open().readRetained(input), { code: 'agreement_deadline_passed' });
  assert.equal(w.captured.length, 0);
});
