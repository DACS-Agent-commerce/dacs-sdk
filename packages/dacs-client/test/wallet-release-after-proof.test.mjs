// A purchase whose payment outcome is unknown blocks its wallet. These tests show which proof frees the wallet, which reads do
// not, and that a payment proven later is still counted once. Native purchases run through the real purchase service, protocol,
// stores, wallet journal and native source of retained-native-lane-world.mjs; only the node, the seller and the clock are
// stand-ins. "Another key" signs for the buyer's account: the node may count that key's nonce apart from the wallet's own.
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import * as networkInfos from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld: openLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { decideWalletRelease, paymentToClose } = await import('../src/devnet-demo/issued-readback.mjs');
const { rejectedPaymentReport } = await import('../src/devnet-demo/rejected-payment-report.mjs');

const B = 'b2'.repeat(32), OTHER_KEY = `0x${'d4'.repeat(32)}`, OTHER_PRICE_OS = '3000000000';
// The node of this file is the clean build of 1.0.0-rc.35 and names both fork facts, active from block 0. A case can still take one rule away.
const ACTIVE = { activated: true, activationHeight: 0, currentHeight: 3 };
const reviewed = (info) => ({ ...info, nodeVersion: { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false },
  forks: { l2psSettlement: ACTIVE, l2psGate: ACTIVE, ...info.forks } });
const networkInfoBeforeNonceFork = () => reviewed(networkInfos.networkInfoBeforeNonceFork()), networkInfoWithoutHashRule = () => reviewed(networkInfos.networkInfoWithoutHashRule());
async function retainedLaneWorld(...options) {
  const w = await openLaneWorld(...options);
  w.networkInfo = reviewed(w.networkInfo);
  return w;
}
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
    txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7 };
  w.node.answer(hash, { observation: withTransaction(observation, change.body === null ? null : body), body });
}
// Holds the next call of one chain read until `release`, after `passed` calls that run; with `answered` the read was answered before the hold.
function holdNext(chain, name, { answered = false, passed = 0 } = {}) {
  const read = chain[name];
  let enter, release, left = passed;
  const reached = new Promise((resolve) => { enter = resolve; }), released = new Promise((resolve) => { release = resolve; });
  chain[name] = async (...args) => {
    if (left-- > 0) return read(...args);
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
async function nextPurchaseIsHandedOut(w, p, review = false) {
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce + 1 }, review ? p : undefined);
  assert.deepEqual([statusOf(w, next), next.expectedNonce], ['payment_handoff', p.expectedNonce + 2]);
}
function assertPaidOnce(w, p, hash) {
  assert.deepEqual([statusOf(w, p), paid(w, p), pointer(w, p), times(w, p, 'settled_verified')], ['settled_verified', true, hash, 1]);
  assert.deepEqual(usedByWallet(w), [hash]);
  assert.equal(w.sends(), 0, 'reading back sends nothing');
}

// The portal reports the payment the journal holds and the node lists as failed.
async function failedPayment(t) {
  const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-failed'), payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'failed' });
  const { operation, verification } = await w.reportPortal(p, payment.hash);
  assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'execution_failed']);
  return { w, p, payment };
}
async function cancelledPayment(t) {
  const result = await failedPayment(t);
  assert.equal((await cancel(result.w, result.p)).cancelled, true);
  return result;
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

test('while the node has no rule for hashes of a block a failed payment is not cancelled and keeps the wallet blocked once the wallet nonce has moved', async (t) => {
  const { w, p, payment } = await failedPayment(t);
  w.networkInfo = networkInfoWithoutHashRule();
  w.chainNonce = p.expectedNonce;
  const { cancelled, operation, message } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, times(w, p, 'cancelled')], [false, 'payment_uncertain', 0]);
  assert.ok(message.startsWith(`Not cancelled: this payment, transaction ${payment.hash}, failed on the chain`), message);
  await blocked(w, p);
  // With that rule the failed hash is the proof, whether or not a failed transaction uses its number.
  w.networkInfo = networkInfoBeforeNonceFork();
  assert.equal((await cancel(w, p)).cancelled, true);
  await nextPurchaseIsHandedOut(w, p);
});

