import { paymentStore } from './helpers/two-sided-order.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BOUND_PIN_VERSION, openPaymentRelay, signPayment, confirmPayment, releasePayment } from './helpers/native-payment-relay.mjs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { bindPaymentStore, registerPaymentClock, setPaymentTime, paymentTimeLeft } from '../src/wallet/payment-time.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const owned = (w, p) => ({ accountId: w.accountId, operationId: p.operationId });
const report = (w, p, walletErrorCode, txHash) => w.service.reportWalletResult({ operationId: p.operationId, token: p.token, walletError: 'TEST', walletErrorCode, txHash });
const cancel = (w, p) => w.service.cancel(owned(w, p));

test('the saved records decide the purchase state after a wallet error for every reported code', async t => {
  for (const code of ['pay_time_over', 'relay_access_denied', 'page_outdated', 'sdk_error', undefined]) {
    for (const sent of [false, true]) {
      const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-payment');
      if (sent) await w.sendRecorded(p, { hash: w.signedTransfer(p).hash });
      const { operation } = await report(w, p, code);
      assert.equal(operation.status, sent ? 'payment_uncertain' : 'payment_handoff', code);
      assert.equal((await cancel(w, p)).cancelled, !sent, code);
      assert.equal(w.sends(), 0);
    }
  }
});

test('each journal keeps one signing time per payer and reads it at lease time', () => {
  const journal = {}, left = (payer, digest) => paymentTimeLeft(journal, payer, digest, 30_000);
  let ms = 10_000;
  setPaymentTime(journal, 'a', 'first', () => ms);
  setPaymentTime(journal, 'b', 'second', () => 90_000);
  ms--;
  assert.equal(left('a', 'first'), 9999);
  assert.equal(paymentTimeLeft({}, 'a', 'first', 30_000), 0);
  assert.equal(left('b', 'second'), 30_000);
  setPaymentTime(journal, 'a', 'third', () => 1);
  assert.equal(left('a', 'first'), 0);
  assert.equal(left('a', 'third'), 1);
});

const { nativeWorld } = await import('./helpers/native-effect-world.mjs');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const transfer = { nonce: 1, to: '0x' + '7'.repeat(64), amountOs: '100', payloadDigest: 'a'.repeat(64) };
const over = { code: 'pay_time_over' };

async function source(t, agreement = true) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement });
  const journal = { ...w.journal() };
  w.open({}, { journal });
  const binding = await w.bind();
  const lease = named => w.transport().binding({ phase: 'signature', binding, address: w.address, transfer: named });
  const start = (left, digest = transfer.payloadDigest) => setPaymentTime(journal, w.address, digest, left);
  return { ...w, lease, start, journal };
}

// Only a saved two-sided order gives its payment a clock. An ordinary payment has none, as in phase 0.
async function twoSidedSource(t) {
  const w = await source(t), { content } = w.signedTransfer(1);
  const { db, save } = await paymentStore(t);
  save('own', content, 'payment_handoff', true);
  bindPaymentStore(w.journal, db);
  const start = (left, saved = content) => {
    db.prepare('UPDATE write_coordinates SET payload = ?').run(JSON.stringify({ content: saved }));
    registerPaymentClock(db, left);
  };
  const transfer = { nonce: content.nonce, to: content.to, amountOs: String(content.amount), payloadDigest: await nativePayloadDigest(content) };
  return { ...w, start, transfer, other: { ...content, timestamp: content.timestamp + 1 } };
}

test('a lease for a payment answers the time its purchase has left, at most the length of the lease', async t => {
  const w = await twoSidedSource(t), { transfer } = w;
  for (const [ms, expected] of [[10_000, 10_000], [900_000, 30_000]]) {
    w.start(() => ms);
    const lease = await w.lease(transfer);
    assert.equal(lease.signWithinMs, expected);
    await w.release(lease.leaseId);
  }
});

test('a payment whose time is over, not set, set for another payment or unreadable gets no lease', async t => {
  const w = await twoSidedSource(t), { transfer } = w;
  async function refused() {
    await assert.rejects(w.lease(transfer), over);
    assert.equal(w.fence.released, w.fence.acquired);
    assert.equal((await w.journalEntries()).some(([key]) => key.startsWith('devnet/transfer-claims/')), false);
  }
  await refused();
  w.start(() => 1, w.other);
  await refused();
  for (const value of [0, -1, 1.5, '1', NaN, Infinity, null, undefined, Promise.resolve(1), Number.MAX_SAFE_INTEGER + 1]) {
    w.start(() => value);
    await refused();
  }
  w.start(() => { throw new Error('TEST'); });
  await refused();
  w.start(() => 1);
  const lease = await w.lease(transfer);
  assert.equal(lease.signWithinMs, 1);
  await w.release(lease.leaseId);
});

