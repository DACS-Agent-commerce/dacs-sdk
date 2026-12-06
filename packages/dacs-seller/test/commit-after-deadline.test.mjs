import test from 'node:test';
import assert from 'node:assert/strict';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { NOW } from './helpers/protocol-fixture.mjs';
import { agreementCreateProjection as projection } from './helpers/agreement-create-projection.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { SellerAgentError, transportOutcome } from '../src/dacs/seller-agent.mjs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const untilDeadline = (agreement) => agreement.terms.deadline - NOW;
const signatureRequest = (agreement) => ({ jobId: JOB, agreement, signedProjection: projection(agreement) });

test('a first commitment at the Agreement deadline is refused and leaves no commitment work', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement));
  await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'agreement_deadline_passed' && error.status === 409);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
});

test('a first commitment one millisecond before the Agreement deadline is accepted', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement) - 1);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
});

test('a commitment made before the deadline is read back after it', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  f.advance(untilDeadline(agreement) + 1);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
});

test('signature readiness that finishes after the Agreement deadline does not stamp or retain a commitment (#1954)', async (t) => {
  const f = await commitmentFixture(t, { early: true });
  let agreement;
  f.config.signatureCommitmentReady = async () => { f.advance(untilDeadline(agreement) + 2); };
  const prepared = await f.prepare();
  agreement = prepared.agreement;
  const { agent } = prepared;
  const writes = f.local.writes.length, signed = f.signed.length;
  const refused = await agent.commitOnSignature(signatureRequest(agreement)).catch((failure) => failure);
  assert.equal(refused.code, 'agreement_deadline_passed');
  assert.equal(refused.status, 409);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, writes);
  assert.equal(f.signed.length, signed);
  const error = new SellerAgentError(refused.code, refused.message, refused.status);
  const outcome = transportOutcome(DACS_SELLER_HTTP_PATHS.commitmentSignature, { error }, { retained: false });
  assert.deepEqual({ status: outcome.status, disposition: outcome.disposition, error: outcome.value.error }, { status: 409, disposition: 'no-effect', error: 'agreement_deadline_passed' });
});

test('signature readiness that finishes one millisecond before the Agreement deadline still stamps the commitment', async (t) => {
  const f = await commitmentFixture(t, { early: true });
  let agreement;
  f.config.signatureCommitmentReady = async () => { f.advance(untilDeadline(agreement) - 1); };
  const prepared = await f.prepare();
  agreement = prepared.agreement;
  const { agent } = prepared;
  assert.equal((await agent.commitOnSignature(signatureRequest(agreement))).status, 'commitment-held');
  assert.ok(agent.durableSessionOf(JOB).commitCreatedAt < agreement.terms.deadline);
});

test('a signature commitment already retained before the deadline is not refused when the clock later passes it', async (t) => {
  const f = await commitmentFixture(t, { early: true }), { agent, agreement } = await f.prepare(), request = signatureRequest(agreement);
  const absent = f.native.readRetained, publish = f.native.publish;
  f.native.readRetained = async (input) => { const out = await absent(input); return out.status === 'absent' ? provenUnsignedAbsence('TEST no seller-signed intent') : out; };
  f.native.publish = async () => { throw new Error('TEST wallet refused'); };
  await assert.rejects(agent.commitOnSignature(request), (error) => error.code === 'commitment_failed');
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  agent.close();
  f.native.publish = publish;
  f.advance(untilDeadline(agreement) + 2);
  const fresh = await f.open();
  assert.equal((await fresh.commitOnSignature(request)).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
});

test('a first commitment refused after the deadline is answered as a definite 409 refusal on both commitment routes, not as an uncertain outcome', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement));
  const refused = await agent.commit({ jobId: JOB }).catch((failure) => failure);
  assert.equal(refused.code, 'agreement_deadline_passed');
  // The fixture's agent comes from its own copy of the module, so the transport sees the same refusal as this module's error class.
  const error = new SellerAgentError(refused.code, refused.message, refused.status);
  for (const path of [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]) {
    const outcome = transportOutcome(path, { error }, { retained: false });
    assert.deepEqual({ status: outcome.status, disposition: outcome.disposition, error: outcome.value.error }, { status: 409, disposition: 'no-effect', error: 'agreement_deadline_passed' }, path);
  }
});
