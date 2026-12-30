// The seller's explicit resume of a withheld CREATE: the one-use admit over the wire's verifier and the durable proof ledger, the
// verified action, the job-resume pass context, and the anchor's comparison of an action with the retained CREATE it selects.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, signExplicitCreateResume, wireRequestHash } from '@kynesyslabs/dacs/wire';
// First, so that every artifact anchor the kit modules below assemble records its runCreate inputs.
import { runCreateInputs } from './helpers/anchor-run-create-spy.mjs';

const { windowDeployment } = await import('./helpers/asked-line-deployment.mjs');
const { JOB, NOW, buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { T0, privateDataDirectory, replayNode } = await import('./helpers/seller-node-wallet-world.mjs');
const { walletSessionWorld } = await import('./helpers/seller-wallet-session-world.mjs');
const { wireBuyer } = await import('./helpers/wire-buyer.mjs');
const { listingResumeWorld } = await import('./helpers/seller-withheld-world.mjs');
const { createExplicitResume, isResumeAction } = await import('../src/dacs/explicit-resume.mjs');
const { refusedBeforeRegister } = await import('../src/devnet-demo/artifact-anchor.mjs');
const { PAST_LEASE_MS, assertWithheld, ownKeyWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');
const { WRITE_FEE_CEILING_OS, jobPassContext } = await import('../src/dacs/effect-boundary.mjs');
const { createSellerCreatePass } = await import('../src/devnet-demo/create-pass.mjs');

const LISTING_PIN = Object.freeze({ listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) });
const AGREEMENT_HASH = 'e'.repeat(64), REQUEST_HASH = 'a'.repeat(64);
const SCOPE = Object.freeze({ operationId: 'demo/artifact/TEST-operation', lane: 'TEST-seller-lane', hash: 'f'.repeat(64) });
const signerOf = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });
const nonceOf = (n) => Buffer.from(sha256Hex(`TEST-explicit-resume-${n}`).slice(0, 32), 'hex').toString('base64url');
const proofKey = (payload) => sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce }));

// A buyer that signs commitment requests and resume proofs for them, and a host-side explicit resume over a counting durable ledger.
async function resumeWorld(t) {
  const wire = await wireBuyer({ buyer: signerOf(buyer), seller: signerOf(seller), listingPin: LISTING_PIN, clock: () => NOW });
  const dataDirectory = privateDataDirectory(t), ledger = createResumeProofLedger({ dataDirectory }), claims = [];
  await ledger.init();
  const counted = { claim: (...args) => { claims.push(args[0]); return ledger.claim(...args); } };
  const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: () => NOW }, ledger: counted });
  const request = async (n) => (await wire.signRequest(PATHS.commitments, { jobId: JOB }, { jobId: JOB, agreementHash: AGREEMENT_HASH, nonce: nonceOf(`request-${n}`) })).payload;
  const proof = async (payload, n, change = {}) => {
    const signed = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: seller.claim, listingPin: LISTING_PIN, jobId: JOB, path: PATHS.commitments,
      agreementHash: AGREEMENT_HASH, requestHash: wireRequestHash(payload), nonce: nonceOf(`proof-${n}`), expiresAt: NOW + 30_000, profile: wire.binding.profile, ...SCOPE, ...change };
    return { header: await signExplicitCreateResume(signed, { signer: signerOf(buyer), binding: wire.binding, local: wire.connection(), now: NOW }), key: proofKey(signed) };
  };
  return { explicit, request, proof, claims, consumed: (key) => existsSync(join(dataDirectory, 'resume-proofs', key)) };
}

test('admitterFor\'s admit verifies and claims the proof over the real wire verifier and ledger and resolves a frozen action { jobId, path, buyer, agreementHash, requestHash, operationId, lane, hash } from the verified proof; isResumeAction accepts it and refuses a copy; a second call throws explicit_resume_used without calling the verifier; a refused proof mints no action and stays unconsumed', async (t) => {
  const w = await resumeWorld(t);
  const payload = await w.request(1), { header, key } = await w.proof(payload, 1);
  const admit = w.explicit.admitterFor({ header, request: payload, delegation: null });
  assert.equal(w.consumed(key), false, 'building the admit verifies and claims nothing');
  const action = await admit();
  assert.deepEqual(action, { jobId: JOB, path: PATHS.commitments, buyer: buyer.claim, agreementHash: AGREEMENT_HASH, requestHash: wireRequestHash(payload), ...SCOPE });
  assert.ok(Object.isFrozen(action), 'the action is frozen');
  assert.equal(action.requestHash, wireRequestHash(payload), 'the action carries the hash of the request that carried the proof');
  assert.deepEqual([w.consumed(key), w.claims], [true, [key]], 'the proof is claimed once in the durable ledger');
  assert.equal(isResumeAction(action), true);
  assert.equal(isResumeAction({ ...action }), false, 'a copy is no action');
  assert.equal(isResumeAction(Object.freeze(structuredClone(action))), false, 'a frozen clone is no action');
  await assert.rejects(admit(), { code: 'explicit_resume_used', status: 409 });
  assert.deepEqual(w.claims, [key], 'the second call reached neither the verifier nor the ledger');

  // A proof bound to another request is refused by the verifier before its claim: no action, no ledger file.
  const other = await w.request(2), refused = await w.proof(other, 2);
  const misbound = w.explicit.admitterFor({ header: refused.header, request: payload, delegation: null });
  await assert.rejects(misbound(), { code: 'explicit_resume_mismatch' });
  assert.deepEqual([w.consumed(refused.key), w.claims], [false, [key]], 'the refused proof is not used up');
  const genuine = await w.explicit.admitterFor({ header: refused.header, request: other, delegation: null })();
  assert.equal(isResumeAction(genuine), true, 'the same proof, on its own request, still admits once');
});

