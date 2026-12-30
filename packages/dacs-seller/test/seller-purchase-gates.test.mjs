import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentHash, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, identityBundleHash } from '@kynesyslabs/dacs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { JOB, NOW, buyer, fixtureRecord, seller } from './helpers/protocol-fixture.mjs';
import { railSteward } from './helpers/rail-authority-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// A two-way order carries the Phase 1 revision, and this start keeps it. The shipped start keeps TP-1 orders only.
await loadRecoveryStart();
const { ABANDONED_PURCHASE_MS, createAbandonedPurchaseState } = await import('../src/dacs/abandoned-purchase.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { SellerAgentError, createSellerAgent, transportOutcome, clearUnsignedCommitmentMark, paymentInfoFromSession, verifyAgreementAgainstMutual } = await import('../src/dacs/seller-agent.mjs');
const { createDeliverableWalletJournal } = await import('../src/dacs/deliverable-wallet-journal.mjs');
const { createNativeDemDeliveryCapability, deadRefusedCreate, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { fixtureRef, fixtureTxRef } = await import('./helpers/local-anchor-fixture.mjs');
const { scriptedDemosNode } = await import('./helpers/native-payment-node.mjs');

const setup = t => commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
// What the seller's store keeps for the job, for the process that runs `purchase-stop.mjs`.
const keptForJob = ledger => ({ profile: ledger.purchaseProfile(JOB), binding: ledger.jobBinding(JOB) });

test('the seller decides both directions again before committing and only reads back a finalized commitment', async t => {
  const f = await setup(t), ports = f.config.sessionAdmission;
  const starts = [], checks = [], proofStart = { height: 100, hash: 'a'.repeat(64) };
  f.config.twoSided = () => ({
    beforeSigning: (jobId, hash) => checks.push([jobId, hash]),
    commitmentStart(jobId, hash) { starts.push([jobId, hash]); return proofStart; },
  });
  let decisions = 0, listed = true;
  const decide = ports.decidePair, other = ports.otherSide, read = ports.ownList.read;
  ports.decidePair = q => { decisions++; return decide(q); };
  ports.otherSide = (...args) => listed ? other(...args) : { state: 'absent', for: args[2].evaluation };
  const { agent } = await f.prepare();
  assert.equal(decisions, 1);
  assert.ok(checks.length > 0);
  assert.equal(checks[0][0], JOB);
  listed = false;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'VET_RECORD_UNVERIFIED' });
  assert.equal(decisions, 2);
  assert.deepEqual(starts, []);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
  listed = true;
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(decisions, 3);
  listed = false;
  let reads = 0;
  ports.ownList.read = () => { reads++; return read(); };
  agent.close();
  const next = await f.open();
  assert.equal((await next.commit({ jobId: JOB })).status, 'committed');
  assert.equal(reads, 0);
  assert.deepEqual(starts, [checks[0]]);
  assert.deepEqual(next.durableSessionOf(JOB).proofStart, proofStart);
  assert.equal(decisions, 3);
  assert.equal(f.local.writes.length, 1);
});

test('an unknown receipt or an unsigned decision holds the commitment without a first mark', async t => {
  const f = await setup(t), { agent } = await f.prepare(), ports = f.config.sessionAdmission;
  const read = ports.readVetPair;
  const before = f.signed.length;
  for (const [change, code] of [
    [pair => { pair.receiptOf = () => { throw new Error('receipt unavailable'); }; }, 'VET_RECORD_UNVERIFIED'],
    [pair => { pair.row.signature = null; pair.row.body.overallDecision = 'indeterminate'; }, 'VET_RECORD_UNVERIFIED'],
    [pair => { pair.row.signature = null; pair.row.body.overallDecision = 'fail'; }, 'VET_RECORD_REFUSED'],
  ]) {
    ports.readVetPair = q => { const pair = read(q); change(pair); return pair; };
    await assert.rejects(agent.commit({ jobId: JOB }), { code });
    assert.equal(agent.retainsCommitmentWork(JOB), false);
    assert.equal(f.signed.length, before);
    assert.equal(f.local.writes.length, 0);
  }
});

test('both Agreement references, requirements, results and evaluated bundles must match the two passes', () => {
  const buyerIdentityBundle = { presentedBy: buyer.claim }, sellerBundle = { presentedBy: seller.claim };
  const agreement = { buyer: { vetRecordRef: { contentHash: 'b'.repeat(64) } }, seller: { vetRecordRef: { contentHash: 'a'.repeat(64) } } };
  const vetRequirements = [agreement.buyer, agreement.seller].map(({ vetRecordRef }) =>
    ({ vetRecordRef, requirement: { required: [] }, freshness: [], dealSpecific: [] }));
  const pass = (role, bundle) => ({ receipt: structuredClone(agreement[role].vetRecordRef),
    record: { evaluatedParty: bundle.presentedBy, bundleHash: identityBundleHash(bundle) } });
  const mutual = { sellerAboutBuyer: pass('buyer', buyerIdentityBundle), buyerAboutSeller: pass('seller', sellerBundle) };
  const good = structuredClone({ agreement, vetRequirements, mutual, buyerBundle: buyerIdentityBundle, sellerBundle,
    buyerClaim: buyer.claim, sellerClaim: seller.claim, listingBuyerRequirement: { required: [] }, sellerRequirement: { required: [] } });
  assert.equal(verifyAgreementAgainstMutual(good).ok, true);
  assert.equal(verifyAgreementAgainstMutual({ ...good, mutual: null }).ok, false, 'no passes');
  for (const [index, role] of ['buyer', 'seller'].entries()) {
    const changed = structuredClone(good);
    changed.agreement[role].vetRecordRef.contentHash = changed.vetRequirements[index].vetRecordRef.contentHash = '0'.repeat(64);
    assert.equal(verifyAgreementAgainstMutual(changed).ok, false, role + ' reference');
  }
  for (const [name, change] of [
    ['requirement', x => { x.vetRequirements[0].requirement = {}; }],
    ['results', x => x.vetRequirements[1].freshness.push({})],
    ['deal results', x => x.vetRequirements[0].dealSpecific.push({})],
    ['bundle', x => { x.mutual.sellerAboutBuyer.record.bundleHash = 'a'.repeat(64); }],
    ['party', x => { x.mutual.buyerAboutSeller.record.evaluatedParty = buyer.claim; }],
  ]) {
    const changed = structuredClone(good);
    change(changed);
    assert.equal(verifyAgreementAgainstMutual(changed).ok, false, name);
  }
});

