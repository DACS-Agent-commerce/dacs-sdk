// The explicit resume of a withheld seller or buyer Vet CREATE on the context route, over the production seller host in its
// orchestrator Vet mode. Each Vet is withheld by re-applying the client's purchase hold as the node answers its confirmation.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_RESUME_HEADER, signExplicitCreateResume, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { buyer } from './helpers/protocol-fixture.mjs';
import { PAST_LEASE_MS, REOPEN_POINTS, approvedLines, assertRefusedBeforeRegister, assertResumeSent, assertWithheld, atReopen, decisionLines, forkResumeChild, ownKeyWorld, resumeHostWorld, resumeJob, resumeSnapshot, sharedFiles } from './helpers/seller-resume-host-world.mjs';

// The kit's modules load after the helpers, which set up the client's purchase admission first.
const { createExplicitResume } = await import('../src/dacs/explicit-resume.mjs');
const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');
const { sellerContextScopeHash } = await import('../src/dacs/seller-transport-auth.mjs');
const { losingNode, passWindow, spendNumber } = await import('./helpers/lost-write-node.mjs');
const { withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');

const RESUME_TEST = { timeout: 300_000 };
// The first wait between two confirmations of the same signed CREATE; each later one is twice as long.
const CONFIRMATION_WAIT_MS = 600_000;
const PROOF_LIFETIME_MS = 30_000;
// The two Vets the orchestrator writes for a job, in their order: the seller's own, then the buyer's.
const VETS = Object.freeze([
  { name: 'seller Vet', party: (r) => r.world.signer.claim },
  { name: 'buyer Vet', party: () => buyer.claim },
]);
const vetAddress = (r, jobId, vet) => compositeVerificationAddress(jobId, vet.party(r));

// A new job whose first context request withholds `vet`, then a wait past that attempt's lease. Resolves the accepted request's body,
// the Vet's address and its withheld signed CREATE.
async function withheldVet(r, jobId, vet) {
  const address = vetAddress(r, jobId, vet);
  const { answer, body } = await r.firstContext(jobId, { withhold: address });
  const retained = await assertWithheld(r, jobId, answer, address);
  const pending = await r.send(PATHS.context, jobId, body);
  assert.deepEqual([pending.status, pending.body.error], [503, 'seller_effect_pending'], `the accepted admission keeps its attempt running: ${JSON.stringify(pending.body)}`);
  r.clock.advance(PAST_LEASE_MS);
  return { address, body, retained };
}

// Sends the explicit context resume of `vet`'s withheld CREATE at `address` (by default the accepted `body` with a valid proof) and
// asserts what a successful one does: the present context answer, one broadcast byte-equal to the withheld CREATE, no new confirmation
// or signature of it (the seller Vet's resume leads to one signature, the buyer's Vet), exactly one new approval decision for the
// recorded bytes, and a readback of the Vet that reads it present. Resolves the answer.
async function assertResumed(r, jobId, vet, { address, body, retained }, send = () => r.send(PATHS.context, jobId, body, { resume: true, address })) {
  const snapshot = await resumeSnapshot(r, jobId, address);
  const answer = await send();
  assert.deepEqual([answer.status, answer.body.disposition], [200, 'present'], JSON.stringify(answer.body));
  await assertResumeSent(r, jobId, address, retained, snapshot, { signedAfter: vet.party(r) === r.world.signer.claim ? 1 : 0 });
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: 'CompositeVerificationRecord' });
  assert.equal(read.status, 'present', 'the Vet reads back');
  return answer;
}

