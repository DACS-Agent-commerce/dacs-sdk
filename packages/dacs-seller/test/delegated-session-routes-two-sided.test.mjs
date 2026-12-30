// The delegated session routes through a real host with delegated custody, over real HTTP. Begin: the buyer proof, the challenge
// scope, reservation, the session claim, staged and signed answers and refusals, replay, restart, the in-flight request ID and the
// abort fences. Bootstrap and identity: the wallet delegation, the internal context challenge, the capability mint, their signed
// answers and refusals, the wire refusals' codes, replay, restart and the resume of a reserved row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The saved orders carry the private profile, so select that build before the SDK loads.
await import('../../../test/wire/privateProfile.mjs');
const { verifySessionAnswer } = await import('../../dacs-client/src/dacs/session-answer-proof.mjs');
const { DACS_SELLER_DISCOVERY_PATH } = await import('@kynesyslabs/dacs/wire');
const { createWireSellerContextRoute } = await import('../src/dacs/seller-context-route.mjs');
const { attemptBuyerAnswer } = await import('../src/dacs/seller-presentation.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { custodyWorld, seller } = await import('./helpers/delegated-custody-fixture.mjs');
const { testWalletSession } = await import('./helpers/kit-wallet-session.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { WireError } = await import('@kynesyslabs/dacs/wire');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { packagedDeploymentRecordEnd } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');
const { challengeWorld } = await import('./helpers/challenge-route-fixture.mjs');
const { keyRows, withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');
const { BEGIN_PATH, BOOTSTRAP_PATH, IDENTITY_PATH, LIFETIME_MS, beginWorld, buyer, jobOf } = await import('./helpers/delegated-session-routes-world.mjs');
const { enrollment } = await import('./helpers/kit-wallet-session.mjs');
const { fetchAsHost, rawExchange, requestText } = await import('./helpers/listener-host.mjs');
const { testWallet } = await import('./helpers/protocol-fixture.mjs');
const { saveTwoSidedOrder } = await import('./helpers/saved-two-sided-order.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const OTHER = testWallet(13);
const SKEW_MS = 600_000;
const DAY_MS = 86_400_000;
const LARGEST_BEGIN_BYTES = 3298;
const live = () => new AbortController().signal;
const once = (run) => { let used = false; return (...args) => { if (used) return undefined; used = true; return run(...args); }; };
const fail = (message) => () => { throw new Error(`TEST ${message}`); };
const refused = (code, status) => (error) => error?.code === code && error.status === status;
const without = (value, member) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== member));
// The Listing terms a challenge scope may get wrong, each as an edit of a valid scope.
const TERM_EDITS = [
  ['source', (s) => ({ ...s, source: 'TEST-other-source' })],
  ['wallet', (s) => ({ ...s, wallet: addressForClaim(OTHER.claim) })],
  ['payee', (s) => ({ ...s, payee: addressForClaim(OTHER.claim) })],
  ['price', (s) => ({ ...s, price: { ...s.price, amount: '2' } })],
  ['rail', (s) => ({ ...s, rail: { ...s.rail, railVersion: 2 } })],
];
const refusedTerms = { challengeScope: { payee: addressForClaim(OTHER.claim) } };

function saveOrder(w, jobId) {
  withDatabase(w.path, db => saveTwoSidedOrder(db, jobId, w.clock.time));
}

async function started(t) {
  const w = await beginWorld(t);
  await w.start();
  return w;
}
async function restarted(w) {
  await w.running().close();
  await w.start();
  w.clear();
}
const toAnswer = ({ status, bodyBytes, proofHeader }) => ({ status, bytes: Buffer.from(bodyBytes), json: JSON.parse(Buffer.from(bodyBytes).toString('utf8')), header: proofHeader });
const sameAnswer = (left, right) => assert.deepEqual([right.status, right.bytes, right.header], [left.status, left.bytes, left.header]);
function assertUnsigned(answer, status, code) {
  assert.equal(answer.status, status);
  assert.equal(answer.json.error, code);
  assert.equal(answer.header, null);
}
function assertSignedRefusal(w, body, answer, code, path = BEGIN_PATH) {
  assert.equal(answer.status, 409);
  assert.equal(answer.bytes.toString('utf8'), canonicalize({ error: code, message: w.stores.at(-1).REFUSAL_MESSAGES[code] }));
  assert.ok(w.signedFor(body, answer, path), 'the seller signed the refusal for these request bytes');
}
const refusalRequest = (body) => ({ requestId: body.requestId, method: 'POST', path: BEGIN_PATH, route: BEGIN_PATH, bodyHash: sha256Hex(canonicalize(body)), wireBodyHash: null,
  jobId: null, buyer: null, seller: null, listingPin: null, contextScopeHash: null, agreementHash: null, nonce: null, expiresAt: null, generation: null });
const successRequest = (w, body) => ({ ...refusalRequest(body), jobId: body.scope.jobId, buyer: body.scope.buyer, seller: w.seller, listingPin: body.scope.listingPin,
  contextScopeHash: body.scope.contextScopeHash, expiresAt: body.scope.expiresAt });
const assertNothingKept = (w, requestId) => {
  assert.equal(w.row(requestId), null);
  assert.equal(w.count('reservePreCapability'), 0);
  assert.equal(w.count('sessions.begin'), 0);
};
const kill = (w) => writeFileSync(join(w.dataDirectory, 'KILL'), '');
// The error `pending` rejects with, or null when it resolves; the rejection is handled as soon as the request starts.
const settled = (pending) => pending.then(() => null, (error) => error);

// Begins job 1 under two request IDs: the second reserves while the first is between its reservation and its staging, so the first
// holds the job and the second loses the held-job index when it stages.
async function raceForJob(w) {
  const first = w.body({ requestId: 'TEST-begin-1' }), second = w.body({ requestId: 'TEST-begin-2' });
  let pending = null;
  w.faults.before['sessions.begin'] = once(() => { pending = w.handle(second, live()); });
  const firstAnswer = await w.post(first);
  return { first, second, firstAnswer, secondAnswer: toAnswer(await pending) };
}

// Leaves `body`'s row reserved and nothing else, as a process killed right after the reservation does, then restarts the host.
async function reservedThenRestarted(w, body) {
  w.faults.after.reservePreCapability = once(fail('killed after the reservation'));
  assertUnsigned(await w.post(body), 503, 'seller_session_unavailable');
  assert.equal(w.row(body.requestId).state, 'reserved');
  await restarted(w);
}

const HOUR_MS = 3_600_000;
const SIGNED_LIFETIME_MS = 30_000;
const postBootstrap = (w, body, options = {}) => w.post(body, { ...options, path: BOOTSTRAP_PATH });
const postIdentity = (w, body, options = {}) => w.post(body, { ...options, path: IDENTITY_PATH });
const counts = (w, ...names) => names.map(w.count);
const table = (w, name) => withDatabase(w.path, (db) => db.prepare(`SELECT * FROM ${name}`).all());
const capabilities = (w) => table(w, 'seller_delegated_capabilities');
const nonces = (w) => table(w, 'kit_challenges');
const generation = (w, jobId) => w.running().sessions.state(jobId).generation;
/** `actor` begins job `n`; returns its session: `begin` (body and `answer`), the session `claim` and the buyer's `delegation` to it. */
async function session(w, n = 1, { lifetimeMs, scope = {}, challengeScope = {}, actor = buyer } = {}) {
  saveOrder(w, jobOf(n));
  const begin = w.body({ requestId: `TEST-begin-${n}`, jobId: jobOf(n), scope, challengeScope, actor });
  const answer = await w.post(begin);
  assert.equal(answer.status, 200);
  const { claim } = answer.json;
  return { n, jobId: jobOf(n), begin, beginAnswer: answer, claim, delegation: w.delegation({ claim, jobId: jobOf(n), lifetimeMs, actor }) };
}
const bootstrapBody = (s, { requestId = `TEST-bootstrap-${s.n}`, scope = s.begin.scope, claim = s.claim, delegation = s.delegation } = {}) => ({ requestId, scope, claim, delegation });
const identityBody = (w, s, { requestId = `TEST-identity-${s.n}`, scope = s.begin.scope, sessionNonce = s.nonce, delegation = s.delegation,
  bundle = w.bundle({ sessionNonce }) } = {}) => ({ requestId, scope, claim: s.claim, sessionNonce, delegation, buyerIdentityBundle: bundle });
/** Session `n`, bootstrapped: `bootstrapBody`, its signed `bootstrap` answer and the `nonce`. */
async function bootstrapped(w, n = 1, options = {}) {
  const s = await session(w, n, options);
  s.bootstrapBody = bootstrapBody(s);
  s.bootstrap = await postBootstrap(w, s.bootstrapBody);
  assert.equal(s.bootstrap.status, 200, s.bootstrap.bytes.toString('utf8'));
  s.nonce = s.bootstrap.json.sessionNonce;
  return s;
}
// A session whose challenge scope's generated time falls outside the seller's window one second after its begin.
async function lateSession(w, n) {
  const s = await session(w, n, { challengeScope: { generatedAt: w.clock.time - SKEW_MS + 1000 } });
  w.clock.time += 2000;
  return { ...s, delegation: w.delegation({ claim: s.claim, jobId: s.jobId }) };
}
// The fifteen request fields a bootstrap or identity answer of session `s` stores for `body` at `path`, before its nonce and expiry.
const routeRequest = (w, s, body, path) => ({ ...successRequest(w, s.begin), requestId: body.requestId, path, route: path, bodyHash: sha256Hex(canonicalize(body)),
  expiresAt: null });
const assertNoStagedRow = (w, requestId) => assert.ok([undefined, 'reserved'].includes(w.row(requestId)?.state), 'nothing staged');
// Posts `body` with the session-answer signer failing once: 503 with no success body and the row answer-pending. Then, after a restart
// when `restart`, the same request completes that row once, with no second challenge or mint.
async function completedAfterSignerFailure(w, path, body, { restart = false } = {}) {
  w.faults.before.signer = once(fail('signer unavailable'));
  const failed = await w.post(body, { path });
  assertUnsigned(failed, 503, 'seller_session_answer_unavailable');
  assert.ok(!/sessionNonce|capability/.test(failed.bytes.toString('utf8')), 'no success body');
  const pending = w.row(body.requestId);
  assert.equal(pending.state, 'answer-pending');
  if (restart) await restarted(w);
  w.clear();
  const answer = await w.post(body, { path });
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer, path));
  assert.deepEqual(answer.json.request, pending.request);
  assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability', 'signer'), [0, 0, 1]);
  return answer;
}