test('a failed payment blocks the wallet until a later read confirms it, and then it is paid once and the wallet is free', async (t) => {
  const { w, p, payment } = await failedPayment(t);
  await blocked(w, p);
  w.node.set(p, payment);
  for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
  assertPaidOnce(w, p, payment.hash);
  await nextPurchaseIsHandedOut(w, p, true);
});

for (const replacementState of ['payment_handoff', 'payment_uncertain']) {
  test(`a cancelled payment that lands late is paid once and leaves the ${replacementState} purchase at its nonce open, never as paid`, async (t) => {
    const { w, p, payment } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
    const own = w.signedTransfer(replacement);
    if (replacementState === 'payment_uncertain') {
      await w.sendRecorded(replacement, own);
      w.node.set(replacement, { ...own, mode: 'failed' });
      await w.reportPortal(replacement, own.hash);
    }
    assert.equal(statusOf(w, replacement), replacementState);
    w.node.set(p, payment);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, payment.hash);
    const { operation, verification } = await verify(w, replacement);
    assert.deepEqual([operation.status, verification.supersededBy, verification.nativeLaneResolved, paid(w, replacement)], [replacementState, undefined, undefined, false]);
    await blocked(w, p);
    if (replacementState === 'payment_handoff') return;
    // Its own payment failed, and the wallet's journal keeps the settled one at the same number.
    w.node.set(replacement, { ...own, mode: 'failed' });
    assert.equal((await cancel(w, replacement)).cancelled, false);
    assert.equal(statusOf(w, replacement), replacementState);
    assertPaidOnce(w, p, payment.hash);
    await blocked(w, p);
  });
}

test('a late payment signed by another key leaves the purchase at the same nonce open, and its own payment still settles it', async (t) => {
  const { w, p } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
  const other = w.signedTransfer(p, { from: OTHER_KEY });
  w.node.set(p, other);
  assert.equal((await verify(w, p, other.hash)).operation.status, 'settled_verified');
  assert.deepEqual([statusOf(w, replacement), w.coordinates.get(replacement.operationId).observation, usedByWallet(w)], ['payment_handoff', null, []]);
  await blocked(w, p);
  const own = w.signedTransfer(replacement);
  await w.sendRecorded(replacement, own);
  w.node.set(replacement, own);
  await w.reportPortal(replacement, own.hash);
  assertPaidOnce(w, replacement, own.hash);
});

test('a confirmed read that ends after a cancel is recorded as the payment, once', async (t) => {
  const { w, p, payment } = await failedPayment(t);
  const read = holdNext(w.chain, 'observePurchaseTransfer'), late = verify(w, p);
  await read.reached;
  assert.equal((await cancel(w, p)).cancelled, true);
  w.node.set(p, payment);
  read.release();
  const { operation, verification } = await late;
  assert.deepEqual([operation.status, verification.outcome, times(w, p, 'cancelled')], ['settled_verified', 'verified', 1]);
  assertPaidOnce(w, p, payment.hash);
});

for (const [step, name, options] of [['before it reads the payment', 'observePurchaseTransfer', {}], ['after it read the payment failed', 'networkIdentity', { passed: 1 }]]) {
  test(`a payment confirmed while a cancel waits ${step} is not cancelled, and the cancel returns the settlement`, async (t) => {
    const { w, p, payment } = await failedPayment(t);
    const read = holdNext(w.chain, name, options), cancelling = cancel(w, p);
    await read.reached;
    w.node.set(p, payment);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    w.chainNonce = p.expectedNonce;
    read.release();
    const { cancelled, operation } = await cancelling;
    assert.deepEqual([cancelled, operation.status, times(w, p, 'cancelled')], [false, 'settled_verified', 0]);
    assertPaidOnce(w, p, payment.hash);
  });
}