test('a provisional mark requires explicit proof of no commitment and no payment before release', () => {
  for (const [name, override] of [
    ['unsigned', {}], ['unproven', { commitmentProvenUnsigned: false }], ['retained', { commitment: {} }],
    ['paid', { retainsPaymentWork: () => true }], ['unreadable', { retainsPaymentWork: () => { throw Error(); } }],
    ['bound', { holdsRecordedPayment: () => true }], ['unclear', { holdsRecordedPayment: () => undefined }],
    ['held', { refusalCode: 'PROFILE-JOB-HELD' }],
  ]) {
    const session = { commitCreatedAt: NOW, commitmentPublishAsked: true, signatureCommitmentAttempt: true };
    if (override.commitment) session.commitment = override.commitment;
    const before = structuredClone(session), calls = [];
    const answer = clearUnsignedCommitmentMark({ session, commitmentProvenUnsigned: true, refusalCode: 'PROFILE-JOB-MISSING',
      retainsPaymentWork: () => false, holdsRecordedPayment: () => false, releaseSignatureCommitment: () => calls.push('release'),
      persist: s => calls.push(structuredClone(s)), ...override });
    assert.equal(answer, name === 'unsigned', name);
    assert.deepEqual(calls, answer ? ['release', {}] : [], name);
    assert.deepEqual(session, answer ? {} : before, name);
  }
});

test('payment identifiers come from the retained intake or finished payment and stay unknown when absent', () => {
  const payment = { settlementId: 's', permitId: 'p', txHash: 'a'.repeat(64) };
  for (const work of ['nativeEvidenceWork', 'paymentWork']) {
    const intake = { settlementId: 's', permitId: 'p', settlementIdentity: { txHash: payment.txHash } };
    assert.deepEqual(paymentInfoFromSession({ [work]: { intake } }), payment);
  }
  assert.deepEqual(paymentInfoFromSession({ payment }), payment);
  for (const session of [null, {}, { paymentWork: {} }])
    assert.deepEqual(paymentInfoFromSession(session), { settlementId: undefined, permitId: undefined, txHash: undefined });
});

test('an absent opening request, unreadable store, changed profile or closed list cannot authorize signing', async t => {
  const f = await setup(t), agent = await f.open(), request = await f.proposal(agent), ports = f.config.sessionAdmission;
  const read = ports.readSavedRequest, list = ports.ownList.read;
  const before = f.signed.length;
  for (const jobSaved of [true, false]) {
    ports.readSavedRequest = () => ({ jobSaved, saved: null, admission: null });
    await assert.rejects(agent.receiveProposal(request), { code: 'PROFILE-JOB-MISSING', status: 409 });
  }
  ports.readSavedRequest = () => { throw Error(); };
  await assert.rejects(agent.receiveProposal(request), { code: 'PROFILE-JOB-HELD', status: 503 });
  ports.readSavedRequest = read;
  const local = ports.local;
  ports.local = { ...local, policyDigest: 'a'.repeat(64) };
  await assert.rejects(agent.receiveProposal(request), { code: 'PROFILE-JOB-POLICY-CHANGED' });
  ports.local = local;
  for (const entries of [[], undefined, [...list(), ...list()]]) {
    ports.ownList.read = () => entries;
    await assert.rejects(agent.receiveProposal(request), entries?.length === 0 ?
      { code: 'buyer_access_closed', status: 403 } : { code: 'PROFILE-JOB-HELD', status: 503 });
  }
  assert.equal(f.signed.length, before);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
});

test('the seller reads the list after slow work and checks the opening request again for commitment', async t => {
  const f = await setup(t), { agent } = await f.prepare(), ports = f.config.sessionAdmission;
  const read = ports.readSavedRequest, list = ports.ownList.read, pair = ports.readVetPair;
  ports.readSavedRequest = () => ({ jobSaved: true, saved: null });
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-MISSING' });
  ports.readSavedRequest = read;
  ports.readVetPair = q => { ports.ownList.read = () => []; return pair(q); };
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'buyer_access_closed', status: 403 });
  ports.ownList.read = () => undefined;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD' });
  ports.ownList.read = list;
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
});