// The sixteen wire refusals bootstrap answers with their own code and status.
const WIRE_REFUSALS = [['peer_delegation_invalid', 401], ['peer_delegation_signature_invalid', 401], ['peer_signature_invalid', 401], ['peer_delegation_expired', 408],
  ['peer_expired', 408], ['peer_delegation_mismatch', 409], ['tp1_profile_missing', 409], ['tp1_profile_revision_missing', 409], ['tp1_profile_revision_unknown', 409],
  ['tp1_profile_mismatch', 409], ['tp1_participant_profile_mismatch', 500], ['tp1_authority_required', 500], ['tp1_connection_unverified', 500],
  ['tp1_binding_required', 500], ['tp1_local_binding_changed', 500], ['wire_input_invalid', 500]];



function useStates(w, s) {
  const challenge = nonces(w).find((row) => row.nonce === s.nonce);
  const use = table(w, 'seller_delegated_challenge_use').find((row) => row.nonce === s.nonce);
  return [challenge.state, use.state, JSON.parse(challenge.failure)?.code];
}
const openUse = ['issued', 'issued', undefined];


test('a route with no saved evaluation can issue a challenge and leaves the first answer retryable', async (t) => {
  const { store, clock } = await custodyWorld(t), now = () => clock.time, ledger = store.challenges;
  const listing = fixtureListing(seller, { now: now() }), savedEvaluation = null;
  const route = createWireSellerContextRoute({ listing, store, ledger, savedEvaluation, capacity: store.boundCapacity,
    wire: { journal: {}, admitPresentation() {}, bindPlannedAgreementReader() {} }, coordinator: { reserveCoordinated() {} },
    provider: { resolveBuyer() {}, bindRetainedScope: () => ({ sellerBundlePresentedBy: seller.claim }) },
    admissionTransaction: { begin() {}, addAcceptanceHook() {}, admissionRecord: () => null },
    assertBuyerAccess() {}, knownJob: null, ready: () => true, stopped: () => false, now, monotonicNow: now, trackContextWork() {} });
  assert.equal(typeof route.handleContext, 'function');
  const request = { jobId: jobOf(1), buyer: buyer.claim }, challengeScopeHash = sha256Hex('scope');
  const evaluationInputs = canonicalize({ ...request, challengeScopeHash, profile: FIXTURE_PROFILE });
  const authorization = { evaluationInputs, assertStillLive() {} };
  const { sessionNonce: nonce } = ledger.issue(request, challengeScopeHash, authorization);
  const input = { ...request, nonce, challengeScopeHash, presentationHash: sha256Hex('presentation'), path: 'context' };
  assert.throws(() => attemptBuyerAnswer(ledger, input, {}, { seller: seller.claim, savedEvaluation }), refused('session_admission_unavailable', 503));
  assert.equal(ledger.retained(nonce).state, 'issued');
  assert.equal(ledger.issue(request, challengeScopeHash).sessionNonce, nonce);
});

