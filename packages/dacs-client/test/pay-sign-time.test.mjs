import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, StatementSync } from 'node:sqlite';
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
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE operations (id, account_id, status, terms);
    CREATE TABLE write_coordinates (operation_id, from_address, expected_nonce, payload)`);
  db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?)').run('own', 'local', 'payment_handoff', '{"protocol":{"partyCheck":"two-sided"}}');
  db.prepare('INSERT INTO write_coordinates VALUES (?, ?, ?, ?)').run('own', w.address, content.nonce, JSON.stringify({ content }));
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
  const w = await source(t), before = w.fence.acquired;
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

const repeated = { code: 'native_payment_already_issued' };
const purchase = t => retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
const auth = ({ operationId, token, key }) => ({ operationId, token, key });
const issue = (w, p, left) => w.protocol.readNativePaymentLane(w.operation(p), p.key, left);
const msLeft = (w, request) => paymentTimeLeft(w.native.source.journal, request.address, request.transfer.payloadDigest, 30_000);
const requestLease = async (t, w, { address, transfer }) => {
  const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
  t.after(() => relay.transport.close());
  const { binding } = await relay.transport.binding({ phase: 'bind', address });
  const lease = await relay.transport.binding({ phase: 'signature', address, binding, transfer });
  return { relay, lease };
};

test('the public purchase service gives the wallet only the signing time left at its source', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const limit of ['approval', 'agreement', 'expired', 'unknown', 'error']) {
    const w = await purchase(t), start = w.clock;
    const deadline = start + 600_000;
    const p = await w.handOff('TEST-service-time', limit === 'agreement' ? { deadline } : {});
    const { from: address, target, amountOs, expectedNonce, payload } = w.coordinates.get(p.operationId);
    const transfer = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    const wallet = t.mock.fn(() => signPayment(w, p));
    const end = limit === 'agreement' ? deadline - 180_000 : start + 900_000;
    w.clock = end - 20_000;
    const { record } = await w.service.nativePaymentLane(auth(p));
    assert.equal(record.hash, p.txHash);
    w.clock = end - 10_000;
    if (limit === 'expired') w.clock = end;
    if (limit === 'unknown') w.clock = NaN;
    if (limit === 'error') Object.defineProperty(w, 'clock', { get() { throw new Error('TEST clock unavailable'); } });
    const sign = async () => {
      const { relay, lease } = await requestLease(t, w, { address, transfer });
      try {
        assert.equal(lease.signWithinMs, 10_000);
        return await wallet();
      } finally { await releasePayment(relay, { address }, lease.leaseId); }
    };
    if (limit === 'approval' || limit === 'agreement') {
      assert.deepEqual((await sign()).transfer, transfer);
      assert.equal(wallet.mock.callCount(), 1);
    } else {
      await assert.rejects(sign(), over);
      assert.equal(wallet.mock.callCount(), 0);
    }
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  }
});

test('the public purchase service refuses an elapsed payment before asking the wallet', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await purchase(t), p = await w.handOff('TEST-service-end');
  w.clock += 900_000;
  const wallet = t.mock.fn();
  await assert.rejects(w.service.nativePaymentLane(auth(p)).then(wallet), over);
  assert.equal(wallet.mock.callCount(), 0);
  assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal(w.sends(), 0);
});

test('the go-ahead sets the time of exactly this payment, and one refused for its time issues nothing', async t => {
  const w = await purchase(t), p = await w.handOff('TEST-time'), request = await signPayment(w, p);
  const end = w.clock + 10_000, margin = 180_000;
  const requireInclusionMargin = () => assert.ok(margin > 0 && margin < 420_000);
  const payLeft = () => end - w.clock, signLeft = () => Math.max(0, Math.min(payLeft(), end + margin - w.clock - margin));
  const ask = () => {
    requireInclusionMargin();
    return issue(w, p, signLeft);
  };
  // Stand in for the service clock and the lane's synchronous time check at the issue transaction.
  const run = StatementSync.prototype.run;
  t.mock.method(StatementSync.prototype, 'run', function (...args) {
    if (args.includes('protocol_native_wallet_guard_issued')) {
      assert.equal(msLeft(w, request), 0);
      if (!signLeft()) throw Object.assign(new Error('TEST'), over);
    }
    return Reflect.apply(run, this, args);
  });
  const hold = w.holdJournalGet(), pending = ask();
  await hold.reached;
  w.clock = end;
  hold.release();
  await assert.rejects(pending, over);
  assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
  w.clock -= 10_000;
  assert.equal(msLeft(w, request), 0);
  assert.equal((await ask()).hash, p.txHash);
  assert.equal(msLeft(w, request), 10_000);
  await assert.rejects(requestLease(t, w, { ...request, transfer: { ...request.transfer, payloadDigest: 'a'.repeat(64) } }), over);
  const { relay, lease } = await requestLease(t, w, request);
  assert.equal(lease.signWithinMs, 10_000);
  await releasePayment(relay, request, lease.leaseId);
});

test('a repeated go-ahead is refused and gives no new time', async t => {
  const w = await purchase(t), p = await w.handOff('TEST-repeat'), request = await signPayment(w, p);
  const end = w.clock + 310_000, ask = () => issue(w, p, () => end - w.clock);
  const both = await Promise.allSettled([ask(), ask()]);
  assert.equal(both.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(both.find(row => row.status === 'rejected').reason.code, repeated.code);
  await assert.rejects(issue(w, p, () => 1), repeated);
  w.clock += 300_000;
  await assert.rejects(issue(w, p, () => 1), repeated);
  assert.equal(msLeft(w, request), 10_000);
  await w.restart();
  await assert.rejects(ask(), repeated);
  await assert.rejects(requestLease(t, w, request), over);
  assert.equal(w.sends(), 0);
});

test('a process stopped after saving the guard leaves one issue and no signing time on restart', async t => {
  const w = await purchase(t), p = await w.handOff('TEST-restart'), request = await signPayment(w, p);
  const path = fileURLToPath(new URL('./fixtures/payment-time-child.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [path, JSON.stringify({ directory: w.directory, address: w.wallet.address, operationId: p.operationId, key: p.key })], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await w.restart();
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal(w.history(p).filter(row => row.type === 'protocol_native_wallet_guard_issued').length, 1);
  await assert.rejects(w.service.nativePaymentLane(auth(p)), repeated);
  await assert.rejects(requestLease(t, w, request), over);
  assert.equal(w.sends(), 0);
});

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
  assert.deepEqual(verification, { outcome: 'no_transaction_reported', detail: 'buyer nonce unchanged since handoff. A payment still on its way would look the same' });
  assert.equal(w.operation(p).status, 'payment_handoff');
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
  assert.ok((await w.handOff('TEST-free', { createNonce: p.expectedNonce })).operationId);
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