test('in the host\'s orchestrator Vet mode, a first context request whose seller Vet CREATE is withheld as the node answers its confirmation fails its provider on its own, and its retained SDK anchor step is one orchestrator reconciliation can take over: the hold refuses the broadcast pass before any dispatch is recorded, so the history is signed, confirm-started and confirm-acknowledged only, never transmitted, zero broadcasts', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t), jobId = resumeJob(200), address = vetAddress(r, jobId, VETS[0]);
  const { answer } = await r.firstContext(jobId, { withhold: address });
  assert.equal(answer.status >= 400, true, `the first context request fails: ${JSON.stringify(answer.body)}`);
  // Measured: the hold re-applied as the node answers the confirmation refuses the pass before it records a dispatch, so the history
  // holds the acknowledged confirmation and no dispatch-started or dispatch-withheld record.
  const states = (await r.history(jobId, address)).map((record) => record.state);
  assert.deepEqual(states, ['signed', 'confirm-started', 'confirm-acknowledged'], 'the re-applied hold refused the broadcast pass before it recorded a dispatch');
  assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
  assert.deepEqual(r.broadcasts(jobId, address), [], 'nothing was broadcast');
  assert.deepEqual((await r.world.port.artifactAnchor.withheldCreates({ jobId })).map((candidate) => candidate.logicalAddress), [address]);
});

test('through the context route over the real host in orchestrator Vet mode, a re-hold-withheld seller Vet and buyer Vet each keep the accepted admission running; an ordinary recovery or one with a refused proof sends nothing, and the next context request remains held or returns the stored refusal', RESUME_TEST, async (t) => {
  const deployment = windowDeployment(t);
  for (const [index, vet] of VETS.entries()) {
    const r = await ownKeyWorld(t, { vetResume: true, deployment });
    const jobId = resumeJob(205 + index);
    const { address, body, retained } = await withheldVet(r, jobId, vet);
    const before = r.effects();
    await assertWithheld(r, jobId, await r.send(PATHS.context, jobId, body), address);
    assert.deepEqual(r.effects(), before, `${vet.name}: an ordinary recovery sends nothing`);
    r.clock.advance(PAST_LEASE_MS);
    await assertRefusedBeforeRegister(r, jobId, await r.send(PATHS.context, jobId, body, { resume: { hash: 'f'.repeat(64) }, address }), 'explicit_resume_mismatch', before, { address });
    r.clock.advance(PAST_LEASE_MS);
    await assertWithheld(r, jobId, await r.send(PATHS.context, jobId, body), address);
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, vet, { address, body, retained });
  }
});

