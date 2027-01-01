import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeFixedPriceAgreementContributions } from '@kynesyslabs/dacs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// A two-way order carries the Phase 1 revision, and this start keeps it. The shipped start keeps TP-1 orders only.
await loadRecoveryStart();
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { deadRefusedCreate, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { refusedEarlyCommitment } = await import('./helpers/refused-early-commitment.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');

test('a different purchase by the same buyer gets the early place after a proven unsigned refusal and restart', async t => {
  const f = await commitmentFixture(t, { early: true, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  const starts = [];
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart(id) { starts.push(id); return { height: 7 }; } });
  const read = f.native.readRetained;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'reader unavailable' });
  const { agent, agreement } = await f.prepare();
  const first = { jobId: JOB, agreement, signedProjection: agreementCreateProjection(agreement) };
  await assert.rejects(agent.commitOnSignature(first), { code: 'commitment_failed' });
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  const ports = f.config.sessionAdmission, decide = ports.decidePair;
  f.native.readRetained = async () => provenUnsignedAbsence('no CREATE intent');
  ports.decidePair = () => ({ job: 'ends-if-unpaid', mutual: null });
  await assert.rejects(agent.commitOnSignature(first), { code: 'VET_RECORD_REFUSED', status: 409 });
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
  agent.close();

  f.native.readRetained = read;
  ports.decidePair = decide;
  const next = await f.open(), jobId = JOB.slice(0, -1) + 'B';
  assert.equal(next.retainsCommitmentWork(JOB), false);
  const request = await f.proposal(next, jobId), response = await next.receiveProposal(request);
  assert.equal(response.disposition, 'complete');
  const second = await finalizeFixedPriceAgreementContributions(request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution], contributionVerifier);
  assert.equal((await next.commitOnSignature({ jobId, agreement: second, signedProjection: agreementCreateProjection(second) })).status, 'commitment-held');
  assert.deepEqual(starts, [JOB, jobId]);
  assert.equal(f.local.writes.length, 1);
});

const early = agreement => ({ jobId: agreement.jobId, agreement, signedProjection: agreementCreateProjection(agreement) });

async function secondOrder(f, agent) {
  const request = await f.proposal(agent, JOB.slice(0, -1) + 'B');
  const response = await agent.receiveProposal(request);
  assert.equal(response.disposition, 'complete');
  return early(await finalizeFixedPriceAgreementContributions(request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution], contributionVerifier));
}