test('a seller evaluation of the seller is confined to orchestrated purchases', async t => {
  const old = await commitmentFixture(t, { vetMode: 'tp1-g3-orchestrator' });
  let calls = 0;
  old.config.sessionAdmission.decidePair = old.config.sessionAdmission.readSavedRequest = () => { calls++; throw Error(); };
  const { agent } = await old.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(calls, 0);
  const f = await setup(t), current = await f.open(), ports = f.config.sessionAdmission;
  const { decidePair, readSavedRequest } = ports;
  const seen = [];
  ports.readSavedRequest = job => { seen.push('request'); return readSavedRequest(job); };
  ports.decidePair = question => { seen.push('pair'); return decidePair(question); };
  const request = await f.proposal(current, JOB, { sellerRecord: { signer: { claim: seller.claim, sign: seller.signBytes } } });
  const before = f.signed.length;
  const result = await current.receiveProposal(request);
  assert.match(result.reason, /VET_RECORD_UNVERIFIED/);
  assert.deepEqual(seen, ['request', 'pair']);
  assert.equal(f.signed.length, before);
  assert.equal(f.local.writes.length, 0);
});

test('a held opening request blocks the first answer while an intact request permits a read-back answer', async t => {
  const f = await setup(t), { agent } = await f.prepare();
  await agent.commit({ jobId: JOB });
  const ports = f.config.sessionAdmission, acts = [], gate = ports.profileGate;
  agent.close();
  ports.profileGate = { ...gate, allow(scope, act) { acts.push([scope.scope, act]); return gate.allow(scope, act); } };
  const restarted = await f.open();
  await restarted.refuseHeldJob(JOB);
  assert.deepEqual(acts, [['read-back', 'sign-answer']]);
  assert.deepEqual(restarted.paymentInfo(JOB), paymentInfoFromSession(null));
  ports.readSavedRequest = () => ({ jobSaved: true, saved: null });
  await assert.rejects(restarted.refuseHeldJob(JOB), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.equal(restarted.retainsCommitmentWork(JOB), true);
  assert.equal(f.local.writes.length, 1);
});

test('after a stop before CREATE the wallet proof and a definite unpaid refusal release the durable mark', async t => {
  const f = await setup(t);
  f.config.railAuthority = railSteward('purchase recovery').railAuthority();
  const { agent, request } = await f.prepare();
  const challenge = f.config.challengeLedger.retained(request.buyerIdentityBundle.sessionNonce);
  const kept = keptForJob(f.config.challengeLedger);
  agent.close();
  const ports = f.config.sessionAdmission, read = ports.readSavedRequest;
  for (const stop of ['mark', 'publish']) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/purchase-stop.mjs', import.meta.url))], {
      input: JSON.stringify({ directory: f.dir, agreement: f.controls.agreement, records: f.admission.retain(), context: f.contexts.get(JOB), challenge, ...kept, stop }),
    });
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString().slice(-1100));
    const next = await f.open();
    next.releaseStaleLocks();
    assert.equal(next.retainsCommitmentWork(JOB), true);
    assert.equal(next.durableSessionOf(JOB).commitmentPublishAsked, stop === 'publish');
    ports.readSavedRequest = () => ({ jobSaved: true, saved: null });
    f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'unknown' });
    await assert.rejects(next.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD' });
    assert.equal(next.retainsCommitmentWork(JOB), true);
    f.native.readRetained = async (q, opts) => {
      assert.equal(opts.resend, false);
      assert.equal(q.proofOfNoIntent, true);
      return provenUnsignedAbsence('no fixture intent');
    };
    ports.readSavedRequest = () => { throw Error(); };
    await assert.rejects(next.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD' });
    assert.equal(next.retainsCommitmentWork(JOB), true);
    ports.readSavedRequest = () => ({ jobSaved: true, saved: null });
    await assert.rejects(next.commit({ jobId: JOB }), { code: 'PROFILE-JOB-MISSING' });
    next.close();
    ports.readSavedRequest = read;
    const final = await f.open();
    assert.equal(final.retainsCommitmentWork(JOB), false);
    assert.equal(f.local.writes.length, 0);
    final.close();
  }
});

async function openAgent(t, f) {
  const agent = await createSellerAgent({ ...f.config, ...f.signing, closedBootstrapGate: () => null });
  t.after(() => agent.close());
  return agent;
}

const effectSignatures = f => f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;

for (const method of ['readVetPair', 'otherSide', 'ownSide']) {
  test(`the counterparty deadline releases the seller while ${method} is pending`, async t => {
    const f = await setup(t), agent = await openAgent(t, f), request = await f.proposal(agent);
    const before = effectSignatures(f), ports = f.config.sessionAdmission;
    let enter, finish, decisions = 0;
    const started = new Promise(resolve => { enter = resolve; });
    const read = ports[method], decide = ports.decidePair;
    ports[method] = (...args) => new Promise(resolve => {
      finish = () => resolve(read(...args));
      enter();
    });
    ports.decidePair = input => { decisions++; return decide(input); };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = agent.receiveProposal(request);
    await started;
    t.mock.timers.tick(10_001);
    const answer = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve({ disposition: 'pending' })))]);
    assert.equal(answer.disposition, 'indeterminate');
    assert.equal(answer.cause?.cause?.name, 'TimeoutError');
    agent.close();
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([decisions, effectSignatures(f)], [0, before]);
  });
}

