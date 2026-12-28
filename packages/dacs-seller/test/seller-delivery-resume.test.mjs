// The explicit resume of a withheld Deliverable or delivery SettlementEvidence CREATE on the payments route, over the production
// seller host. Each CREATE is withheld by re-applying the client's purchase hold as the node answers its confirmation.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS as PATHS, signExplicitCreateResume, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { buyer } from './helpers/protocol-fixture.mjs';
import { setPurchaseAdmission } from './helpers/seller-node-wallet-world.mjs';
import { PAST_LEASE_MS, REOPEN_POINTS, approvedLines, assertRefusedBeforeRegister, assertResumeSent, assertWithheld, atReopen, decisionLines, forkResumeChild, ownKeyWorld as ownKeyHostWorld, resumeHostWorld, resumeJob, resumeSnapshot, sharedFiles, swapNextAdmission } from './helpers/seller-resume-host-world.mjs';
import { APPROVAL_LEDGER } from './helpers/seller-wallet-session-world.mjs';

// The kit's modules load after the helpers, which set up the client's purchase admission first.
const { createExplicitResume } = await import('../src/dacs/explicit-resume.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');

const RESUME_TEST = { timeout: 300_000 };
// The seller asks the node about a signed CREATE again ten minutes after its signature at the earliest, and twenty after one more try.
const PAST_CONFIRMATION_MS = PAST_LEASE_MS + 600_000, PAST_SECOND_CONFIRMATION_MS = 1_200_000;
// A withheld CREATE is sent again only on a node that names its reference block window, as 1.0.0-rc.33 does. The worlds of one test share
// its deployment, since only one may be open.
const deployments = new WeakMap();
const ownKeyWorld = (t, options) => {
  if (!deployments.has(t)) deployments.set(t, windowDeployment(t));
  return ownKeyHostWorld(t, { ...options, deployment: deployments.get(t) });
};
const PROOF_LIFETIME_MS = 30_000;
// The runner's fulfilment lease (seller-agent.mjs leaseTtlMs) and one millisecond: a lease read before this wait has ended after it.
// A signed request lives at most 30 seconds, so by then the request has expired too. That alone stops no accepted payment, but no
// answer is signed for the expired request any more: it gets the unsigned OUTLIVED.
const PAST_FULFILMENT_LEASE_MS = 60_001;
const OUTLIVED = Object.freeze([408, 'peer_expired', null]);
// The two payments CREATEs: where each is written, its artifact kind and the wait that ends the lease it is sent under. The delivery
// evidence is written after the Deliverable, outside the runner's fulfilment lease, so the lease that ends for it is the attempt's own.
const LANES = Object.freeze([
  { name: 'Deliverable', address: deliverableAddress, artifactKind: 'Deliverable', pastLeaseMs: PAST_FULFILMENT_LEASE_MS },
  { name: 'delivery SettlementEvidence', address: deliveryEvidenceAddress, artifactKind: 'SettlementEvidence', pastLeaseMs: PAST_LEASE_MS },
]);

// A new job whose payments CREATE of `lane` is withheld by the first payments request, then a wait past that attempt's lease and its
// confirmation interval.
async function withheldPayment(r, jobId, lane) {
  const address = lane.address(jobId);
  const retained = await assertWithheld(r, jobId, await r.pay(jobId, { withhold: address }), address);
  r.clock.advance(PAST_CONFIRMATION_MS);
  return { address, retained };
}

// Sends the explicit payments resume `send()` of the withheld CREATE at `address` (by default a fresh request with a valid proof) and
// asserts what a successful one does: a 200 answer, one broadcast byte-equal to the withheld CREATE, no new confirmation or signature of
// it (the reopen restores the acknowledged confirmation; the Deliverable's resume leads to one signature, the evidence), exactly one new
// approval decision for the recorded bytes, and a readback of the CREATE that reads it present. Resolves the answer.
async function assertResumed(r, jobId, lane, { address, retained }, send = () => r.payment(jobId, { resume: true, address })) {
  const snapshot = await resumeSnapshot(r, jobId, address);
  const answer = await send();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await assertResumeSent(r, jobId, address, retained, snapshot, { signedAfter: lane.artifactKind === 'Deliverable' ? 1 : 0 });
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: lane.artifactKind });
  assert.equal(read.status, 'present', 'the readback reads it');
  assert.deepEqual(await r.world.port.artifactAnchor.withheldCreates({ jobId }), [], 'nothing is withheld any more');
  return answer;
}

test('with delivery evidence enabled, a re-hold-withheld Deliverable and SettlementEvidence each reach their payments hook only through an authorized explicit recovery, broadcast the identical retained transaction once and return a present readback; ordinary recovery never registers a resume', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(100 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const before = r.effects();
    await assertWithheld(r, jobId, await r.payment(jobId), address);
    assert.deepEqual(r.effects(), before, `${lane.name}: an ordinary recovery sends nothing`);
    r.clock.advance(PAST_LEASE_MS);
    const answer = await assertResumed(r, jobId, lane, { address, retained });
    assert.equal(r.ledgerHas(answer.proof), true, `${lane.name}: the proof was used`);
  }
});