const node = (options) => (w, p, payment) => w.node.set(p, { ...payment, ...options });
const chain = (change) => (w, p, payment) => chainAnswers(w, p, payment.hash, change);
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
  test(`a cancelled failed payment stays cancelled and does not block the wallet when a later read says ${label}`, async (t) => {
    const { w, p, payment } = await cancelledPayment(t);
    arrange(w, p, payment);
    for (const txHash of [undefined, payment.hash]) {
      const { operation, verification } = await verify(w, p, txHash);
      assert.deepEqual([verification.outcome, operation.status, statusOf(w, p), paid(w, p)], [outcome, 'cancelled', 'cancelled', false]);
    }
    if (thenConfirmed) {
      chainAnswers(w, p, payment.hash, null);
      w.node.set(p, payment);
      assert.equal((await verify(w, p)).verification.outcome, 'verified');
      assertPaidOnce(w, p, payment.hash);
    }
    await nextPurchaseIsHandedOut(w, p, thenConfirmed || outcome !== 'execution_failed');
  });
}

test('a payment another key signed at the next nonce does not refuse the next handoff, while one the wallet signed does', async (t) => {
  for (const [signer, refusal] of [[OTHER_KEY, null], [undefined, 'nonce_readback_unavailable']]) {
    const { w, purchases: [first, second] } = await committedPurchases(t, 2);
    await approve(w, first);
    const tx = w.signedTransfer(first, { from: signer ?? w.wallet.address });
    w.node.set(first, tx);
    assert.equal((await w.reportPortal(first, tx.hash)).operation.status, 'settled_verified');
    await w.service.acknowledgePaidOrders({ operationId: second.operationId, token: second.token, operationIds: [first.operationId] }, ordersForReview(w, second.operationId));
    const handoff = await approve(w, second).catch((error) => error);
    if (refusal) assert.deepEqual([handoff.code, statusOf(w, second), w.coordinates.get(second.operationId)], [refusal, 'approved', null]);
    else assert.deepEqual([handoff.payload?.content.nonce, statusOf(w, second)], [w.chainNonce + 1, 'payment_handoff']);
  }
});

test('a cancelled purchase given the hash that paid another purchase at its nonce stays cancelled and drops the hash', async (t) => {
  const { w, p, payment } = await cancelledPayment(t), replacement = await handedOffAtSameNonce(w, p);
  assert.equal((await cancel(w, replacement)).cancelled, true);
  w.node.set(p, payment);
  await verify(w, p);
  const { operation, verification } = await verify(w, replacement, payment.hash);
  assert.deepEqual([operation.status, verification.outcome, verification.supersededBy], ['cancelled', 'mismatch_unproven', undefined]);
  assert.deepEqual([pointer(w, replacement), paid(w, replacement)], [null, false]);
  assertPaidOnce(w, p, payment.hash);
});

// The node confirms another key's storage write on a cancelled purchase.
async function otherKeyUsedTheNonce(t) {
  const { w, p, payment } = await cancelledPayment(t);
  const other = w.signedTransfer(p, { from: OTHER_KEY, type: 'storageProgram', data: ['storageProgram', {}] });
  w.node.set(p, other);
  const { operation, verification } = await verify(w, p, other.hash);
  assert.deepEqual([operation.status, verification.outcome, verification.slotConsumed, verification.signedByAlternateKey], ['cancelled', 'invalid_observation', true, true]);
  assert.equal(pointer(w, p), other.hash);
  return { w, p, payment, other };
}

for (const carried of [false, true]) {
  test(`the wallet's own payment replaces a hash another key signed and settles a cancelled purchase${carried ? ', also after that hash was read again as pending' : ''}`, async (t) => {
    const { w, p, payment, other } = await otherKeyUsedTheNonce(t);
    if (carried) {
      w.node.set(p, { ...other, mode: 'pending' });
      await verify(w, p);
      assert.equal(w.coordinates.get(p.operationId).observation.slotConsumedCarried, true);
    }
    w.node.set(p, payment);
    assert.equal((await verify(w, p, payment.hash)).verification.outcome, 'verified');
    assert.equal(times(w, p, 'reported_hash_replaced'), 2, 'the other write and then the payment were reported');
    assertPaidOnce(w, p, payment.hash);
  });
}

