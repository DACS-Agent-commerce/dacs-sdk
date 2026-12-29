// After the node answered a broadcast with result 200 and named only the hash: what is saved, which bytes may go out again and when,
// and what ends the hold. Also a row saved as `broadcast-accepted` after such an answer. The real transport, boundary and durable
// journal run against a scripted TEST node. No network, chain or funds.
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs'; // first: it installs the purchase-admission hook before any source module loads
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARTIFACT_SEPARATORS, contentHash, logicalToStorageProgramName, paymentEvidenceAddress, signComponentArtifact } from '@kynesyslabs/dacs';
import { nativePaymentContent, nodeStorageAnswer, nodeTransactionAnswer, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { STORAGE_WRITE_SUBMISSION_PROFILE } from '../src/devnet-demo/storage-write-recovery.mjs';
import { droppedAt } from './helpers/dropped-create.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { JOB_IDS, NOW } from './helpers/native-create-world.mjs';

const GAP = 10 * 60_000, DAY = 24 * 3600_000, PAYEE = `0x${'7'.repeat(64)}`;
const reply = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });

/** The signed payment evidence of the first job at `nonce`. */
async function paymentEvidence(world, nonce) {
  const jobId = JOB_IDS[0], { address, claim } = world.wallet, logicalAddress = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: NOW,
    paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 7 }], paymentAmount: { amount: '2.5', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: NOW } }, ARTIFACT_SEPARATORS.SettlementEvidence,
  { algorithm: 'ed25519', signer: claim, sign: (bytes) => world.wallet.signBytes(bytes) });
  const programName = logicalToStorageProgramName(logicalAddress), storageAddress = deriveStorageAddress(address, programName, 1, '');
  const { transportBinding: networkBinding } = world.capability.profile('https://wallet.test');
  const { content } = buildStorageProgramCreatePayload({ from: address, storageAddress, programName, logicalAddress, signedListing: artifact, nonce, timestamp: NOW });
  Object.assign(content, { network: networkBinding.network, chainIdentity: networkBinding.chainIdentity });
  Object.assign(content.data[1].metadata, { artifactKind: 'SettlementEvidence', contentHash: contentHash(artifact), networkBinding: structuredClone(networkBinding) });
  return signedTransaction(content, world.wallet.signHex);
}
const payment = (world, nonce) => signedTransaction(nativePaymentContent({ from: world.wallet.address, to: PAYEE, amount: '2500000000', nonce, timestamp: NOW }), world.wallet.signHex);
const WRITES = [
  ['a storage CREATE', (world, nonce) => world.makeCreate(JOB_IDS[0], nonce)],
  ['a payment evidence CREATE', paymentEvidence],
  ['a native payment', payment],
];
const make = Object.fromEntries(WRITES);

/**
 * The world after one write at nonce 1 whose broadcast the node answered with result 200 and the hash alone. `signed` holds every
 * text the wallet signed, `sent` the bytes of every broadcast, `included` the block the node shows the write in (null: it knows nothing of it).
 */
async function answeredWithHashOnly(t, label, referenceBlock) {
  const c = await boundedCreateWorld(t, referenceBlock === undefined ? {} : { networkInfoAnswer: releaseNetworkInfo });
  Object.assign(c, { signed: [], sent: [], included: null });
  const watch = () => { const { wallet } = c.world, { signHex } = wallet; wallet.signHex = (text) => { c.signed.push(text); return signHex(text); }; };
  watch();
  const tx = referenceBlock === undefined ? await make[label](c.world, 1) : await c.world.makeCreateAt(JOB_IDS[0], 1, referenceBlock);
  if (referenceBlock !== undefined) c.referenceBlock = referenceBlock;
  c.nodeHook = (message, call) => { if (message === 'broadcastTx') c.sent.push(JSON.stringify(call.data.response.data.transaction)); };
  c.answer = (message, call) => {
    if (message === 'broadcastTx') return reply({ hash: call.data.response.data.transaction.hash });
    if (c.included === null) return c.drop?.(message);
    if (message === 'getAddressNonce') return reply(tx.content.nonce);
    if (message === 'getTransactionStatus') return reply({ state: 'included', blockNumber: c.included }, '');
    if (message === 'getTxByHash') return reply(nodeTransactionAnswer(tx, { blockNumber: c.included }));
    if (message === 'getBlockByNumber' && call.data.blockNumber === c.included) return reply({ number: c.included, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [tx.hash] } }, '');
    return undefined;
  };
  const lease = await c.world.lease(), confirmation = await c.world.confirm(tx);
  await c.world.broadcast(lease, confirmation, tx.hash);
  c.reopen = () => { c.restart(); watch(); };
  c.rows = async () => [await c.journal.get(c.world.laneKey), await c.journal.get(`devnet/native-transfer/${tx.hash}`)];
  c.signatures = () => c.signed.filter((text) => text === tx.hash).length;
  /** No new signature, confirmation or broadcast is let through, and the kept rows stay as they are. */
  c.held = async (when) => {
    const rows = await c.rows(), calls = { ...c.calls }, signed = c.signed.length;
    await assert.rejects(c.world.lease(), { code: 'outcome_unknown' }, `${when}: no new signature`);
    await assert.rejects(c.world.broadcast(lease, confirmation, tx.hash), `${when}: no new broadcast`);
    assert.deepEqual(c.calls, calls, `${when}: the node receives nothing`);
    assert.equal(c.signed.length, signed, `${when}: nothing is signed`);
    assert.deepEqual(await c.rows(), rows, `${when}: the rows are unchanged`);
  };
  return { c, tx };
}
const submissionOf = (label) => (label === 'a native payment' ? undefined : 'unknown');