test('with a withheld Deliverable, and separately with withheld delivery SettlementEvidence, an ordinary freshly authenticated payments request or recovery answers exactly HTTP 503 seller_stopped with cause explicit_resume_required, classed suspended, and leaves the payments attempt open; startup reconciliation and sweeps, signed state and discovery reads, another job\'s request and a request field naming the capability give their own answers and make zero registrations or transmissions; the request-field proof is ignored', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(110 + index), otherJob = resumeJob(115 + index);
    assert.equal((await r.pay(otherJob)).status, 200, `${lane.name}: another job is paid`);
    const { address } = await withheldPayment(r, jobId, lane);
    const before = r.effects(), signatures = signatureCount(r);
    await assertWithheld(r, jobId, await r.payment(jobId), address);
    const pending = await r.payment(jobId);
    assert.deepEqual([pending.status, pending.body.error], [503, 'seller_effect_pending'], `${lane.name}: the withheld answer leaves its attempt open: ${JSON.stringify(pending.body)}`);
    assert.equal((await r.state(jobId)).status, 200, `${lane.name}: a signed state read answers`);
    const discovery = await r.world.driver.http.post(DACS_SELLER_DISCOVERY_PATH, { header: 'TEST-unsigned', text: '' });
    assert.deepEqual([discovery.status, discovery.body.error], [405, 'method_not_allowed'], `${lane.name}: discovery gives its own answer to a POST: ${JSON.stringify(discovery.body)}`);
    assert.equal((await r.payment(otherJob)).status, 200, `${lane.name}: another job's request gives its own answer`);
    r.clock.advance(PAST_LEASE_MS);
    const header = (await mintProof(r, jobId, address)).header;
    const field = await r.send(PATHS.payments, jobId, { ...paymentBody(r, jobId), explicitResume: header, admitResume: true });
    assert.notEqual(field.status, 200, `${lane.name}: a request field naming the capability resumes nothing: ${JSON.stringify(field.body)}`);
    assert.equal(signatureCount(r), signatures, `${lane.name}: no transaction was signed`);
    await r.restart();
    r.clock.advance(PAST_LEASE_MS);
    await assertWithheld(r, jobId, await r.payment(jobId), address);
    assert.deepEqual(r.effects(), before, `${lane.name}: nothing was confirmed or broadcast`);
    assert.deepEqual(r.ledgerFiles(), [], `${lane.name}: no proof was verified or used`);
  }
});

test('for a withheld Deliverable and delivery SettlementEvidence, a lane-hook action minted by the real wire verifier with a signed agreementHash different from the retained delivery binding or verified session/evidence binding refuses explicit_resume_mismatch before registration, consumes the proof and sends nothing; a matching re-hold route recovery reaches the job-resume pass context and broadcasts the retained transaction once', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(120 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const before = r.effects(), signatures = await r.signatures(jobId, address);
    // The buyer signs a payments request under another Agreement hash and a proof for it; the real verifier admits that proof for its
    // own request. The live host's next payments hand-off to its lane hook carries this admission instead of the request's own, so
    // the hook runs with a correctly signed action for another scope while the retained lane and the current work are unchanged.
    const other = await mintProof(r, jobId, address, { agreementHash: 'e'.repeat(64) });
    const swap = swapNextAdmission(t, other.explicit.admitterFor({ header: other.header, request: other.request, delegation: null }));
    let answer;
    try { answer = await r.payment(jobId, { resume: true, address }); } finally { swap.restore(); }
    assert.equal(swap.swapped(), 1, `${lane.name}: the request reached its payments hook`);
    await assertRefusedBeforeRegister(r, jobId, answer, 'explicit_resume_mismatch', before, { address, consumed: false });
    assert.equal(r.ledgerHas(other.key), true, `${lane.name}: the action's proof was consumed`);
    assert.deepEqual(r.broadcasts(jobId, address), [], `${lane.name}: nothing was sent`);
    assert.deepEqual(await r.signatures(jobId, address), signatures, `${lane.name}: nothing was signed`);
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, lane, { address, retained });
  }
});

test('a payments resume whose proof the buyer signed for another Agreement than the job\'s is refused over the real host, for a withheld Deliverable and for withheld delivery SettlementEvidence: explicit_resume_mismatch before the proof is used, nothing registered or sent; a proof for the job\'s own Agreement then broadcasts the retained transaction once', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(265 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const before = r.effects();
    // The request is signed under the job's Agreement; only the proof's own signed Agreement hash names another one.
    const answer = await r.payment(jobId, { resume: { agreementHash: 'e'.repeat(64) }, address });
    await assertRefusedBeforeRegister(r, jobId, answer, 'explicit_resume_mismatch', before, { address, consumed: false });
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, lane, { address, retained });
  }
});

// The work the job's retained session holds, changed after the CREATE was withheld. The request admission and the wire take the job's
// Agreement hash from this session, so the buyer's signed request and a proof for it can no longer name what the session holds, and
// the resume is never reached.
const CHANGED_WORK = Object.freeze([
  { name: 'a recorded Agreement hash that is not its Agreement\'s', lanes: ['Deliverable', 'SettlementEvidence'], change: (session) => { session.agreementHash = sha256Hex(`TEST-${session.agreementHash}`); } },
  { name: 'an Agreement that no longer hashes to its recorded hash', lanes: ['Deliverable', 'SettlementEvidence'], change: (session) => { session.agreement = { ...session.agreement, terms: { ...session.agreement.terms, note: 'another' } }; } },
]);

test('a payments resume of a withheld Deliverable or delivery SettlementEvidence is not reached when the job\'s stored work has changed since the CREATE was withheld (another recorded Agreement hash or an Agreement that no longer hashes to it): after restart the buyer\'s request and its proof answer without being used, nothing is registered, confirmed or broadcast, and the retained CREATE is unchanged', RESUME_TEST, async (t) => {
  let jobs = 0;
  for (const lane of LANES) {
    for (const changed of CHANGED_WORK.filter((entry) => entry.lanes.includes(lane.artifactKind))) {
      const r = await ownKeyWorld(t), jobId = resumeJob(270 + jobs++);
      const { address, retained } = await withheldPayment(r, jobId, lane), before = r.effects();
      await r.world.replaceSignedJobRevision(jobId, changed.change);
      await r.restart();
      r.clock.advance(PAST_LEASE_MS);
      const answer = await r.payment(jobId, { resume: true, address });
      assert.notEqual(answer.status, 200, `${lane.name} with ${changed.name}: ${JSON.stringify(answer.body)}`);
      assert.equal(r.ledgerHas(answer.proof), false, `${lane.name} with ${changed.name}: the proof was not used`);
      assert.deepEqual(r.effects(), before, `${lane.name} with ${changed.name}: nothing was confirmed or broadcast`);
      assert.deepEqual(r.withheldTransaction(jobId, address), retained, `${lane.name} with ${changed.name}: the retained CREATE is unchanged`);
      assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
    }
  }
});