test('a hash another key signed is dropped from a cancelled purchase when it is read again and has another nonce', async (t) => {
  const { w, p, other } = await otherKeyUsedTheNonce(t);
  chainAnswers(w, p, other.hash, { body: { content: { from: OTHER_KEY, nonce: 9 } } });
  const { operation, verification } = await verify(w, p);
  assert.deepEqual([verification.outcome, operation.status, pointer(w, p), paid(w, p)], ['pointer_rejected', 'cancelled', null, false]);
  assert.deepEqual(usedByWallet(w), []);
  await nextPurchaseIsHandedOut(w, p, true);
});

test('an unproven read of a cancelled purchase that ends after its payment was confirmed returns the stored settlement and continues the purchase', async (t) => {
  for (const mode of ['failed', 'pending']) {
    const { w, p, payment } = await cancelledPayment(t);
    w.node.set(p, { ...payment, mode });
    const read = holdNext(w.chain, 'observePurchaseTransfer', { answered: true }), late = verify(w, p);
    await read.reached;
    w.node.set(p, payment);
    // Another service over the same stores saves the settlement and stops before it continues the purchase.
    const settled = await w.serviceWith(null).verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    assert.deepEqual([settled.operation.status, times(w, p, 'protocol_native_transfer_observed')], ['settled_verified', 0], mode);
    const stored = w.coordinates.get(p.operationId);
    read.release();
    const { operation, verification } = await late;
    assert.deepEqual([operation.status, verification.outcome, verification.txHash, verification.verifiedAt], ['settled_verified', 'verified', payment.hash, stored.verifiedAt], mode);
    // The stored evidence is kept as it was; the call only adds the mark that the wallet source was reconciled, and continues.
    assert.deepEqual(w.coordinates.get(p.operationId), { ...stored, observation: { ...stored.observation, nativeNonceResolved: true } }, mode);
    assert.equal(times(w, p, 'protocol_native_transfer_observed'), 1, mode);
    assertPaidOnce(w, p, payment.hash);
  }
});

test('two prices at one number stay recorded while cancellation waits for the full history and the number proof', async t => {
  const w = await retainedLaneWorld(t, standIns), earlier = await w.handOff('TEST-first-price');
  const first = w.signedTransfer(earlier);
  await w.recordPasses(first, [['p1', 'signed']], { operationId: earlier.operationId });
  w.native.statusAnswer = { state: 'unknown' };
  assert.equal((await cancel(w, earlier)).cancelled, true);
  w.price = { amount: '3', amountOs: OTHER_PRICE_OS };
  const p = await w.issue('TEST-next-price', { createNonce: earlier.createNonce });
  const own = w.signedTransfer(p), saved = () => [earlier, p].map(order => w.coordinates.get(order.operationId));
  assert.equal(own.content.nonce, first.content.nonce);
  await w.sendRecorded(p, own);
  w.node.set(p, { ...own, mode: 'failed' });
  assert.equal((await w.reportPortal(p, own.hash)).verification.outcome, 'execution_failed');
  const before = saved(), info = w.networkInfo;
  assert.notEqual(before[0].amountOs, before[1].amountOs);
  w.failEntries();
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.deepEqual(saved(), before);
  w.chain.observePurchaseTransfer = async () => ({ status: 'unavailable' });
  w.networkInfo = networkInfoBeforeNonceFork();
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.deepEqual(saved(), before);
  assert.equal(statusOf(w, p), 'payment_uncertain');
  w.networkInfo = info;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([pointer(w, earlier), pointer(w, p)], [null, own.hash]);
  assert.deepEqual([times(w, earlier, 'cancelled'), times(w, p, 'cancelled'), w.sends()], [1, 1, 0]);
});

