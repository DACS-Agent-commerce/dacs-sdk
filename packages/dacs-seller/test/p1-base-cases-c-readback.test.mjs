import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { JOB } = await import('./helpers/protocol-fixture.mjs');

// P2.4 — The two-sided profile must authorize even an explicit read of a retained commitment.
test('a refused read-back stops readCommitment before reading the retained artifact', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  const admission = f.config.sessionAdmission;
  const gate = admission.profileGate;
  const acts = [];
  admission.profileGate = {
    ...gate,
    allow(scope, act) {
      if (act !== 'read-back') return gate.allow(scope, act);
      acts.push(act);
      return { ok: false, error: { code: 'PROFILE-JOB-HELD' } };
    },
  };
  const { agent } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const read = t.mock.method(f.native, 'readRetained');
  await assert.rejects(agent.readCommitment({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.deepEqual(acts, ['read-back']);
  assert.equal(read.mock.callCount(), 0);
});