test('for a withheld Deliverable, keep the authenticated retained input and approved request unchanged but change the current work so nativeDeliveryBinding has a different payloadHash with the same agreementHash; the anchor compares the full bindings, refuses explicit_resume_mismatch before registration, consumes the proof and broadcasts nothing; an unchanged binding passes', RESUME_TEST, async (t) => {
  const [lane] = LANES, r = await ownKeyWorld(t), jobId = resumeJob(125);
  const { address, retained } = await withheldPayment(r, jobId, lane);
  const before = r.effects(), { expectedAgreementHash, expectedDeliveryBinding } = laneScope(r, jobId, lane, retained);
  // The binding the lane hook would hold for changed work: the retained one with another payloadHash and the same agreementHash.
  const changed = { ...expectedDeliveryBinding, payloadHash: sha256Hex('TEST-another-report') };
  const resume = async (binding) => {
    const minted = await mintProof(r, jobId, address);
    const explicit = await minted.explicit.admitterFor({ header: minted.header, request: minted.request, delegation: null })();
    return { key: minted.key, sent: r.world.port.artifactAnchor.resumeRetained({ logicalAddress: address, artifactKind: 'Deliverable', explicit, currentAuthorization: () => true,
      expectedAgreementHash, expectedDeliveryBinding: binding }) };
  };
  const refused = await resume(changed);
  await assert.rejects(refused.sent, { code: 'explicit_resume_mismatch' });
  assert.equal(r.ledgerHas(refused.key), true, 'the proof was consumed');
  assert.deepEqual(r.effects(), before, 'nothing was registered or broadcast');
  const snapshot = await resumeSnapshot(r, jobId, address);
  const passed = await resume(expectedDeliveryBinding);
  assert.equal((await passed.sent).status, 'present', 'an unchanged binding passes and reads back');
  await assertResumeSent(r, jobId, address, retained, snapshot);

  // The same change of work in the live host: the sent report the job holds is another one. The delivery runner does not reach its
  // payments hook for a report other than the one it submitted, so the request is answered as a request without a resume and its
  // proof is not used; nothing is registered, confirmed or broadcast.
  const live = await ownKeyWorld(t), liveJob = resumeJob(128);
  const withheld = await withheldPayment(live, liveJob, lane), liveBefore = live.effects();
  await live.world.replaceSignedJobRevision(liveJob, (session) => { session.deliverySentReport = { ...session.deliverySentReport, canonical: canonicalize({ ...JSON.parse(session.deliverySentReport.canonical), note: 'another' }) }; });
  await live.restart();
  live.clock.advance(PAST_LEASE_MS);
  const answer = await live.payment(liveJob, { resume: true, address: withheld.address });
  assert.deepEqual([answer.status, answer.body.error, answer.body.cause], [503, 'seller_stopped', 'explicit_resume_required'], JSON.stringify(answer.body));
  assert.equal(live.ledgerHas(answer.proof), false, 'the proof was not used');
  assert.deepEqual(live.effects(), liveBefore, 'nothing was confirmed or broadcast');
  assert.deepEqual(live.withheldTransaction(liveJob, withheld.address), withheld.retained, 'the retained CREATE is unchanged');
  assert.equal(await live.eligibility(liveJob, withheld.address), 'never-transmitted');
});

test('an explicit resume of a withheld Deliverable is sent only by the delivery runner\'s fenced submission reconciliation: its read-only delivery reconciliation sends nothing, so the submission\'s durable outcome is recorded before any delivery reconciliation record, and the identical retained transaction is broadcast once', RESUME_TEST, async (t) => {
  const [lane] = LANES, r = await ownKeyWorld(t), jobId = resumeJob(126);
  const { address, retained } = await withheldPayment(r, jobId, lane);
  await assertResumed(r, jobId, lane, { address, retained });
  const records = Object.values(JSON.parse(readFileSync(fulfilmentFile(r, jobId), 'utf8')).checkpoints)
    .map(({ key, stage }) => `${key.replace(/:\d+$/, '')} ${stage}`).filter((entry) => /^seller:delivery(-reconciliation)? /.test(entry));
  assert.deepEqual(records.slice(0, 3), ['seller:delivery intent', 'seller:delivery outcome', 'seller:delivery-reconciliation intent']);
});

test('in manual approval mode, an explicit payments resume of a withheld Deliverable, and separately of withheld delivery SettlementEvidence, asks the operator to approve the retained bytes again: a declined approval answers 503 seller_stopped with cause approval_required and sends nothing, and an approved one sends the identical retained transaction once and records one new approved ledger line for those exact bytes', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    let operatorSays = true;
    const r = await ownKeyWorld(t, { operator: async () => operatorSays });
    const jobId = resumeJob(260 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const [first, ...others] = approvedLines(r, address);
    assert.deepEqual(others, [], `${lane.name}: the withheld attempt's own approval is the one recorded for its CREATE`);
    operatorSays = false;
    const before = r.effects();
    const declined = await r.payment(jobId, { resume: true, address });
    assert.deepEqual([declined.status, declined.body.error, declined.body.cause], [503, 'seller_stopped', 'approval_required'], `${lane.name}: ${JSON.stringify(declined.body)}`);
    assert.deepEqual(r.effects(), before, `${lane.name}: nothing was confirmed or broadcast without a new approval`);
    assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
    assert.equal(approvedLines(r, address).length, 1, `${lane.name}: the declined ask recorded no approval`);
    operatorSays = true;
    r.clock.advance(PAST_LEASE_MS);
    await assertWithheld(r, jobId, await r.payment(jobId), address);
    r.clock.advance(PAST_SECOND_CONFIRMATION_MS);
    // The resume asks once more and the operator approves: one new approved line for the exact bytes of the first approval.
    await assertResumed(r, jobId, lane, { address, retained });
    const [, second, ...rest] = approvedLines(r, address);
    assert.deepEqual(rest, [], `${lane.name}: one new approval was recorded`);
    assert.deepEqual([second.requestBytes, second.approvalHash], [first.requestBytes, first.approvalHash], `${lane.name}: it approves the same exact bytes`);
  }
});