async function reportedPayment(t, { begin = true, committed, refused = false, intervening = false, walletError = false } = {}) {
  const { beginPayment, closePayment, signedLane } = await import('./helpers/closing-relay.mjs');
  const w = await retainedLaneWorld(t, standIns, { ownRpc: false,
    signedLane: question => signedLane(w.db, question),
    closePayment: question => closePayment(w.db, question, () => committed?.(w, question)) });
  const owner = await w.issue('TEST-owner'), signed = w.signedTransfer(owner);
  beginPayment(w.db, owner.operationId);
  w.networkInfo = networkInfoBeforeNonceFork();
  await w.sendRecorded(owner, signed);
  w.node.set(owner, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(owner, signed.hash)).verification.outcome, 'execution_failed');
  assert.equal((await cancel(w, owner)).cancelled, true);
  w.price = { amount: '3', amountOs: OTHER_PRICE_OS };
  const p = await w.issue('TEST-report', { createNonce: owner.createNonce });
  if (begin) beginPayment(w.db, p.operationId);
  if (refused) {
    const { observedIdentity } = w;
    w.observedIdentity = B;
    assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'network_identity_mismatch');
    if (intervening) w.ops.record(p.operationId, 'wallet_error', { message: 'TEST' });
    w.observedIdentity = observedIdentity;
    assert.equal((await verify(w, p)).verification.outcome, 'pointer_rejected');
  } else if (walletError) {
    assert.equal((await w.reportWalletError(p, signed.hash)).verification.outcome, 'pointer_rejected');
  } else {
    assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'pointer_rejected');
  }
  return { w, p, owner, hash: signed.hash };
}

for (const where of ['owner', 'report']) {
  test(`a refused read on the ${where} leaves the checked payment and rejected report intact`, async t => {
    const { w, p, owner } = await reportedPayment(t, { refused: where === 'report' });
    if (where === 'owner') {
      const { observedIdentity } = w;
      w.observedIdentity = B;
      assert.equal((await verify(w, owner)).verification.outcome, 'network_identity_mismatch');
      w.observedIdentity = observedIdentity;
    }
    const record = where === 'owner' ? owner : p;
    assert.equal(times(w, record, 'readback_refused'), 1);
    assert.equal((await cancel(w, p)).cancelled, true);
    assert.equal(times(w, record, 'readback_refused'), 1);
    assert.deepEqual([times(w, p, 'payment_close_checked'), times(w, owner, 'cancelled'), w.sends()], [1, 1, 0]);
  });
}

test('the report and rejection must still be a pair after a refused read', async t => {
  const { w, p } = await reportedPayment(t, { refused: true, intervening: true });
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(times(w, p, 'payment_close_checked'), 0);
});

for (const when of ['before close', 'at commit']) {
  test(`a store error reading the report owner ${when} keeps its cause and the wallet hold`, async t => {
    let closed = false;
    const { w, p } = await reportedPayment(t, { committed: () => { closed = true; } });
    const cause = new Error('TEST-owner-read'), prepare = w.db.prepare.bind(w.db);
    const read = t.mock.method(w.db, 'prepare', sql => {
      if (sql.includes('FROM write_coordinates WHERE reported_tx_hash = ? AND operation_id != ?') && closed === (when === 'at commit')) throw cause;
      return prepare(sql);
    });
    await assert.rejects(cancel(w, p), error => error.code === 'purchase_store_failed' && error.cause === cause);
    read.mock.restore();
    assert.equal(closed, when === 'at commit');
    assert.deepEqual([statusOf(w, p), times(w, p, 'payment_close_checked')], ['payment_uncertain', 0]);
    assert.equal((await cancel(w, p)).cancelled, true);
    assert.deepEqual([times(w, p, 'cancelled'), w.sends()], [1, 0]);
  });
}

function reportRows(w, p) {
  const operation = w.operation(p), coordinates = w.coordinates.get(p.operationId);
  const approval = w.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(p.operationId);
  return { sourceCapability: w.native.source, operation, coordinates, events: w.history(p), original: coordinates, approval };
}

function checkReport(w, { operation, coordinates }) {
  return rejectedPaymentReport({ db: w.db, ops: w.ops, coordinates: w.coordinates, assertBuyerAccess: () => {}, operation, coords: coordinates });
}

