// A purchase whose payment outcome is unknown blocks its wallet. These tests show which proof frees the wallet, which reads do
// not, and that a payment proven later is still counted once. Native purchases run through the real purchase service, protocol,
// stores, wallet journal and native source of retained-native-lane-world.mjs; only the node, the seller and the clock are
// stand-ins. "Another key" signs for the buyer's account: the node may count that key's nonce apart from the wallet's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const A = 'a1'.repeat(32), B = 'b2'.repeat(32), X = 'c3'.repeat(32), OTHER_KEY = `0x${'d4'.repeat(32)}`, OTHER_PRICE_OS = '3000000000';
const code = (expected) => (error) => error?.code === expected;
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const statusOf = (w, p) => w.operation(p).status;
const times = (w, p, type) => w.history(p).filter((event) => event.type === type).length;
const pointer = (w, p) => w.coordinates.get(p.operationId).reportedTxHash;
const paid = (w, p) => w.coordinates.get(p.operationId).verifiedAt !== null;
// The transactions recorded as having used a nonce of the wallet's own key; each purchase that read one keeps its own row.
const usedByWallet = (w) => [...new Set(JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash))];

// The node reports `hash` as the payment of `p`, signed by `signer` for the buyer's account.
function nodeReports(w, p, hash, { mode = 'executed', signer = w.wallet.address, content = {} } = {}) {
  w.node.set(p, { hash, mode });
  Object.assign(w.native.transaction.content, { from: signer, ...content });
}
// The service's chain reads of `hash` answer the payment of `p` with these members replaced; without a change the node answers.
function chainAnswers(w, p, hash, change) {
  if (!change) return w.node.answer(hash, {});
  const coords = w.coordinates.get(p.operationId);
  const observation = { status: 'included', txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7 };
  const { content, ...body } = change.body ?? {};
  return w.node.answer(hash, { observation: change.observation ?? observation, body: { hash, status: 'confirmed', blockNumber: 7, content: { ...transferContent(coords), ...content }, ...body } });
}
// Holds the next call of one chain read until `release`; with `answered` the read was answered before the hold.
function holdNext(chain, name, { answered = false } = {}) {
  const read = chain[name];
  let enter, release;
  const reached = new Promise((resolve) => { enter = resolve; }), released = new Promise((resolve) => { release = resolve; });
  chain[name] = async (...args) => {
    chain[name] = read;
    const early = answered ? await read(...args) : null;
    enter();
    await released;
    return answered ? early : read(...args);
  };
  return { reached, release };
}

const blocked = (w, p) => assert.rejects(w.handOff('TEST-too-early', { createNonce: p.createNonce }), code('unresolved_payment'));
// The wallet's next purchase, whose own Agreement took a later nonce, is approved and handed to the wallet.
async function nextPurchaseIsHandedOut(w, p) {
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce + 1 });
  assert.deepEqual([statusOf(w, next), next.expectedNonce], ['payment_handoff', p.expectedNonce + 2]);
}
function assertPaidOnce(w, p, hash) {
  assert.deepEqual([statusOf(w, p), paid(w, p), pointer(w, p), times(w, p, 'settled_verified')], ['settled_verified', true, hash, 1]);
  assert.deepEqual(usedByWallet(w), [hash]);
  assert.equal(w.sends(), 0, 'reading back sends nothing');
}