test('a started host answers discovery and serves the session routes', async (t) => {
  const w = await started(t);
  const response = await fetchAsHost()(w.running().url + DACS_SELLER_DISCOVERY_PATH);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).payload.ready, true);
  const body = w.body(), answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
});

test('a refused begin signs the same refusal again for the same request ID and bytes', async (t) => {
  const w = await started(t);
  saveOrder(w, jobOf(1));
  const body = w.body(refusedTerms);
  const first = await w.post(body);
  assertSignedRefusal(w, body, first, 'context_scope_invalid');
  sameAnswer(w, body, first, await w.post(body));
  assert.equal(w.count('signer'), 2);
});

test('a completed begin signs the same status and body again after restart', async (t) => {
  const w = await started(t);
  saveOrder(w, jobOf(1));
  const body = w.body();
  const answer = await w.post(body);
  await restarted(w);
  sameAnswer(w, body, answer, await w.post(body));
  assert.equal(w.count('signer'), 1);
});
for (const first of ['scope', 'delegation']) {
  test(`all three routes check the earlier ${first} end on repeats and after restart`, async (t) => {
    const w = await started(t), start = w.clock.time, end = start + 120_000;
    const s = await bootstrapped(w, 1, { scope: { expiresAt: first === 'scope' ? end : end + 60_000 }, lifetimeMs: first === 'scope' ? 180_000 : 120_000 });
    const identity = identityBody(w, s), minted = await postIdentity(w, identity);
    assert.equal(minted.status, 200);
    const answers = [[BEGIN_PATH, s.begin, s.beginAnswer], [BOOTSTRAP_PATH, s.bootstrapBody, s.bootstrap], [IDENTITY_PATH, identity, minted]];
    const rows = () => table(w, 'seller_delegated_answers'), before = rows();
    for (const restart of [false, true]) {
      if (restart) await restarted(w);
      for (const [path, body, original] of answers) {
        const [status, code] = path === BEGIN_PATH ? [400, 'seller_session_request_invalid']
          : [408, first === 'scope' ? 'seller_session_expired' : 'peer_delegation_expired'];
        w.clock.time = end - 1;
        w.clear();
        const fresh = await w.post(body, { path });
        sameAnswer(w, body, original, fresh, path);
        assert.equal(JSON.parse(fresh.header).issuedAt, end - 1);
        assert.equal(w.count('signer'), 1);
        w.faults.before.signer = once(() => { w.clock.time = end; });
        assertUnsigned(await w.post(body, { path }), status, code);
        assert.equal(w.count('signer'), 2);
        assert.deepEqual(rows(), before);
        assertUnsigned(await w.post(body, { path }), status, code);
        assert.deepEqual(counts(w, 'signer', 'completeAnswerRow', 'sessions.begin', 'challengeOnWire', 'mintCapability'), [2, 0, 0, 0, 0]);
        assert.deepEqual(rows(), before);
      }
    }
  });
}