test('for each seller and buyer Vet, on a live accepted recovery attempt under its job effect mutex, a lane-hook action minted by the real wire verifier with a signed agreementHash different from the accepted row\'s contextScopeHash is consumed at admit and then refuses explicit_resume_mismatch at the anchor before registration; a separately changed accepted-row binding or scope hash refuses at the provider before admit with the proof unconsumed; both send nothing; matching re-hold route recovery answers 200, the next readback reads present and the job-resume pass broadcasts the retained transaction once', RESUME_TEST, async (t) => {
  const deployment = windowDeployment(t);
  for (const [index, vet] of VETS.entries()) {
    // The capability's resume member as the test composes it: the live route calls it from its recovery attempt's `run` callback with
    // that attempt's `writable` check and `signal`, the accepted row's scope hash and the request's own admission. With `change` set,
    // the next call goes on to the real provider changed by it; each admission the provider uses is counted.
    let change = null, r = null, jobId = null, address = null;
    const admitted = [], attempts = [];
    const vetResume = (provider) => async (given, options) => {
      if (change === null) return provider.resumeWithheldVet(given, options);
      const next = change;
      change = null;
      const changed = await next(given, options);
      const admitResume = (...args) => { admitted.push(changed.label); return (changed.admitResume ?? options.admitResume)(...args); };
      attempts.push({ label: changed.label, writable: options.writable(), aborted: options.signal?.aborted === true });
      return provider.resumeWithheldVet(changed.body ?? given, { ...options, expectedAgreementHash: changed.expectedAgreementHash ?? options.expectedAgreementHash, admitResume });
    };
    r = await ownKeyWorld(t, { vetResume, deployment });
    jobId = resumeJob(210 + index);
    const withheld = await withheldVet(r, jobId, vet), { body, retained } = withheld;
    address = withheld.address;
    const before = r.effects(), signatures = await r.signatures(jobId, address);
    // The buyer signs a context request under another scope hash and a proof for it; the real verifier admits that proof for its own
    // request. The route's live call to the provider then carries this admission, while the accepted row, its binding and the retained
    // Vet are unchanged: a correctly signed action for another scope reaches the live provider hook.
    let other = null;
    change = async (given) => {
      other = await mintContextProof(r, jobId, given, address, { agreementHash: 'e'.repeat(64) });
      return { label: 'another scope', admitResume: other.explicit.admitterFor({ header: other.header, request: other.request, delegation: null }) };
    };
    r.clock.advance(PAST_LEASE_MS);
    await assertRefusedBeforeRegister(r, jobId, await r.send(PATHS.context, jobId, body, { resume: true, address }), 'explicit_resume_mismatch', before, { address, consumed: false });
    assert.equal(change, null, `${vet.name}: the provider was called`);
    assert.deepEqual(attempts, [{ label: 'another scope', writable: true, aborted: false }], `${vet.name}: the live attempt was current when the action reached the hook`);
    assert.deepEqual(admitted, ['another scope'], `${vet.name}: the action was admitted at the hook`);
    assert.equal(r.ledgerHas(other.key), true, `${vet.name}: the action's proof was consumed`);
    assert.deepEqual(await r.signatures(jobId, address), signatures, `${vet.name}: nothing was signed`);
    // A separately changed accepted row: the route passes another scope hash, or the request binds another buyer bundle than the row.
    const changes = [
      { label: 'another row scope hash', next: () => ({ label: 'another row scope hash', expectedAgreementHash: 'e'.repeat(64) }) },
      { label: 'another row binding', next: (given) => { const scope = { ...given.scope, buyerBundleHash: 'c'.repeat(64) }; return { label: 'another row binding', body: { ...given, scope }, expectedAgreementHash: sellerContextScopeHash(scope) }; } },
    ];
    for (const { label, next } of changes) {
      admitted.length = 0;
      change = async (given, options) => next(given, options);
      r.clock.advance(PAST_LEASE_MS);
      await assertRefusedBeforeRegister(r, jobId, await r.send(PATHS.context, jobId, body, { resume: true, address }), 'explicit_resume_mismatch', before, { address, consumed: false });
      assert.equal(change, null, `${vet.name}: the provider was called (${label})`);
      assert.deepEqual(admitted, [], `${vet.name}: no proof was admitted (${label})`);
    }
    r.clock.advance(PAST_LEASE_MS);
    await assertResumed(r, jobId, vet, { address, body, retained });
  }
});

test('for each seller and buyer Vet, while its CREATE is withheld a new seller CREATE is refused indeterminate; after one authorized re-hold resume, a repeat, a fresh-proof retry after refusal and two concurrent explicit recoveries register and broadcast no second transaction and make no new signature', RESUME_TEST, async (t) => {
  const deployment = windowDeployment(t);
  for (const [index, vet] of VETS.entries()) {
    const r = await ownKeyWorld(t, { vetResume: true, deployment });
    const jobId = resumeJob(215 + index);
    const { address, body, retained } = await withheldVet(r, jobId, vet);
    // The next seller CREATE, another job's Vet, is refused as indeterminate while this one is withheld.
    const other = await r.firstContext(resumeJob(220 + index));
    assert.deepEqual([other.answer.status, other.answer.body.error], [503, 'operation_uncertain'], `${vet.name}: another job's Vet CREATE is refused while one is withheld: ${JSON.stringify(other.answer.body)}`);
    assert.deepEqual(r.broadcasts(jobId, address), [], `${vet.name}: nothing of the withheld Vet was sent`);
    r.clock.advance(PAST_LEASE_MS);
    // A fresh proof after a refusal: the refused one named another operation and was used up; the withheld CREATE is still unsent.
    await assertRefusedBeforeRegister(r, jobId, await r.send(PATHS.context, jobId, body, { resume: { hash: 'f'.repeat(64) }, address }), 'explicit_resume_mismatch', r.effects(), { address });
    r.clock.advance(PAST_LEASE_MS);
    const signatures = signatureCount(r), snapshot = await resumeSnapshot(r, jobId, address);
    const answers = await Promise.all([r.send(PATHS.context, jobId, body, { resume: true, address }), r.send(PATHS.context, jobId, body, { resume: true, address })]);
    // The job's effect mutex runs one recovery at a time: the other answers the first one's stored outcome.
    assert.deepEqual(answers.map((answer) => answer.status), [200, 200], `${vet.name}: both concurrent recoveries answer the one outcome: ${JSON.stringify(answers.map((answer) => answer.body))}`);
    // The concurrent pair registered one send: one broadcast, one new approval decision and no new signature of the Vet.
    const resumedWrites = vet.party(r) === r.world.signer.claim ? 1 : 0;
    await assertResumeSent(r, jobId, address, retained, snapshot, { signedAfter: resumedWrites });
    r.clock.advance(PAST_LEASE_MS);
    const after = { decisions: decisionLines(r, address).length, signatures: await r.signatures(jobId, address), effects: r.effects() };
    const repeat = await r.send(PATHS.context, jobId, body, { resume: true, address });
    assert.equal(repeat.status, 200, `${vet.name}: a repeat answers the stored outcome: ${JSON.stringify(repeat.body)}`);
    assert.equal(r.ledgerHas(repeat.proof), false, `${vet.name}: a repeat uses no proof`);
    assert.deepEqual(r.broadcasts(jobId, address), [retained], `${vet.name}: still one broadcast`);
    assert.deepEqual([decisionLines(r, address).length, await r.signatures(jobId, address), r.effects()], [after.decisions, after.signatures, after.effects], `${vet.name}: the repeat asked, signed, confirmed and sent nothing`);
    assert.equal(signatureCount(r), signatures + resumedWrites, `${vet.name}: the resumed Vet was not signed again (only the buyer Vet the seller Vet's resume leads to)`);
  }
});