test('a rejected report needs a relay that began this payment', async t => {
  const { w, p } = await reportedPayment(t, { begin: false });
  const rows = reportRows(w, p), report = checkReport(w, rows);
  assert.ok(report);
  await assert.rejects(decideWalletRelease({ ...rows, signedLane: () => 'unsigned',
    closing: { approval: rows.approval, original: rows.original, report } }),
  { code: 'payment_recovery_uncertain', message: /confirmed relay close/ });
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(await w.native.source.nativeTransferCancelled(w.wallet.address, rows.original.payload), false);
});

test('the closing handoff needs confirmation of its reported payment at commit', async t => {
  const { w, p } = await reportedPayment(t);
  const rows = reportRows(w, p), report = checkReport(w, rows);
  assert.equal(paymentToClose({ ...rows, report }).report, report);
  assert.throws(() => paymentToClose(rows), { code: 'payment_recovery_uncertain', message: /history needs confirmation/ });
});

test('the other payment needs distinct terms at the same number', async t => {
  const { w, p, owner } = await reportedPayment(t);
  const rows = reportRows(w, p), other = w.coordinates.get(owner.operationId);
  assert.equal(rows.coordinates.expectedNonce, other.expectedNonce);
  assert.equal(rows.coordinates.target, other.target);
  assert.ok(checkReport(w, rows));
  assert.equal(checkReport(w, { ...rows, coordinates: { ...rows.coordinates, amountOs: other.amountOs } }), null);
});

test('a rejected report waits for the source record of the other payment', async t => {
  const { w, p, hash } = await reportedPayment(t);
  const key = `devnet/native-transfer/${hash}`, saved = await w.durable.get(key);
  await w.durable.put(key, { ...saved, networkBinding: { ...saved.networkBinding, pinVersion: 'TEST-other' } });
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.db.prepare('SELECT closed FROM TEST_relay WHERE operation_id = ?').get(p.operationId).closed, 0);
  await w.durable.put(key, saved);
  assert.equal((await cancel(w, p)).cancelled, true);
});

test('a rejected report waits for every signed payment of this handoff to be accounted for', async t => {
  const { w, p } = await reportedPayment(t);
  const later = w.signedTransfer(p, { nonce: p.expectedNonce + 1 });
  await w.recordPasses(later, [['later', 'signed']]);
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.db.prepare('SELECT closed FROM TEST_relay WHERE operation_id = ?').get(p.operationId).closed, 0);
  assert.equal(w.sends(), 0);
});

test('a rejected report needs the same owner record at commit', async t => {
  const { w, p, owner } = await reportedPayment(t, { committed(world) {
    world.db.prepare('UPDATE operations SET updated_at = ? WHERE id = ?').run(new Date(NOW + 1).toISOString(), owner.operationId);
  } });
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.operation(owner).updatedAt, new Date(NOW + 1).toISOString());
  assert.equal(times(w, p, 'payment_close_checked'), 0);
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.equal(times(w, p, 'payment_close_checked'), 1);
});

test('the failed payment row must still match when cancellation commits', async t => {
  const { w, p } = await failedPayment(t);
  const changed = new Date(NOW + 1).toISOString();
  const service = w.serviceWith({ ...w.protocol, async nativePaymentFailed(operation, coords) {
    const ended = await w.protocol.nativePaymentFailed(operation, coords);
    assert.equal(ended, true);
    assert.notEqual(coords.savedAt, changed);
    w.db.prepare('UPDATE write_coordinates SET saved_at = ? WHERE operation_id = ?').run(changed, operation.id);
    return ended;
  } }, { withStop: false });
  const result = await service.cancel({ accountId: w.accountId, operationId: p.operationId });
  assert.equal(w.coordinates.get(p.operationId).savedAt, changed);
  assert.deepEqual([result.cancelled, statusOf(w, p), times(w, p, 'cancelled'), w.sends()], [false, 'payment_uncertain', 0, 0]);
});