test('for a withheld Deliverable, alter the recorded approved request\'s CREATE fields or debit while keeping its ledger hash valid; step 5b refuses approval_bytes_mismatch before registration, consumes the proof and broadcasts nothing; the matching approval passes', RESUME_TEST, async (t) => {
  const [lane] = LANES, r = await ownKeyWorld(t), jobId = resumeJob(130);
  const { address, retained } = await withheldPayment(r, jobId, lane);
  const before = r.effects(), ledger = deliverableApproval(r, jobId);
  const changes = [(content) => { content.contentHash = 'd'.repeat(64); }, (content) => { content.nonce += 1; }, (content) => { content.debit = { ...content.debit, networkFeeDem: '7' }; }];
  for (const change of changes) {
    ledger.replace(change);
    await assertRefusedBeforeRegister(r, jobId, await r.payment(jobId, { resume: true, address }), 'approval_bytes_mismatch', before, { address });
    ledger.restore();
    r.clock.advance(PAST_LEASE_MS);
  }
  await assertResumed(r, jobId, lane, { address, retained });
});

test('for Deliverable and delivery SettlementEvidence, while the CREATE is withheld a new seller CREATE is refused indeterminate; after one authorized re-hold resume, a repeat, a fresh-proof retry after refusal and two concurrent explicit recoveries register and broadcast no second transaction and make no new signature', RESUME_TEST, async (t) => {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(135 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const before = r.effects(), signatures = signatureCount(r);
    // The next seller CREATE, another job's Vet, is refused as indeterminate while this one is withheld.
    const next = await r.firstContext(resumeJob(140 + index));
    assert.deepEqual([next.answer.status, next.answer.body.error], [503, 'operation_uncertain'], `${lane.name}: the next seller CREATE is refused while one is withheld: ${JSON.stringify(next.answer.body)}`);
    assert.equal(r.effects().broadcastTx, before.broadcastTx, `${lane.name}: and it sends nothing`);
    r.clock.advance(PAST_LEASE_MS);
    // A fresh proof after a refusal: the refused one named another operation and was used up; the withheld CREATE is still unsent.
    await assertRefusedBeforeRegister(r, jobId, await r.payment(jobId, { resume: { hash: 'f'.repeat(64) }, address }), 'explicit_resume_mismatch', r.effects(), { address });
    r.clock.advance(PAST_LEASE_MS);
    const snapshot = await resumeSnapshot(r, jobId, address);
    const answers = await Promise.all([r.payment(jobId, { resume: true, address }), r.payment(jobId, { resume: true, address })]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 503], `${lane.name}: one of two concurrent recoveries resumes: ${JSON.stringify(answers.map((answer) => answer.body))}`);
    // The concurrent pair registered one send: one broadcast, one new approval decision and no new signature of the CREATE.
    await assertResumeSent(r, jobId, address, retained, snapshot, { signedAfter: lane.artifactKind === 'Deliverable' ? 1 : 0 });
    r.clock.advance(PAST_LEASE_MS);
    const after = { decisions: decisionLines(r, address).length, signatures: await r.signatures(jobId, address), effects: r.effects() };
    const repeat = await r.payment(jobId, { resume: true, address });
    assert.equal(repeat.status, 200, `${lane.name}: a repeat answers the resumed outcome: ${JSON.stringify(repeat.body)}`);
    assert.equal(r.ledgerHas(repeat.proof), false, `${lane.name}: a repeat uses no proof`);
    assert.deepEqual(r.broadcasts(jobId, address), [retained], `${lane.name}: still one broadcast`);
    assert.deepEqual([decisionLines(r, address).length, await r.signatures(jobId, address), r.effects()], [after.decisions, after.signatures, after.effects], `${lane.name}: the repeat asked, signed, confirmed and sent nothing`);
    assert.equal(signatureCount(r), signatures + (lane.artifactKind === 'Deliverable' ? 1 : 0), `${lane.name}: no CREATE was signed again (only the evidence the resumed Deliverable leads to)`);
  }
});

// The settlement of a withheld Deliverable's or evidence's job is contested before the resume request, in each order against a restart:
// contested and then restarted, and restarted and then contested. The job's credit is contested either way.
async function contestBeforeResume(t) {
  let jobs = 0;
  for (const [index, lane] of LANES.entries()) {
    for (const order of ['contested then restarted', 'restarted then contested']) {
      const r = await ownKeyWorld(t);
      const jobId = resumeJob(145 + 4 * index + jobs++);
      const address = lane.address(jobId);
      await assertWithheld(r, jobId, await r.pay(jobId, { withhold: address }), address);
      const before = r.effects();
      if (order === 'contested then restarted') { r.world.contestSettlement(jobId); await r.restart(); } else { await r.restart(); r.world.contestSettlement(jobId); }
      r.clock.advance(PAST_LEASE_MS);
      const signatures = signatureCount(r);
      const answer = await r.payment(jobId, { resume: true, address });
      assert.deepEqual([answer.status, answer.body.error, answer.buyerClass], [503, 'operation_uncertain', 'unknown'], `${lane.name} ${order}: ${JSON.stringify(answer.body)}`);
      assert.equal(r.ledgerHas(answer.proof), false, `${lane.name} ${order}: the proof was not used`);
      assert.deepEqual(r.broadcasts(jobId, address), [], `${lane.name} ${order}: nothing was broadcast`);
      assert.equal(r.effects().broadcastTx, before.broadcastTx, `${lane.name} ${order}: no new evidence or delivery`);
      assert.equal(signatureCount(r), signatures, `${lane.name} ${order}: nothing was signed`);
      assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
    }
  }
}