// A handed-off purchase whose wallet sent A, reported by the portal; the node says A was included and failed.
async function failedPayment(t) {
  const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-failed');
  await w.sendRecorded(p, { hash: A });
  nodeReports(w, p, A, { mode: 'failed' });
  const { operation, verification } = await w.reportPortal(p, A);
  assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'execution_failed']);
  return { w, p };
}
async function cancelledPayment(t) {
  const { w, p } = await failedPayment(t);
  assert.equal((await cancel(w, p)).cancelled, true);
  return { w, p };
}
// Another purchase of this wallet, at another price, handed off at the nonce the cancelled payment of `p` was to use.
async function handedOffAtSameNonce(w, p) {
  const { operationId, token } = await w.seedCommitted('TEST-replacement', { status: 'approved', createNonce: p.createNonce });
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.price.amount', '3', '$.price.amountOs', ?) WHERE id = ?").run(OTHER_PRICE_OS, operationId);
  const { network, from, target, nonceFence, expectedNonce } = w.coordinates.get(p.operationId);
  w.coordinates.save({ operationId, kind: 'dem-transfer', network, from, nonceFence, expectedNonce, target, amountOs: OTHER_PRICE_OS,
    payload: buildNativeTransferPayload({ from, to: target, amountOs: OTHER_PRICE_OS, nonce: expectedNonce, timestamp: NOW, encoding: 'os-string' }) });
  w.ops.transition(operationId, 'approved', 'payment_handoff', { data: { nonceFence, expectedNonce } });
  return { operationId, token, createNonce: p.createNonce, expectedNonce };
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

test('a failed payment blocks the wallet until a cancel proves its nonce unused, and then the wallet is free', async (t) => {
  const { w, p } = await failedPayment(t);
  await blocked(w, p);
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, paid(w, p)], [true, 'cancelled', false]);
  const { from, payload } = w.coordinates.get(p.operationId);
  assert.equal(await w.native.source.nativeTransferCancelled(from, payload), true, 'the wallet source refuses the cancelled transfer');
  await nextPurchaseIsHandedOut(w, p);
  assert.equal(w.sends(), 0);
});

test('a failed payment is not cancelled and keeps the wallet blocked once the wallet nonce has moved', async (t) => {
  const { w, p } = await failedPayment(t);
  w.chainNonce = p.expectedNonce;
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, times(w, p, 'cancel_refused')], [false, 'payment_uncertain', 1]);
  await blocked(w, p);
});

test('a failed payment blocks the wallet until a later read confirms it, and then it is paid once and the wallet is free', async (t) => {
  const { w, p } = await failedPayment(t);
  await blocked(w, p);
  nodeReports(w, p, A);
  for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
  assertPaidOnce(w, p, A);
  await nextPurchaseIsHandedOut(w, p);
});

for (const replacementState of ['payment_handoff', 'payment_uncertain']) {
  test(`a cancelled payment that lands late is paid once and ends the ${replacementState} purchase at its nonce as superseded, never as paid`, async (t) => {
    const { w, p } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
    if (replacementState === 'payment_uncertain') {
      await w.sendRecorded(replacement, { hash: B });
      nodeReports(w, replacement, B, { mode: 'failed' });
      await w.reportPortal(replacement, B);
    }
    assert.equal(statusOf(w, replacement), replacementState);
    nodeReports(w, p, A);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, A);
    const { operation, verification } = await verify(w, replacement);
    assert.deepEqual([operation.status, verification.supersededBy, verification.nativeLaneResolved, paid(w, replacement)], ['superseded', p.operationId, true, false]);
    await nextPurchaseIsHandedOut(w, p);
  });
}

test('a late payment signed by another key leaves the purchase at the same nonce open, and its own payment still settles it', async (t) => {
  const { w, p } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
  nodeReports(w, p, X, { signer: OTHER_KEY });
  assert.equal((await verify(w, p, X)).operation.status, 'settled_verified');
  assert.deepEqual([statusOf(w, replacement), w.coordinates.get(replacement.operationId).observation, usedByWallet(w)], ['payment_handoff', null, []]);
  await blocked(w, p);
  await w.sendRecorded(replacement, { hash: B });
  nodeReports(w, replacement, B);
  await w.reportPortal(replacement, B);
  assertPaidOnce(w, replacement, B);
});

test('a confirmed read that ends after a cancel is recorded as the payment, once', async (t) => {
  const { w, p } = await failedPayment(t);
  const read = holdNext(w.chain, 'observePurchaseTransfer'), late = verify(w, p);
  await read.reached;
  assert.equal((await cancel(w, p)).cancelled, true);
  nodeReports(w, p, A);
  read.release();
  const { operation, verification } = await late;
  assert.deepEqual([operation.status, verification.outcome, times(w, p, 'cancelled')], ['settled_verified', 'verified', 1]);
  assertPaidOnce(w, p, A);
});

for (const [step, name, options] of [['before it reads the payment', 'observePurchaseTransfer', {}], ['after it read the payment failed and its nonce unused', 'getAddressNonce', { answered: true }]]) {
  test(`a payment confirmed while a cancel waits ${step} is not cancelled, and the cancel returns the settlement`, async (t) => {
    const { w, p } = await failedPayment(t);
    const read = holdNext(w.chain, name, options), cancelling = cancel(w, p);
    await read.reached;
    nodeReports(w, p, A);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    w.chainNonce = p.expectedNonce;
    read.release();
    const { cancelled, operation } = await cancelling;
    assert.deepEqual([cancelled, operation.status, times(w, p, 'cancelled')], [false, 'settled_verified', 0]);
    assertPaidOnce(w, p, A);
  });
}