// A context recovery without the header answers 503 seller_stopped with cause explicit_resume_required and sends nothing; a header on a
// first contact is ignored; a capability without the Vet members compensates the failed start as today; a proof for another route
// refuses with the wire's code as its cause; none transmits.
async function recoveryAnswers(t) {
  const r = await ownKeyWorld(t, { vetResume: true }), jobId = resumeJob(225);
  const { address, body } = await withheldVet(r, jobId, VETS[0]);
  const before = r.effects();
  await assertWithheld(r, jobId, await r.send(PATHS.context, jobId, body), address);
  r.clock.advance(PAST_LEASE_MS);
  const otherRoute = await r.send(PATHS.context, jobId, body, { resume: { path: PATHS.payments }, address });
  assert.deepEqual([otherRoute.status, otherRoute.body.error, otherRoute.buyerClass], [503, 'seller_stopped', 'suspended'], JSON.stringify(otherRoute.body));
  assert.equal(typeof otherRoute.body.cause === 'string' && otherRoute.body.cause !== 'explicit_resume_required', true, `the wire's own code is the cause: ${otherRoute.body.cause}`);
  assert.deepEqual(r.effects(), before, 'nothing was sent');

  // A header on a first contact is ignored: another world, with nothing withheld, answers the context and uses no proof.
  const fresh = await ownKeyWorld(t, { vetResume: true }), freshJob = resumeJob(226), { http } = fresh.world.driver;
  const issued = await http.challenge(freshJob);
  const first = await http.context(freshJob, issued.body.sessionNonce, { headers: { [DACS_SELLER_RESUME_HEADER]: 'A'.repeat(43) } });
  assert.deepEqual([first.status, first.body.disposition], [200, 'present'], JSON.stringify(first.body));
  assert.deepEqual(fresh.ledgerFiles(), [], 'the header was not verified or used');

  // Without the Vet members the failed start ends its admission: a later request gets the signed refusal of a closed admission.
  const plain = await ownKeyWorld(t), plainJob = resumeJob(227), plainAddress = vetAddress(plain, plainJob, VETS[0]);
  const failed = await plain.firstContext(plainJob, { withhold: plainAddress });
  assert.notEqual(failed.answer.body.cause, 'explicit_resume_required', `no withheld answer without the members: ${JSON.stringify(failed.answer.body)}`);
  plain.clock.advance(PAST_LEASE_MS);
  const closed = await plain.send(PATHS.context, plainJob, failed.body);
  assert.deepEqual([closed.status, closed.body.error], [409, 'context_admission_closed'], `the compensated admission is closed: ${JSON.stringify(closed.body)}`);
  assert.deepEqual(plain.broadcasts(plainJob, plainAddress), [], 'nothing was broadcast');
}