test('the source reads the time after its last wait for the lane', async t => {
  const w = await twoSidedSource(t), { transfer } = w, lock = w.journal.withWalletLock;
  let left = 1;
  w.start(() => left);
  w.journal.withWalletLock = (key, work) => lock(key, async () => {
    if (key.startsWith('devnet/native-wallet/')) left = 0;
    return work();
  });
  await assert.rejects(w.lease(transfer), over);
  assert.equal(w.fence.released, w.fence.acquired);
});

test('a transfer declaration that can not be read gets no lease', async t => {
  const w = await twoSidedSource(t), before = w.fence.acquired;
  for (const change of [{ nonce: 0 }, { nonce: 1.5 }, { to: 'other' }, { amountOs: 1 }, { amountOs: '0' },
    { payloadDigest: '' }, { payloadDigest: [transfer.payloadDigest] }, { extra: 1 }]) {
    await assert.rejects(w.lease({ ...transfer, ...change }), { code: 'transfer_unreadable' });
  }
  for (const bad of ['text', true, [], null]) await assert.rejects(w.lease(bad), { code: 'transfer_unreadable' });
  assert.equal(w.fence.acquired, before);
});

test('a lease that names no payment carries no time', async t => {
  for (const agreement of [true, false]) {
    const w = await source(t, agreement);
    for (const named of [undefined, { ...transfer, to: w.address }]) {
      const lease = await w.lease(named);
      assert.equal(Object.hasOwn(lease, 'signWithinMs'), false);
      await w.release(lease.leaseId);
    }
  }
});

const purchase = t => retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
const repeated = { code: 'native_payment_already_issued' };
const auth = ({ operationId, token, key }) => ({ operationId, token, key });
const issue = (w, p, left) => w.protocol.readNativePaymentLane(w.operation(p), p.key, left);
const requestLease = async (t, w, { address, transfer }) => {
  const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
  t.after(() => relay.transport.close());
  const { binding } = await relay.transport.binding({ phase: 'bind', address });
  const lease = await relay.transport.binding({ phase: 'signature', address, binding, transfer });
  return { relay, lease };
};

const late = 'pay_time_over';
async function sentPayment(t) {
  const w = await purchase(t), p = await w.issue('TEST-sent'), tx = w.signedTransfer(p);
  await w.sendRecorded(p, { hash: tx.hash });
  return { w, p, tx };
}
async function blocked(w, p) {
  await assert.rejects(w.service.prepareHandoff(auth(p)), { code: 'invalid_state' });
  await assert.rejects(w.handOff('TEST-other', { createNonce: p.createNonce }), { code: 'unresolved_payment' });
  assert.equal(w.sends(), 0);
}
async function settle(w, p, tx) {
  w.node.set(p, { hash: tx.hash, content: tx.content });
  w.chainNonce = p.expectedNonce;
  const { operation, verification } = await w.recheck(p);
  assert.deepEqual([operation.status, verification.txHash, w.sends()], ['settled_verified', tx.hash, 0]);
}

test('a false pay_time_over after a payment that was sent frees nothing, and the payment is still found', async t => {
  const { w, p, tx } = await sentPayment(t);
  assert.equal((await report(w, p, late)).operation.status, 'payment_uncertain');
  await blocked(w, p);
  await settle(w, p, tx);
});

test("an unchanged buyer nonce leaves a handed-out Agreement payment open for readback", async t => {
  const w = await purchase(t), p = await w.issue('TEST-check');
  const { verification } = await w.service.verifyDeal(owned(w, p));
  assert.deepEqual(verification, { outcome: 'not_broadcast', detail: 'the buyer nonce is unchanged since the handoff, so no payment has taken it yet; a payment that was sent may still be on its way: do not pay again' });
  assert.equal(w.operation(p).status, 'payment_handoff');
  await assert.rejects(w.service.nativePaymentLane(auth(p)), repeated);
  assert.equal(w.sends(), 0);
});

