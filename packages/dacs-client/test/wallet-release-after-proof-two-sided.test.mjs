import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// A purchase whose payment outcome is unknown blocks its wallet. These tests show which proof frees the wallet, which reads do
// not, and that a payment proven later is still counted once. Native purchases run through the real purchase service, protocol,
// stores, wallet journal and native source of retained-native-lane-world-two-sided.mjs; only the node, the seller and the clock are
// stand-ins. "Another key" signs for the buyer's account: the node may count that key's nonce apart from the wallet's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { ordersForReview } from './helpers/order-review.mjs';
import { networkInfoBeforeNonceFork, networkInfoWithoutHashRule } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const { savedTwoSidedHandoff, readbackService, recordPayment } = await import('./helpers/saved-two-sided-handoff.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');

const B = 'b2'.repeat(32), X = 'c3'.repeat(32), OTHER_KEY = `0x${'d4'.repeat(32)}`, OTHER_PRICE_OS = '3000000000';
const code = (expected) => (error) => error?.code === expected;
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const statusOf = (w, p) => w.operation(p).status;
const times = (w, p, type) => w.history(p).filter((event) => event.type === type).length;
const pointer = (w, p) => w.coordinates.get(p.operationId).reportedTxHash;
const paid = (w, p) => w.coordinates.get(p.operationId).verifiedAt !== null;
// The transactions recorded as having used a nonce of the wallet's own key; each purchase that read one keeps its own row.
const usedByWallet = (w) => [...new Set(JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash))];

// The service's chain reads of `hash` answer the payment of `p` with these members replaced; without a change the node answers.
function chainAnswers(w, p, hash, change) {
  if (!change) return w.node.answer(hash, {});
  const coords = w.coordinates.get(p.operationId);
  const { content, ...fields } = change.body ?? {};
  const body = { hash, status: 'confirmed', blockNumber: 7, content: { ...transferContent(coords), ...content }, ...fields };
  const observation = change.observation ?? { status: 'included', execution: 'executed', nonce: body.content.nonce,
    txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7, includedAt: w.clock };
  w.node.answer(hash, { observation: withTransaction(observation, change.body === null ? null : body), body });
}

const blocked = (w, p) => assert.rejects(w.handOff('TEST-too-early', { createNonce: p.createNonce }), code('unresolved_payment'));
// The wallet's next purchase, whose own Agreement took a later nonce, is approved and handed to the wallet.
async function nextPurchaseIsHandedOut(w, p) {
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce + 1 }, p);
  assert.deepEqual([statusOf(w, next), next.expectedNonce], ['payment_handoff', p.expectedNonce + 2]);
}
function assertPaidOnce(w, p, hash) {
  assert.deepEqual([statusOf(w, p), paid(w, p), pointer(w, p), times(w, p, 'settled_verified')], ['settled_verified', true, hash, 1]);
  assert.deepEqual(usedByWallet(w), [hash]);
  assert.equal(w.sends(), 0, 'reading back sends nothing');
}

// The portal reports the payment the journal holds and the node lists as failed.
async function failedPayment(t, { fileBacked = false, held = false } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked });
  const p = savedTwoSidedHandoff(w, await w.issue('TEST-failed'));
  if (held) {
    // A held handoff needs the node to explain any used number before it can close.
    const { data } = w.history(p).find(event => event.type === 'payment_handoff');
    w.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_handoff'")
      .run(JSON.stringify({ ...data, proofStart: checkpoint(0) }), p.operationId);
  }
  w.service = readbackService(w);
  const payment = w.signedTransfer(p);
  const sent = await recordPayment(w, payment);
  w.node.set(p, { ...payment, mode: 'failed' });
  const { operation, verification } = await w.reportPortal(p, payment.hash);
  assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'execution_failed']);
  return { w, p, payment, sent, hash: payment.hash };
}

// By default model an older wallet snapshot beside the cancelled purchase.
// A replacement in the same lane needs the original end proof as well.
async function cancelledPayment(t, { restoreJournal = true, ...options } = {}) {
  const result = await failedPayment(t, options);
  const { w, p, sent } = result;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.equal(statusOf(w, p), 'cancelled');
  if (restoreJournal) {
    await w.durable.put(intentFor(sent), sent);
    await w.durable.put(laneFor(sent), sent);
  }
  return result;
}