test('jobPassContext brands a frozen job-resume context carrying { operationClass, currentAuthorization, operationId, requestHash or retainedHash, acknowledged } and refuses a resume for any other class, a hash that is not 64 lower-case hex, both or neither hash, an empty operationId or a missing acknowledged check; runCreate rejects a resume whose operationId is not its own; the real kit boundary accepts a matching job pass, while the wrapped anchor runCreate observes the verified action\'s request hash on the commitment and the retained CREATE\'s hash on Listing, each with its acknowledged check', { timeout: 300_000 }, async (t) => {
  const check = () => true, acknowledged = () => true;
  const context = jobPassContext('job-resume', check, { requestHash: REQUEST_HASH, operationId: SCOPE.operationId, acknowledged });
  assert.ok(Object.isFrozen(context));
  assert.deepEqual(context, { operationClass: 'job-resume', currentAuthorization: check, requestHash: REQUEST_HASH, operationId: SCOPE.operationId, acknowledged });
  assert.deepEqual(jobPassContext('job-resume', check, { retainedHash: SCOPE.hash, operationId: SCOPE.operationId, acknowledged }),
    { operationClass: 'job-resume', currentAuthorization: check, retainedHash: SCOPE.hash, operationId: SCOPE.operationId, acknowledged }, 'the Listing variant');
  assert.deepEqual(jobPassContext('job-resume', check), { operationClass: 'job-resume', currentAuthorization: check }, 'without a resume the context is unchanged');
  for (const [label, operationClass, resume] of [['another class', 'job-create', { requestHash: REQUEST_HASH, operationId: 'x', acknowledged }],
    ['a requestHash in upper case', 'job-resume', { requestHash: REQUEST_HASH.toUpperCase(), operationId: 'x', acknowledged }],
    ['a short requestHash', 'job-resume', { requestHash: 'a'.repeat(63), operationId: 'x', acknowledged }],
    ['both hashes', 'job-resume', { requestHash: REQUEST_HASH, retainedHash: SCOPE.hash, operationId: 'x', acknowledged }],
    ['no hash', 'job-resume', { operationId: 'x', acknowledged }],
    ['an empty operationId', 'job-resume', { requestHash: REQUEST_HASH, operationId: '', acknowledged }],
    ['no acknowledged check', 'job-resume', { requestHash: REQUEST_HASH, operationId: 'x' }],
    ['an acknowledged that is no function', 'job-resume', { requestHash: REQUEST_HASH, operationId: 'x', acknowledged: true }]]) {
    assert.throws(() => jobPassContext(operationClass, check, resume), TypeError, label);
  }

  const world = await walletSessionWorld(t);
  const { effectBoundary } = await world.finalize();
  const fences = [], passes = [];
  const session = Object.freeze({ acquireConnectionFence: async () => { fences.push('fence'); return { release() {} }; }, effectPass: (options) => ({ options }),
    runInEffectPass: async (handle, work) => { passes.push(handle.options.context); return work(); } });
  const { runCreate } = createSellerCreatePass({ effectBoundary, session, stopped: () => false, feeCeilingOs: WRITE_FEE_CEILING_OS.toString(), clock: world.options.clock });
  const op = { operationId: SCOPE.operationId, lane: 'seller-wallet', operationClass: 'job-resume', currentAuthorization: check };
  await assert.rejects(runCreate({ ...op, resume: { requestHash: REQUEST_HASH, operationId: 'demo/artifact/TEST-other', acknowledged } }, () => assert.fail('the work ran')), TypeError);
  assert.deepEqual(fences, [], 'a mismatched resume is refused before the kit fence and the session fence');
  const answer = await runCreate({ ...op, resume: { requestHash: REQUEST_HASH, operationId: SCOPE.operationId, acknowledged } }, () => 'TEST-worked');
  assert.equal(answer, 'TEST-worked', 'the real kit boundary admits a matching job-resume pass and runs its work in the session pass');
  assert.deepEqual([fences.length, passes.length], [1, 1]);
  assert.equal(passes[0].operationId, SCOPE.operationId, 'the session pass is the operation\'s own');

  // The production anchor's own runCreate, wrapped where the anchor is assembled: the commitment resume a verified action makes
  // passes that action's request hash and the operation's own id.
  const deployment = windowDeployment(t);
  const r = await ownKeyWorld(t, { deployment });
  const jobId = resumeJob(23);
  await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  r.clock.advance(2 * PAST_LEASE_MS);
  const fromCommitment = runCreateInputs.length;
  const sent = await r.commit(jobId, { resume: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const commitmentResumes = runCreateInputs.slice(fromCommitment).filter((input) => input.operationClass === 'job-resume');
  // Each resume input's own members, with its acknowledged check checked to be a function and then set aside.
  const shapeOf = ({ acknowledged: check, ...members }) => ({ ...members, acknowledged: typeof check });
  assert.deepEqual(commitmentResumes.map((input) => shapeOf(input.resume)), [{ requestHash: sent.requestHash, operationId: (await r.scope(jobId)).operationId, acknowledged: 'function' }],
    'the one commitment resume pass carries the verified action\'s request hash, its own operation id and an acknowledged check');
  // The explicit Listing resume is no verified action: its pass names the retained CREATE's hash instead of a request hash.
  let now = T0;
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
  const listing = await listingResumeWorld(t, { node, deployment: { ...deployment, clock: { now: () => now } } });
  await listing.withhold();
  now += 2 * PAST_LEASE_MS;
  const fromListing = runCreateInputs.length;
  const resumed = await listing.resume();
  assert.equal(resumed.error, undefined, resumed.error?.message);
  const listingResumes = runCreateInputs.slice(fromListing).filter((input) => input.operationClass === 'job-resume');
  assert.deepEqual(listingResumes.map((input) => shapeOf(input.resume)), [{ retainedHash: (await listing.retained()).hash, operationId: await listing.operationId(), acknowledged: 'function' }],
    'the one Listing resume pass carries the retained CREATE\'s hash, its own operation id and an acknowledged check');
});

test('resumeRetained refuses a real verified buyer proof whose signed jobId, agreementHash, route, operationId, lane or hash differs, one field at a time, from the selected retained withheld commitment CREATE; each mismatch is explicit_resume_mismatch before registration with the proof consumed and CREATE never-transmitted; an exact scoped proof registers once', { timeout: 300_000 }, async (t) => {
  const deployment = windowDeployment(t);
  const r = await ownKeyWorld(t, { deployment });
  const jobId = resumeJob(21), logicalAddress = finalityCommitmentAddress(jobId);
  const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  // Test proof matching once the retained CREATE is due for its next confirmation.
  r.clock.advance(2 * PAST_LEASE_MS);
  // The state answer's hint is the scope the buyer signs.
  const scope = (await r.state(jobId)).body.resumeHint;
  const { wire } = r.world.driver, ledger = createResumeProofLedger({ dataDirectory: r.files.dataDirectory });
  const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger });
  let n = 0;
  // An action minted by admit over the wire's verifier from a proof the buyer signed for its own request on `path` for `actionJob`.
  const mint = async ({ actionJob = jobId, path = scope.path, agreementHash = r.job(jobId).agreementHash, ...change } = {}) => {
    const signed = await wire.signRequest(path, { jobId: actionJob }, { jobId: actionJob, agreementHash, nonce: nonceOf(`s1-request-${++n}`) });
    const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId: actionJob, path,
      agreementHash, requestHash: wireRequestHash(signed.payload), nonce: nonceOf(`s1-proof-${n}`), expiresAt: r.clock.now() + 30_000, profile: wire.binding.profile,
      operationId: scope.operationId, lane: scope.lane, hash: scope.hash, ...change };
    const header = await signExplicitCreateResume(payload, { signer: signerOf(buyer), binding: wire.binding, local: wire.connection(), now: r.clock.now() });
    return { action: await explicit.admitterFor({ header, request: signed.payload, delegation: null })(), key: proofKey(payload) };
  };
  const resume = (action) => r.world.port.artifactAnchor.resumeRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord', explicit: action, currentAuthorization: () => true });
  const before = r.effects();
  for (const [label, change] of [['jobId', { actionJob: resumeJob(22) }], ['agreementHash', { agreementHash: 'd'.repeat(64) }], ['route', { path: PATHS.proposals }],
    ['operationId', { operationId: `${scope.operationId}0` }], ['lane', { lane: `${scope.lane}0` }], ['hash', { hash: 'f'.repeat(64) }]]) {
    const { action, key } = await mint(change);
    assert.equal(isResumeAction(action), true, `${label}: the wire verified the proof and minted an action`);
    const refused = await resume(action).then(() => assert.fail(`${label}: the resume resolved`), (error) => error);
    assert.equal(refused.code, 'explicit_resume_mismatch', `${label}: ${refused.message}`);
    assert.equal(refusedBeforeRegister(refused), true, `${label}: refused before registration`);
    assert.equal(r.ledgerHas(key), true, `${label}: the proof was consumed`);
    assert.deepEqual(r.effects(), before, `${label}: nothing was confirmed or broadcast`);
    assert.equal(await r.eligibility(jobId), 'never-transmitted', label);
  }
  const { action } = await mint();
  const sent = await resume(action);
  assert.equal(sent.status, 'present', 'the exact scoped proof sends the retained CREATE, which reads back present');
  assert.deepEqual(r.broadcasts(jobId), [retained], 'one broadcast of the retained CREATE');
});