test('after three hours a new begin clears expired sessions without a challenge and keeps live and challenged sessions', async (t) => {
  const w = await started(t), sessions = w.running().sessions;
  const expired = await session(w, 1);
  const active = await session(w, 2, { scope: { expiresAt: w.clock.time + DAY_MS } });
  const challenged = await bootstrapped(w, 3);
  sessions.sweep();
  const check = ({ jobId, begin }, kept) => {
    assert.equal(w.row(begin.requestId) !== null, kept, `answer for ${jobId}`);
    assert.equal(sessions.state(jobId) !== null, kept, `key for ${jobId}`);
    assert.equal(sessions.reports().items.some((row) => row.jobId === jobId), kept, `report for ${jobId}`);
  };
  w.clock.time += 3 * HOUR_MS - 1;
  await session(w, 4);
  check(expired, true);
  w.clock.time += 1;
  await session(w, 5);
  check(expired, false);
  check(active, true);
  check(challenged, true);
});

test('identity consumes the challenge when a different presenter proves control', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  w.clear();
  const body = identityBody(w, s, { bundle: w.bundle({ sessionNonce: s.nonce, actor: OTHER }) });
  let staged = null;
  w.faults.before.signer = once(() => { staged = w.row(body.requestId); });
  const answer = await postIdentity(w, body);
  assertSignedRefusal(w, body, answer, 'peer_context_mismatch', IDENTITY_PATH);
  assert.equal(staged.state, 'answer-pending');
  assert.deepEqual(counts(w, 'mintCapability', 'signDelegatedRequest', 'signer'), [0, 0, 1]);
  assert.deepEqual([capabilities(w).length, generation(w, s.jobId)], [0, 0]);
  const row = w.row(body.requestId);
  assert.deepEqual([row.state, row.outcome, row.bodyBytes, row.proofHeader], ['completed', 'refusal', answer.bytes, answer.header]);
  assert.deepEqual(useStates(w, s), ['failed', 'consumed', 'context_challenge_mismatch']);
  const retry = identityBody(w, s, { requestId: 'TEST-identity-retry' });
  assertSignedRefusal(w, retry, await postIdentity(w, retry), 'seller_session_request_conflict', IDENTITY_PATH);
  const valid = identityBody(w, await bootstrapped(w, 2), { requestId: 'TEST-identity-valid' });
  assert.equal((await postIdentity(w, valid, { headers: { 'x-dacs-buyer': OTHER.claim } })).status, 200, 'a header naming another buyer changes nothing');
});