// Purchases whose Agreements all landed before the first payment, so each payment is handed off at the same next nonce.
async function committedPurchases(t, count) {
  const w = await retainedLaneWorld(t, standIns), purchases = [];
  for (let nonce = 1; nonce <= count; nonce++) purchases.push(await w.seedCommitted(`TEST-committed-${nonce}`, { createNonce: nonce }));
  return { w, purchases };
}
async function approve(w, { operationId, token }) {
  const request = { operationId, token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  return w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
}

const node = (options) => (w, p, payment) => w.node.set(p, { ...payment, ...options });
const chain = (change) => (w, p, payment) => chainAnswers(w, p, payment.hash, change);

const { intentFor, laneFor } = await import('./helpers/unpaid-world.mjs');

// The node reports `hash` as the payment of `p`, signed by `signer` for the buyer's account.
function nodeReports(w, p, hash, { mode = 'executed', signer = w.wallet.address, content = {} } = {}) {
  w.node.set(p, { hash, mode });
  Object.assign(w.native.transaction.content, { from: signer, ...content });
}

async function restartAtSettlement(w, p, hash, at) {
  const path = fileURLToPath(new URL('./fixtures/late-settlement-child.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [...process.execArgv, path, JSON.stringify({
    at, directory: w.directory, operationId: p.operationId, hash, address: w.wallet.address,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await w.restart();
  w.service = readbackService(w);
}

test('a failed payment with an unused nonce stays held through cancellation', async (t) => {
  const { w, p } = await failedPayment(t, { held: true });
  w.chainNonce = p.expectedNonce - 1;
  w.networkInfo = networkInfoWithoutHashRule();
  await blocked(w, p);
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, paid(w, p)], [false, 'payment_uncertain', false]);
  const { from, payload } = w.coordinates.get(p.operationId);
  assert.equal(await w.native.source.nativeTransferCancelled(from, payload), false, 'the source retains the payment');
  await blocked(w, p);
  assert.equal(w.sends(), 0);
});

test('while the fork is not active a failed payment is not cancelled and keeps the wallet blocked once the wallet nonce has moved', async (t) => {
  const { w, p } = await failedPayment(t, { held: true });
  w.networkInfo = networkInfoBeforeNonceFork();
  w.chainNonce = p.expectedNonce;
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, times(w, p, 'cancelled')], [false, 'payment_uncertain', 0]);
  assert.deepEqual(w.history(p).filter(event => event.type === 'cancel_deferred').map(event => event.data.usedNonce), [p.expectedNonce]);
  await blocked(w, p);
});

test('a late receipt requires the same sender, hash and number and a complete block reference', async t => {
  const { w, p, hash } = await cancelledPayment(t);
  const intent = intentFor({ hash }), row = await w.durable.get(intent), lane = laneFor(row);
  assert.equal(row.stage, 'broadcast-accepted');
  const read = () => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash });
  const failed = await read();
  assert.deepEqual([failed.disposition, failed.resolved], ['failed', false]);
  assert.deepEqual(await w.durable.get(intent), row);
  nodeReports(w, p, hash);
  const blockHash = w.native.block.hash;
  const prior = { ...row, stage: 'failed', failure: { blockNumber: 7, nonceFence: row.nonce - 1 } };
  await w.durable.put(intent, prior);
  await w.durable.put(lane, prior);
  for (const change of [
    () => { w.native.block.hash = 'TEST-incomplete'; },
    () => w.durable.put(intent, { ...prior, nonce: prior.nonce + 1 }),
    () => w.durable.put(lane, { ...prior, nonce: prior.nonce + 1 }),
    () => w.durable.put(intent, { ...prior, signedTransaction: { ...prior.signedTransaction, hash: X } }),
    () => w.durable.put(lane, { ...prior, signedTransaction: { ...prior.signedTransaction, content: { ...prior.signedTransaction.content, from: OTHER_KEY } } }),
  ]) {
    await change();
    const before = await w.durable.entries();
    await assert.rejects(read(), code('readback_unverified'));
    assert.deepEqual(await w.durable.entries(), before);
    w.native.block.hash = blockHash;
    await w.durable.put(intent, prior);
    await w.durable.put(lane, prior);
  }
  assert.equal((await read()).disposition, 'included');
  assert.equal(w.sends(), 0);
});