test('a false pay_time_over never lets a payment that was sent be cancelled', async t => {
  for (const claim of [true, false]) {
    const w = await purchase(t), p = await w.issue('TEST-cancel');
    if (claim) await w.claimRow(p);
    else await w.sendRecorded(p, { hash: w.signedTransfer(p).hash });
    await report(w, p, late);
    assert.equal((await cancel(w, p)).cancelled, false);
    await blocked(w, p);
  }
});

test('a signature that arrives after the cancel was asked frees nothing', async t => {
  for (const first of [true, false]) {
    const w = await purchase(t), p = await w.handOff('TEST-sign');
    await issue(w, p, () => 10_000);
    const { from: address, expectedNonce: nonce, target: to, amountOs, payload } = w.coordinates.get(p.operationId);
    const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
    const named = { address, transfer: { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) } };
    if (first) {
      assert.equal((await cancel(w, p)).cancelled, true);
      await assert.rejects(requestLease(t, w, named), { code: 'payment_cancelled' });
      assert.equal(w.sends(), 0);
      continue;
    }
    const { relay, lease } = await requestLease(t, w, named);
    assert.equal((await cancel(w, p)).cancelled, false);
    assert.equal(w.operation(p).status, 'payment_uncertain');
    const request = await signPayment(w, p);
    const confirmation = await confirmPayment(relay, request);
    await relay.transport.binding({ phase: 'broadcast', address, leaseId: lease.leaseId, hash: request.hash });
    await relay.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, request.headers.shift());
    await releasePayment(relay, request, lease.leaseId);
    assert.deepEqual(relay.broadcasts, [request.hash]);
    await settle(w, { ...p, expectedNonce: nonce }, request.tx);
    assert.equal(relay.broadcasts.length, 1);
  }
});

test('a payment found on the chain after the cancel was asked settles this purchase', async t => {
  const w = await purchase(t), p = await w.issue('TEST-lost'), tx = w.signedTransfer(p);
  await w.sendRecorded(p, { stage: 'broadcast-started', hash: tx.hash });
  for (let i = 0; i < 2; i++) {
    const result = await cancel(w, p);
    assert.equal(result.cancelled, false);
    assert.equal(result.operation.status, 'payment_uncertain');
    assert.doesNotMatch(result.message, /unpaid/);
  }
  await blocked(w, p);
  await settle(w, p, tx);
  // A settled order releases the lane but requires review before another purchase of this Listing.
  assert.ok((await w.handOff('TEST-free', { createNonce: p.expectedNonce }, p)).operationId);
});

test('a pay_time_over with a transaction hash is checked like every reported hash', async t => {
  const { w, p, tx } = await sentPayment(t);
  w.node.set(p, { hash: tx.hash, content: tx.content });
  const { operation, verification } = await report(w, p, late, tx.hash);
  assert.deepEqual([operation.status, verification.txHash, w.sends()], ['settled_verified', tx.hash, 0]);
});

test('a standalone payment clock refuses an unnamed server lease without consuming the named payment', async t => {
  const w = await source(t);
  w.start(() => 10_000);
  const before = w.fence.acquired;
  for (let i = 0; i < 2; i++) await assert.rejects(w.lease(undefined), over);
  assert.equal(w.fence.acquired, before);
  const grant = await w.lease(transfer);
  assert.equal(grant.signWithinMs, 10_000);
  await w.release(grant.leaseId);
});

// The released profile has no two-sided approval window or signing clock.
const { approvedPayment } = await import('./helpers/restart-world.mjs');

for (const margin of [undefined, 180_000]) test('public payment can be handed out once after 15 minutes with margin ' + margin, async t => {
  const { w, request, clock } = approvedPayment(t, { paymentInclusionMarginMs: margin });
  clock.elapsed = 960_000;
  assert.equal(w.status(request).operation.status, 'approved');
  const first = await w.service.prepareHandoff(request);
  assert.ok(first.payload);
  assert.equal(Object.hasOwn(first, 'payLeftMs'), false);
  assert.equal((await w.service.prepareHandoff(request)).payload, null);
  assert.equal(w.ops.history(request.operationId).filter(e => e.type === 'payment_handoff').length, 1);
});

test('an account-only recheck of an ordinary order is refused without its own link', async t => {
  const { w, request } = approvedPayment(t);
  await assert.rejects(w.service.protocolRecheck({ accountId: request.accountId, operationId: request.operationId }), { code: 'not_found' });
  assert.equal(w.counted.sends, 0);
});
