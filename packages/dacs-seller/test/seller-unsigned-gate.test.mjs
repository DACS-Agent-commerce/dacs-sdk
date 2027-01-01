import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// The restart must recognize the two-sided profile. The ordinary order keeps its own TP-1 tuple.
await import('../../../test/wire/privateProfile.mjs');
const { deadRefusedCreate, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { JOB, buyer } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE, ORDINARY_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

async function marked(t, vetMode) {
  const recoveryProfile = vetMode === 'counterparty' ? FIXTURE_PROFILE : ORDINARY_PROFILE;
  const f = await commitmentFixture(t, { early: true, vetMode, recoveryProfile });
  if (vetMode === 'counterparty') f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const ordinaryRead = f.native.readRetained;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'reader stopped before signing' });
  const { agent, agreement } = await f.prepare();
  const request = { jobId: JOB, agreement, signedProjection: agreementCreateProjection(agreement) };
  await assert.rejects(agent.commitOnSignature(request), { code: 'commitment_failed' });
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentAttempt, true);
  const pending = () => {
    const db = new Database(join(f.dir, 'seller-state.sqlite'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM seller_effects WHERE id = ?').get('signature-buyer:' + buyer.claim);
      return JSON.parse(row.value).payload.body.pending;
    } finally { db.close(); }
  };
  assert.equal(pending(), true);
  assert.equal(f.local.writes.length, 0);
  return { f, agent, request, pending, ordinaryRead };
}

test('only a definite unpaid refusal with fresh unsigned proof releases the marks and early place', async t => {
  const { f, agent, request, pending } = await marked(t, 'counterparty');
  const ports = f.config.sessionAdmission;
  let decision = 'held', lastRead, decided;
  ports.decidePair = () => { decided = true; return { job: decision, mutual: null }; };
  f.native.readRetained = async (query, options) => {
    assert.equal(options.resend, false);
    assert.equal(query.proofOfNoIntent, true);
    return decided && lastRead ? lastRead() : provenUnsignedAbsence('no intent');
  };
  await assert.rejects(agent.commitOnSignature(request), { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.deepEqual([agent.retainsCommitmentWork(JOB), pending()], [true, true]);
  decision = 'ends-if-unpaid';
  for (lastRead of [() => ({ status: 'absent' }), () => deadRefusedCreate('signed but never ran'), () => { throw Error('unreadable'); }]) {
    decided = false;
    await assert.rejects(agent.commitOnSignature(request), { code: 'PROFILE-JOB-HELD', status: 503 });
    assert.equal(decided, true);
    assert.deepEqual([agent.retainsCommitmentWork(JOB), pending()], [true, true]);
  }
  lastRead = null;
  await assert.rejects(agent.commitOnSignature(request), { code: 'VET_RECORD_REFUSED', status: 409 });
  assert.deepEqual([agent.retainsCommitmentWork(JOB), pending(), f.local.writes.length], [false, false, 0]);
  agent.close();
  const restored = await f.open();
  assert.equal(restored.retainsCommitmentWork(JOB), false);
  assert.equal(pending(), false);
});

test('ordinary early retry keeps its existing reader, publication and held answer', async t => {
  const { f, agent, request, ordinaryRead } = await marked(t, 'tp1-g3-orchestrator');
  f.config.sessionAdmission.readSavedRequest = assert.fail;
  f.native.readRetained = ordinaryRead;
  assert.equal((await agent.commitOnSignature(request)).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
});