test('only definite unpaid gate refusals end the commitment attempt and release capacity', async t => {
  const f = await setup(t), prepared = await f.prepare(), ports = f.config.sessionAdmission;
  prepared.agent.close();
  const agent = await openAgent(t, f), { agreement } = prepared;
  const { local, readSavedRequest, decidePair } = ports, path = '/dacs/v1/commitments';
  const before = effectSignatures(f);
  for (const code of ['PROFILE-JOB-MISSING', 'PROFILE-JOB-POLICY-CHANGED', 'VET_RECORD_REFUSED', 'VET_RECORD_UNVERIFIED']) {
    const definite = code !== 'VET_RECORD_UNVERIFIED';
    ports.readSavedRequest = code === 'PROFILE-JOB-MISSING' ? () => ({ jobSaved: true, saved: null }) : readSavedRequest;
    ports.local = code === 'PROFILE-JOB-POLICY-CHANGED' ? { ...local, policyDigest: 'a'.repeat(64) } : local;
    ports.decidePair = code.startsWith('VET_') ? () => ({ job: definite ? 'ends-if-unpaid' : 'held', mutual: null }) : decidePair;
    let wire;
    const transport = { path, check() {}, settle(result) { wire = result; } };
    await assert.rejects(agent.commit({ jobId: JOB }, { transport }), { code, status: definite ? 409 : 503 });
    assert.deepEqual([wire.status, wire.value.error, wire.noEffect, wire.settle], definite ?
      [409, code, true, true] : [503, 'operation_uncertain', false, true]);
    const state = createAbandonedPurchaseState({
      admissionRecord: () => ({ state: 'settled', admittedAt: NOW }),
      operationState: q => q.path === path && !wire.noEffect ? 'pending' : 'none',
      retainsCommitmentWork: agent.retainsCommitmentWork,
      holdsPayment: (jobId) => agent.retainsPaymentWork(jobId) || agent.holdsRecordedPayment(jobId),
      retainsOrder: (jobId) => agent.stageOf(jobId) !== null,
      agreementDeadline: () => agreement.terms.deadline, now: () => agreement.terms.deadline + ABANDONED_PURCHASE_MS,
    });
    assert.equal(state({ jobId: JOB }), definite ? 'aborted-by-self' : null);
    const error = new SellerAgentError(code, 'unavailable', 503);
    assert.equal(transportOutcome(path, { error }, { retained: false }).disposition, 'indeterminate');
    assert.deepEqual([agent.retainsCommitmentWork(JOB), f.local.writes.length, effectSignatures(f)], [false, 0, before]);
  }
});

test('a payment appearing during the Vet check holds the job before the commitment mark', async t => {
  const f = await setup(t), prepared = await f.prepare(), ports = f.config.sessionAdmission;
  prepared.agent.close();
  const agent = await openAgent(t, f);
  const before = effectSignatures(f), decide = ports.decidePair, retained = agent.retainsPaymentWork;
  let changed = false, checks = 0, refuse = false;
  ports.decidePair = input => {
    changed = true;
    return refuse ? { job: 'ends-if-unpaid', mutual: null } : decide(input);
  };
  agent.retainsPaymentWork = job => {
    if (!changed) return retained(job);
    checks++;
    return true;
  };
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.equal(checks, 1);
  // Even a definite Vet refusal cannot end a job whose payment state changed.
  changed = false;
  refuse = true;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.equal(checks, 2);
  assert.deepEqual([agent.retainsCommitmentWork(JOB), effectSignatures(f), f.local.writes.length], [false, before, 0]);
});

test('a signed failure with an empty fixture requirement reaches the paired decision', async t => {
  const f = await setup(t), agent = await openAgent(t, f), ports = f.config.sessionAdmission;
  const request = await f.proposal(agent, JOB, { buyerRecord: { decision: 'fail' } }), before = effectSignatures(f);
  const decide = ports.decidePair;
  let verification;
  ports.decidePair = input => { verification = input.sides.sellerAboutBuyer.copies[0].verification; return decide(input); };
  const answer = await agent.receiveProposal(request);
  assert.equal(verification.status, 'valid');
  assert.equal(verification.record.overallDecision, 'fail');
  assert.equal(answer.disposition, 'rejected');
  assert.equal(effectSignatures(f), before);
});