for (const [label] of WRITES) test(`a result-200 answer that names only the hash is saved as unknown and the wallet stays held, also after a restart: ${label}`, async (t) => {
  const { c, tx } = await answeredWithHashOnly(t, label);
  for (const restart of [false, true]) {
    if (restart) c.reopen();
    for (const row of await c.rows()) assert.deepEqual([row.hash, row.stage, row.storageWriteSubmission], [tx.hash, 'broadcast-answered', submissionOf(label)]);
    await c.held(restart ? 'after a restart' : 'at once');
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  }
  assert.deepEqual([c.sent, c.signatures()], [[JSON.stringify(tx)], 1], 'one broadcast, one signature');
});

test('a storage CREATE answered with the hash alone goes out once more after a drop, with the same bytes and signature', async (t) => {
  const { c, tx } = await answeredWithHashOnly(t, 'a storage CREATE', 1);
  const answered = (reason) => ({ disposition: 'pending', hash: tx.hash, noResend: true, reason });
  c.elapsedMs = GAP - 1;
  assert.deepEqual(await c.world.recover(tx), answered('resend_not_due'));
  assert.equal(c.sent.length, 1, 'nothing is sent inside the gap');
  c.elapsedMs = GAP;
  assert.deepEqual(await c.world.recover(tx), answered('write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, 'an unknown status does not authorize a retry');
  c.drop = droppedAt();
  assert.deepEqual(await c.world.recover(tx), answered('sent_again'));
  for (const elapsed of [GAP, GAP + 2 * GAP]) {
    c.elapsedMs = elapsed;
    assert.deepEqual(await c.world.recover(tx), answered('not_sent_again'));
    assert.deepEqual(c.sent, [JSON.stringify(tx), JSON.stringify(tx)], 'only the exact signed bytes went out');
    for (const row of await c.rows()) assert.deepEqual([row.stage, row.storageWriteSubmission, row.storageWriteResends], ['broadcast-answered', 'unknown', 1]);
    await c.held(`after ${elapsed} ms`);
    c.reopen();
  }
  c.elapsedMs = 60 * DAY; c.included = 2;
  assert.deepEqual(await c.world.recover(tx), answered('not_sent_again'));
  c.storageProgram = { ...nodeStorageAnswer(tx), createdByTx: tx.hash, interactionTxs: [tx.hash] };
  const read = await c.world.readback(tx.hash);
  assert.deepEqual([read.disposition, read.receipt?.hash], ['included', tx.hash]);
  await c.world.release(await c.world.lease());
  assert.deepEqual([c.sent.length, c.signatures(), c.calls.confirmTx], [2, 1, 2], 'one resend, one transaction signature');
});

test('payment evidence answered with the hash alone is read back only: it never goes out again', async (t) => {
  const { c, tx } = await answeredWithHashOnly(t, 'a payment evidence CREATE');
  for (const [elapsed, restart] of [[0], [GAP], [60 * DAY, true]]) {
    c.elapsedMs = elapsed;
    if (restart) c.reopen();
    assert.equal((await c.world.readback(tx.hash)).noFurtherSend, true, 'the readback says so');
    assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
    await c.held(`after ${elapsed} ms`);
  }
  assert.deepEqual([c.sent, c.signatures(), c.calls.confirmTx], [[JSON.stringify(tx)], 1, 1]);
});

test('a native payment answered with the hash alone never goes out again', async (t) => {
  const { c, tx } = await answeredWithHashOnly(t, 'a native payment');
  for (const [elapsed, restart] of [[0], [GAP], [60 * DAY, true]]) {
    c.elapsedMs = elapsed;
    if (restart) c.reopen();
    await assert.rejects(c.world.recover(tx), { code: 'storage_recovery_only' });
    await c.held(`after ${elapsed} ms`);
  }
  assert.deepEqual([c.sent, c.signatures(), c.calls.confirmTx], [[JSON.stringify(tx)], 1, 1]);
});

for (const [label] of WRITES) test(`a row saved as broadcast-accepted after an answer that names only the hash stays readable, held and unchanged until the chain shows the write: ${label}`, async (t) => {
  const { c, tx } = await answeredWithHashOnly(t, label);
  // The rows of a journal in which such an answer was saved as an acceptance.
  const accepted = submissionOf(label) ? { storageWriteSubmission: 'accepted', storageWriteSubmissionProfile: STORAGE_WRITE_SUBMISSION_PROFILE } : {};
  const saved = [];
  for (const [index, key] of [c.world.laneKey, `devnet/native-transfer/${tx.hash}`].entries()) {
    saved[index] = { ...await c.journal.get(key), stage: 'broadcast-accepted', ...accepted };
    await c.journal.put(key, saved[index]);
  }
  c.reopen();
  for (const elapsed of [0, 60 * DAY]) {
    c.elapsedMs = elapsed;
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending', 'the node knows nothing of it, which proves nothing');
    await c.held(`after ${elapsed} ms`);
    assert.deepEqual(await c.rows(), saved, 'the saved rows are unchanged');
  }
  c.included = 2;
  if (tx.content.type === 'storageProgram') c.storageProgram = { ...nodeStorageAnswer(tx), createdByTx: tx.hash, interactionTxs: [tx.hash] };
  const read =await c.world.readback(tx.hash);
  assert.deepEqual([read.disposition, read.receipt?.hash], ['included', tx.hash]);
  for (const row of await c.rows()) assert.deepEqual([row.stage, row.signedTransaction], ['observed', tx]);
  await c.world.release(await c.world.lease());
  assert.deepEqual([c.sent, c.signatures()], [[JSON.stringify(tx)], 1], 'the lane is free without another send or signature');
});