const node = (options) => (w, p) => nodeReports(w, p, A, options);
const chain = (change) => (w, p) => chainAnswers(w, p, A, change);
for (const [label, arrange, outcome, thenConfirmed = false] of [
  ['the payment failed', node({ mode: 'failed' }), 'execution_failed'],
  ['the payment is pending', node({ mode: 'pending' }), 'awaiting_inclusion'],
  ['the transaction has no status', chain({ body: { status: undefined } }), 'transaction_unconfirmed'],
  ['the transaction has an unknown status', chain({ body: { status: 'unknown' } }), 'transaction_unconfirmed'],
  ['the transaction names another block', chain({ body: { blockNumber: 8 } }), 'invalid_observation'],
  ['the observation is invalid', chain({ observation: { status: 'invalid', reason: 'TEST-invalid' } }), 'invalid_observation'],
  ['only the observer says failed', chain({ observation: { status: 'failed', reason: 'TEST-failed' } }), 'failed_unconfirmed'],
  ['only the observer says pending', chain({ observation: { status: 'pending' } }), 'awaiting_inclusion'],
  ['the chain is unavailable', chain({ observation: { status: 'unavailable', reason: 'TEST-down' } }), 'chain_unavailable'],
  ['the payment failed, and is confirmed later', node({ mode: 'failed' }), 'execution_failed', true],
  ['the transaction has another hash, and is confirmed later', chain({ body: { hash: B } }), 'transaction_unconfirmed', true],
  ['the transaction has no hash, and is confirmed later', chain({ body: { hash: undefined } }), 'transaction_unconfirmed', true],
]) {
  test(`a cancelled failed payment stays cancelled and does not block the wallet when a later read says ${label}`, async (t) => {
    const { w, p } = await cancelledPayment(t);
    arrange(w, p);
    for (const txHash of [undefined, A]) {
      const { operation, verification } = await verify(w, p, txHash);
      assert.deepEqual([verification.outcome, operation.status, statusOf(w, p), paid(w, p)], [outcome, 'cancelled', 'cancelled', false]);
    }
    if (thenConfirmed) {
      chainAnswers(w, p, A, null);
      nodeReports(w, p, A);
      assert.equal((await verify(w, p)).verification.outcome, 'verified');
      assertPaidOnce(w, p, A);
    }
    await nextPurchaseIsHandedOut(w, p);
  });
}

test('a payment another key signed at the next nonce does not refuse the next handoff, while one the wallet signed does', async (t) => {
  for (const [signer, refusal] of [[OTHER_KEY, null], [undefined, 'nonce_readback_unavailable']]) {
    const { w, purchases: [first, second] } = await committedPurchases(t, 2);
    await approve(w, first);
    nodeReports(w, first, X, { signer });
    assert.equal((await w.reportPortal(first, X)).operation.status, 'settled_verified');
    const handoff = await approve(w, second).catch((error) => error);
    if (refusal) assert.deepEqual([handoff.code, statusOf(w, second), w.coordinates.get(second.operationId)], [refusal, 'approved', null]);
    else assert.deepEqual([handoff.payload?.content.nonce, statusOf(w, second)], [w.chainNonce + 1, 'payment_handoff']);
  }
});

test('a purchase given the hash another key signed for an earlier purchase is superseded, drops the hash, and leaves the nonce to the next handoff', async (t) => {
  const { w, purchases: [first, second, third] } = await committedPurchases(t, 3);
  await approve(w, first);
  nodeReports(w, first, X, { signer: OTHER_KEY });
  assert.equal((await w.reportPortal(first, X)).operation.status, 'settled_verified');
  assert.equal((await approve(w, second)).payload.content.nonce, w.chainNonce + 1);
  const { operation, verification } = await verify(w, second, X);
  assert.deepEqual([operation.status, verification.outcome, verification.supersededBy], ['superseded', 'superseded', first.operationId]);
  assert.equal(pointer(w, second), null, 'the hash that paid the first purchase is dropped');
  assert.deepEqual([verification.signedByAlternateKey, w.coordinates.get(second.operationId).observation.signedByAlternateKey, paid(w, second)], [true, true, false]);
  assert.equal((await approve(w, third)).payload?.content.nonce, w.chainNonce + 1);
  assert.deepEqual(usedByWallet(w), []);
});

