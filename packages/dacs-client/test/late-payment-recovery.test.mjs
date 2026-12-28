import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const { askToEnd, effectsOf, paidReportLost, savedReport } = await import('./helpers/paid-access-world.mjs');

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