test('a refused read-back act keeps the retained commitment and performs no work', async t => {
  const f = await setup(t), ports = f.config.sessionAdmission, gate = ports.profileGate;
  const acts = [];
  ports.profileGate = { ...gate, allow(scope, act) {
    if (act !== 'read-back') return gate.allow(scope, act);
    acts.push(act);
    return { ok: false, error: { code: 'PROFILE-JOB-HELD' } };
  } };
  const { agent } = await f.prepare();
  await agent.commit({ jobId: JOB });
  agent.close();
  const next = await openAgent(t, f), before = effectSignatures(f);
  await assert.rejects(next.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.deepEqual(acts, ['read-back']);
  assert.deepEqual([next.retainsCommitmentWork(JOB), effectSignatures(f), f.local.writes.length], [true, before, 1]);
});

// In tp1-g3-orchestrator mode the seller signs both Vet records. That is an ordinary order: a two-way order needs the buyer's own record.
for (const [vetMode, recoveryProfile] of [['tp1-g3-orchestrator', PUBLIC_PROFILE], ['counterparty', RECOVERY_PROFILE]]) {
  test(`an explicit resume sends the retained commitment once across restarts in ${vetMode} mode`, async t => {
    const f = await commitmentFixture(t, { vetMode, recoveryProfile });
    f.config.railAuthority = railSteward('purchase recovery').railAuthority();
    const { agent, request } = await f.prepare();
    const challenge = f.config.challengeLedger.retained(request.buyerIdentityBundle.sessionNonce);
    const kept = keptForJob(f.config.challengeLedger);
    agent.close();
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/purchase-stop.mjs', import.meta.url))], {
      input: JSON.stringify({ directory: f.dir, agreement: f.controls.agreement, records: f.admission.retain(),
        context: f.contexts.get(JOB), challenge, ...kept, stop: 'withheld', vetMode }),
    });
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString().slice(-1100));
    const bytes = child.stdout, saved = JSON.parse(bytes);
    const { readRetained, publish } = f.native, sent = [], active = [], acts = [];
    const ports = f.config.sessionAdmission, gate = ports.profileGate;
    let allowed = false, admissions = 0;
    ports.profileGate = { ...gate, allow(scope, act) {
      if (act === 'send-saved-bytes-again') {
        acts.push(act);
        if (!allowed) return { ok: false, error: { code: 'PROFILE-JOB-HELD' } };
      }
      return gate.allow(scope, act);
    } };
    f.native.publish = () => assert.fail('the retained commitment needs no new publication');
    f.native.readRetained = async (q, opts) => {
      if (opts?.resend) active.push(q.logicalAddress);
      return f.local.rows.has(q.logicalAddress) ? readRetained(q) : { status: 'indeterminate', reason: 'withheld' };
    };
    f.native.resumeRetained = async ({ logicalAddress, explicit, currentAuthorization }) => {
      assert.equal(logicalAddress, saved.logicalAddress);
      assert.equal(explicit, 'admitted');
      assert.equal(currentAuthorization(), true);
      const result = await publish(saved);
      sent.push(Buffer.from(JSON.stringify(result.artifact)));
      return result;
    };
    const next = await openAgent(t, f), before = effectSignatures(f);
    next.releaseStaleLocks();
    const input = { jobId: JOB }, options = { transport: { path: '/dacs/v1/commitments', check() {} },
      admitResume() { admissions++; return 'admitted'; } };
    await assert.rejects(next.readCommitment(input), { code: 'commitment_readback_required' });
    if (vetMode === 'counterparty') {
      await assert.rejects(next.commit(input, options), { code: 'PROFILE-JOB-HELD' });
      assert.deepEqual([admissions, sent.length, active.length], [0, 0, 0]);
    }
    allowed = true;
    assert.equal((await next.commit(input, options)).status, 'committed');
    next.close();
    const final = await openAgent(t, f);
    assert.equal((await final.commit(input, options)).status, 'committed');
    assert.deepEqual(acts, vetMode === 'counterparty' ? ['send-saved-bytes-again', 'send-saved-bytes-again'] : []);
    assert.deepEqual(active, [saved.logicalAddress]);
    assert.deepEqual(sent, [Buffer.from(JSON.stringify(saved.artifact))]);
    assert.deepEqual(final.durableSessionOf(JOB).commitment.record, saved.artifact);
    assert.deepEqual([admissions, effectSignatures(f), f.local.writes.length], [1, before, 1]);
  });
}

test('pair refusal texts name the refused role, existing sentence, and paired reader code', async t => {
  const f = await setup(t), { agent } = await f.prepare(), ports = f.config.sessionAdmission;
  const decide = ports.decidePair;
  for (const [sideKey, roleLabel] of [['sellerAboutBuyer', 'buyer'], ['buyerAboutSeller', 'seller']]) {
    for (const [why, sentence] of [
      ['record-wrong-signer', 'the Vet record is not signed by its counterparty verifier (record-wrong-signer)'],
      ['record-other-requirement', 'the Vet record does not verify against its requirement (invalid: requirement-hash-mismatch) (record-other-requirement)'],
    ]) {
      ports.decidePair = q => {
        const result = decide(q);
        return { ...result, job: 'ends-if-unpaid', pair: { ...result.pair, [sideKey]: { state: 'refused', why } } };
      };
      await assert.rejects(agent.commit({ jobId: JOB }), error => {
        assert.equal(error.code, 'VET_RECORD_REFUSED');
        assert.equal(error.status, 409);
        assert.equal(error.pairedCode, why);
        assert.equal(error.message, `${roleLabel}: ${sentence}`);
        return true;
      });
    }
  }
});