test('ordinary settlement keeps the purchase held across a stop after recording payment and settles once', async t => {
  for (const at of ['lane', 'intent', 'settled_verified']) {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.issue('TEST-ordinary');
    const sent = await recordPayment(w, w.signedTransfer(p)), { hash } = sent;
    assert.equal(statusOf(w, p), 'payment_handoff');
    await restartAtSettlement(w, p, hash, at);
    const saved = await w.durable.get(intentFor(sent));
    assert.equal(saved.stage, 'observed', at);
    assert.equal(saved.receipt.hash, hash);
    assert.deepEqual(saved.signedTransaction, sent.signedTransaction);
    assert.deepEqual(await w.durable.get(laneFor(sent)), at === 'intent' ? sent : saved);
    const settled = at === 'settled_verified';
    assert.equal(statusOf(w, p), settled ? at : 'broadcast_reported');
    assert.equal(paid(w, p), settled);
    assert.equal(times(w, p, 'settled_verified'), Number(settled));
    if (!settled) await blocked(w, p);
    nodeReports(w, p, hash);
    for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    assert.deepEqual(await w.durable.get(laneFor(sent)), saved);
    await nextPurchaseIsHandedOut(w, p);
  }
});

for (const at of ['intent', 'lane', 'settled_verified']) {
  test(`late settlement survives a stop after saving the ${at} record`, async t => {
    const { w, p, hash } = await cancelledPayment(t, { fileBacked: true });
    const intent = intentFor({ hash }), failed = await w.durable.get(intent), lane = laneFor(failed);
    assert.equal(failed.stage, 'broadcast-accepted');
    await restartAtSettlement(w, p, hash, at);
    const saved = await w.durable.get(intent);
    assert.equal(saved.stage, 'observed');
    assert.equal(Object.hasOwn(saved, 'failure'), false);
    assert.equal(saved.receipt.hash, hash);
    assert.deepEqual(await w.durable.get(lane), at === 'intent' ? failed : saved);
    assert.equal(paid(w, p), at === 'settled_verified');
    nodeReports(w, p, hash);
    for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    assert.deepEqual(await w.durable.get(lane), await w.durable.get(intent));
    await nextPurchaseIsHandedOut(w, p);
  });
}

test('a late receipt replaces a failed row saved by an earlier version', async t => {
  const { w, p, hash } = await cancelledPayment(t);
  const intent = intentFor({ hash }), row = await w.durable.get(intent), lane = laneFor(row);
  const prior = { ...row, stage: 'failed', failure: { blockNumber: 7, nonceFence: row.nonce - 1 } };
  await w.durable.put(intent, prior);
  await w.durable.put(lane, prior);
  nodeReports(w, p, hash);
  for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
  const saved = await w.durable.get(intent);
  assert.equal(saved.stage, 'observed');
  assert.equal(Object.hasOwn(saved, 'failure'), false);
  assert.equal(saved.receipt.hash, hash);
  assert.deepEqual(await w.durable.get(lane), saved);
  assertPaidOnce(w, p, hash);
  await nextPurchaseIsHandedOut(w, p);
});