// Another job claims the transfer of a withheld Deliverable's or evidence's job before and after a restart: it is refused, the withheld
// answer stays as it was, and the explicit resume sends the retained CREATE once and delivers.
async function claimByAnotherBeforeResume(t) {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(150 + 2 * index), secondJob = resumeJob(151 + 2 * index), address = lane.address(jobId);
    const retained = await assertWithheld(r, jobId, await r.pay(jobId, { withhold: address, sharing: [secondJob] }), address);
    for (const restart of [false, true]) {
      if (restart) await r.restart();
      const refused = await r.payment(secondJob);
      assert.deepEqual([refused.status, refused.body.status, refused.body.reason, refused.body.otherJobId], [200, 'rejected', 'payment_belongs_to_another_order', jobId], `${lane.name}: ${JSON.stringify(refused.body)}`);
      r.clock.advance(PAST_LEASE_MS);
      await assertWithheld(r, jobId, await r.payment(jobId), address);
    }
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, lane, { address, retained });
    for (const other of LANES) assert.deepEqual(r.broadcasts(secondJob, other.address(secondJob)), [], `${lane.name}: the other job gets no ${other.name}`);
  }
}

// The lease of a lane that ends inside the resume after the proof was used refuses before registration and sends nothing; an unchanged
// re-hold control then broadcasts once.
async function leaseEndsInsideResume(t) {
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(155 + index);
    const { address, retained } = await withheldPayment(r, jobId, lane);
    const before = r.effects(), signatures = signatureCount(r);
    // The lease ends at the resume's first node read after the proof was used: the check before registration refuses.
    const ended = afterProofUsed(r, () => r.clock.advance(lane.pastLeaseMs));
    const answer = await r.payment(jobId, { resume: true, address });
    assert.equal(ended.fired(), true, `${lane.name}: the lease ended inside the resume`);
    assert.deepEqual([answer.status, answer.body.error, answer.signed, answer.buyerClass], [408, 'peer_expired', false, 'unknown'], `${lane.name}: nothing is signed for the expired request`);
    assert.equal(r.ledgerHas(answer.proof), true, `${lane.name}: the proof was used up`);
    assert.deepEqual(r.effects(), before, `${lane.name}: nothing was confirmed or broadcast`);
    assert.equal(signatureCount(r), signatures, `${lane.name}: nothing was signed`);
    assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, lane, { address, retained });
  }
}

// The request's age alone stops no accepted payment: a delivery evidence whose request expires after the proof was used, while the
// attempt still holds its own lease, is sent once. The expired request gets no signed answer; a new request reads the stored result.
async function evidencePastItsRequest(t) {
  const [, lane] = LANES, r = await ownKeyWorld(t), jobId = resumeJob(157);
  const { address, retained } = await withheldPayment(r, jobId, lane);
  const before = r.effects(), signatures = signatureCount(r);
  const expired = afterProofUsed(r, () => r.clock.advance(PAST_FULFILMENT_LEASE_MS));
  const answer = await r.payment(jobId, { resume: true, address });
  assert.equal(expired.fired(), true, 'the request expired inside the resume');
  assert.deepEqual([answer.status, answer.body.error, answer.signed], [408, 'peer_expired', false], 'nothing is signed for the expired request');
  assert.deepEqual(r.broadcasts(jobId, address), [retained], 'the withheld CREATE was sent once, with its own bytes');
  const sent = { ...before, broadcastTx: before.broadcastTx + 1 };
  assert.deepEqual([r.effects(), signatureCount(r)], [sent, signatures], 'and nothing else was signed, confirmed or sent');
  const read = await r.payment(jobId);
  assert.equal(read.status, 200, `a new request reads the stored result: ${JSON.stringify(read.body)}`);
  assert.deepEqual([r.effects(), signatureCount(r)], [sent, signatures], 'the new request signed, confirmed and sent nothing');
}

// A windowed reopen also asks getNetworkInfo before dispatch to check the
// reference block. Pair only the broadcast gate's own qualification with its
// authority read. Both reads must follow this CREATE's dispatch-started.
async function atDeliveryReopen(r, jobId, address, point, hook) {
  if (point === 'reopen') return atReopen(r, jobId, address, point, hook);
  assert.equal(point, 'authority');
  let qualified = false, fired = false;
  const remove = r.world.addReply(async (row) => {
    const message = row.body?.params?.[0]?.message;
    const authority = qualified && message === 'getBlockByNumber';
    qualified = message === 'getNetworkInfo' && (await r.history(jobId, address)).at(-1)?.state === 'dispatch-started';
    if (!authority || fired) return;
    fired = true;
    remove();
    await hook();
  });
  return { fired: () => fired, remove };
}