test('a different Agreement releases only an unpaid, provably unsigned counterparty attempt across restart', async t => {
  const f = await setup(t), { agent } = await f.prepare();
  f.native.publish = async () => { throw new Error('stopped before the wallet signed'); };
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  assert.equal(agent.durableSessionOf(JOB).commitmentPublishAsked, true);
  agent.close();

  const next = await openAgent(t, f), before = effectSignatures(f);
  f.controls.agreement = structuredClone(f.controls.agreement);
  f.controls.agreement.artifact.terms.deadline++;
  const retry = () => next.commit({ jobId: JOB });
  const retained = next.retainsPaymentWork;
  let proof = () => ({ status: 'absent' });
  f.native.readRetained = async (q, opts) => {
    assert.equal(opts.resend, false);
    assert.equal(q.proofOfNoIntent, true);
    return proof(q.logicalAddress);
  };
  await assert.rejects(retry(), { code: 'agreement_substituted' });
  assert.equal(next.retainsCommitmentWork(JOB), true);
  proof = address => deadRefusedCreate('signed but expired', address);
  await assert.rejects(retry(), { code: 'agreement_substituted' });
  assert.equal(next.retainsCommitmentWork(JOB), true);
  proof = address => provenUnsignedAbsence('no wallet signature', address);
  next.retainsPaymentWork = () => true;
  await assert.rejects(retry(), { code: 'agreement_substituted' });
  assert.equal(next.retainsCommitmentWork(JOB), true);
  next.retainsPaymentWork = retained;
  await assert.rejects(retry(), { code: 'agreement_substituted' });
  assert.equal(next.retainsCommitmentWork(JOB), false);
  next.close();
  const restarted = await f.open(), saved = restarted.durableSessionOf(JOB);
  assert.equal(saved.commitCreatedAt, undefined);
  assert.equal(saved.commitmentPublishAsked, undefined);
  assert.deepEqual([effectSignatures(f), f.local.writes.length], [before, 0]);
});