for (const replacementState of ['payment_handoff', 'payment_uncertain']) {
  test(`a cancelled payment that lands late is paid once and leaves the ${replacementState} purchase at its nonce open`, async (t) => {
    const { w, p, hash } = await cancelledPayment(t, { restoreJournal: replacementState === 'payment_handoff' });
    const replacement = await w.parallelHandoff(p, '3', OTHER_PRICE_OS);
    if (replacementState === 'payment_uncertain') {
      const prior = await w.durable.get(intentFor({ hash }));
      assert.equal(prior.stage, 'failed');
      assert.equal(prior.failure.nonceFence, prior.nonce - 1);
      const { hash: own } = await recordPayment(w, w.signedTransfer(replacement));
      nodeReports(w, replacement, own, { mode: 'failed' });
      await w.reportPortal(replacement, own);
    }
    assert.equal(statusOf(w, replacement), replacementState);
    nodeReports(w, p, hash);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    const { operation, verification } = await verify(w, replacement);
    assert.deepEqual([operation.status, verification.supersededBy, verification.nativeLaneResolved, paid(w, replacement)], [replacementState, undefined, undefined, false]);
    await blocked(w, p);
  });
}
for (const [label, arrange, outcome, thenConfirmed = false] of [
  ['the payment failed', node({ mode: 'failed' }), 'execution_failed'],
  ['the payment is pending', node({ mode: 'pending' }), 'awaiting_inclusion'],
  ['the transaction has no status', chain({ body: { status: undefined } }), 'transaction_unconfirmed'],
  ['the transaction has an unknown status', chain({ body: { status: 'unknown' } }), 'transaction_unconfirmed'],
  ['the transaction names another block', chain({ body: { blockNumber: 8 } }), 'invalid_observation'],
  ['the observation is invalid', chain({ observation: { status: 'invalid', reason: 'TEST-invalid' } }), 'invalid_observation'],
  ['only the observer says failed', chain({ observation: { status: 'failed', reason: 'TEST-failed' }, body: null }), 'failed_unconfirmed'],
  ['only the observer says pending', chain({ observation: { status: 'pending' } }), 'awaiting_inclusion'],
  ['the chain is unavailable', chain({ observation: { status: 'unavailable', reason: 'TEST-down' } }), 'chain_unavailable'],
  ['the payment failed, and is confirmed later', node({ mode: 'failed' }), 'execution_failed', true],
  ['the transaction has another hash, and is confirmed later', chain({ body: { hash: B } }), 'transaction_unconfirmed', true],
  ['the transaction has no hash, and is confirmed later', chain({ body: { hash: undefined } }), 'transaction_unconfirmed', true],
]) {
  test(`a cancelled payment keeps its transfer evidence when a later read says ${label}`, async (t) => {
    const { w, p, payment } = await cancelledPayment(t);
    arrange(w, p, payment);
    for (const txHash of [undefined, payment.hash]) {
      const { operation, verification } = await verify(w, p, txHash);
      assert.deepEqual([verification.outcome, operation.status, statusOf(w, p), paid(w, p)], [outcome, 'cancelled', 'cancelled', false]);
    }
    if (thenConfirmed) {
      chainAnswers(w, p, payment.hash, null);
      nodeReports(w, p, payment.hash);
      assert.equal((await verify(w, p)).verification.outcome, 'verified');
      assertPaidOnce(w, p, payment.hash);
      await nextPurchaseIsHandedOut(w, p);
    } else {
      // The cancelled terms still cannot be handed out at this same nonce.
      const next = await w.seedCommitted('TEST-too-early', { createNonce: p.createNonce });
      const refused = await approve(w, next);
      assert.deepEqual([refused.refused, refused.payload, statusOf(w, next)], ['payment_terms_cancelled', null, 'approved']);
      assert.deepEqual(w.history(next).filter(e => e.type === 'handoff_refused').map(e => e.data),
        [{ reason: 'payment_terms_cancelled', expectedNonce: p.expectedNonce }]);
      assert.equal(w.coordinates.get(next.operationId), null);
      assert.equal(w.sends(), 0);
    }
  });
}

test('a transfer with another signature leaves the wallet held and an own payment records the nonce', async (t) => {
  for (const [signer, refusal] of [[OTHER_KEY, 'unresolved_payment'], [undefined, 'nonce_readback_unavailable']]) {
    // With no named key row the latest CREATE before the transfer identifies
    // its order. Pay that order first so the other approval tests the nonce
    // guard, not recovery of a previously issued payment with the same terms.
    const { w, purchases: [second, first] } = await committedPurchases(t, 2);
    await approve(w, first);
    savedTwoSidedHandoff(w, first);
    w.service = readbackService(w);
    const payment = w.signedTransfer(first, { from: signer ?? w.wallet.address }), { hash } = payment;
    const coords = w.coordinates.get(first.operationId);
    assert.equal(coords.nonceFence, first.createNonce);
    assert.equal(payment.content.nonce, coords.expectedNonce);
    if (!signer) await recordPayment(w, payment);
    w.node.set(first, payment);
    assert.equal((await w.reportPortal(first, hash)).operation.status, signer ? 'payment_uncertain' : 'settled_verified');
    assert.deepEqual(usedByWallet(w), signer ? [] : [hash]);
    assert.deepEqual(w.coordinates.walletConsumedSenderNonce(coords.from, coords.network, coords.expectedNonce)
      .map(row => row.operationId), signer ? [] : [first.operationId]);
    const reviewed = ordersForReview(w, second.operationId);
    if (!signer) {
      assert.deepEqual(reviewed.map(row => row.operationId), [first.operationId]);
      await w.service.acknowledgePaidOrders({ operationId: second.operationId, token: second.token, operationIds: [first.operationId] }, reviewed);
    }
    // Keep the node one number behind the payment when the next handoff reads it.
    w.chainNonce = coords.nonceFence;
    const handoff = await approve(w, second).catch((error) => error);
    assert.deepEqual([handoff.code, statusOf(w, second), w.coordinates.get(second.operationId)], [refusal, signer ? 'awaiting_approval' : 'approved', null]);
  }
});