test('a cancelled purchase given the hash that paid another purchase at its nonce stays cancelled and drops the hash', async (t) => {
  const { w, p } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
  assert.equal((await cancel(w, replacement)).cancelled, true);
  nodeReports(w, p, A);
  await verify(w, p);
  const { operation, verification } = await verify(w, replacement, A);
  assert.deepEqual([operation.status, verification.outcome, verification.supersededBy], ['cancelled', 'superseded', p.operationId]);
  assert.deepEqual([pointer(w, replacement), paid(w, replacement)], [null, false]);
  assertPaidOnce(w, p, A);
});

// On a cancelled purchase, X is confirmed at the payment's nonce, signed by another key, and is no payment.
async function otherKeyUsedTheNonce(t) {
  const { w, p } = await cancelledPayment(t);
  nodeReports(w, p, X, { signer: OTHER_KEY, content: { type: 'storageProgram', data: ['storageProgram', {}] } });
  const { operation, verification } = await verify(w, p, X);
  assert.deepEqual([operation.status, verification.outcome, verification.slotConsumed, verification.signedByAlternateKey], ['cancelled', 'invalid_observation', true, true]);
  assert.equal(pointer(w, p), X);
  return { w, p };
}

for (const carried of [false, true]) {
  test(`the wallet's own payment replaces a hash another key signed and settles a cancelled purchase${carried ? ', also after that hash was read again as pending' : ''}`, async (t) => {
    const { w, p } = await otherKeyUsedTheNonce(t);
    if (carried) {
      nodeReports(w, p, X, { mode: 'pending', signer: OTHER_KEY });
      await verify(w, p);
      assert.equal(w.coordinates.get(p.operationId).observation.slotConsumedCarried, true);
    }
    nodeReports(w, p, A);
    assert.equal((await verify(w, p, A)).verification.outcome, 'verified');
    assert.equal(times(w, p, 'reported_hash_replaced'), 2, 'X replaced A, then A replaced X');
    assertPaidOnce(w, p, A);
  });
}

for (const [route, change, outcome] of [
  ['the observer says it failed', { observation: { status: 'failed', reason: 'TEST-failed' }, body: { content: { from: OTHER_KEY } } }, 'failed_unconfirmed'],
  ['it has another nonce', { body: { content: { from: OTHER_KEY, nonce: 9 } } }, 'pointer_rejected'],
]) {
  test(`a hash another key signed is dropped from a cancelled purchase when it is read again and ${route}`, async (t) => {
    const { w, p } = await otherKeyUsedTheNonce(t);
    chainAnswers(w, p, X, change);
    const { operation, verification } = await verify(w, p);
    assert.deepEqual([verification.outcome, operation.status, pointer(w, p), paid(w, p)], [outcome, 'cancelled', null, false]);
    assert.deepEqual(usedByWallet(w), []);
    await nextPurchaseIsHandedOut(w, p);
  });
}

test('an unproven read of a cancelled purchase that ends after its payment was confirmed returns the stored settlement and continues the purchase', async (t) => {
  for (const mode of ['failed', 'pending']) {
    const { w, p } = await cancelledPayment(t);
    nodeReports(w, p, A, { mode });
    const read = holdNext(w.chain, 'observePurchaseTransfer', { answered: true }), late = verify(w, p);
    await read.reached;
    nodeReports(w, p, A);
    // Another service over the same stores saves the settlement and stops before it continues the purchase.
    const settled = await w.serviceWith(null).verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    assert.deepEqual([settled.operation.status, times(w, p, 'protocol_native_transfer_observed')], ['settled_verified', 0], mode);
    const stored = w.coordinates.get(p.operationId);
    read.release();
    const { operation, verification } = await late;
    assert.deepEqual([operation.status, verification.outcome, verification.txHash, verification.verifiedAt], ['settled_verified', 'verified', A, stored.verifiedAt], mode);
    // The stored evidence is kept as it was; the call only adds the mark that the wallet source was reconciled, and continues.
    assert.deepEqual(w.coordinates.get(p.operationId), { ...stored, observation: { ...stored.observation, nativeNonceResolved: true } }, mode);
    assert.equal(times(w, p, 'protocol_native_transfer_observed'), 1, mode);
    assertPaidOnce(w, p, A);
  }
});