// A contest of the settlement, made at the first node request after the reopen's dispatch started or while the
// reopen's final authority read is pending: the explicit resume answers 503 operation_uncertain with zero broadcasts and no new
// signature, evidence or delivery.
async function contestInsideResume(t) {
  const observed = [];
  for (const [index, lane] of LANES.entries()) {
    for (const [at, point] of REOPEN_POINTS.entries()) {
      const r = await ownKeyWorld(t);
      const jobId = resumeJob(170 + 2 * index + at), address = lane.address(jobId);
      await assertWithheld(r, jobId, await r.pay(jobId, { withhold: address }), address);
      r.clock.advance(PAST_CONFIRMATION_MS);
      const before = r.effects(), signatures = signatureCount(r);
      const contest = await atDeliveryReopen(r, jobId, address, point, () => r.world.contestSettlement(jobId));
      const answer = await r.payment(jobId, { resume: true, address });
      contest.remove();
      observed.push({ lane: lane.name, point, contested: contest.fired(), answer: [answer.status, answer.body.error, answer.buyerClass], proofUsed: r.ledgerHas(answer.proof),
        broadcasts: r.effects().broadcastTx - before.broadcastTx, signatures: signatureCount(r) - signatures, eligibility: await r.eligibility(jobId, address) });
    }
  }
  // The contest lands after the proof was used and the reopen registered: the pass's current-authorization check finds the settlement
  // contested and refuses before the broadcast. At the final authority read that check runs in the wallet's broadcast gate,
  // after the transport marked the send started, so the CREATE then reads back only.
  const eligibility = { reopen: 'never-transmitted', authority: 'earlier-possible' };
  assert.deepEqual(observed, LANES.flatMap((lane) => REOPEN_POINTS.map((point) => ({ lane: lane.name, point, contested: true, answer: [503, 'operation_uncertain', 'unknown'], proofUsed: true,
    broadcasts: 0, signatures: 0, eligibility: eligibility[point] }))));
}

// A purchase hold re-applied after the reopen's dispatch started and a lane's lease that ends after that dispatch started each send
// nothing, with the proof used, and leave the CREATE never-transmitted. The hold answers the explicit resume 503 operation_uncertain;
// the lease ends after the request did, so that one gets no signed answer.
async function holdOrLeaseAfterDispatch(t) {
  const observed = [], expected = [];
  for (const [index, lane] of LANES.entries()) {
    const cases = [
      ['purchase hold re-applied after the reopen dispatch started', () => setPurchaseAdmission('held'), UNCERTAIN],
      ['lease ended after the reopen dispatch started', (r) => r.clock.advance(lane.pastLeaseMs), OUTLIVED],
    ];
    for (const [at, [name, hook, refusal]] of cases.entries()) {
      const r = await ownKeyWorld(t);
      const jobId = resumeJob(180 + 2 * index + at);
      const { address } = await withheldPayment(r, jobId, lane);
      expected.push({ lane: lane.name, case: name, fired: true, answer: refusal, proofUsed: true, broadcasts: 0, eligibility: 'never-transmitted' });
      observed.push({ lane: lane.name, case: name, ...await resumeWith(r, jobId, address, () => atReopen(r, jobId, address, 'reopen', () => hook(r)), r.effects()) });
    }
  }
  assert.deepEqual(observed, expected);
}

// A job owner removed or taken by another holder at the first node request after the proof was used refuses seller_state_fenced before
// registration with the proof used, and for the Deliverable a fulfilment lease generation replaced as the runner writes its lease
// answers the withheld answer with the proof unused; each sends nothing and leaves the CREATE never-transmitted. An owner removed as the
// node answers the readback of the payment evidence is seen before the hook: the request gets the withheld answer, its proof unused.
async function fenceLost(t) {
  const fenced = { answer: [503, 'seller_stopped', 'seller_state_fenced'], proofUsed: true };
  // The runner's own fence check refuses before its hook, so the request's resume is never used and it gets the withheld answer. The
  // delivery evidence is written after the Deliverable, outside the runner's lease, so a replaced generation is the Deliverable's only.
  const stale = { answer: [503, 'seller_stopped', 'explicit_resume_required'], proofUsed: false };
  const observed = [], expected = [];
  for (const [index, lane] of LANES.entries()) {
    const losses = [['owner removed', fenced], ['owner taken', fenced], ['owner removed at the payment readback', stale], ...(lane.artifactKind === 'Deliverable' ? [['generation replaced', stale]] : [])];
    for (const [at, [lose, measured]] of losses.entries()) {
      const r = await ownKeyWorld(t);
      const jobId = resumeJob(191 + 4 * index + at);
      const { address } = await withheldPayment(r, jobId, lane);
      const state = new Database(join(r.files.dataDirectory, 'seller', 'seller-state.sqlite'));
      t.after(() => state.close());
      const arms = {
        'owner removed': () => afterProofUsed(r, () => state.prepare('DELETE FROM seller_locks WHERE job=?').run(jobId)),
        'owner taken': () => afterProofUsed(r, () => state.prepare('UPDATE seller_locks SET owner=? WHERE job=?').run('TEST-another-holder', jobId)),
        'owner removed at the payment readback': () => atPaymentRead(r, jobId, () => state.prepare('DELETE FROM seller_locks WHERE job=?').run(jobId)),
        'generation replaced': () => replaceLeaseGenerationOnWrite(r, jobId),
      };
      expected.push({ lane: lane.name, lose, fired: true, ...measured, broadcasts: 0, eligibility: 'never-transmitted' });
      observed.push({ lane: lane.name, lose, ...await resumeWith(r, jobId, address, arms[lose], r.effects()) });
    }
  }
  assert.deepEqual(observed, expected);
}

// A lane's lease that ends during the kit's final authority read in the wallet's broadcast gate is seen there:
// nothing is sent and the expired request gets no signed answer, and as the transport
// had marked that send started, the CREATE reads back only from then on.
async function leaseEndsAtAuthorityRead(t) {
  const observed = [], expected = [];
  for (const [index, lane] of LANES.entries()) {
    const r = await ownKeyWorld(t);
    const jobId = resumeJob(188 + index);
    const { address } = await withheldPayment(r, jobId, lane);
    expected.push({ lane: lane.name, fired: true, answer: OUTLIVED, proofUsed: true, broadcasts: 0, eligibility: 'earlier-possible' });
    observed.push({ lane: lane.name, ...await resumeWith(r, jobId, address, () => atDeliveryReopen(r, jobId, address, 'authority', () => r.clock.advance(lane.pastLeaseMs)), r.effects()) });
  }
  assert.deepEqual(observed, expected);
}

