import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
const { ask, askToEnd, assertLateDelivery, effectsOf, ONE_OF_EACH, paidReportLost, protocolOf, savedReport } = await import('./helpers/paid-access-world.mjs');

test('only the buyer can resume a withheld late Deliverable', async t => {
  const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9, world: { sendControl: true } });
  const report = savedReport(b);
  minute(90);
  b.approval.script.push('refuse');
  await askToEnd(b, report);
  const agent = b.host.agent(), kept = await b.withheldScope(p.jobId);
  assert.ok(kept?.hash);
  const before = [b.approval.prepared.length, effectsOf(b, p)];
  const [late] = agent.latePaymentReports();
  assert.equal(late.jobId, p.jobId);
  await agent.newPaymentPass()();
  const answer = await agent.submitLatePayment({ ...late, recoverOnly: true, claimable: () => true });
  assert.equal(answer.status, 'held');
  assert.deepEqual([b.approval.prepared.length, effectsOf(b, p)], before);
  assert.deepEqual(await b.withheldScope(p.jobId), kept);
  await askToEnd(b, report);
  assert.equal(b.approval.prepared.length, before[0] + 1);
  assert.equal(await b.withheldScope(p.jobId), null);
});

test('a late evidence refusal stays for review on later background passes', async t => {
  let asks = 0;
  const walletApprovals = {
    approveAhead: async () => { asks++; throw Object.assign(new Error('TEST refusal'), { code: 'user_rejected' }); },
    approveSendAhead: async () => assert.fail('no send'),
  };
  const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: { nativeOptions: { walletApprovals } } } });
  minute(90);
  await askToEnd(b, savedReport(b));
  const agent = b.host.agent();
  assert.equal(asks, 1);
  assert.equal(agent.latePaymentReports()[0].jobId, p.jobId);
  const run = t.mock.method(agent, 'submitLatePayment');
  for (let pass = 0; pass < 2; pass++) await agent.newPaymentPass()();
  assert.deepEqual([run.mock.callCount(), asks, effectsOf(b, p).evidenceSigned], [0, 1, 0]);
});

// A first late payment is saved at minute 12. Its evidence approval is asked through `asks`, one function per question.
async function savedLatePayment(t, asks) {
  const seen = [], hold = { approval: { release: async () => {} } };
  const nativeOptions = { walletApprovals: {
    approveAhead: async () => { const next = asks[seen.push('ask') - 1]; assert.ok(next, 'no further approval question'); await next(); return hold; },
    approveSendAhead: async () => hold,
  } };
  const w = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: { nativeOptions } } });
  w.minute(12);
  const { b, p } = w, text = savedReport(b), stop = join(b.native.dataDirectory, 'KILL');
  assert.ok(b.now() < protocolOf(b, p).sessionDelegation.payload.expiresAt, 'the buyer may still ask');
  return { w, b, p, text, seen, stop };
}
const deferred = () => { let resolve, reject; const promise = new Promise((...ends) => { [resolve, reject] = ends; }); return { promise, resolve, reject }; };
const closing = (stop) => { writeFileSync(stop, ''); throw Object.assign(new Error('TEST stop after saving the payment'), { code: 'operator_closing' }); };
const NOTHING_SIGNED = { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 };

test('a buyer that asks again while the late pass runs gets one payment evidence', async t => {
  const reached = deferred(), release = deferred();
  const { w, b, p, text, seen, stop } = await savedLatePayment(t, [() => closing(stop), async () => { reached.resolve(); await release.promise; }]);
  await ask(b, text).catch(() => {});
  assert.deepEqual([seen.length, effectsOf(b, p)], [1, NOTHING_SIGNED]);
  w.minute(13);
  rmSync(stop);
  await b.host.restart();
  const pass = b.host.agent().initialPaymentPass;
  await Promise.race([reached.promise, pass.then(() => assert.fail('the pass ended without its approval question'))]);
  const again = ask(b, text);
  await Promise.race([again, setTimeout(2_000)]);
  assert.deepEqual([seen.length, effectsOf(b, p)], [2, NOTHING_SIGNED]);
  release.resolve();
  await Promise.all([pass, again.catch(() => {})]);
  assertLateDelivery(await askToEnd(b, text));
  assert.deepEqual([seen.length, effectsOf(b, p)], [2, ONE_OF_EACH]);
});

for (const answered of [false, true]) {
  test(`an approval question still open at the restart ends in one payment evidence${answered ? ', also when its answer comes while the seller stops' : ''}`, async t => {
    const reached = deferred(), old = deferred();
    const { w, b, p, text, seen } = await savedLatePayment(t, [async () => { reached.resolve(); await old.promise; }, async () => {}]);
    const first = ask(b, text).catch(() => {});
    await reached.promise;
    assert.deepEqual([seen.length, effectsOf(b, p)], [1, NOTHING_SIGNED]);
    w.minute(13);
    const restarting = b.host.restart();
    if (answered) old.resolve();
    else old.reject(Object.assign(new Error('TEST the seller stops with the question open'), { code: 'operator_closing' }));
    await Promise.all([restarting, first]);
    await b.host.agent().initialPaymentPass;
    if (!answered) assert.deepEqual([seen.length, effectsOf(b, p)], [2, ONE_OF_EACH], 'the restarted seller asks again and finishes without the buyer');
    assertLateDelivery(await askToEnd(b, text));
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
    await b.host.agent().newPaymentPass()();
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  });
}