test('admitted refusals retain the delegation end through restart', async (t) => {
  const w = await started(t);
  const late = await lateSession(w, 2), boot = bootstrapBody(late);
  const refused = await postBootstrap(w, boot);
  assertSignedRefusal(w, boot, refused, 'context_generated_at', BOOTSTRAP_PATH);
  const s = await bootstrapped(w, 1, { lifetimeMs: 120_000 });
  const identity = identityBody(w, s, { bundle: w.bundle({ sessionNonce: s.nonce, actor: OTHER }) });
  const mismatch = await postIdentity(w, identity);
  assertSignedRefusal(w, identity, mismatch, 'peer_context_mismatch', IDENTITY_PATH);
  const rows = () => table(w, 'seller_delegated_answers'), before = rows();
  await restarted(w);
  for (const [path, body, answer] of [[IDENTITY_PATH, identity, mismatch], [BOOTSTRAP_PATH, boot, refused]]) {
    const end = body.delegation.payload.expiresAt;
    assert.equal(before.find((row) => row.requestId === body.requestId).delegation_expires_at, end);
    w.clock.time = Math.min(end, body.scope.expiresAt) - 1;
    sameAnswer(w, body, answer, await w.post(body, { path }), path);
    w.faults.before.signer = once(() => { w.clock.time += 1; });
    assertUnsigned(await w.post(body, { path }), 408, path === IDENTITY_PATH ? 'peer_delegation_expired' : 'seller_session_expired');
    assert.deepEqual(rows(), before);
  }
});

test('bootstrap and identity answers get a new proof after a seller restart', async (t) => {
  const w = await started(t);
  const late = await lateSession(w, 2);
  const lateBody = bootstrapBody(late);
  const lateAnswer = await postBootstrap(w, lateBody);
  assertSignedRefusal(w, lateBody, lateAnswer, 'context_generated_at', BOOTSTRAP_PATH);
  const s = await bootstrapped(w);
  const refusal = identityBody(w, s, { requestId: 'TEST-identity-refused', bundle: w.bundle({ sessionNonce: s.nonce, actor: OTHER }) });
  const refusedAnswer = await postIdentity(w, refusal);
  const identity = identityBody(w, s);
  const minted = await postIdentity(w, identity);
  await restarted(w);
  sameAnswer(w, lateBody, lateAnswer, await postBootstrap(w, lateBody), BOOTSTRAP_PATH);
  sameAnswer(w, s.bootstrapBody, s.bootstrap, await postBootstrap(w, s.bootstrapBody), BOOTSTRAP_PATH);
  sameAnswer(w, refusal, refusedAnswer, await postIdentity(w, refusal), IDENTITY_PATH);
  sameAnswer(w, identity, minted, await postIdentity(w, identity), IDENTITY_PATH);
  assert.equal(w.count('signer'), 4);
  const otherDelegation = w.delegation({ claim: s.claim, jobId: s.jobId, lifetimeMs: LIFETIME_MS - 1 });
  assertUnsigned(await postBootstrap(w, { ...s.bootstrapBody, delegation: otherDelegation }), 409, 'seller_session_request_conflict');
  const otherBundle = w.bundle({ sessionNonce: s.nonce, change: { presentedAt: 1 } });
  assertUnsigned(await postIdentity(w, { ...identity, buyerIdentityBundle: otherBundle }), 409, 'seller_session_request_conflict');
  const next = await session(w, 3);
  next.nonce = (await completedAfterSignerFailure(w, BOOTSTRAP_PATH, bootstrapBody(next))).json.sessionNonce;
  await completedAfterSignerFailure(w, IDENTITY_PATH, identityBody(w, next));
});

test('begin, bootstrap and identity sign the same answers again after 61 seconds and across restart', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const identity = identityBody(w, s), minted = await postIdentity(w, identity);
  assert.equal(minted.status, 200);
  const answers = [[BEGIN_PATH, s.begin, s.beginAnswer], [BOOTSTRAP_PATH, s.bootstrapBody, s.bootstrap], [IDENTITY_PATH, identity, minted]];
  const rows = answers.map(([, body]) => w.row(body.requestId));
  w.clear();
  for (const restart of [false, true]) {
    if (restart) await restarted(w);
    w.clock.time += 61_000;
    for (const [path, body, answer] of answers) {
      const again = await w.post(body, { path });
      sameAnswer(w, body, answer, again, path);
      verifySessionAnswer({ header: again.header, status: again.status, bodyBytes: again.bytes, requestBytes: Buffer.from(canonicalize(body)),
        requestId: body.requestId, path, endpoint: w.listing.seller.publicEndpoint, seller: w.seller, now: () => w.clock.time });
      assert.equal(JSON.parse(again.header).issuedAt, w.clock.time);
    }
    assert.deepEqual(answers.map(([, body]) => w.row(body.requestId)), rows);
    assert.deepEqual(counts(w, 'signer', 'challengeOnWire', 'mintCapability', 'sessions.begin', 'signDelegatedRequest', 'completeAnswerRow'), [3, 0, 0, 0, 0, 0]);
    assert.deepEqual([w.rows().length, nonces(w).length, capabilities(w).length], [3, 1, 1]);
  }
});

