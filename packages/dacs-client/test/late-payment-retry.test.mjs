// The clock below spends the seller's read and the buyer's gap on the same monotonic deadline.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { OperationError } = await import('../src/client-errors.mjs');
const { reportLate } = await import('../src/dacs/late-payment.mjs');
const { stillUndecided } = await import('../src/dacs/delegated-commands.mjs');
const { COMMANDS, PAYMENTS, effectsOf, paidReportLost, protocolOf, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');
const { buyerTransfers } = await import('./helpers/paid-order-steps.mjs');
const { entriesOn } = await import('./helpers/paid-receipt-steps.mjs');

const unsigned = () => new OperationError('seller_command_answer_invalid', 'no signed answer', { unsignedStatus: 408 });
const signed = (status, answer) => ({ status, request: { listingPin: {} }, bodyBytes: Buffer.from(JSON.stringify({ request: {}, result: { answer } })) });
const delivered = { delivery: { status: 'delivered' } };

function lateCall(t, { budget = 60_000, lookup, lookupMs = 0, report, gap = () => {}, reload = () => {} } = {}) {
  const requestId = 'report', payload = { jobId: 'job', txHash: 'ab'.repeat(32) }, scope = { jobId: payload.jobId, buyer: 'buyer', seller: 'seller' };
  const text = JSON.stringify({ requestId, scope, body: { route: PAYMENTS, payload } });
  const entry = { ...scope, route: PAYMENTS, revision: 1, stage: 'pending', bodyB64: Buffer.from(text).toString('base64url') };
  let p = { sessionBegin: { scope }, sessionCommandCapability: { generation: 1 }, delegatedCommandHandoffs: {}, sellerRequests: {} };
  const sent = [], waits = [], reads = [];
  let time = 0, admissions = 0;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(globalThis, 'setTimeout', (resume, ms) => { waits.push(ms); time += ms; gap(); resume(); });
  const pipe = { holder: { get: () => ({ state: { protocol: p } }) }, failures: { send: send => send() },
    client: { command: async ({ body, timeoutMs, replayOnly, late }) => {
      assert.equal(JSON.stringify(body), text);
      if (replayOnly) {
        reads.push(time);
        time += lookupMs;
        if (lookup) return lookup(p);
        throw unsigned();
      }
      assert.equal(late, true);
      sent.push({ time, timeoutMs });
      time += 8_001;
      if (report) return report(sent.length);
      throw unsigned();
    } } };
  const call = () => reportLate(pipe, payload, budget, null, {
    now: () => time, minimum: 1_000, paymentOpen: answer => !answer.delivery,
    admit() { assert.equal(++admissions, 1); p.delegatedCommandHandoffs[requestId] = entry; return requestId; },
    reload() { p = structuredClone(p); reload(p); },
  });
  return { call, sent, waits, reads };
}

test('a slow read then a fast answer use the same command and the remaining budget', async t => {
  const w = lateCall(t, { report(n) { if (n === 1) throw unsigned(); return signed(200, delivered); } });
  assert.deepEqual(await w.call(), delivered);
  assert.deepEqual(w.sent, [{ time: 0, timeoutMs: 60_000 }, { time: 13_001, timeoutMs: 46_999 }]);
  assert.deepEqual(w.waits, [5_000]);
  assert.deepEqual(w.reads, [13_001]);
});

for (const [budget, reports] of [[27_001, 2], [240_000, 5]]) test(`repeated unsigned 408s stop at ${reports} reports with ${budget} ms`, async t => {
  const w = lateCall(t, { budget });
  await assert.rejects(w.call(), { code: 'seller_command_answer_invalid', details: { unsignedStatus: 408 }, retryLateReport: 'unsigned-408' });
  assert.equal(w.sent.length, reports);
  assert.deepEqual(w.waits, Array(reports - 1).fill(5_000));
});

test('a lookup spending the last millisecond of room keeps the earlier unsigned refusal', async t => {
  const w = lateCall(t, { budget: 14_001, lookupMs: 1 });
  await assert.rejects(w.call(), { details: { unsignedStatus: 408 }, retryLateReport: 'unsigned-408' });
  assert.deepEqual([w.sent.length, w.reads.length, w.waits], [1, 1, [5_000]]);
});

test('a signed 408 on the report ends the call without a retry hint', async t => {
  const w = lateCall(t, { report: () => signed(408, { error: 'seller_command_answer_invalid', message: 'refused' }) });
  await assert.rejects(w.call(), error => error.details?.status === 408 && !error.retryLateReport);
  assert.deepEqual([w.sent.length, w.waits.length], [1, 0]);
});

test('a stop during the gap prevents the next lookup and report', async t => {
  let stopped = false;
  const w = lateCall(t, { gap() { stopped = true; }, reload() { if (stopped) throw new OperationError('host_stopped', 'stop'); } });
  await assert.rejects(w.call(), { code: 'host_stopped' });
  assert.deepEqual([w.sent.length, w.reads.length, w.waits], [1, 0, [5_000]]);
});

for (const [name, reload] of [
  ['a suspension', p => { p.sellerSuspension = { id: 'stop' }; }],
  ['a changed command', p => { p.delegatedCommandHandoffs.report.bodyB64 = 'changed'; }],
  ['a new pause', p => { p.paymentProgress = { requestId: 'report', pause: 5_000, received: 13_001 }; }],
]) test(`${name} read after the gap prevents another send`, async t => {
  const w = lateCall(t, { reload });
  await assert.rejects(w.call(), { code: 'seller_command_answer_invalid' });
  assert.deepEqual([w.sent.length, w.reads.length, w.waits], [1, 0, [5_000]]);
});

test('a local wait never starts a gap', async t => {
  const w = lateCall(t, { report() { throw stillUndecided(); } });
  await assert.rejects(w.call(), error => error.localWait && !error.retryLateReport);
  assert.equal(w.waits.length, 0);
});

test('a completed lookup after the wait needs no second report', async t => {
  const w = lateCall(t, { lookup: () => signed(200, delivered) });
  assert.deepEqual(await w.call(), delivered);
  assert.deepEqual([w.sent.length, w.reads.length, w.waits], [1, 1, [5_000]]);
});

// Fire the real seller read deadline while its node is still answering the transfer query.
// Only the seller timer is advanced here. The buyer waits its full gap.
for (const restart of [false, true]) test(`one paid transfer delivers ${restart ? 'on restart after the unsigned hold' : 'in the same call after one slow read'}`, async t => {
  const { b, p, minute, txHash } = await paidReportLost(t, { approved: 8, paid: 9,
    world: { configure: options => ({ ...options, sellerRequestTimeoutMs: restart ? 10_000 : 60_000 }) } });
  const text = savedReport(b), signatures = b.signatures(), approvals = b.approvalSignatures();
  const reports = () => b.sent(COMMANDS).filter(({ headers, body }) => headers['x-dacs-replay-only'] !== '1' && JSON.parse(body).body.route === PAYMENTS).slice(1);
  assert.equal(JSON.parse(text).body.payload.txHash, txHash);
  minute(31);
  const { setTimeout } = globalThis;
  let expire, slow = true, expired = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 8_000) expire = callback;
    return setTimeout(callback, ms, ...args);
  });
  b.native.node.script.onRead = ({ hash }) => {
    if (hash !== txHash || !slow || !expire) return;
    expire();
    expire = null;
    expired++;
    slow = restart;
  };
  await p.call('protocolRecheck');
  if (restart) {
    const held = viewOf(b, p).lastAttempt;
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, protocolOf(b, p).delivery], ['settled_verified', 'payment-observed', null]);
    assert.deepEqual([held.outcome, held.retryLateReport, expired, reports().length], ['held', 'unsigned-408', 2, 2]);
    assert.match(held.reason, /^paid, delivery not confirmed yet; do not pay again/);
    assert.equal(effectsOf(b, p).evidenceSigned, 0);
    slow = false;
    b.restart();
    assert.equal(viewOf(b, p).lastAttempt.retryLateReport, 'unsigned-408');
    await p.call('protocolRecheck');
  }
  assert.equal(expired, restart ? 2 : 1);
  assert.equal(protocolOf(b, p).stage, 'delivered');
  assert.equal(viewOf(b, p).lastAttempt.retryLateReport, undefined);
  assert.ok(reports().length >= (restart ? 3 : 2));
  for (const { body } of reports()) assert.deepEqual(body, Buffer.from(text));
  assert.deepEqual([buyerTransfers(b), entriesOn(b, p).length, b.signatures(), b.approvalSignatures()], [1, 1, signatures, approvals]);
  assert.deepEqual([effectsOf(b, p).evidenceSigned, effectsOf(b, p).deliverable], [1, 1]);
});