// A row of the required list runs its scenarios in order; one run of a payments world takes seconds, so the row's own limit is longer.
const SCENARIOS_TEST = { timeout: 1_200_000 };

test('with delivery evidence enabled, withhold a real Deliverable and SettlementEvidence, contest the settlement in both orders before and after registration and after restart: settlement_collision on credit read, operation_uncertain to the buyer, zero broadcasts and no new evidence or delivery', SCENARIOS_TEST, async (t) => {
  await contestBeforeResume(t);
  await contestInsideResume(t);
});

test('another job\'s claim of the transfer of a job with a withheld Deliverable or SettlementEvidence is refused before and after a restart, keeps the withheld answer, and the resume delivers the first job', SCENARIOS_TEST, async (t) => {
  await claimByAnotherBeforeResume(t);
});

test('for Deliverable and SettlementEvidence, a stale or replaced fulfilment-fence owner or generation before the hook, an expired fence there, and an expiry at the final check refuse before registration or send nothing after it; an unchanged re-hold control broadcasts once', SCENARIOS_TEST, async (t) => {
  await fenceLost(t);
  await leaseEndsInsideResume(t);
  await holdOrLeaseAfterDispatch(t);
  await leaseEndsAtAuthorityRead(t);
});

test('a delivery evidence whose payments request expires inside its explicit resume is still sent once, and a new request reads the stored result', RESUME_TEST, async (t) => {
  await evidencePastItsRequest(t);
});

test('a payments resume killed between the durable claim and the registration leaves the proof consumed: replay registers nothing; a new explicit invocation with a fresh proof resumes the still-eligible Deliverable', RESUME_TEST, async (t) => {
  const [lane] = LANES, shared = sharedFiles(t), jobId = resumeJob(190), address = lane.address(jobId);
  const first = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile });
  const retained = await assertWithheld(first, jobId, await first.pay(jobId, { withhold: address }), address);
  first.clock.advance(PAST_LEASE_MS);
  const before = first.effects(), history = (await first.history(jobId, address)).map((record) => record.state);
  await first.world.close();
  // The restarted seller is a child process, killed once its proof ledger has durably used the proof.
  const nonce = Buffer.from(sha256Hex('TEST-crash-payment-proof').slice(0, 32), 'hex').toString('base64url');
  const child = await forkResumeChild(t, 'claim-then-die', shared, { kept: first.snapshot(), jobId, nonce, payment: address, windowed: true });
  assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], `${child.stderr} ${JSON.stringify(child.report)}`);

  const r = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile, kept: first.snapshot() });
  assert.equal(r.ledgerFiles().length, 1, 'the killed process left its proof used');
  assert.deepEqual(r.effects(), before, 'and confirmed and broadcast nothing');
  assert.deepEqual((await r.history(jobId, address)).map((record) => record.state), history, 'and registered nothing');
  assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
  r.clock.advance(PAST_LEASE_MS);
  const replayed = await r.payment(jobId, { resume: { nonce }, address });
  assert.deepEqual([replayed.status, replayed.body.cause, replayed.buyerClass], [503, 'explicit_resume_used', 'suspended'], JSON.stringify(replayed.body));
  assert.deepEqual(r.effects(), before, 'the replay registered and sent nothing');
  r.clock.advance(PAST_LEASE_MS);
  await assertResumed(r, jobId, lane, { address, retained });
});

test('with default host settings, a payments request carrying a fresh proof for a job whose only unsent evidence CREATE is the payment-evidence leg registers nothing with the reopen, leaves the proof unconsumed and answers as the same request without the header', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t), jobId = resumeJob(160);
  assert.equal((await r.pay(jobId)).status, 200, 'the job is paid and delivered');
  const before = r.effects();
  const plain = await r.payment(jobId), carrying = await r.payment(jobId, { resume: { operationId: 'demo/artifact/TEST-payment-evidence', lane: 'TEST-lane', hash: 'f'.repeat(64) } });
  assert.deepEqual([carrying.status, carrying.body.status], [plain.status, plain.body.status], 'the header changes nothing');
  assert.equal(r.ledgerHas(carrying.proof), false, 'the proof was not used');
  assert.deepEqual(r.effects(), before, 'nothing was registered or sent');
});

test('a first payments request carrying a proof for a job that holds no withheld CREATE delivers as the same request without the header, with the proof unused', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t), plainJob = resumeJob(161), carryingJob = resumeJob(162);
  const plain = await r.pay(plainJob);
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  const carrying = await r.pay(carryingJob, { resume: { operationId: 'demo/artifact/TEST-payment-evidence', lane: 'TEST-lane', hash: 'f'.repeat(64) } });
  assert.deepEqual([carrying.status, carrying.body.status], [plain.status, plain.body.status], JSON.stringify(carrying.body));
  assert.equal(r.ledgerHas(carrying.proof), false, 'the proof was not used');
  assert.deepEqual(await r.world.port.artifactAnchor.withheldCreates({ jobId: carryingJob }), [], 'nothing is withheld');
});

// The number of transaction signatures the host world has recorded.
const signatureCount = (r) => r.world.trace.events().filter((event) => event === 'sign').length;

// The answer to a resume refused after its reopen registered: the outcome is not established, and the shipped buyer classes it unknown.
const UNCERTAIN = Object.freeze([503, 'operation_uncertain', null]);

// After the attempt's lease, sends an explicit payments resume of the CREATE at `address` with the hook `arm()` installs, and
// resolves what the rows compare: whether the hook fired, the answer, the proof's use, the broadcasts since `before` and the CREATE's
// classification. The purchase admission is restored afterwards.
async function resumeWith(r, jobId, address, arm, before) {
  r.clock.advance(PAST_LEASE_MS);
  const armed = await arm();
  let answer;
  try { answer = await r.payment(jobId, { resume: true, address }); } finally { armed.remove(); setPurchaseAdmission('testnet-tp1'); }
  return { fired: armed.fired(), answer: [answer.status, answer.body.error ?? answer.body.status, answer.body.cause ?? null], proofUsed: r.ledgerHas(answer.proof),
    broadcasts: r.effects().broadcastTx - before.broadcastTx, eligibility: await r.eligibility(jobId, address) };
}