test('the delegated identity route reserves room for an open code across a restart', async (t) => {
  const w = await started(t), s = await bootstrapped(w);
  const bad = identityBody(w, s, { sessionNonce: sha256Hex('unknown') });
  for (let i = 0; i < 20; i++) assertUnsigned(await postIdentity(w, bad), 409, 'seller_session_request_conflict');
  assertUnsigned(await postIdentity(w, bad), 503, 'refused_message_limit');
  await restarted(w);
  assertUnsigned(await postIdentity(w, bad), 503, 'refused_message_limit');
  const good = identityBody(w, s);
  assert.equal((await postIdentity(w, good)).status, 200);
  assert.equal(capabilities(w).length, 1);
  assertUnsigned(await postIdentity(w, good), 503, 'refused_message_limit');
});

test('another presenter and a late answer preserve a previously minted capability', async (t) => {
  const w = await started(t), s = await bootstrapped(w, 1, { scope: { expiresAt: w.clock.time + HOUR_MS }, lifetimeMs: 2 * HOUR_MS });
  assert.equal((await postIdentity(w, identityBody(w, s))).status, 200);
  const before = [nonces(w), table(w, 'seller_delegated_challenge_use'), capabilities(w)];
  const other = identityBody(w, s, { requestId: 'TEST-other', bundle: w.bundle({ sessionNonce: s.nonce, actor: OTHER }) });
  assertSignedRefusal(w, other, await postIdentity(w, other), 'peer_context_mismatch', IDENTITY_PATH);
  w.clock.time = before[0][0].expiresAt;
  const late = identityBody(w, s, { requestId: 'TEST-late' });
  assertSignedRefusal(w, late, await postIdentity(w, late), 'seller_session_request_conflict', IDENTITY_PATH);
  assert.deepEqual([nonces(w), table(w, 'seller_delegated_challenge_use'), capabilities(w)], before);
});

test('a late presentation with an invalid signature leaves both rows open', async (t) => {
  const w = await started(t), s = await bootstrapped(w, 1, { scope: { expiresAt: w.clock.time + HOUR_MS }, lifetimeMs: 2 * HOUR_MS });
  w.clock.time = nonces(w)[0].expiresAt;
  const body = identityBody(w, s, { bundle: w.bundle({ sessionNonce: s.nonce, signWith: OTHER }) });
  assertUnsigned(await postIdentity(w, body), 409, 'buyer_bundle_unauthenticated');
  assert.deepEqual(useStates(w, s), openUse);
});

test('the presenting buyer can include another claim without a second signature', async (t) => {
  const w = await started(t), s = await bootstrapped(w);
  const bundle = w.bundle({ sessionNonce: s.nonce, change: { claims: [{ ref: buyer.claim }, { ref: OTHER.claim }] } });
  assert.equal((await postIdentity(w, identityBody(w, s, { bundle }))).status, 200);
  assert.equal(capabilities(w).length, 1);
});

test('an unsupported identity consumes only its own issued bundle nonce', async (t) => {
  const w = await started(t);
  const kinds = [{ kind: 'siwd', address: 'a', message: 'm', signature: 's' }, { kind: 'session-key', key: 'k', signature: 's' },
    { kind: 'sr1-root', rootClaim: buyer.claim, aggregateSignature: 's' }];
  for (const [i, presentation] of kinds.entries()) {
    const s = await bootstrapped(w, i + 1);
    const bundle = { ...w.bundle({ sessionNonce: s.nonce }), presentation };
    for (const sessionNonce of [undefined, sha256Hex('other')]) {
      const bad = { ...bundle, sessionNonce };
      if (sessionNonce === undefined) delete bad.sessionNonce;
      const body = identityBody(w, s, { bundle: bad, requestId: `TEST-wrong-${i}-${Number(!!sessionNonce)}` });
      assertUnsigned(await postIdentity(w, body), 400, 'seller_session_presentation_invalid');
      assert.deepEqual(useStates(w, s), openUse);
    }
    const body = identityBody(w, s, { bundle }), answer = await postIdentity(w, body);
    assertSignedRefusal(w, body, answer, 'unsupported', IDENTITY_PATH);
    assert.deepEqual(useStates(w, s), ['failed', 'consumed', 'unsupported']);
    sameAnswer(w, body, answer, await postIdentity(w, body), IDENTITY_PATH);
  }
  assert.equal(capabilities(w).length, 0);
});

test('expiry during mint and a closed ledger consume the session use without a capability', async (t) => {
  const w = await started(t);
  for (const [index, state] of ['failed', 'attempted', 'issued'].entries()) {
    const s = await bootstrapped(w, index + 1, { scope: { expiresAt: w.clock.time + HOUR_MS }, lifetimeMs: 2 * HOUR_MS });
    if (state === 'issued') {
      w.faults.before.mintCapability = once(() => { w.clock.time = s.bootstrap.json.expiresAt; });
    } else withDatabase(w.path, (db) => db.prepare('UPDATE kit_challenges SET state = ? WHERE nonce = ?').run(state, s.nonce));
    const body = identityBody(w, s);
    assertSignedRefusal(w, body, await postIdentity(w, body), 'seller_session_request_conflict', IDENTITY_PATH);
    assert.deepEqual(useStates(w, s), state === 'issued' ? ['failed', 'consumed', 'context_challenge_expired'] : [state, 'consumed', undefined]);
  }
  assert.equal(capabilities(w).length, 0);
});