test('in manual approval mode, an explicit context resume of a withheld seller Vet, and separately of a withheld buyer Vet, asks the operator to approve the retained bytes again: a declined approval answers 503 seller_stopped with cause approval_required and sends nothing, and an approved one sends the identical retained transaction once and records one new approved ledger line for those exact bytes', RESUME_TEST, async (t) => {
  const deployment = windowDeployment(t);
  for (const [index, vet] of VETS.entries()) {
    let operatorSays = true;
    const r = await ownKeyWorld(t, { vetResume: true, deployment, operator: async () => operatorSays });
    const jobId = resumeJob(250 + index);
    const { address, body, retained } = await withheldVet(r, jobId, vet);
    const [first, ...others] = approvedLines(r, address);
    assert.deepEqual(others, [], `${vet.name}: the withheld attempt's own approval is the one recorded for its CREATE`);
    operatorSays = false;
    r.clock.advance(CONFIRMATION_WAIT_MS);
    const before = r.effects();
    const declined = await r.send(PATHS.context, jobId, body, { resume: true, address });
    assert.deepEqual([declined.status, declined.body.error, declined.body.cause], [503, 'seller_stopped', 'approval_required'], `${vet.name}: ${JSON.stringify(declined.body)}`);
    assert.deepEqual(r.effects(), before, `${vet.name}: nothing was confirmed or broadcast without a new approval`);
    assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
    assert.equal(approvedLines(r, address).length, 1, `${vet.name}: the declined ask recorded no approval`);
    operatorSays = true;
    r.clock.advance(2 * CONFIRMATION_WAIT_MS);
    await assertWithheld(r, jobId, await r.send(PATHS.context, jobId, body), address);
    r.clock.advance(PAST_LEASE_MS);
    // The resume asks once more and the operator approves: one new approved line for the exact bytes of the first approval.
    await assertResumed(r, jobId, vet, { address, body, retained });
    const [, second, ...rest] = approvedLines(r, address);
    assert.deepEqual(rest, [], `${vet.name}: one new approval was recorded`);
    assert.deepEqual([second.requestBytes, second.approvalHash], [first.requestBytes, first.approvalHash], `${vet.name}: it approves the same exact bytes`);
  }
});

test('for each seller and buyer Vet, a release of the job\'s context that begins while its explicit resume awaits the node, at the first node request after the reopen recorded its dispatch and at the reopen\'s final authority read, and a sweep of the job at that final read, revoke that resume: its last check before the broadcast refuses and nothing is sent for the ended context', RESUME_TEST, async (t) => {
  const observed = [], expected = [], deployment = windowDeployment(t);
  const cases = [...REOPEN_POINTS.map((point) => ({ point, end: 'release' })), { point: 'authority', end: 'sweep' }];
  for (const [index, vet] of VETS.entries()) {
    for (const [at, { point, end }] of cases.entries()) {
      let provider = null, ending = null;
      const r = await ownKeyWorld(t, { deployment, vetResume: (composed) => { provider = composed; return composed.resumeWithheldVet; } });
      const jobId = resumeJob(270 + 3 * index + at);
      const { address, body } = await withheldVet(r, jobId, vet);
      r.clock.advance(CONFIRMATION_WAIT_MS);
      const before = r.effects();
      // The release or sweep revokes the job's running work as it is called; its durable end completes on its own.
      const armed = await atReopen(r, jobId, address, point, () => { ending = end === 'release' ? provider.release({ jobId }) : provider.sweep((ended) => ended === jobId); });
      let answer;
      try { answer = await r.send(PATHS.context, jobId, body, { resume: true, address }); } finally { armed.remove(); }
      await ending?.catch(() => {});
      observed.push({ vet: vet.name, point, end, ended: armed.fired(), answer: [answer.status, answer.body.error], proofUsed: r.ledgerHas(answer.proof), broadcasts: r.effects().broadcastTx - before.broadcastTx });
      expected.push({ vet: vet.name, point, end, ended: true, answer: [503, 'operation_uncertain'], proofUsed: true, broadcasts: 0 });
    }
  }
  assert.deepEqual(observed, expected);
});

