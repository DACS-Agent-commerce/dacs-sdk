import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { timedHost } = await import('./helpers/pay-order.mjs');
const { bindHostStop, hostStopSourceOf } = await import('../src/host-stop.mjs');
const { unpaidProofOf, registerPlanFlightReader } = await import('../src/dacs/protocol-purchases.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const windowMs = 900_000;

async function timedLane(t, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  const host = timedHost({ db: w.db, accountId: w.accountId, identity: IDENTITY,
    transaction: createSqlitePurchaseStore().transaction, provenUnpaid: unpaidProofOf(w.protocol) });
  const protocol = bindHostStop({ ...w.protocol, ...host.methods }, hostStopSourceOf(w.protocol));
  registerPlanFlightReader(protocol, w.protocol);
  w.service = w.serviceWith(protocol, { purchaseChecks: host.checks });
  const seed = w.seedCommitted;
  w.seedCommitted = (key, input) => seed(key, { ...input, seedOrder: host.seed });
  return w;
}

async function handedOut(t, options) {
  const w = await timedLane(t, { fileBacked: true });
  const p = await w.handOff('TEST-pay', options);
  const read = () => w.service.nativePaymentLane(p);
  const row = () => w.ops.get(w.accountId, p.operationId);
  const held = (status = 'payment_handoff') => {
    assert.equal(row().status, status);
    assert.equal(row().state.protocol.nativePaymentLaneIssued, undefined);
    assert.ok(w.coordinates.get(p.operationId));
    assert.equal(w.counters.broadcasts, 0);
  };
  return { w, p, read, row, held };
}

test('the wallet gets no go-ahead after the 15 minutes, and the purchase stays open for a check', async t => {
  t.mock.method(performance, 'now', () => 0);
  const last = await handedOut(t);
  last.w.clock = NOW + windowMs - 1;
  assert.equal((await last.read()).record.hash, last.p.txHash);
  assert.equal(last.row().state.protocol.nativePaymentLaneIssued, true);
  await last.w.restart();
  await assert.rejects(last.read(), { code: 'native_payment_already_issued' });
  const end = await handedOut(t);
  end.w.clock = NOW + windowMs;
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
  await end.w.restart();
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
});

test('the time is read after the last wait before the one-time go-ahead', async t => {
  t.mock.method(performance, 'now', () => 0);
  const { w, read, held } = await handedOut(t);
  const hold = w.holdJournalGet();
  const result = read();
  await hold.reached;
  w.clock = NOW + windowMs;
  hold.release();
  await assert.rejects(result, { code: 'pay_time_over' });
  held();
});

test('a purchase cancelled while the go-ahead is being prepared gets none', async t => {
  const { w, p, read, held } = await handedOut(t);
  const identity = w.chain.networkIdentity;
  w.chain.networkIdentity = () => {
    w.ops.transition(p.operationId, 'payment_handoff', 'cancelled');
    return identity();
  };
  await assert.rejects(read(), { code: 'native_payment_lane_held' });
  held('cancelled');
});

test('the commitment and seller receipt use the time observed by the purchase service', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await timedLane(t);
  const p = await w.seedCommitted('TEST-clock', { status: 'approved', deadline: NOW + windowMs });
  const row = w.ops.get(w.accountId, p.operationId);
  w.clock = NOW + 600_000;
  assert.equal(w.service.status(w.accountId, p.operationId).operation.status, 'approved');
  w.clock = NOW;
  const short = { code: 'payment_time_too_short' };
  assert.throws(() => w.protocol.assertSellerReceiptReservation(row, 1n), short);
  await assert.rejects(w.protocol.recheckCommitment(row), short);
  const result = await w.service.prepareHandoff(p);
  assert.deepEqual([result.refused, result.payload, w.coordinates.get(p.operationId), w.sends()], [short.code, null, null, 0]);
});

test('the Agreement deadline limits both payment admission and the one-time guard', async t => {
  t.mock.method(performance, 'now', () => 0);
  const first = await timedLane(t, { fileBacked: true });
  const p = await first.seedCommitted('TEST-short', { deadline: NOW + 419_999 });
  await assert.rejects(first.service.issueApprovalChallenge({ ...p, address: first.wallet.address }), { code: 'payment_time_too_short' });
  const { w, read, held } = await handedOut(t, { deadline: NOW + 420_000 });
  w.clock += 240_000;
  await assert.rejects(read(), { code: 'pay_time_over' });
  held();
});

test('a process stopped after saving the guard leaves only a readback after restart', async t => {
  t.mock.method(performance, 'now', () => 0);
  const { w, p, read, row } = await handedOut(t);
  const worker = fileURLToPath(new URL('./helpers/payment-time-guard-worker.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [worker, w.directory, w.wallet.address, p.operationId, p.key], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  await w.restart();
  assert.equal(row().state.protocol.nativePaymentLaneIssued, true);
  await assert.rejects(read(), { code: 'native_payment_already_issued' });
  assert.equal(w.ops.history(p.operationId).filter(e => e.type === 'protocol_native_wallet_guard_issued').length, 1);
  assert.equal(w.counters.broadcasts, 0);
});

test('a clock setback cannot reopen a two-sided receipt or commitment before handoff', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.seedCommitted('TEST-two-sided-clock', { status: 'approved', deadline: NOW + windowMs });
  const row = w.ops.get(w.accountId, p.operationId);
  row.terms.protocol.partyCheck = 'two-sided';
  w.protocol.assertSellerReceiptReservation(row, 1n);
  w.clock = NOW + 600_000;
  assert.equal(w.service.status(w.accountId, p.operationId).operation.status, 'approved');
  // The stored fixture is ordinary. Observe the later time on the two-sided row itself.
  const short = { code: 'payment_time_too_short' };
  assert.throws(() => w.protocol.assertSellerReceiptReservation(row, 1n), short);
  w.clock = NOW;
  assert.throws(() => w.protocol.assertSellerReceiptReservation(row, 1n), short);
  await assert.rejects(w.protocol.recheckCommitment(row), short);
  assert.deepEqual([w.coordinates.get(p.operationId), w.sends()], [null, 0]);
});