test('identity consumes the use when a challenge binding changes during mint', async (t) => {
  const w = await started(t);
  const changes = [['jobId', jobOf(4)], ['buyer', OTHER.claim], ['challengeScopeHash', sha256Hex('other scope')]];
  saveOrder(w, jobOf(4)); // the job that the changed row names is another two-sided order
  for (const [i, [column, value]] of changes.entries()) {
    const s = await bootstrapped(w, i + 1), body = identityBody(w, s);
    w.faults.before.mintCapability = once(() => withDatabase(w.path, (db) => {
      assert.equal(db.prepare(`UPDATE kit_challenges SET ${column} = ? WHERE nonce = ?`).run(value, s.nonce).changes, 1);
    }));
    const answer = await postIdentity(w, body);
    assertSignedRefusal(w, body, answer, 'seller_session_request_conflict', IDENTITY_PATH);
    assert.equal(useStates(w, s)[1], 'consumed');
    await restarted(w);
    sameAnswer(w, body, answer, await postIdentity(w, body), IDENTITY_PATH);
    assert.equal(useStates(w, s)[1], 'consumed');
    assert.equal(capabilities(w).length, 0);
  }
});

test('identity preserves a challenge failure committed between presentation and mint', async (t) => {
  const w = await started(t), s = await bootstrapped(w), body = identityBody(w, s);
  const failure = JSON.stringify({ code: 'context_challenge_mismatch', status: 409, at: w.clock.time });
  w.faults.before.mintCapability = once(() => withDatabase(w.path, (db) => {
    assert.equal(db.prepare("UPDATE kit_challenges SET state = 'failed', failure = ? WHERE nonce = ? AND state = 'issued'").run(failure, s.nonce).changes, 1);
  }));
  const answer = await postIdentity(w, body);
  assertSignedRefusal(w, body, answer, 'seller_session_request_conflict', IDENTITY_PATH);
  assert.deepEqual(useStates(w, s), ['failed', 'consumed', 'context_challenge_mismatch']);
  await restarted(w);
  sameAnswer(w, body, answer, await postIdentity(w, body), IDENTITY_PATH);
  assert.equal(capabilities(w).length, 0);
});

test('a failed identity refusal leaves both rows open until the refusal commits', async (t) => {
  const w = await started(t), s = await bootstrapped(w);
  const bundle = w.bundle({ sessionNonce: s.nonce, actor: OTHER }), body = identityBody(w, s, { bundle });
  w.faults.after.consumeUseOnAttempt = once((_args, callback) => (...call) => { callback(...call); throw new Error('test rollback'); });
  assertUnsigned(await postIdentity(w, body), 503, 'seller_session_unavailable');
  assert.deepEqual(useStates(w, s), openUse);
  assert.equal(w.row(body.requestId).state, 'reserved');
  await restarted(w);
  const answer = await postIdentity(w, body);
  assertSignedRefusal(w, body, answer, 'peer_context_mismatch', IDENTITY_PATH);
  assert.deepEqual(useStates(w, s), ['failed', 'consumed', 'context_challenge_mismatch']);
  await restarted(w);
  sameAnswer(w, body, answer, await postIdentity(w, body), IDENTITY_PATH);
  assert.equal(w.count('signer'), 1, 'the replay carries one new proof');
});

test('delegated status follows the two-sided start clock through restart and the next purchase', async (t) => {
  let profile;
  const world = await beginWorld(t, { routeOptions(options) {
    profile = options.wire.binding.profile;
    return { ...options, twoSided: true };
  } }, 4);
  const w = { ...world, delegation: input => world.delegation({ ...input, payload: { profile } }) };
  const options = { participantImplementations: enrollment([buyer.claim, OTHER.claim]) };
  await w.start(options);
  const wait = async () => (await (await fetchAsHost()(`${w.running().url}/status`, { method: 'GET' })).json()).nextStartFreeInMs;
  assert.equal(await wait(), 0);
  const first = await bootstrapped(w);
  const interval = 1_125_000;
  const body = bootstrapBody(await session(w, 2, { actor: OTHER, scope: { expiresAt: w.clock.time + HOUR_MS },
    lifetimeMs: HOUR_MS, challengeScope: { generatedAt: w.clock.time + interval / 2 } }));
  assertUnsigned(await postBootstrap(w, body), 429, 'context_challenge_limit');
  sameAnswer(w, first.bootstrapBody, first.bootstrap, await postBootstrap(w, first.bootstrapBody), BOOTSTRAP_PATH);
  await w.running().close();
  await w.start(options);
  assert.equal(await wait(), 1_140_000);
  w.clock.time += interval - 1;
  assertUnsigned(await postBootstrap(w, body), 429, 'context_challenge_limit');
  w.clock.time++;
  assert.equal(await wait(), 0);
  assert.equal((await postBootstrap(w, body)).status, 200);
  assert.equal(nonces(w).length, 2);
});

