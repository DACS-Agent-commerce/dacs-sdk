import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';

const { sweepReportProblem } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), ['sweepReportProblem']);
const session = { jobId: 'order', nativeEvidenceWork: { reportDraft: 'first', txHash: 'a'.repeat(64) } };

test('a different session under the job lock has its own diagnostic before the report check', async () => {
  for (const current of [null, {}, { ...session, jobId: 'another' }]) {
    const reason = await sweepReportProblem(session, current, () => assert.fail('checked another session'));
    assert.equal(reason, 'the seller session changed during the delivery check');
  }
});

test('a draft change alone still runs the report check on the current session', async () => {
  const current = { ...session, nativeEvidenceWork: { ...session.nativeEvidenceWork, reportDraft: 'second' } };
  assert.equal(await sweepReportProblem(session, current, row => row === current), null);
  assert.equal(await sweepReportProblem(session, current, async () => false), 'the report is not ready for delivery');
});