// A Vet withheld by an operator stop in a child-process host, an admission ended by the host's startup sweep and a direct request's
// admission fenced by the running sweep each refuse an explicit context resume after restart as an ended admission, with the proof
// unused; none transmits.
async function endedAdmissions(t) {
  const observed = [];
  // The stop: a child process writes KILL as the node answers the seller Vet's confirmation, reports, and is killed.
  const shared = sharedFiles(t), stoppedJob = resumeJob(240);
  const child = await forkResumeChild(t, 'vet-stop', shared, { jobId: stoppedJob });
  assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], child.stderr);
  const { stopped, kept, states, body: stoppedBody } = child.report;
  assert.equal(stopped, true, 'KILL was written as the node answered the seller Vet\'s confirmation');
  assert.ok(Array.isArray(states) && !states.includes('broadcast-started'), `the stopped history: ${JSON.stringify(states)}`);
  // The operator clears KILL and the host starts again over the child's files.
  rmSync(join(shared.files.dataDirectory, 'KILL'));
  const afterStop = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile, kept, vetResume: true });
  observed.push({ case: 'operator stop', ...await closedResume(afterStop, stoppedJob, stoppedBody, vetAddress(afterStop, stoppedJob, VETS[0])) });

  // The startup sweep of a restarted host ends the running admission of a re-hold-withheld Vet.
  const swept = await ownKeyWorld(t, { vetResume: true }), sweptJob = resumeJob(241);
  const sweptVet = await withheldVet(swept, sweptJob, VETS[0]);
  await swept.restart();
  observed.push({ case: 'startup sweep', ...await closedResume(swept, sweptJob, sweptVet.body, sweptVet.address) });

  // The running host's sweep timer fires once the admission's attempt lease has ended; the host waits for that sweep as it closes.
  const timer = sweepTimer(t);
  const running = await ownKeyWorld(t, { vetResume: true }), runningJob = resumeJob(242);
  const runningVet = await withheldVet(running, runningJob, VETS[0]);
  timer.fire();
  await running.restart();
  observed.push({ case: 'running sweep', ...await closedResume(running, runningJob, runningVet.body, runningVet.address) });
  assert.equal(timer.fired(), 1);
  // The sweep compensated each admission, so the recovery gets the host's answer to an ended context admission, before any proof is
  // read: a 409 context_admission_closed.
  const closed = { answer: [409, 'context_admission_closed'], proofUsed: false, broadcasts: 0 };
  assert.deepEqual(observed, ['operator stop', 'startup sweep', 'running sweep'].map((name) => ({ case: name, ...closed })));
}

test('a context recovery without the header answers 503 seller_stopped with cause explicit_resume_required and sends nothing; a header on a first contact is ignored; a Vet withheld by an operator stop in a child process, an admission ended by the host\'s startup sweep and a direct request\'s admission fenced by the running sweep refuse 409 context_admission_closed after restart with the proof unconsumed; a capability without the Vet members compensates the failed start; a proof for another route refuses with the wire\'s code as its cause; none transmits', { timeout: 1_200_000 }, async (t) => {
  await recoveryAnswers(t);
  await endedAdmissions(t);
});

// ---- a Vet CREATE that may have left: the same signed request goes on with the attempt that sent it -------------------------------

// The job's context row, the outcome it settled with and its slot, as the host's store keeps them.
const rowOf = (r, jobId) => withDatabase(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), (db) => {
  const { state, contextOutcome = null } = JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId).record);
  return [state, contextOutcome, db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(jobId).state];
});
// What a job made the seller do so far: the node's confirmations and broadcasts of each Vet CREATE, the seller Vet's first, and the wallet's
// transaction signatures since `from`.
const madeFor = (r, jobId, from) => [...VETS.map((vet) => [r.confirms(jobId, vetAddress(r, jobId, vet)).length, r.broadcasts(jobId, vetAddress(r, jobId, vet)).length]), signatureCount(r) - from];
const UNDECIDED = [503, 'operation_uncertain'];