test('a busy host resumes the same bootstrap at the next free start and replays completed answers', async (t) => {
  for (const [limit, burst, interval, hint] of [[4, 1, 1_125_000, 1_140_000], [12, 3, 450_000, 480_000]]) {
    const w = await beginWorld(t, {}, limit, { twoSided: true });
    const actors = Array.from({ length: burst + 1 }, (_, n) => testWallet(30 + n));
    const options = { participantImplementations: enrollment(actors.map((actor) => actor.claim)) };
    await w.start(options);
    const status = async () => (await fetchAsHost()(`${w.running().url}/status`, { method: 'GET' })).json();
    assert.equal((await status()).nextStartFreeInMs, 0);
    const first = await bootstrapped(w, 1, { actor: actors[0] });
    for (let n = 2; n <= burst; n++) await bootstrapped(w, n, { actor: actors[n - 1] });
    // Both asks must be within ten minutes of the same signed time.
    const last = await session(w, burst + 1, { actor: actors[burst], scope: { expiresAt: w.clock.time + HOUR_MS },
      lifetimeMs: HOUR_MS, challengeScope: { generatedAt: w.clock.time + Math.floor(interval / 2) } });
    const body = bootstrapBody(last);
    w.clear();
    assertUnsigned(await postBootstrap(w, body), 429, 'context_challenge_limit');
    assert.deepEqual(counts(w, 'signDelegatedRequest', 'challengeOnWire', 'signer'), [0, 0, 0]);
    assert.equal(w.row(body.requestId).state, 'reserved');
    assert.equal(nonces(w).length, burst);
    sameAnswer(w, first.bootstrapBody, first.bootstrap, await postBootstrap(w, first.bootstrapBody), BOOTSTRAP_PATH);
    const identity = identityBody(w, first, { bundle: w.bundle({ sessionNonce: first.nonce, actor: actors[0] }) });
    assert.equal((await postIdentity(w, identity)).status, 200);
    await w.running().close();
    await w.start(options);
    assert.equal((await status()).nextStartFreeInMs, hint);
    w.clock.time += interval - 1;
    assertUnsigned(await postBootstrap(w, body), 429, 'context_challenge_limit');
    w.clock.time++;
    assert.equal((await postBootstrap(w, body)).status, 200);
    assert.equal(nonces(w).length, burst + 1);
    await w.running().close();
  }
});

test('bootstrap checks the buyer balance before signing and accepts the exact price', async (t) => {
  const w = await beginWorld(t);
  const reads = [];
  let amount;
  const { walletSession } = testWalletSession({ testBalance(address) { reads.push(address); return amount; } });
  await w.start({ walletSession });
  const s = await session(w), body = bootstrapBody(s), price = s.begin.challengeScope.price.amountOs;
  w.clear();
  assertUnsigned(await postBootstrap(w, body), 503, 'seller_session_unavailable');
  amount = String(BigInt(price) - 1n);
  assertUnsigned(await postBootstrap(w, body), 429, 'context_challenge_limit');
  assert.equal(nonces(w).length, 0);
  assert.deepEqual(counts(w, 'signDelegatedRequest', 'challengeOnWire', 'signer'), [0, 0, 0]);
  amount = price;
  const started = await postBootstrap(w, body);
  assert.equal(started.status, 200);
  amount = '0';
  sameAnswer(w, body, started, await postBootstrap(w, body), BOOTSTRAP_PATH);
  const open = await postBootstrap(w, bootstrapBody(s, { requestId: 'TEST-open-again' }));
  assert.equal(open.json.sessionNonce, started.json.sessionNonce);
  assert.equal(nonces(w).length, 1);
  assert.deepEqual(reads, Array(3).fill(addressForClaim(buyer.claim)));
});

test('the issue transaction refuses a late nonce after a bootstrap timeout', async (t) => {
  const w = await beginWorld(t, {}, 4);
  await w.start();
  const body = bootstrapBody(await session(w));
  const entered = Promise.withResolvers();
  w.faults.before.challengeOnWire = once((_wire, input) => {
    entered.resolve(input.onIssueWithin);
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ended = assert.rejects(w.handle(body, live(), BOOTSTRAP_PATH), refused('seller_session_unavailable', 503));
  const stage = await entered.promise;
  t.mock.timers.tick(30_000);
  await ended;
  t.mock.timers.reset();
  assert.throws(() => stage({}, null), refused('seller_session_unavailable', 503));
  assert.equal(w.row(body.requestId).state, 'reserved');
  assert.equal(nonces(w).length, 0);
  assert.equal((await postBootstrap(w, body)).status, 200);
  assert.equal(nonces(w).length, 1);
});