test('a wallet error must name the exact hash of its rejected report', async t => {
  const { w, p, hash } = await reportedPayment(t, { walletError: true });
  const event = w.history(p).find(e => e.type === 'wallet_error');
  assert.equal(event.data.hashNamed, true);
  assert.equal(event.data.txHash, hash);
  const replace = w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?');
  for (const txHash of [undefined, B]) {
    replace.run(JSON.stringify({ ...event.data, txHash }), p.operationId, event.seq);
    assert.equal((await cancel(w, p)).cancelled, false);
    assert.equal(times(w, p, 'payment_close_checked'), 0);
  }
  replace.run(JSON.stringify(event.data), p.operationId, event.seq);
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([times(w, p, 'payment_close_checked'), w.sends()], [1, 0]);
});

test('a saved failure accounts for a kept payment only with its own cancellation and proof of number use', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const earlier = await w.handOff('TEST-kept');
  await w.recordPasses(w.signedTransfer(earlier), [['kept', 'signed']], { operationId: earlier.operationId });
  w.native.statusAnswer = { state: 'unknown' };
  assert.equal((await cancel(w, earlier)).cancelled, true);
  w.price = { amount: '3', amountOs: OTHER_PRICE_OS };
  const p = await w.issue('TEST-saved', { createNonce: earlier.createNonce });
  const own = w.signedTransfer(p);
  await w.sendRecorded(p, own);
  w.node.set(p, { ...own, mode: 'failed' });
  assert.equal((await w.reportPortal(p, own.hash)).verification.outcome, 'execution_failed');
  const result = await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: own.hash, failedNonceFence: p.createNonce });
  assert.equal(result.usedByFailure, true);
  await w.restart();
  const failedStatus = w.native.statusAnswer;
  w.native.statusAnswer = { state: 'unknown' };
  w.chain.observePurchaseTransfer = async () => ({ status: 'unavailable' });
  const key = `devnet/native-transfer/${own.hash}`, saved = await w.durable.get(key);
  const [name, list] = (await w.durable.entries()).find(([k]) => k.startsWith('devnet/cancelled-payments/'));
  const other = structuredClone(list);
  other.transfers[0].operationId = 'TEST-other';
  await w.durable.put(name, other);
  assert.equal((await cancel(w, p)).cancelled, false);
  await w.durable.put(name, list);
  await w.durable.put(key, { ...saved, failure: { ...saved.failure, usedByFailure: false } });
  assert.equal((await cancel(w, p)).cancelled, false);
  await w.durable.put(key, saved);
  // A node that no longer names the failed block contradicts the saved failure.
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.deepEqual([times(w, p, 'cancelled'), times(w, earlier, 'cancelled'), w.sends()], [0, 1, 0]);
  w.native.statusAnswer = failedStatus;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([times(w, p, 'cancelled'), times(w, earlier, 'cancelled'), w.sends()], [1, 1, 0]);
});

test('cancellation waits for a readable transaction body after a saved failure', async t => {
  const { w, p, payment } = await failedPayment(t);
  const read = w.chain.getTransaction;
  let reads = 0;
  w.chain.getTransaction = async () => { reads++; throw new Error('TEST-body-unavailable'); };
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.ok(reads > 0);
  assert.deepEqual([statusOf(w, p), pointer(w, p), times(w, p, 'cancelled'), w.sends()], ['payment_uncertain', payment.hash, 0, 0]);
  w.chain.getTransaction = read;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([times(w, p, 'cancelled'), w.sends()], [1, 0]);
});

test('a saved failure waits for readable payment history when the observer has no answer', async t => {
  const { w, p } = await failedPayment(t);
  const saved = w.coordinates.get(p.operationId);
  w.chain.observePurchaseTransfer = async () => ({ status: 'unavailable' });
  w.failEntries();
  const result = await cancel(w, p);
  assert.equal(result.cancelled, false);
  assert.match(result.message, /payment history could not be read/i);
  assert.deepEqual(w.coordinates.get(p.operationId), saved);
  assert.deepEqual([statusOf(w, p), times(w, p, 'cancelled'), w.sends()], ['payment_uncertain', 0, 0]);
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([pointer(w, p), times(w, p, 'cancelled'), w.sends()], [saved.reportedTxHash, 1, 0]);
});