test('a stop signing the first attempt rolls back the buyer place with the session', async t => {
  let stop = false;
  const wallet = { ...seller, signBytes(bytes) {
    if (stop && Buffer.from(bytes).toString().includes('"kind":"session"')) throw new Error('stop at first session save');
    return seller.signBytes(bytes);
  } };
  const f = await commitmentFixture(t, { early: true, seller: wallet, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  const { agent, agreement } = await f.prepare();
  f.controls.agreement = null;
  stop = true;
  await assert.rejects(agent.commitOnSignature(early(agreement)), /stop at first session save/);
  stop = false;
  agent.close();

  const next = await f.open();
  assert.equal(next.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
  assert.equal((await next.commitOnSignature(await secondOrder(f, next))).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
});

test('a pending holder check with no commitment proof leaves its signed session alone', async t => {
  const f = await commitmentFixture(t, { early: true, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  const { agent, agreement } = await f.prepare();
  const next = await secondOrder(f, agent);
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'reader unavailable' });
  await assert.rejects(agent.commitOnSignature(early(agreement)), { code: 'commitment_failed' });
  f.signed.length = 0;
  await assert.rejects(agent.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(f.signed.some(text => text.includes('"kind":"session"') && text.includes(JOB)), false);
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  assert.equal(f.local.writes.length, 0);
});

for (const [proof, result] of [
  ['unsigned absence', () => provenUnsignedAbsence('no CREATE intent')],
  ['full window proof', () => deadRefusedCreate('signed but expired')],
]) test(`at the two-sided margin ${proof} ends the attempt even while Vet is unavailable`, async t => {
  const f = await commitmentFixture(t, { early: true, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  const { agent, agreement } = await f.prepare();
  const first = early(agreement);
  const read = f.native.readRetained;
  const ports = f.config.sessionAdmission, pair = ports.readVetPair;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'reader unavailable' });
  await assert.rejects(agent.commitOnSignature(first), { code: 'commitment_failed' });
  ports.readVetPair = () => { throw new Error('Vet unavailable'); };
  f.advance(agreement.terms.deadline - f.config.now() - 30_000);
  // The rejection text alone does not carry the full window proof.
  f.native.readRetained = async () => ({ status: 'rejected', reason: 'signed but expired' });
  await assert.rejects(agent.commitOnSignature(first), { code: 'commitment_failed' });
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  f.native.readRetained = async () => result();
  await assert.rejects(agent.commitOnSignature(first), { code: 'agreement_deadline_passed' });
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
  agent.close();

  f.native.readRetained = read;
  ports.readVetPair = pair;
  f.local.controls.timestamp = f.config.now();
  const current = await f.open();
  assert.equal((await current.commitOnSignature(await secondOrder(f, current))).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
});

// In tp1-g3-orchestrator mode the seller signs both Vet records. That is an ordinary order: a two-way order needs the buyer's own record.
for (const [vetMode, recoveryProfile] of [['tp1-g3-orchestrator', PUBLIC_PROFILE], ['counterparty', RECOVERY_PROFILE]]) {
  test(vetMode + ' early request on a committed job', async t => {
    const f = await commitmentFixture(t, { early: true, vetMode, recoveryProfile });
    let ready = 0;
    f.config.signatureCommitmentReady = async () => { ready++; };
    const { agent, agreement } = await f.prepare();
    assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
    f.signed.length = 0;
    assert.equal((await agent.commitOnSignature(early(agreement))).status, 'commitment-held');
    assert.equal(f.local.writes.length, 1);
    const expected = vetMode === 'counterparty' ? 0 : 1;
    assert.deepEqual([ready, f.signed.filter(text => text.includes('"kind":"session"')).length], [expected, expected]);
  });
}

test('restart after early publication before saving the held result reads back exactly one CREATE', async t => {
  let stop = false;
  const wallet = { ...seller, signBytes(bytes) {
    if (stop && Buffer.from(bytes).toString().includes('"kind":"session"')) throw new Error('stop saving held result');
    return seller.signBytes(bytes);
  } };
  const f = await commitmentFixture(t, { early: true, seller: wallet, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart() { return { height: 7 }; } });
  let sends = 0;
  const publish = f.native.publish;
  f.native.publish = async input => {
    sends++;
    const answer = await publish(input);
    stop = true;
    return answer;
  };
  const { agent, agreement } = await f.prepare();
  const first = early(agreement);
  await assert.rejects(agent.commitOnSignature(first), /stop saving held result/);
  agent.close();
  stop = false;
  const next = await f.open();
  const saved = next.durableSessionOf(JOB);
  assert.equal(saved.signatureCommitmentAttempt, true);
  assert.equal(saved.commitmentPublishAsked, true);
  assert.equal(saved.signatureCommitmentHeld, undefined);
  assert.equal(saved.commitCreatedAt, f.config.now());
  assert.deepEqual(saved.proofStart, { height: 7 });
  assert.deepEqual(saved.agreementSignedProjection, first.signedProjection);
  const recover = () => next.readCommitment({ jobId: JOB, signatureAgreement: agreement, signedProjection: first.signedProjection });
  const read = f.native.readRetained;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'offline' });
  f.signed.length = 0;
  await assert.rejects(recover(), { code: 'commitment_failed' });
  assert.deepEqual(next.durableSessionOf(JOB), saved);
  assert.equal(f.signed.some(text => text.includes('"kind":"session"')), false);
  f.native.readRetained = read;
  assert.equal((await recover()).status, 'commitment-held');
  assert.equal(next.durableSessionOf(JOB).signatureCommitmentHeld, true);
  f.signed.length = 0;
  assert.equal((await next.commitOnSignature(first)).status, 'commitment-held');
  assert.equal(f.signed.some(text => text.includes('"kind":"session"')), false);
  assert.equal((await next.commit({ jobId: JOB })).status, 'committed');
  assert.equal(sends, 1);
  assert.equal(f.local.writes.length, 1);
});

// Only a two-way order asks about the holder. An ordinary one leaves it to the holder's own recovery and is refused without a read.
for (const [name, vetMode, recoveryProfile] of [['a two-way', 'counterparty', RECOVERY_PROFILE], ['an ordinary', 'tp1-g3-orchestrator', PUBLIC_PROFILE]]) test(name + ' order behind a pending holder preserves the original session revision', async t => {
  const f = await commitmentFixture(t, { early: true, vetMode, recoveryProfile });
  let ready = 0, reads = 0;
  f.config.signatureCommitmentReady = async () => { ready++; };
  const { agent, agreement } = await f.prepare();
  f.native.readRetained = async () => { reads++; return { status: 'indeterminate', reason: 'offline' }; };
  await assert.rejects(agent.commitOnSignature(early(agreement)), { code: 'commitment_failed' });
  const next = await secondOrder(f, agent);
  const initial = reads;
  f.signed.length = 0;
  await assert.rejects(agent.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
  if (vetMode === 'counterparty') {
    assert.ok(reads > initial);
    assert.equal(ready, 1);
  } else assert.equal(reads, initial);
  assert.equal(f.local.writes.length, 0);
  assert.equal(f.signed.some(text => text.includes('"kind":"session"') && text.includes(JOB)), false);
});

test('the two-sided place survives incomplete proof and a closing block from an unknown build', async t => {
  const { publisher, f, agreement, over, refusedHash, resends } = await refusedEarlyCommitment(t, 'counterparty', RECOVERY_PROFILE);
  f.advance(agreement.terms.deadline - f.config.now() - 30_000);
  let agent = await f.open();
  const first = early(agreement);
  const next = await secondOrder(f, agent);
  async function held() {
    await assert.rejects(agent.commitOnSignature(first), { code: 'commitment_failed' });
    assert.equal(agent.retainsCommitmentWork(JOB), true);
    await assert.rejects(agent.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
    assert.equal(publisher.captured.length, 1);
    assert.deepEqual(resends, []);
  }
  await held();
  await over();
  const rows = (await publisher.sourceJournal.entries()).filter(([, row]) => row.hash === refusedHash() && row.closing);
  assert.ok(rows.length);
  for (const [key, row] of rows) await publisher.sourceJournal.put(key, { ...row, closing: { ...row.closing, build: '0.9.8' } });
  await held();
  agent.close();
  agent = await f.open();
  await held();
  for (const [key, row] of rows) await publisher.sourceJournal.put(key, row);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(agent.commitOnSignature(first), { code: 'agreement_deadline_passed' });
    assert.equal(agent.retainsCommitmentWork(JOB), false);
  }
  agent.close();
  f.local.controls.timestamp = f.config.now();
  agent = await f.open({ nativeArtifactAnchor: f.native });
  assert.equal((await agent.commitOnSignature(next)).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
  assert.equal(publisher.captured.length, 1);
  assert.deepEqual(resends, []);
});