// Runs `hook()` once, at the first node request after a new proof file appears in the proof ledger. Returns `{ fired(), remove() }`.
function afterProofUsed(r, hook) {
  const used = r.ledgerFiles().length;
  let fired = false;
  const remove = r.world.addReply(() => {
    if (!fired && r.ledgerFiles().length > used) { fired = true; remove(); hook(); }
    return undefined;
  });
  return { fired: () => fired, remove };
}

// Runs `hook()` once, as the node answers the first read of the job's paid transfer from now (the payment evidence the payments request
// reads back). Returns `{ fired(), remove() }`.
function atPaymentRead(r, jobId, hook) {
  const { txHash } = r.job(jobId);
  let fired = false;
  const remove = r.world.addReply((row) => {
    if (!fired && row.body?.params?.[0]?.data?.hash === txHash) { fired = true; remove(); hook(); }
    return undefined;
  });
  return { fired: () => fired, remove };
}

// The file of the delivery runner's durable fulfilment record of `jobId`.
const fulfilmentFile = (r, jobId) => join(r.files.dataDirectory, 'seller', 'sdk-fulfilment', 'sessions', `${encodeURIComponent(jobId)}.json`);

// Gives the job's fulfilment lease another generation as soon as the delivery runner's next write of it lands, so the fence the
// runner holds is stale before it reaches its hook. Returns `{ fired(), remove() }`.
function replaceLeaseGenerationOnWrite(r, jobId) {
  const file = fulfilmentFile(r, jobId);
  const promises = createRequire(import.meta.url)('node:fs/promises'), rename = promises.rename;
  let fired = false;
  const remove = () => { promises.rename = rename; syncBuiltinESMExports(); };
  promises.rename = async (from, to) => {
    await rename(from, to);
    if (fired || String(to) !== file) return;
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (!record.lease) return;
    fired = true;
    remove();
    writeFileSync(file, JSON.stringify({ ...record, lease: { ...record.lease, generation: record.lease.generation + 1 } }));
  };
  syncBuiltinESMExports();
  return { fired: () => fired, remove };
}

// The payments request body of a paid job.
const paymentBody = (r, jobId) => ({ jobId, txHash: r.job(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });

// The lane's own Agreement and binding for the retained CREATE: the Deliverable's signed delivery binding, or the job's Agreement.
function laneScope(r, jobId, lane, retained) {
  const binding = retained.content.data[1].metadata.deliveryBinding;
  return lane.artifactKind === 'Deliverable' ? { expectedAgreementHash: binding.agreementHash, expectedDeliveryBinding: binding } : { expectedAgreementHash: r.job(jobId).agreementHash };
}

// A proof the buyer signs for a new payments request of `jobId` over its retained CREATE at `address`, with the host's own explicit
// resume to verify it: `{ explicit, header, request, key }`. The proof is signed under `agreementHash` (the job's own by default)
// for a request that names the same hash: the buyer's wire signs a payments request only under the job's own Agreement, so for another
// hash the verifier is given that request's payload with its Agreement hash replaced, and it admits the proof for it.
let minted = 0;
async function mintProof(r, jobId, address, { agreementHash = r.job(jobId).agreementHash } = {}) {
  // The buyer reads the seller's discovery document again, since the wait before a resume outlives the last one.
  await r.world.renewBuyer();
  const { wire } = r.world.driver;
  const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger: createResumeProofLedger({ dataDirectory: r.files.dataDirectory }) });
  const signed = await wire.signRequest(PATHS.payments, { jobId }, { jobId, agreementHash: r.job(jobId).agreementHash });
  const request = agreementHash === r.job(jobId).agreementHash ? signed.payload : { ...signed.payload, agreementHash };
  const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId, path: PATHS.payments,
    agreementHash, requestHash: wireRequestHash(request), nonce: Buffer.from(sha256Hex(`TEST-delivery-proof-${jobId}-${++minted}`).slice(0, 32), 'hex').toString('base64url'),
    expiresAt: r.clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile, ...(await r.scope(jobId, address)) };
  const header = await signExplicitCreateResume(payload, { signer: { claim: buyer.claim, sign: buyer.signBytes }, binding: wire.binding, local: wire.connection(), now: r.clock.now() });
  return { explicit, header, request, key: sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce })) };
}

// The recorded approval of the job's Deliverable CREATE: `replace(change)` gives its lines the request whose content `change` edits,
// with the approval hash recomputed so the ledger stays hash-valid; `restore()` puts the original ledger back.
function deliverableApproval(r, jobId) {
  const path = join(r.files.dataDirectory, APPROVAL_LEDGER), original = readFileSync(path, 'utf8'), lines = original.split('\n');
  const isDeliverable = (line) => { const content = line ? JSON.parse(JSON.parse(line).requestBytes ?? '{}').content : null; return content?.jobId === jobId && content.artifactKind === 'Deliverable'; };
  const approved = lines.find((line) => isDeliverable(line) && JSON.parse(line).decision === 'approved');
  assert.ok(approved, 'the Deliverable CREATE has a recorded approval');
  const { approvalHash, requestBytes } = JSON.parse(approved);
  return {
    restore: () => writeFileSync(path, original),
    replace: (change) => {
      const request = JSON.parse(requestBytes);
      change(request.content);
      const bytes = JSON.stringify(request);
      writeFileSync(path, lines.map((line) => (line && JSON.parse(line).approvalHash === approvalHash ? JSON.stringify({ ...JSON.parse(line), approvalHash: sha256Hex(bytes), requestBytes: bytes }) : line)).join('\n'));
    },
  };
}