test('the seller checks the receipt claim before observing even a pending transfer', async t => {
  const f = await setup(t), ports = f.config.sessionAdmission, gate = ports.profileGate;
  const events = [];
  let refuse = true;
  ports.profileGate = { ...gate, allow(scope, act) {
    if (act === 'claim-receipt') {
      events.push(act);
      if (refuse) return { ok: false, error: { code: 'PROFILE-ACT-NOT-ALLOWED' } };
    }
    return gate.allow(scope, act);
  } };
  f.config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({
    rpcUrl: 'http://127.0.0.1:1', anchorEvidence: f.config.nativePaymentEvidence.anchorEvidence,
    fetchImpl: async () => {
      events.push('observe');
      return Response.json({ result: 200, response: { state: 'pending' } }, { headers: { 'x-dacs-simulation': 'fixture' } });
    },
  });
  const { agent } = await f.prepare();
  await agent.commit({ jobId: JOB });
  const claim = () => agent.submitPayment({ jobId: JOB, txHash: 'a'.repeat(64), payerPayingKey: buyer.claim,
    nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const held = await claim();
  assert.deepEqual(events, ['claim-receipt']);
  assert.equal(held.step, 'payment-intake');
  refuse = false;
  assert.equal((await claim()).status, 'indeterminate');
  assert.deepEqual(events, ['claim-receipt', 'claim-receipt', 'observe']);
  assert.equal(agent.holdsRecordedPayment(JOB), false);
});

const JOB_B = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
const JOB_NEXT = '01J8N4YV7YVYQ4DB7M8T4C7W0C';
const signHex = wallet => bytes => '0x' + wallet.signBytes(Buffer.from(bytes)).toString('hex');

async function paidOrderFixture(t) {
  const f = await setup(t), ports = f.config.sessionAdmission;
  const walletDir = await mkdtemp(join(tmpdir(), 'TEST-g4b-cases-'));
  t.after(() => rm(walletDir, { recursive: true, force: true }));
  const node = scriptedDemosNode(() => NOW, { buyer: { ...buyer, signWallet: signHex(buyer) } });
  const sellerKey = { ...seller, signWallet: signHex(seller) };
  const proofStart = { height: 0 };
  const agreements = new Map();
  const state = { credentialsEnded: false, networkDown: false, blockProofOutage: false };
  const counts = { evidenceSign: 0, evidenceSend: 0, deliverableSign: 0, deliverableSend: 0,
    beforeSigning: 0, ownListReads: 0, vetPairReads: 0, listedChecks: 0 };
  const readOwnList = ports.ownList.read, readVetPair = ports.readVetPair;
  ports.ownList = { read() {
    counts.ownListReads++;
    return state.credentialsEnded ? [] : readOwnList();
  } };
  ports.readVetPair = (...args) => {
    counts.vetPairReads++;
    if (state.credentialsEnded) throw new Error('credentials ended');
    return readVetPair(...args);
  };
  f.config.twoSided = () => ({
    beforeSigning() {
      counts.beforeSigning++;
      if (state.credentialsEnded) throw Object.assign(new Error("The time limit of the buyer's check ran out."), { code: 'PROFILE-JOB-MISSING', status: 409 });
    },
    commitmentStart() {
      if (state.credentialsEnded) throw Object.assign(new Error("The time limit of the buyer's check ran out."), { code: 'PROFILE-JOB-MISSING', status: 409 });
      return proofStart;
    },
    finalResultFrom: 'not-active', // As the host's own checks state it.
    async listed({ txHash, blockNumber, proofStart: saved }) {
      counts.listedChecks++;
      assert.deepEqual(saved, proofStart);
      if (state.networkDown || state.blockProofOutage) return false;
      return blockNumber >= saved.height && node.hasTransaction(txHash);
    },
  });
  f.controls.read = async ({ logicalAddress }) => {
    const row = agreements.get(logicalAddress);
    if (!row) return { disposition: 'absent' };
    return {
      disposition: 'present', artifact: structuredClone(row.artifact),
      ref: fixtureRef(logicalAddress, contentHash(row.artifact)),
      native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) },
    };
  };
  const nodeFetch = async (url, init) => {
    if (state.networkDown) throw new Error('network unavailable');
    return node.fetchImpl(url, init);
  };
  const walletCommon = {
    readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => {
      if (state.networkDown) throw new Error('network unavailable');
      return { nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() };
    },
    readTransactionState: async ({ txHash }) => {
      if (state.networkDown) throw new Error('network unavailable');
      return { state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() };
    },
  };
  let evidenceWallet = null, deliveryWallet = null;
  const openWallets = () => {
    evidenceWallet = createPaymentEvidenceWalletJournal({
      path: join(walletDir, 'payment-evidence.sqlite'), ...walletCommon,
      signCreate: async input => {
        counts.evidenceSign++;
        const tx = node.create(sellerKey, input), signedTransaction = JSON.stringify(tx);
        return { signedTransaction, txHash: tx.hash, nonce: tx.content.nonce };
      },
      broadcast: async ({ signedTransaction }) => {
        counts.evidenceSend++;
        if (state.networkDown) throw new Error('network unavailable');
        assert.equal(node.receive(signedTransaction), true);
      },
    });
    deliveryWallet = createDeliverableWalletJournal({
      path: join(walletDir, 'delivery.sqlite'), ...walletCommon,
      signCreate: async input => {
        counts.deliverableSign++;
        const tx = node.create(sellerKey, input), signedTransaction = JSON.stringify(tx);
        return { signedTransaction, txHash: tx.hash, nonce: tx.content.nonce };
      },
      broadcast: async ({ signedTransaction }) => {
        counts.deliverableSend++;
        if (state.networkDown) throw new Error('network unavailable');
        assert.equal(node.receive(signedTransaction), true);
      },
    });
    const readDelivery = async ({ logicalAddress, deliveryBinding }) => {
      if (state.networkDown) return { status: 'indeterminate', reason: 'network unavailable' };
      const projection = await deliveryWallet.readSignedProjection({ logicalAddress });
      if (!projection || !node.hasTransaction(projection.hash)) return { status: 'absent', reason: 'not included' };
      const result = await node.reader.read(logicalAddress, {
        expectedWriter: sellerKey.claim, expectedArtifactKind: 'Deliverable',
        expectedDeliveryBinding: deliveryBinding, signedProjection: projection,
      });
      return { ...result, signedProjection: projection };
    };
    f.config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({
      rpcUrl: node.rpcUrl, fetchImpl: nodeFetch, anchorEvidence: evidenceWallet.anchorEvidence,
    });
    f.config.reconcilePaymentEvidence = evidenceWallet.reconcilePaymentEvidence;
    f.config.resumeDeliverableCreate = deliveryWallet.resume;
    f.config.nativeDemDelivery = createNativeDemDeliveryCapability({
      authority: 'TEST-admission', submitAuthorized: deliveryWallet.submitAuthorized, read: readDelivery,
      reconcile: async input => {
        const result = await readDelivery(input);
        if (result.status !== 'present') return result;
        // The shipped delivery names its block, so the order of the blocks is compared and not this computer's clock.
        const { height, timestamp } = result.receipt.blockRef;
        return { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: timestamp, blockNumber: Number(height) };
      },
      verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
        node.reader.verifyReceipt({
          logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
          signedProjection: signedProjection ?? await deliveryWallet.readSignedProjection({ logicalAddress }),
          expectedWriter: sellerKey.claim, artifactKind: 'Deliverable',
        }),
    });
  };
  const closeWallets = () => { evidenceWallet?.close(); deliveryWallet?.close(); evidenceWallet = null; deliveryWallet = null; };
  t.after(closeWallets);
  openWallets();
  const openOrder = async (agent, jobId) => {
    const request = await f.proposal(agent, jobId);
    const response = await agent.receiveProposal(request);
    assert.equal(response.disposition, 'complete');
    const agreement = await finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, response.contribution], contributionVerifier);
    agreements.set(fixedPriceAgreementLogicalAddress(jobId), fixtureRecord(fixedPriceAgreementLogicalAddress(jobId), agreement, buyer));
    return agreement;
  };
  const pay = agreement => {
    const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
    return node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
      amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
  };
  const claimBody = (jobId, txHash) => ({ jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const restart = async (agent, open = f.open) => { agent.close(); closeWallets(); openWallets(); return open(); };
  return { f, ports, node, state, counts, openOrder, pay, claimBody, restart };
}

test('after commitment, claim and receipt depend only on saved facts when credentials end or the network is unreadable, including across restart', async t => {
  for (const withRestart of [false, true]) {
    const w = await paidOrderFixture(t);
    let agent = await w.f.open();
    const agreement = await w.openOrder(agent, JOB);
    assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
    const txHash = w.pay(agreement);
    if (withRestart) agent = await w.restart(agent);
    // End buyer credentials and make the network temporarily unreadable after the commitment.
    w.state.credentialsEnded = true;
    w.state.networkDown = true;
    w.state.blockProofOutage = true;
    const savedAtCommit = { ownListReads: w.counts.ownListReads, vetPairReads: w.counts.vetPairReads, beforeSigning: w.counts.beforeSigning };
    const held = await agent.submitPayment(w.claimBody(JOB, txHash));
    assert.equal(held.status, 'indeterminate');
    assert.equal(agent.retainsPaymentWork(JOB), false);
    assert.deepEqual([w.counts.evidenceSign, w.counts.evidenceSend, w.counts.deliverableSign, w.counts.deliverableSend], [0, 0, 0, 0]);
    if (withRestart) agent = await w.restart(agent);
    // Restore the network while keeping buyer credentials ended.
    w.state.networkDown = false;
    w.state.blockProofOutage = false;
    const delivered = await agent.submitPayment(w.claimBody(JOB, txHash));
    assert.equal(delivered.delivery.status, 'delivery-ready');
    assert.equal(agent.durableSessionOf(JOB).stage, 'delivery-ready');
    if (withRestart) agent = await w.restart(agent);
    const replayed = await agent.submitPayment(w.claimBody(JOB, txHash));
    assert.equal(replayed.delivery.status, 'delivery-ready');
    assert.deepEqual(
      { ownListReads: w.counts.ownListReads, vetPairReads: w.counts.vetPairReads, beforeSigning: w.counts.beforeSigning },
      savedAtCommit,
    );
    assert.deepEqual([w.f.local.writes.length, w.counts.evidenceSign, w.counts.evidenceSend, w.counts.deliverableSign, w.counts.deliverableSend], [1, 1, 1, 1, 1]);
  }
});

test('a payment appearing during checkPair holds the order only until the next successful read, then the order goes on', async t => {
  const f = await setup(t), prepared = await f.prepare(), ports = f.config.sessionAdmission;
  prepared.agent.close();
  const agent = await openAgent(t, f);
  const before = effectSignatures(f), decide = ports.decidePair, retained = agent.retainsPaymentWork;
  let during = false, refuse = false;
  ports.decidePair = input => {
    during = true;
    return refuse ? { job: 'ends-if-unpaid', mutual: null } : decide(input);
  };
  agent.retainsPaymentWork = job => during ? true : retained(job);
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.deepEqual([agent.retainsCommitmentWork(JOB), effectSignatures(f), f.local.writes.length], [false, before, 0]);
  during = false;
  refuse = true;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.deepEqual([agent.retainsCommitmentWork(JOB), effectSignatures(f), f.local.writes.length], [false, before, 0]);
  // Next successful read: the transient payment is gone and Vet passes, so the order goes on.
  during = false;
  refuse = false;
  ports.decidePair = decide;
  agent.retainsPaymentWork = retained;
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(f.local.writes.length, 1);
  // Hold contrast: a payment that stays recorded with no commitment keeps holding the job.
  const stayed = await setup(t), stayedPrep = await stayed.prepare();
  stayedPrep.agent.close();
  const stayedAgent = await openAgent(t, stayed);
  stayedAgent.retainsPaymentWork = () => true;
  await assert.rejects(stayedAgent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  await assert.rejects(stayedAgent.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.deepEqual([stayedAgent.retainsCommitmentWork(JOB), stayed.local.writes.length], [false, 0]);
});

test('after cases (a) and (b), the next purchase starts normally and nothing was claimed, sent or signed twice', async t => {
  const w = await paidOrderFixture(t);
  let agent = await w.f.open();

  // (a): commit, end buyer credentials, temporary network outage + restart, then deliver once.
  const agreementA = await w.openOrder(agent, JOB);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const txA = w.pay(agreementA);
  w.state.credentialsEnded = true;
  w.state.networkDown = true;
  assert.equal((await agent.submitPayment(w.claimBody(JOB, txA))).status, 'indeterminate');
  // The shipped agent, not the fixture's copy of it: (b) replaces a question that the agent asks itself.
  agent = await w.restart(agent, () => openAgent(t, w.f));
  w.state.networkDown = false;
  assert.equal((await agent.submitPayment(w.claimBody(JOB, txA))).delivery.status, 'delivery-ready');

  // (b): restore credentials for a new purchase; transient payment during checkPair holds until the next read.
  w.state.credentialsEnded = false;
  const agreementB = await w.openOrder(agent, JOB_B);
  const decide = w.ports.decidePair, retained = agent.retainsPaymentWork;
  let transient = false;
  w.ports.decidePair = input => { transient = true; return decide(input); };
  agent.retainsPaymentWork = job => (job === JOB_B && transient) ? true : retained(job);
  await assert.rejects(agent.commit({ jobId: JOB_B }), { code: 'PROFILE-JOB-HELD', status: 503 });
  transient = false;
  w.ports.decidePair = decide;
  agent.retainsPaymentWork = retained;
  assert.equal((await agent.commit({ jobId: JOB_B })).status, 'committed');
  const txB = w.pay(agreementB);
  assert.equal((await agent.submitPayment(w.claimBody(JOB_B, txB))).delivery.status, 'delivery-ready');

  // (c): next purchase starts and completes normally on the same seller with distinct permits and single effects.
  const agreementC = await w.openOrder(agent, JOB_NEXT);
  assert.equal((await agent.commit({ jobId: JOB_NEXT })).status, 'committed');
  const txC = w.pay(agreementC);
  assert.equal((await agent.submitPayment(w.claimBody(JOB_NEXT, txC))).delivery.status, 'delivery-ready');

  const permits = [JOB, JOB_B, JOB_NEXT].map(id => agent.durableSessionOf(id).nativeEvidenceWork.intake.permitId);
  assert.equal(new Set(permits).size, 3);
  assert.deepEqual([w.f.local.writes.length, w.counts.evidenceSign, w.counts.evidenceSend, w.counts.deliverableSign, w.counts.deliverableSend], [3, 3, 3, 3, 3]);
});