/**
 * The first context request of a new job, whose CREATE of `vet` the node takes but whose broadcast answer is lost, so that nothing shows
 * whether it landed. `send()` posts that same signed request (again), `land()` lets the CREATE land, and `spend()` has another transaction
 * use its account number.
 */
async function lostVetAnswer(r, jobId, vet) {
  const address = vetAddress(r, jobId, vet), { http } = r.world.driver, from = signatureCount(r);
  let sent = null;
  // A CREATE that did not land reads as unknown, and the node pages the wallet's whole history.
  losingNode(r, { next: 'lands' });
  const stop = r.world.addReply((row) => {
    const call = row.body?.params?.[0], transaction = call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null;
    if (transaction?.content?.data?.[1]?.metadata?.logicalAddress !== address) return undefined;
    sent = structuredClone(transaction);
    return Promise.reject(new Error('TEST the broadcast answer was lost'));
  });
  const issued = await http.challenge(jobId), signed = await http.signContext(jobId, issued.body.sessionNonce);
  const send = async () => { const { status, body } = await http.post(PATHS.context, signed); return [status, body.error ?? body.disposition]; };
  assert.deepEqual(await send(), UNDECIDED);
  stop();
  assert.deepEqual((await r.world.port.artifactAnchor.withheldCreates({ jobId, history: 'earlier-possible' })).map((create) => create.logicalAddress), [address]);
  const land = () => { r.node.applied.set(sent.hash, sent); r.node.nonce = sent.content.nonce; r.node.save(); };
  const spend = () => spendNumber(r.node, sent.content.from);
  return { address, send, land, spend, made: () => madeFor(r, jobId, from) };
}

test('a first context request whose Vet CREATE may have left keeps its row and slot: the same signed request only reads until the CREATE has landed, then goes on to its answer, with the signatures and writes of a plain start', RESUME_TEST, async (t) => {
  for (const [index, vet] of VETS.entries()) {
    const r = await resumeHostWorld(t), plainJob = resumeJob(250 + index), jobId = resumeJob(255 + index), from = signatureCount(r);
    assert.equal((await r.firstContext(plainJob)).answer.status, 200);
    const plain = madeFor(r, plainJob, from), ended = rowOf(r, plainJob);
    const { send, land, made } = await lostVetAnswer(r, jobId, vet), first = made();
    assert.deepEqual(rowOf(r, jobId), ['running', null, 'live'], vet.name);
    assert.deepEqual([await send(), made()], [UNDECIDED, first], `${vet.name}: a repeat signs and sends nothing`);
    land();
    assert.deepEqual([await send(), made(), rowOf(r, jobId)], [[200, 'present'], plain, ended], vet.name);
  }
});

test('once another transaction used the account number of a Vet CREATE that may have left, only the proof that this CREATE can never run ends the start on its next repeat: nothing is signed or sent in its place, the slot is released, and a later repeat is refused as an ended job', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t, { deployment: windowDeployment(t) }), jobId = resumeJob(260), { send, spend, made } = await lostVetAnswer(r, jobId, VETS[0]);
  spend();
  const first = made();
  await passWindow(r.node, async () => assert.deepEqual([await send(), made(), rowOf(r, jobId)], [UNDECIDED, first, ['running', null, 'live']], 'the used number ends nothing'));
  // The seller's next write, of another job, proves that the earlier CREATE can never run as it settles it.
  const next = await r.firstContext(resumeJob(261));
  assert.equal(next.answer.status, 200, JSON.stringify(next.answer.body));
  const before = made();
  assert.deepEqual([before.slice(0, 2), rowOf(r, jobId)], [[[1, 1], [0, 0]], ['running', null, 'live']]);
  assert.deepEqual([await send(), made(), rowOf(r, jobId)], [UNDECIDED, before, ['aborted', null, 'released']]);
  assert.deepEqual([await send(), made()], [[409, 'context_admission_closed'], before]);
});

test('a seller killed between the save of its Vet CREATE and its send, and between the send and the save of its answer, signs and sends nothing for that job after the restart: the startup sweep ends the row, whose slot is released only on proof', RESUME_TEST, async (t) => {
  const cuts = [
    { name: 'before the send', at: 'confirmTx', lands: false, sent: 0, row: ['compensating', null, 'live'] },
    { name: 'sent, not landed', at: 'broadcastTx', lands: false, sent: 1, row: ['compensating', null, 'live'] },
    { name: 'sent and landed', at: 'broadcastTx', lands: true, sent: 1, row: ['settled', 'none', 'released'] },
  ];
  for (const [index, { name, at, lands, sent, row }] of cuts.entries()) {
    const shared = sharedFiles(t), jobId = resumeJob(265 + index), child = await forkResumeChild(t, 'vet-die', shared, { jobId, at, lands });
    assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], child.stderr);
    const { signed, kept, effects } = child.report;
    assert.deepEqual(effects, { confirmTx: 1, broadcastTx: sent }, name);
    const r = await resumeHostWorld(t, { files: shared.files, stateFile: shared.stateFile, kept });
    assert.deepEqual(rowOf(r, jobId), row, name);
    const { status, body } = await r.world.driver.http.post(PATHS.context, signed);
    assert.deepEqual([status, body.error], [409, 'context_admission_closed'], name);
    assert.deepEqual([r.effects(), signatureCount(r), rowOf(r, jobId)], [effects, 0, row], name);
  }
});

// How often the running host sweeps unfinished context rows (host.mjs).
const SWEEP_INTERVAL_MS = 60_000;

// Keeps the running host's admission sweep timer. `fire()` runs it as the timer would; `fired()` counts the runs.
function sweepTimer(t) {
  const callbacks = [], setInterval = globalThis.setInterval;
  let runs = 0;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) callbacks.push(callback); return setInterval(callback, ms, ...rest); });
  return { fire: () => { runs++; callbacks.at(-1)(); }, fired: () => runs };
}

// After the attempt's lease, sends a context recovery of `jobId`'s accepted `body` with an explicit resume of the Vet at `address`,
// and resolves its answer, whether its proof was used and the broadcasts it made.
async function closedResume(r, jobId, body, address) {
  r.clock.advance(PAST_LEASE_MS);
  const before = r.effects();
  const answer = await r.send(PATHS.context, jobId, body, { resume: true, address });
  return { answer: [answer.status, answer.body.error], proofUsed: r.ledgerHas(answer.proof), broadcasts: r.effects().broadcastTx - before.broadcastTx };
}

// The number of transaction signatures the host world has recorded.
const signatureCount = (r) => r.world.trace.events().filter((event) => event === 'sign').length;

// A proof the buyer signs for a new context request of `jobId` (the accepted `body`) over its withheld Vet at `address`, with the
// host's own explicit resume to verify it: `{ explicit, header, request, key }`. The request and the proof are both signed under
// `agreementHash` (the accepted scope's hash by default), so the verifier admits the proof for its request.
let minted = 0;
async function mintContextProof(r, jobId, body, address, { agreementHash = sellerContextScopeHash(body.scope) } = {}) {
  const { wire } = r.world.driver;
  const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger: createResumeProofLedger({ dataDirectory: r.files.dataDirectory }) });
  const signed = await wire.signRequest(PATHS.context, body, { jobId, agreementHash });
  const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId, path: PATHS.context,
    agreementHash, requestHash: wireRequestHash(signed.payload), nonce: Buffer.from(sha256Hex(`TEST-vet-proof-${jobId}-${++minted}`).slice(0, 32), 'hex').toString('base64url'),
    expiresAt: r.clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile, ...(await r.scope(jobId, address)) };
  const header = await signExplicitCreateResume(payload, { signer: { claim: buyer.claim, sign: buyer.signBytes }, binding: wire.binding, local: wire.connection(), now: r.clock.now() });
  return { explicit, header, request: signed.payload, key: sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce })) };
}
