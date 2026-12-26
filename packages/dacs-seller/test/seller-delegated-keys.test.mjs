// The delegated session store over a real custody, transport store, challenge ledger and state lock: answer rows and the begin
// hold, the bootstrap callback inside the ledger's issue transaction, the challenge-use rows, the refusal rows with their bounds,
// and the capability store: mint, the command gate, the identity presentation, the Agreement bind and the bootstrap delegation.
// A restart closes the host side and opens the same files again with a new lease.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DELEGATED_COMMAND_ROUTES, delegatedCommandRoutes, sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { openDelegatedCustody, sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerContextScopeHash } from '../src/dacs/seller-transport-auth.mjs';
import { CHALLENGE_PATH, JOB as ROUTE_JOB, challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { KEY, LIFETIME_MS, NOW, PIN, buyer, custodyWorld, jobOf, seller, withDatabase } from './helpers/delegated-custody-fixture.mjs';

const BEGIN = '/dacs/v1/sessions/begin', BOOTSTRAP = '/dacs/v1/sessions/bootstrap', IDENTITY = '/dacs/v1/sessions/identity';
const MEMBERS = ['REFUSAL_MESSAGES', 'bootstrapAnswerOnIssue', 'completeAnswerRow', 'consumeChallengeUse', 'delegatedDigest', 'delegationDigest', 'readAnswerRow',
  'readFrozenBegin', 'reservePreCapability', 'stageBeginAnswer', 'stageRefusalAnswer'];
const ROW_KEYS = ['bodyBytes', 'bodyHash', 'outcome', 'proofHeader', 'request', 'requestId', 'revision', 'route', 'state', 'status'];
const SIGNATURE = Buffer.alloc(64, 7);
const DELEGATION = Object.freeze({ payload: { kind: 'TEST-delegation', jobId: jobOf(1), expiresAt: NOW + 900_000 }, signature: SIGNATURE.toString('base64url') });
// Earlier than the ledger's challenge expiry, so the bootstrap answer carries this one.
const DELEGATION_EXPIRES = NOW + 60_000;
const CONFLICT = { code: 'seller_session_request_conflict' }, INVALID = { code: 'seller_session_request_invalid' }, STOPPED = { code: 'seller_stopped' };

const hashOf = (text) => sha256Hex(`TEST ${text}`);
const changedValue = (value) => (value === null ? 'TEST-changed' : typeof value === 'number' ? value + 1 : typeof value === 'object' ? { ...value, version: 2 } : `${value}x`);
const without = (input, key) => Object.fromEntries(Object.entries(input).filter(([name]) => name !== key));

/**
 * A custody world (over `listingPin`, PIN unless given) with the session and capability stores over its handle; `restart()` closes
 * the host side and opens the same files anew.
 */
async function storeWorld(t, { dataDirectory, listingPin } = {}) {
  const w = await custodyWorld(t, { ...(dataDirectory === undefined ? {} : { dataDirectory }), ...(listingPin === undefined ? {} : { listingPin }) });
  return { ...w, answers: sellerSessionStore(w.custody.internals), capabilities: sellerCapabilityStore(w.custody.internals), lease: w.custody.hostLease,
    restart: async () => { w.close(); const next = await storeWorld(t, { dataDirectory: w.dataDirectory, listingPin }); next.clock.time = w.clock.time; return next; } };
}

const fixtureScope = (jobId, generatedAt) => ({ source: 'TEST-source', wallet: 'TEST-wallet', jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN,
  rail: { railId: 'TEST-rail', railVersion: 1 }, payee: 'TEST-payee', price: { amount: '1' }, generatedAt });
/** Job `n` with its ten-field challenge scope (the protocol fixture's parties unless `challengeScope` is given) and the pre-proposal scope bound to it. */
function jobFor(n = 1, { generatedAt = NOW, expiresAt = NOW + LIFETIME_MS, challengeScope = fixtureScope(jobOf(n), generatedAt) } = {}) {
  const { jobId, buyer: buyerClaim, seller: sellerClaim, listingPin } = challengeScope;
  const scope = { jobId, buyer: buyerClaim, seller: sellerClaim, listingPin, contextScopeHash: sellerContextScopeHash(challengeScope), expiresAt };
  return { jobId, buyer: buyerClaim, seller: sellerClaim, listingPin, expiresAt, challengeScope, scope, scopeHash: sha256Hex(canonicalize(scope)),
    challengeHash: scope.contextScopeHash };
}
const reservation = (w, job, requestId, route = BEGIN) => ({ seller: job.seller, jobId: job.jobId, buyer: job.buyer, requestId, route, bodyHash: hashOf(requestId),
  delegationHash: route === BEGIN ? null : w.answers.delegationDigest(DELEGATION), scope: job.scope, scopeHash: job.scopeHash, challengeScope: job.challengeScope, lease: w.lease });
const projection = (job, input, tail = {}) => ({ requestId: input.requestId, method: 'POST', path: input.route, route: input.route, bodyHash: input.bodyHash, wireBodyHash: null,
  jobId: job.jobId, buyer: job.buyer, seller: job.seller, listingPin: job.listingPin, contextScopeHash: job.challengeHash, agreementHash: null, nonce: null,
  expiresAt: job.expiresAt, generation: null, ...tail });
const beginSession = (w, job) => w.custody.sessions.begin({ jobId: job.jobId, buyer: job.buyer, listingPin: job.listingPin, expiresAt: job.expiresAt }).claim;
const stageInput = (w, job, input, claim, change = {}) => ({ seller: job.seller, requestId: input.requestId, claim, request: projection(job, input), expectedRevision: 1,
  lease: w.lease, ...change });
/** Reserves begin `requestId` for `job`, begins its session and stages its claim. */
function begin(w, job, requestId = 'TEST-begin-1') {
  const input = reservation(w, job, requestId);
  w.answers.reservePreCapability(input);
  const claim = beginSession(w, job);
  return { input, claim, staged: w.answers.stageBeginAnswer(stageInput(w, job, input, claim)) };
}
const baseOf = (job, input) => without(without(projection(job, input), 'nonce'), 'expiresAt');
const callbackInput = (w, job, input, change = {}) => ({ seller: job.seller, requestId: input.requestId, requestBase: baseOf(job, input),
  delegationExpiresAt: DELEGATION_EXPIRES, expectedRevision: 1, lease: w.lease, ...change });
/** Issues the job's challenge through the transport store's wrapper, with `onIssueWithin` when given. */
const issue = (w, job, onIssueWithin) => w.store.challenges.issue({ jobId: job.jobId, buyer: job.buyer }, job.challengeHash, undefined, onIssueWithin);
/** Reserves bootstrap `requestId` for a begun `job` and issues its challenge with the store's callback. */
function bootstrap(w, job, requestId = 'TEST-bootstrap-1') {
  const input = reservation(w, job, requestId, BOOTSTRAP);
  w.answers.reservePreCapability(input);
  return { input, answer: issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input))) };
}
const readRow = (w, requestId, seller_ = seller.claim) => w.answers.readAnswerRow({ seller: seller_, requestId, lease: w.lease });
const complete = (w, change = {}) => w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, seller: seller.claim, requestId: 'TEST-begin-1',
  expectedRevision: 2, proofHeader: 'TEST-proof-1', lease: w.lease, ...change }));
const consumeInput = (job, nonce, change = {}) => ({ jobId: job.jobId, nonce, seller: job.seller, buyer: job.buyer, contextScopeHash: job.challengeHash,
  consumedBy: 'TEST-identity-1', ...change });
const consume = (w, input) => w.custody.internals.transaction((tx) => w.answers.consumeChallengeUse({ tx, ...input }));
const tables = (w) => withDatabase(w.path, (db) => ({
  answers: db.prepare('SELECT * FROM seller_delegated_answers ORDER BY requestId').all(),
  uses: db.prepare('SELECT * FROM seller_delegated_challenge_use ORDER BY nonce').all(),
  challenges: db.prepare('SELECT * FROM kit_challenges ORDER BY nonce').all(),
  sessions: db.prepare('SELECT * FROM seller_delegated_keys ORDER BY jobId').all(),
  capabilities: db.prepare('SELECT * FROM seller_delegated_capabilities ORDER BY capabilityDigest').all() }));
const answerColumns = (w, requestId) => withDatabase(w.path, (db) => db.prepare('SELECT * FROM seller_delegated_answers WHERE requestId = ?').get(requestId));
const writeSql = (w, sql, ...args) => withDatabase(w.path, (db) => db.prepare(sql).run(...args));
/** Asserts `work` throws `expected` and leaves every table as it was. */
function unchanged(w, work, expected) {
  const before = tables(w);
  assert.throws(work, expected);
  assert.deepEqual(tables(w), before);
}

const REFUSED = 'context_scope_invalid', RETENTION_MS = 600_000;
const ROW_INVALID = { code: 'seller_session_row_invalid' }, CAPACITY = { code: 'seller_session_refusal_capacity' }, MESSAGE = { code: 'seller_session_refusal_message' };
const MESSAGES = { context_scope_invalid: 'The context scope is not acceptable.', context_generated_at: 'The context scope time is outside the allowed window.',
  peer_context_mismatch: 'The identity was not presented by the session buyer.', seller_session_request_conflict: 'The request conflicts with an earlier request.' };
const NO_IDENTITY = { jobId: null, buyer: null, seller: null, listingPin: null, contextScopeHash: null };
/** A request on `route` that no reservation recorded. */
const unreserved = (requestId, route = BOOTSTRAP) => ({ requestId, route, bodyHash: hashOf(requestId) });
const heldIdentity = (job) => ({ jobId: job.jobId, buyer: job.buyer, seller: job.seller, listingPin: job.listingPin, contextScopeHash: job.challengeHash });
const refusalRequest = (input, identity = NO_IDENTITY) => ({ requestId: input.requestId, method: 'POST', path: input.route, route: input.route, bodyHash: input.bodyHash,
  wireBodyHash: null, ...identity, agreementHash: null, nonce: null, expiresAt: null, generation: null });
/** The refusal of `input` (a reservation or an unreserved request) for `job`, with the fixed text of its code and no reserved revision. */
const refusalInput = (w, job, input, change = {}) => ({ seller: seller.claim, requestId: input.requestId, route: input.route, bodyHash: input.bodyHash, jobId: job.jobId,
  buyer: job.buyer, request: refusalRequest(input), status: 422, code: REFUSED, message: MESSAGES[REFUSED], expectedRevision: null, lease: w.lease, ...change });
const refuse = (w, job, input, change) => w.answers.stageRefusalAnswer(refusalInput(w, job, input, change));
const refusalBody = (code = REFUSED) => Buffer.from(canonicalize({ error: code, message: MESSAGES[code] }), 'utf8');
const sixteen = [...Array(16).keys()];

test('the session store has exactly eleven members and hashes a delegation through its one digest helper', async (t) => {
  const { answers } = await storeWorld(t);
  assert.ok(Object.isFrozen(answers));
  assert.deepEqual(Object.keys(answers).sort(), MEMBERS);
  const digest = answers.delegationDigest(DELEGATION);
  assert.equal(answers.delegationDigest({ ...DELEGATION, signature: SIGNATURE.toString('hex') }), digest, 'a hex and a base64url signature hash alike');
  assert.equal(answers.delegationDigest(DELEGATION), digest);
  assert.equal(digest, answers.delegatedDigest(Buffer.from(canonicalize(DELEGATION), 'utf8')));
  assert.notEqual(answers.delegationDigest({ ...DELEGATION, signature: Buffer.alloc(64, 8).toString('base64url') }), digest);
  assert.notEqual(answers.delegationDigest({ ...DELEGATION, payload: { ...DELEGATION.payload, expiresAt: NOW + 1 } }), digest);
  for (const bad of [{ ...DELEGATION, signature: 'TEST-not-a-signature' }, { ...DELEGATION, extra: 1 }, without(DELEGATION, 'signature'), { ...DELEGATION, payload: 'TEST' }]) {
    assert.throws(() => answers.delegationDigest(bad), INVALID);
  }
  assert.throws(() => answers.delegatedDigest('TEST bytes'), INVALID);
});

test('a begin reservation keeps the ten challenge scope fields and refuses a changed scope or hash', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  const reserved = w.answers.reservePreCapability(input);
  assert.deepEqual([reserved.state, reserved.revision], ['reserved', 1]);
  assert.equal(answerColumns(w, 'TEST-begin-1').challengeScope, canonicalize(job.challengeScope));
  assert.deepEqual(w.answers.reservePreCapability(input), reserved, 'the same reservation returns the existing row');
  const moved = jobFor(1, { generatedAt: NOW + 1 }), otherHash = { ...job.scope, contextScopeHash: hashOf('other context') };
  unchanged(w, () => w.answers.reservePreCapability({ ...input, scope: moved.scope, scopeHash: moved.scopeHash, challengeScope: moved.challengeScope }), CONFLICT);
  for (const change of [{ scopeHash: hashOf('other scope') }, { challengeScope: moved.challengeScope }, { scope: otherHash, scopeHash: sha256Hex(canonicalize(otherHash)) }]) {
    unchanged(w, () => w.answers.reservePreCapability({ ...input, ...change }), CONFLICT);
    unchanged(w, () => w.answers.reservePreCapability({ ...input, ...change, requestId: 'TEST-begin-2', bodyHash: hashOf('TEST-begin-2') }), CONFLICT);
  }
  const claim = beginSession(w, job);
  w.answers.stageBeginAnswer(stageInput(w, job, input, claim));
  const frozen = w.answers.readFrozenBegin({ seller: seller.claim, jobId: job.jobId, claim, scope: job.scope, lease: w.lease });
  assert.deepEqual(frozen.challengeScope, job.challengeScope, 'a bootstrap with the begin-proof-bound scope reads the frozen challenge scope');
});

test('a begin cut after its claim stages that claim once after a restart and replays it without beginning again', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  w.answers.reservePreCapability(input);
  const claim = beginSession(w, job);
  w = await w.restart();
  assert.equal(beginSession(w, job), claim, 'the idempotent begin gives the same claim after the restart');
  const request = projection(job, input);
  const staged = w.answers.stageBeginAnswer(stageInput(w, job, input, claim));
  assert.deepEqual(staged, { status: 200, bodyBytes: Buffer.from(canonicalize({ claim, request }), 'utf8'), revision: 2 });
  assert.deepEqual(readRow(w, 'TEST-begin-1').request, request);
  unchanged(w, () => w.answers.stageBeginAnswer(stageInput(w, job, input, buyer.claim)), CONFLICT);
  const other = jobFor(2), otherInput = reservation(w, other, 'TEST-begin-2');
  w.answers.reservePreCapability(otherInput);
  const otherClaim = beginSession(w, other);
  unchanged(w, () => w.answers.stageBeginAnswer(stageInput(w, other, otherInput, otherClaim, { expectedRevision: 2 })), CONFLICT);
  w = await w.restart();
  const before = tables(w);
  assert.deepEqual(w.answers.stageBeginAnswer(stageInput(w, job, input, claim)), staged, 'a second restart replays the same bytes');
  assert.deepEqual(readRow(w, 'TEST-begin-1').bodyBytes, staged.bodyBytes);
  assert.deepEqual(tables(w), before);
});

test('a begin request with one changed, extra or missing member is refused and leaves its reservation unchanged', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  w.answers.reservePreCapability(input);
  const claim = beginSession(w, job), request = projection(job, input);
  const cases = [...Object.keys(request).map((key) => ({ ...request, [key]: changedValue(request[key]) })), { ...request, extra: null }, without(request, 'generation')];
  assert.equal(cases.length, 17);
  for (const changed of cases) unchanged(w, () => w.answers.stageBeginAnswer(stageInput(w, job, input, claim, { request: changed })), CONFLICT);
  assert.equal(readRow(w, 'TEST-begin-1').state, 'reserved');
});

test('an answer row reads back with exactly its ten members in each state', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  assert.equal(readRow(w, 'TEST-none'), null);
  w.answers.reservePreCapability(input);
  assert.deepEqual(readRow(w, 'TEST-begin-1'), { requestId: 'TEST-begin-1', route: BEGIN, bodyHash: input.bodyHash, state: 'reserved', outcome: null, status: null,
    bodyBytes: null, request: null, revision: 1, proofHeader: null });
  const staged = w.answers.stageBeginAnswer(stageInput(w, job, input, beginSession(w, job)));
  const pending = readRow(w, 'TEST-begin-1');
  assert.deepEqual(Object.keys(pending).sort(), ROW_KEYS);
  assert.deepEqual([pending.state, pending.outcome, pending.status, pending.bodyBytes, pending.revision, pending.proofHeader], ['answer-pending', 'success', 200, staged.bodyBytes, 2, null]);
  complete(w);
  const done = readRow(w, 'TEST-begin-1');
  assert.deepEqual(Object.keys(done).sort(), ROW_KEYS);
  assert.deepEqual([done.state, done.revision, done.proofHeader], ['completed', 3, 'TEST-proof-1']);
  assert.ok(Object.isFrozen(done) && Object.isFrozen(done.request));
});

test('completing an answer row writes its header once and returns the stored answer to every later completion', async (t) => {
  const first = await storeWorld(t), job = jobFor(1), { staged } = begin(first, job);
  const answer = complete(first);
  assert.deepEqual(answer, { status: 200, bodyBytes: staged.bodyBytes, proofHeader: 'TEST-proof-1' });
  const before = tables(first);
  assert.deepEqual(complete(first, { proofHeader: 'TEST-proof-2' }), answer, 'a second completion returns the first');
  assert.deepEqual(complete(first, { expectedRevision: 7 }), answer, 'whatever revision it names');
  assert.deepEqual(tables(first), before);
  const w = await first.restart();
  assert.deepEqual([readRow(w, 'TEST-begin-1').bodyBytes, readRow(w, 'TEST-begin-1').proofHeader], [staged.bodyBytes, 'TEST-proof-1']);
  begin(w, jobFor(2), 'TEST-begin-2');
  for (const change of [{ expectedRevision: 1 }, { requestId: 'TEST-none' }]) unchanged(w, () => complete(w, { requestId: 'TEST-begin-2', ...change }), CONFLICT);
  unchanged(w, () => complete(w, { requestId: 'TEST-begin-2', lease: first.lease }), STOPPED);
  w.stop(true);
  unchanged(w, () => complete(w, { requestId: 'TEST-begin-2' }), STOPPED);
  w.stop(false);
  w.answers.reservePreCapability(reservation(w, jobFor(3), 'TEST-begin-3'));
  unchanged(w, () => complete(w, { requestId: 'TEST-begin-3', expectedRevision: 1 }), CONFLICT);
  assert.equal(complete(w, { requestId: 'TEST-begin-2' }).proofHeader, 'TEST-proof-1');
});

test('a stored request altered in the database is refused when its row is read', async (t) => {
  let w = await storeWorld(t);
  begin(w, jobFor(1));
  w = await w.restart();
  const stored = JSON.parse(answerColumns(w, 'TEST-begin-1').request);
  writeSql(w, 'UPDATE seller_delegated_answers SET request = ? WHERE requestId = ?', canonicalize({ ...stored, expiresAt: stored.expiresAt + 1 }), 'TEST-begin-1');
  assert.throws(() => readRow(w, 'TEST-begin-1'), { code: 'seller_session_row_invalid' });
  writeSql(w, 'UPDATE seller_delegated_answers SET request = ? WHERE requestId = ?', 'TEST not json', 'TEST-begin-1');
  assert.throws(() => readRow(w, 'TEST-begin-1'), { code: 'seller_session_row_invalid' });
});

test('each writer refuses a stale lease or a stopped host and writes nothing', async (t) => {
  const first = await storeWorld(t), staleLease = first.lease;
  const w = await first.restart(), job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  const refusedBoth = (work) => {
    unchanged(w, () => work(staleLease), STOPPED);
    w.stop(true);
    unchanged(w, () => work(w.lease), STOPPED);
    w.stop(false);
  };
  refusedBoth((lease) => w.answers.reservePreCapability({ ...input, lease }));
  w.answers.reservePreCapability(input);
  const claim = beginSession(w, job);
  refusedBoth((lease) => w.answers.stageBeginAnswer(stageInput(w, job, input, claim, { lease })));
  w.answers.stageBeginAnswer(stageInput(w, job, input, claim));
  const boot = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(boot);
  refusedBoth((lease) => issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, boot, { lease }))));
  assert.equal(readRow(w, 'TEST-bootstrap-1').state, 'reserved');
});

test('a bootstrap issue commits the ledger nonce and the pending answer together, and both read back after a restart', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1);
  begin(w, job);
  const { input, answer } = bootstrap(w, job);
  w = await w.restart();
  assert.deepEqual(tables(w).challenges.map((row) => [row.nonce, row.expiresAt]), [[answer.sessionNonce, answer.expiresAt]]);
  const request = projection(job, input, { nonce: answer.sessionNonce, expiresAt: Math.min(answer.expiresAt, DELEGATION_EXPIRES) });
  const row = readRow(w, input.requestId);
  assert.deepEqual(Object.keys(row).sort(), ROW_KEYS);
  assert.deepEqual([row.state, row.revision, row.request], ['answer-pending', 2, request]);
  assert.deepEqual(row.bodyBytes, Buffer.from(canonicalize({ sessionNonce: answer.sessionNonce, expiresAt: DELEGATION_EXPIRES, request }), 'utf8'));
  const columns = answerColumns(w, input.requestId);
  assert.deepEqual([columns.delegationHash, columns.delegation_expires_at], [w.answers.delegationDigest(DELEGATION), DELEGATION_EXPIRES]);
  assert.equal(issue(w, job).sessionNonce, answer.sessionNonce, 'a later issue of the same frozen scope reuses the nonce');
});

test('a committed bootstrap leaves one issued challenge use with its nonce, job, buyer, claim, scope hash and expiry after a restart', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1), { claim } = begin(w, job), { input, answer } = bootstrap(w, job);
  w = await w.restart();
  assert.deepEqual(tables(w).uses, [{ jobId: job.jobId, nonce: answer.sessionNonce, seller: seller.claim, buyer: buyer.claim, claim, contextScopeHash: job.challengeHash,
    nonceExpiresAt: answer.expiresAt, bootstrapRequestId: input.requestId, state: 'issued', consumedBy: null, revision: 1 }]);
});

test('a bootstrap callback that throws or answers a promise rolls back the nonce, the challenge use and the pending answer', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const input = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(input);
  const callback = w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input));
  unchanged(w, () => issue(w, job, (answer, db) => { callback(answer, db); throw new Error('TEST callback failure'); }), /TEST callback failure/);
  unchanged(w, () => issue(w, job, (answer, db) => { callback(answer, db); return Promise.resolve(); }), TypeError);
  assert.deepEqual([tables(w).challenges.length, tables(w).uses.length, readRow(w, input.requestId).state], [0, 0, 'reserved']);
  issue(w, job, callback);
  assert.deepEqual([tables(w).challenges.length, tables(w).uses.length, readRow(w, input.requestId).state], [1, 1, 'answer-pending']);
});

test('a bootstrap with a missing, null or non-integer delegation expiry is refused before any callback exists', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const input = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(input);
  const good = callbackInput(w, job, input);
  for (const bad of [without(good, 'delegationExpiresAt'), { ...good, delegationExpiresAt: null }, { ...good, delegationExpiresAt: NOW + 0.5 },
    { ...good, delegationExpiresAt: String(DELEGATION_EXPIRES) }]) unchanged(w, () => w.answers.bootstrapAnswerOnIssue(bad), INVALID);
});

test('a bootstrap request base with one changed member, or carrying a nonce or an expiry, is refused inside the ledger transaction', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const input = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(input);
  const base = baseOf(job, input);
  const cases = [...Object.keys(base).map((key) => ({ ...base, [key]: changedValue(base[key]) })), { ...base, nonce: hashOf('nonce') }, { ...base, expiresAt: NOW }];
  assert.equal(cases.length, 15);
  for (const requestBase of cases) unchanged(w, () => issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input, { requestBase }))), CONFLICT);
  assert.equal(readRow(w, input.requestId).state, 'reserved');
});

test('a bootstrap whose session no longer has the held begin claim is refused inside the ledger transaction', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const input = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(input);
  writeSql(w, 'UPDATE seller_delegated_keys SET claim = ? WHERE jobId = ?', buyer.claim, job.jobId);
  unchanged(w, () => issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input))), CONFLICT);
  assert.equal(readRow(w, input.requestId).state, 'reserved');
});

test('the challenge route forwards its bootstrap callback into the ledger issue transaction', async (t) => {
  const r = await challengeWorld(t, { store: { delegatedKeys: true } });
  const custody = openDelegatedCustody({ store: r.store, lockHeld: () => true, stopped: () => false, closing: () => false, now: () => r.state.time,
    encryptionKey: Uint8Array.from(KEY), seller: r.seller.claim, listingPin: r.pin });
  const w = { custody, answers: sellerSessionStore(custody.internals), lease: custody.hostLease };
  const job = jobFor(0, { expiresAt: r.state.time + LIFETIME_MS, challengeScope: r.scopeFor(ROUTE_JOB) });
  begin(w, job);
  const input = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(input);
  const signed = await r.sign({ jobId: ROUTE_JOB, scope: job.challengeScope });
  const answer = await r.route.challengeOnWire(r.wire, { header: signed.header, method: 'POST', path: CHALLENGE_PATH, rawBody: Buffer.from(signed.text), body: signed.body,
    onOpened: () => {}, onIssueWithin: w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input)) });
  const row = readRow(w, input.requestId, job.seller);
  assert.deepEqual([row.state, row.request.nonce], ['answer-pending', answer.sessionNonce]);
  const uses = withDatabase(r.path, (db) => db.prepare('SELECT nonce, bootstrapRequestId FROM seller_delegated_challenge_use').all());
  assert.deepEqual(uses, [{ nonce: answer.sessionNonce, bootstrapRequestId: input.requestId }]);
});

test('a bootstrap for an unreserved request ID or a changed body is refused, and a second bootstrap ID reuses the live nonce and its challenge use', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { input, answer } = bootstrap(w, job);
  unchanged(w, () => w.answers.reservePreCapability({ ...input, bodyHash: hashOf('other body') }), CONFLICT);
  const unreserved = reservation(w, job, 'TEST-bootstrap-unreserved', BOOTSTRAP);
  unchanged(w, () => issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, unreserved))), CONFLICT);
  const uses = tables(w).uses;
  const second = bootstrap(w, job, 'TEST-bootstrap-2');
  assert.equal(second.answer.sessionNonce, answer.sessionNonce);
  assert.deepEqual(tables(w).uses, uses, 'the challenge use keeps its state, revision and first bootstrap request ID');
  assert.equal(readRow(w, 'TEST-bootstrap-2').state, 'answer-pending');
});

test('the frozen begin reader returns the stored scopes after a restart without the begin request ID', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1), { claim } = begin(w, job);
  w = await w.restart();
  const before = tables(w);
  const read = w.answers.readFrozenBegin({ seller: seller.claim, jobId: job.jobId, claim, lease: w.lease });
  assert.deepEqual(read, { requestId: 'TEST-begin-1', route: BEGIN, bodyHash: hashOf('TEST-begin-1'), scope: job.scope, scopeHash: job.scopeHash,
    challengeScope: job.challengeScope, expiresAt: job.expiresAt, revision: 2 });
  assert.equal(sellerContextScopeHash({ ...read.challengeScope }), read.scope.contextScopeHash, 'the rebuilt ten-field scope hashes to the bound context hash');
  assert.deepEqual(w.answers.readFrozenBegin({ seller: seller.claim, jobId: job.jobId, claim, scope: job.scope, challengeScope: job.challengeScope, lease: w.lease }), read);
  assert.deepEqual(tables(w), before, 'reads change no row');
});

test('the frozen begin reader refuses a changed, null or malformed scope and answers null without a live holding row', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { claim } = begin(w, job);
  const read = (change = {}) => w.answers.readFrozenBegin({ seller: seller.claim, jobId: job.jobId, claim, lease: w.lease, ...change });
  for (const change of [{ challengeScope: { ...job.challengeScope, generatedAt: NOW + 1 } }, { scope: { ...job.scope, expiresAt: job.expiresAt + 1 } }]) {
    assert.throws(() => read(change), CONFLICT);
  }
  for (const change of [{ scope: null }, { challengeScope: null }, { challengeScope: { ...job.challengeScope, extra: 1 } }, { scope: { ...job.scope, extra: 1 } },
    { scope: { ...job.scope, expiresAt: Infinity } }, { claim: 'TEST-claim' }, { lease: null }, { extra: 1 }]) assert.throws(() => read(change), INVALID);
  assert.deepEqual(read({ scope: undefined }).scope, job.scope, 'an omitted member reads the stored value');
  assert.equal(read({ claim: buyer.claim }), null, 'another claim');
  const reservedOnly = jobFor(2);
  w.answers.reservePreCapability(reservation(w, reservedOnly, 'TEST-begin-2'));
  assert.equal(w.answers.readFrozenBegin({ seller: seller.claim, jobId: reservedOnly.jobId, claim: beginSession(w, reservedOnly), lease: w.lease }), null, 'a reserved row holds nothing');
  writeSql(w, 'UPDATE seller_delegated_keys SET status = ? WHERE jobId = ?', 'retired', job.jobId);
  assert.equal(read(), null, 'a session that is not live');
  writeSql(w, 'UPDATE seller_delegated_keys SET status = ? WHERE jobId = ?', 'live', job.jobId);
  assert.throws(() => read({ lease: {} }), STOPPED);
  writeSql(w, 'UPDATE seller_delegated_answers SET scopeHash = ? WHERE requestId = ?', hashOf('altered'), 'TEST-begin-1');
  assert.throws(() => read(), { code: 'seller_session_row_invalid' });
});

test('a reserved begin without a claim does not hold its job', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-1'));
  assert.equal(w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-2')).state, 'reserved');
  assert.deepEqual(tables(w).answers.map((row) => [row.requestId, row.job_hold]), [['TEST-begin-1', 0], ['TEST-begin-2', 0]]);
});

test('a held job refuses another begin request ID and replays the holding one', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { staged } = begin(w, job);
  unchanged(w, () => w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-2')), CONFLICT);
  const existing = w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-1'));
  assert.deepEqual([existing.state, existing.bodyBytes], ['answer-pending', staged.bodyBytes]);
});

test('of two reserved begins for one job only the first to stage holds it', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), first = reservation(w, job, 'TEST-begin-1'), second = reservation(w, job, 'TEST-begin-2');
  w.answers.reservePreCapability(first);
  w.answers.reservePreCapability(second);
  const claim = beginSession(w, job);
  w.answers.stageBeginAnswer(stageInput(w, job, first, claim));
  unchanged(w, () => w.answers.stageBeginAnswer(stageInput(w, job, second, claim)), CONFLICT);
  assert.deepEqual(tables(w).answers.map((row) => [row.requestId, row.state, row.job_hold]), [['TEST-begin-1', 'answer-pending', 1], ['TEST-begin-2', 'reserved', 0]]);
});

test('a held begin releases its job at its scope expiry and still replays its answer', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  complete(w);
  unchanged(w, () => w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-2')), CONFLICT);
  const [columns, answer] = [answerColumns(w, 'TEST-begin-1'), readRow(w, 'TEST-begin-1')];
  w.clock.time = job.expiresAt;
  assert.equal(w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-2')).state, 'reserved');
  assert.deepEqual(answerColumns(w, 'TEST-begin-1'), { ...columns, job_hold: 0 }, 'only the hold changed');
  assert.deepEqual(readRow(w, 'TEST-begin-1'), answer);
  unchanged(w, () => beginSession(w, job), { code: 'seller_session_expired' });
});

test('a completed bootstrap row replays its stored answer, header and revision after its job\'s begin is released', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { input } = bootstrap(w, job);
  const completed = complete(w, { requestId: input.requestId, proofHeader: 'TEST-proof-2' });
  const [columns, answer] = [answerColumns(w, input.requestId), readRow(w, input.requestId)];
  assert.deepEqual([answer.state, answer.proofHeader, answer.revision], ['completed', 'TEST-proof-2', 3]);
  w.clock.time = job.expiresAt;
  assert.equal(w.answers.reservePreCapability(reservation(w, job, 'TEST-begin-2')).state, 'reserved', 'the reservation released the begin\'s hold');
  assert.equal(answerColumns(w, 'TEST-begin-1').job_hold, 0);
  assert.deepEqual(w.answers.reservePreCapability(input), answer);
  assert.deepEqual(readRow(w, input.requestId), answer);
  assert.deepEqual(complete(w, { requestId: input.requestId, proofHeader: 'TEST-proof-3' }), completed);
  assert.deepEqual(answerColumns(w, input.requestId), columns, 'the completed row never changed');
});

test('two consumes of one challenge use commit exactly one, and a later consume of it is refused', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { input, answer } = bootstrap(w, job);
  const results = await Promise.allSettled(['TEST-identity-1', 'TEST-identity-2'].map(async (consumedBy) => consume(w, consumeInput(job, answer.sessionNonce, { consumedBy }))));
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.deepEqual(results[0].value, { nonceExpiresAt: answer.expiresAt, bootstrapRequestId: input.requestId });
  assert.equal(results[1].reason.code, CONFLICT.code);
  const [use] = tables(w).uses;
  assert.deepEqual([use.state, use.consumedBy, use.revision], ['consumed', 'TEST-identity-1', 2]);
  const time = w.clock.time;
  let clockReads = 0;
  Object.defineProperty(w.clock, 'time', { configurable: true, get() { clockReads++; return time; } });
  unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce, { consumedBy: 'TEST-identity-3' })), CONFLICT);
  assert.equal(clockReads, 0, 'a consumed use is refused on its own row, before the session and the clock are read');
});

test('a challenge use left issued by a stop before its consume survives a restart and is consumed once after it', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1);
  begin(w, job);
  const { answer } = bootstrap(w, job);
  w = await w.restart();
  assert.equal(tables(w).uses[0].state, 'issued');
  consume(w, consumeInput(job, answer.sessionNonce));
  unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce, { consumedBy: 'TEST-identity-2' })), CONFLICT);
});

test('a consume rolled back by a later throw in its transaction leaves the challenge use issued', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { answer } = bootstrap(w, job), input = consumeInput(job, answer.sessionNonce);
  unchanged(w, () => w.custody.internals.transaction((tx) => { w.answers.consumeChallengeUse({ tx, ...input }); throw new Error('TEST after consume'); }), /TEST after consume/);
  consume(w, input);
  assert.equal(tables(w).uses[0].state, 'consumed');
});

test('a consume whose challenge use changed revision after its read changes nothing', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { answer } = bootstrap(w, job), time = w.clock.time;
  let raise = true;
  // The consume reads the clock after its row: this read raises the row's revision in the same transaction, leaving it issued.
  Object.defineProperty(w.clock, 'time', { configurable: true, get() {
    if (raise) { raise = false; w.custody.internals.db.prepare('UPDATE seller_delegated_challenge_use SET revision = revision + 1').run(); }
    return time;
  } });
  unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce)), CONFLICT);
  assert.equal(raise, false, 'the clock was read inside the consume');
  Object.defineProperty(w.clock, 'time', { configurable: true, writable: true, value: time });
  consume(w, consumeInput(job, answer.sessionNonce));
});

test('a bootstrap whose issue returns a consumed nonce is refused and rolls back its pending answer', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const { answer } = bootstrap(w, job);
  consume(w, consumeInput(job, answer.sessionNonce));
  const second = reservation(w, job, 'TEST-bootstrap-2', BOOTSTRAP);
  w.answers.reservePreCapability(second);
  unchanged(w, () => issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, second))), CONFLICT);
  assert.equal(readRow(w, 'TEST-bootstrap-2').state, 'reserved');
});

test('a nonce the ledger issued without the callback gets its challenge use from the first bootstrap that receives it', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  begin(w, job);
  const direct = issue(w, job);
  unchanged(w, () => consume(w, consumeInput(job, direct.sessionNonce)), CONFLICT);
  const { input, answer } = bootstrap(w, job);
  assert.equal(answer.sessionNonce, direct.sessionNonce);
  const [use] = tables(w).uses;
  assert.deepEqual([use.state, use.revision, use.bootstrapRequestId], ['issued', 1, input.requestId]);
  consume(w, consumeInput(job, answer.sessionNonce));
});

test('a consume with an expired nonce, another session claim, or another job, seller, buyer or scope hash is refused', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { claim } = begin(w, job), { answer } = bootstrap(w, job);
  for (const change of [{ jobId: jobOf(2) }, { seller: buyer.claim }, { buyer: seller.claim }, { contextScopeHash: hashOf('other context') }]) {
    unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce, change)), CONFLICT);
  }
  writeSql(w, 'UPDATE seller_delegated_keys SET claim = ? WHERE jobId = ?', buyer.claim, job.jobId);
  unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce)), CONFLICT);
  writeSql(w, 'UPDATE seller_delegated_keys SET claim = ? WHERE jobId = ?', claim, job.jobId);
  w.clock.time = answer.expiresAt;
  unchanged(w, () => consume(w, consumeInput(job, answer.sessionNonce)), CONFLICT);
});

test('each entry refuses a missing, malformed or noncanonical input before writing', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { claim } = begin(w, job), boot = reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP);
  w.answers.reservePreCapability(boot);
  const invalid = (work) => unchanged(w, work, INVALID);
  const reserve = reservation(w, jobFor(2), 'TEST-begin-2');
  for (const input of [without(reserve, 'scope'), { ...reserve, bodyHash: reserve.bodyHash.toUpperCase() }, { ...reserve, route: '/dacs/v1/sessions/other' },
    { ...reserve, delegationHash: hashOf('delegation') }, { ...boot, delegationHash: null }, { ...reserve, challengeScope: without(reserve.challengeScope, 'generatedAt') },
    { ...reserve, scope: { ...reserve.scope, note: Infinity } }, { ...reserve, lease: null }, { ...reserve, requestId: 'TEST request' }]) {
    invalid(() => w.answers.reservePreCapability(input));
  }
  const stage = stageInput(w, jobFor(2), reserve, claim);
  for (const input of [without(stage, 'claim'), { ...stage, expectedRevision: -1 }, { ...stage, request: [] }, { ...stage, claim: 'TEST-claim' },
    { ...stage, request: { ...stage.request, expiresAt: Infinity } }, { ...stage, request: { ...stage.request, note: Infinity } }]) {
    invalid(() => w.answers.stageBeginAnswer(input));
  }
  const callbackFor = callbackInput(w, job, boot);
  for (const input of [without(callbackFor, 'requestBase'), { ...callbackFor, requestBase: null }, { ...callbackFor, expectedRevision: 1.5 }, { ...callbackFor, extra: 1 },
    { ...callbackFor, requestBase: { ...callbackFor.requestBase, note: Infinity } }, { ...callbackFor, delegationExpiresAt: Infinity }]) {
    invalid(() => w.answers.bootstrapAnswerOnIssue(input));
  }
  const callback = w.answers.bootstrapAnswerOnIssue(callbackFor);
  invalid(() => issue(w, job, (answer, db) => callback(without(answer, 'sessionNonce'), db)));
  invalid(() => issue(w, job, (answer, db) => callback({ ...answer, sessionNonce: 'TEST-nonce' }, db)));
  invalid(() => issue(w, job, (answer, db) => callback({ ...answer, sessionNonce: answer.sessionNonce.toUpperCase() }, db)));
  invalid(() => issue(w, job, (answer, db) => callback({ ...answer, expiresAt: Infinity }, db)));
  invalid(() => issue(w, job, (answer) => callback(answer, {})));
  let outside = null;
  w.custody.internals.transaction((tx) => { outside = tx; });
  const completion = { seller: seller.claim, requestId: 'TEST-begin-1', expectedRevision: 2, proofHeader: 'TEST-proof', lease: w.lease };
  invalid(() => w.answers.completeAnswerRow({ tx: outside, ...completion }));
  for (const change of [{ tx: {} }, { proofHeader: 'x'.repeat(4097) }, { proofHeader: 'TEST proof' }, { proofHeader: 7 }, { expectedRevision: '2' }]) {
    invalid(() => w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, ...completion, ...change })));
  }
  invalid(() => w.custody.internals.transaction(() => w.answers.completeAnswerRow(completion)));
  const use = consumeInput(job, hashOf('nonce'));
  for (const input of [{ ...use, claim }, { ...use, now: NOW }, { ...use, nonce: 'TEST-nonce' }, without(use, 'consumedBy'), { ...use, buyer: 'TEST-buyer' },
    { ...use, nonce: use.nonce.toUpperCase() }, { ...use, contextScopeHash: use.contextScopeHash.toUpperCase() }, { ...use, consumedBy: 'TEST identity' }]) {
    invalid(() => consume(w, input));
  }
  invalid(() => w.answers.consumeChallengeUse({ tx: outside, ...use }));
  for (const input of [{ seller: seller.claim, requestId: 'TEST-begin-1' }, { seller: 'TEST-seller', requestId: 'TEST-begin-1', lease: w.lease },
    { seller: seller.claim, requestId: '', lease: w.lease }]) invalid(() => w.answers.readAnswerRow(input));
});

test('a refusal staged from a reserved begin stores its fixed body, writes nothing else, and replays the same bytes after completion and a restart', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  w.answers.reservePreCapability(input);
  const others = without(tables(w), 'answers');
  const staged = refuse(w, job, input, { expectedRevision: 1 });
  assert.deepEqual(staged, { status: 422, bodyBytes: refusalBody(), revision: 2 });
  assert.deepEqual(without(tables(w), 'answers'), others, 'no claim, nonce, challenge use or session was written');
  const columns = answerColumns(w, 'TEST-begin-1');
  assert.deepEqual([columns.state, columns.outcome, columns.job_hold, columns.claim, columns.refusal_expires_at], ['answer-pending', 'refusal', 0, null, NOW + RETENTION_MS]);
  assert.deepEqual(readRow(w, 'TEST-begin-1').request, refusalRequest(input), 'a reserved begin stores no identity members');
  const done = complete(w);
  assert.deepEqual(done, { status: 422, bodyBytes: refusalBody(), proofHeader: 'TEST-proof-1' });
  w = await w.restart();
  const before = tables(w), row = readRow(w, 'TEST-begin-1');
  assert.deepEqual([row.state, row.bodyBytes, row.proofHeader], ['completed', refusalBody(), 'TEST-proof-1']);
  assert.deepEqual(refuse(w, job, input, { expectedRevision: 1 }), { ...staged, revision: 3 }, 'a repeated stage returns the stored answer');
  assert.deepEqual(complete(w), done);
  assert.deepEqual(tables(w), before);
});

test('a staged answer is never overwritten by a refusal, and a refusal whose route, body, job, buyer or revision differs is refused', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { input, staged } = begin(w, job);
  const before = tables(w);
  assert.deepEqual(refuse(w, job, input, { expectedRevision: 1 }), staged, 'a success row is returned unchanged');
  assert.deepEqual(tables(w), before);
  const free = jobFor(3), other = unreserved('TEST-bootstrap-1'), first = refuse(w, free, other);
  assert.deepEqual(first, { status: 422, bodyBytes: refusalBody(), revision: 1 }, 'a refusal with no row is inserted');
  const once = tables(w), code = 'peer_context_mismatch';
  assert.deepEqual(refuse(w, free, other, { status: 403, code, message: MESSAGES[code] }), first, 'a different refusal returns the first');
  assert.deepEqual(refuse(w, free, other), first);
  assert.deepEqual(tables(w), once);
  const moved = { ...other, route: IDENTITY }, rehashed = { ...other, bodyHash: hashOf('other body') };
  for (const change of [{ route: IDENTITY, request: refusalRequest(moved) }, { bodyHash: rehashed.bodyHash, request: refusalRequest(rehashed) }, { jobId: jobOf(2) },
    { buyer: seller.claim }]) unchanged(w, () => refuse(w, free, other, change), CONFLICT);
  const reserved = reservation(w, jobFor(2), 'TEST-begin-2');
  w.answers.reservePreCapability(reserved);
  for (const expectedRevision of [null, 2]) unchanged(w, () => refuse(w, jobFor(2), reserved, { expectedRevision }), CONFLICT);
  unchanged(w, () => refuse(w, free, unreserved('TEST-bootstrap-2'), { expectedRevision: 1 }), CONFLICT);
});

test('a refusal with a bad status, code, message, job or argument form is refused before any write', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = unreserved('TEST-bootstrap-1');
  for (const change of [{ status: 200 }, { status: 399 }, { status: 600 }, { status: 422.5 }, { status: '422' }, { code: 'Context_scope_invalid' }, { code: '' },
    { code: `c${'x'.repeat(64)}` }, { message: 'x'.repeat(513) }, { message: `${MESSAGES[REFUSED]}\n` }, { message: null }, { jobId: null }, { buyer: null },
    { jobId: 'TEST-job' }, { expectedRevision: -1 }, { request: null }]) unchanged(w, () => refuse(w, job, input, change), INVALID);
  for (const shape of [without(refusalInput(w, job, input), 'message'), { ...refusalInput(w, job, input), extra: 1 }]) {
    unchanged(w, () => w.answers.stageRefusalAnswer(shape), INVALID);
  }
  assert.equal(readRow(w, 'TEST-bootstrap-1'), null);
});

test('a refusal request with one changed, extra or missing member is refused by the writer, and stored so it is refused on read', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = unreserved('TEST-bootstrap-1'), request = refusalRequest(input);
  const cases = [...Object.keys(request).map((key) => ({ ...request, [key]: changedValue(request[key]) })), { ...request, extra: null }, without(request, 'generation')];
  assert.equal(cases.length, 17);
  for (const changed of cases) unchanged(w, () => refuse(w, job, input, { request: changed }), INVALID);
  refuse(w, job, input);
  const store = (text) => writeSql(w, 'UPDATE seller_delegated_answers SET request = ? WHERE requestId = ?', text, input.requestId);
  const stored = answerColumns(w, input.requestId).request;
  for (const changed of cases) {
    store(canonicalize(changed));
    assert.throws(() => readRow(w, input.requestId), ROW_INVALID);
  }
  store(stored);
  assert.deepEqual(readRow(w, input.requestId).request, request);
});

test('a refusal row whose stored identity no longer matches its own row is refused on read and on completion after a restart', async (t) => {
  let w = await storeWorld(t);
  const job = jobFor(1), input = unreserved('TEST-bootstrap-1');
  begin(w, job);
  refuse(w, job, input, { request: refusalRequest(input, heldIdentity(job)) });
  w = await w.restart();
  const store = (text) => writeSql(w, 'UPDATE seller_delegated_answers SET request = ? WHERE requestId = ?', text, input.requestId);
  const stored = answerColumns(w, input.requestId).request, request = JSON.parse(stored);
  const reordered = stored.replace(canonicalize(PIN), JSON.stringify({ version: PIN.version, listingId: PIN.listingId, contentHash: PIN.contentHash }));
  const cases = [{ jobId: jobOf(2) }, { buyer: seller.claim }, { seller: buyer.claim }, { listingPin: null }, { listingPin: 'TEST-pin' }, { contextScopeHash: 'TEST-hash' },
    { nonce: hashOf('nonce') }].map((change) => canonicalize({ ...request, ...change }));
  assert.notEqual(reordered, stored);
  for (const text of [...cases, reordered]) {
    store(text);
    unchanged(w, () => readRow(w, input.requestId), ROW_INVALID);
    unchanged(w, () => complete(w, { requestId: input.requestId, expectedRevision: 1 }), ROW_INVALID);
  }
  store(stored);
  assert.equal(complete(w, { requestId: input.requestId, expectedRevision: 1 }).status, 422);
});

test('the identity members of a refusal are those of the begin row that holds the job, or all null when none holds', async (t) => {
  const w = await storeWorld(t), held = jobFor(1), free = jobFor(2);
  begin(w, held);
  const stored = (input) => readRow(w, input.requestId).request;
  const beginInsert = unreserved('TEST-begin-9', BEGIN), heldBootstrap = unreserved('TEST-bootstrap-1'), freeBootstrap = unreserved('TEST-bootstrap-2');
  refuse(w, held, beginInsert);
  refuse(w, held, heldBootstrap, { request: refusalRequest(heldBootstrap, heldIdentity(held)) });
  refuse(w, free, freeBootstrap);
  assert.deepEqual([stored(beginInsert), stored(heldBootstrap), stored(freeBootstrap)],
    [refusalRequest(beginInsert), refusalRequest(heldBootstrap, heldIdentity(held)), refusalRequest(freeBootstrap)]);
  const columns = answerColumns(w, 'TEST-bootstrap-2');
  assert.deepEqual([columns.jobId, columns.buyer, columns.job_hold], [free.jobId, free.buyer, 0], 'the job and buyer bind the row and are not copied into its request');
  const noJob = { jobId: null, buyer: null }, otherBuyer = { jobId: held.jobId, buyer: seller.claim };
  for (const [job, input, identity] of [[held, unreserved('TEST-begin-10', BEGIN), heldIdentity(held)],
    [held, unreserved('TEST-bootstrap-3'), { ...heldIdentity(held), listingPin: { ...PIN, version: 2 } }], [held, unreserved('TEST-bootstrap-4'), NO_IDENTITY],
    [noJob, unreserved('TEST-bootstrap-5'), heldIdentity(held)], [free, unreserved('TEST-bootstrap-6'), heldIdentity(free)],
    [otherBuyer, unreserved('TEST-bootstrap-7'), heldIdentity(held)]]) {
    unchanged(w, () => refuse(w, job, input, { request: refusalRequest(input, identity) }), CONFLICT);
    assert.equal(readRow(w, input.requestId), null);
  }
});

test('a refusal is not staged with a stale lease or by a stopped host', async (t) => {
  const first = await storeWorld(t), staleLease = first.lease;
  const w = await first.restart(), job = jobFor(1), input = unreserved('TEST-bootstrap-1');
  for (const lease of [staleLease, null]) unchanged(w, () => refuse(w, job, input, { lease }), STOPPED);
  w.stop(true);
  unchanged(w, () => refuse(w, job, input), STOPPED);
  w.stop(false);
  assert.equal(readRow(w, input.requestId), null);
});

test('a saved bootstrap refusal replays after its begin hold is released and after another begin holds the job', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), { claim } = begin(w, job);
  w.clock.time = NOW + RETENTION_MS / 2;
  const input = unreserved('TEST-bootstrap-1'), change = { request: refusalRequest(input, heldIdentity(job)) }, answer = refuse(w, job, input, change);
  const replays = () => assert.deepEqual([readRow(w, input.requestId).bodyBytes, refuse(w, job, input, change)], [answer.bodyBytes, answer]);
  w.clock.time = job.expiresAt;
  const next = reservation(w, job, 'TEST-begin-2');
  w.answers.reservePreCapability(next);
  assert.equal(answerColumns(w, 'TEST-begin-1').job_hold, 0);
  replays();
  w.answers.stageBeginAnswer(stageInput(w, job, next, claim));
  assert.equal(answerColumns(w, 'TEST-begin-2').job_hold, 1);
  replays();
});

test('a refused begin does not hold its job, and a corrected begin with a new request ID commits and holds it', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), refused = reservation(w, job, 'TEST-begin-1');
  w.answers.reservePreCapability(refused);
  const answer = refuse(w, job, refused, { expectedRevision: 1 });
  assert.equal(begin(w, job, 'TEST-begin-2').staged.status, 200);
  assert.deepEqual(tables(w).answers.map((row) => [row.requestId, row.outcome, row.job_hold]), [['TEST-begin-1', 'refusal', 0], ['TEST-begin-2', 'success', 1]]);
  assert.deepEqual(refuse(w, job, refused, { expectedRevision: 1 }), answer, 'the refusal still replays by its own request ID');
});

test('a refusal stores the fixed text of each table code and refuses any other code or text', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  assert.deepEqual(w.answers.REFUSAL_MESSAGES, MESSAGES);
  assert.ok(Object.isFrozen(w.answers.REFUSAL_MESSAGES));
  assert.throws(() => { w.answers.REFUSAL_MESSAGES.context_scope_invalid = 'TEST other text'; }, TypeError);
  for (const code of Object.keys(MESSAGES)) {
    const input = unreserved(`TEST-${code}`);
    assert.deepEqual(refuse(w, job, input, { code, message: MESSAGES[code] }).bodyBytes, refusalBody(code));
    assert.deepEqual(readRow(w, input.requestId).bodyBytes, refusalBody(code));
  }
  const input = unreserved('TEST-bootstrap-1');
  for (const change of [{ message: 'TEST another text' }, { message: MESSAGES.peer_context_mismatch }, { code: 'seller_stopped', message: 'TEST stopped' },
    { code: 'buyer_bundle_unauthenticated', message: 'TEST bundle' }]) unchanged(w, () => refuse(w, job, input, change), MESSAGE);
  assert.equal(readRow(w, input.requestId), null);
});

test('a refusal re-staged by its own request ID at a full job cap replays its stored answer without a write', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), inputs = sixteen.map((n) => unreserved(`TEST-bootstrap-${n}`));
  const answers = inputs.map((input) => refuse(w, job, input));
  const before = tables(w);
  assert.deepEqual(refuse(w, job, inputs[15]), answers[15]);
  assert.deepEqual(tables(w), before);
});

test('the seventeenth unexpired refusal for a job, or for no job, is refused for capacity and changes nothing', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), noJob = { jobId: null, buyer: null };
  for (const n of sixteen) {
    refuse(w, job, unreserved(`TEST-job-${n}`));
    refuse(w, noJob, unreserved(`TEST-none-${n}`));
  }
  unchanged(w, () => refuse(w, job, unreserved('TEST-job-16')), CAPACITY);
  unchanged(w, () => refuse(w, noJob, unreserved('TEST-none-16')), CAPACITY);
  assert.equal(refuse(w, jobFor(2), unreserved('TEST-other-job')).revision, 1, 'another job with room still stores its refusal');
});

test('a seller holds at most 4096 unexpired refusals across its jobs, those for no job included', async (t) => {
  const w = await storeWorld(t), noJob = { jobId: null, buyer: null };
  for (const n of sixteen) refuse(w, noJob, unreserved(`TEST-none-${n}`));
  for (let n = 1; n <= 255; n++) {
    const job = { jobId: jobOf(n), buyer: buyer.claim };
    for (const k of sixteen) refuse(w, job, unreserved(`TEST-${n}-${k}`));
  }
  assert.equal(tables(w).answers.length, 4096);
  unchanged(w, () => refuse(w, { jobId: jobOf(256), buyer: buyer.claim }, unreserved('TEST-256-0')), CAPACITY);
});

test('refusal rows past their retention no longer count against the job cap', async (t) => {
  const w = await storeWorld(t), job = jobFor(1);
  for (const n of sixteen) refuse(w, job, unreserved(`TEST-job-${n}`));
  w.clock.time = NOW + RETENTION_MS;
  assert.equal(refuse(w, job, unreserved('TEST-job-16')).revision, 1);
  assert.equal(tables(w).answers.length, 17, 'the writer deletes nothing itself');
});

test('the release pass deletes expired refusals of every job of the seller and keeps unexpired refusals and held answers', async (t) => {
  const w = await storeWorld(t), held = jobFor(1, { expiresAt: NOW + 3 * RETENTION_MS }), later = jobFor(4, { expiresAt: NOW + 3 * RETENTION_MS });
  begin(w, held);
  const heldRow = answerColumns(w, 'TEST-begin-1');
  refuse(w, jobFor(2), unreserved('TEST-expired-2'));
  refuse(w, jobFor(3), unreserved('TEST-expired-3'));
  w.clock.time = NOW + 1;
  refuse(w, jobFor(3), unreserved('TEST-live-3'));
  w.clock.time = NOW + RETENTION_MS;
  const input = reservation(w, later, 'TEST-begin-4');
  w.answers.reservePreCapability(input);
  assert.deepEqual(tables(w).answers.map((row) => row.requestId), ['TEST-begin-1', 'TEST-begin-4', 'TEST-live-3'], 'a begin reservation runs the pass');
  assert.deepEqual(answerColumns(w, 'TEST-begin-1'), heldRow);
  unchanged(w, () => complete(w, { requestId: 'TEST-expired-2', expectedRevision: 1 }), CONFLICT);
  const claim = beginSession(w, later);
  w.clock.time = NOW + RETENTION_MS + 1;
  w.answers.stageBeginAnswer(stageInput(w, later, input, claim));
  assert.deepEqual(tables(w).answers.map((row) => row.requestId), ['TEST-begin-1', 'TEST-begin-4'], 'a begin stage runs the pass');
});

test('each release pass removes at most 20 expired begins with matching live generation-zero keys', async (t) => {
  const w = await storeWorld(t);
  const changes = ["status = 'retired'", 'generation = 1', 'expiresAt = expiresAt - 1', 'seller = buyer', 'buyer = seller', 'claim = buyer'];
  const kept = changes.map((_, i) => jobOf(i + 1));
  for (let n = 1; n <= kept.length + 21; n++) begin(w, jobFor(n), `TEST-begin-${n}`);
  w.custody.sessions.sweep();
  changes.forEach((change, i) => writeSql(w, `UPDATE seller_delegated_keys SET ${change} WHERE jobId = ?`, kept[i]));

  w.clock.time = NOW + 3 * 60 * 60 * 1000;
  const pass = (requestId, remaining) => {
    w.answers.reservePreCapability(reservation(w, jobFor(100), requestId));
    const { answers, sessions } = tables(w);
    const jobs = (rows) => rows.map((row) => row.jobId).sort();
    const keys = jobs(sessions);
    assert.equal(keys.length, kept.length + remaining);
    for (const id of kept) assert.ok(keys.includes(id), `keep key for ${id}`);
    assert.deepEqual(jobs(answers.filter((row) => row.outcome === 'success')), keys);
    assert.deepEqual(jobs(w.custody.sessions.reports().items), keys);
  };
  pass('TEST-pass-1', 1);
  pass('TEST-pass-2', 0);
});

test('the release pass deletes reserved rows of every route older than the retention and keeps staged rows of the same age', async (t) => {
  const w = await storeWorld(t), job = jobFor(1, { expiresAt: NOW + 3 * RETENTION_MS });
  begin(w, job);
  begin(w, jobFor(2), 'TEST-begin-2');
  complete(w, { requestId: 'TEST-begin-2' });
  w.answers.reservePreCapability(reservation(w, jobFor(3), 'TEST-begin-3'));
  const identity = reservation(w, job, 'TEST-identity-1', IDENTITY);
  w.answers.reservePreCapability(identity);
  w.clock.time = NOW + 1;
  w.answers.reservePreCapability(reservation(w, job, 'TEST-bootstrap-1', BOOTSTRAP));
  w.clock.time = NOW + RETENTION_MS;
  assert.equal(w.answers.reservePreCapability(identity).state, 'reserved', 'the same request ID reserves again');
  assert.deepEqual(tables(w).answers.map((row) => [row.requestId, row.state, row.reserved_at]), [['TEST-begin-1', 'answer-pending', NOW],
    ['TEST-begin-2', 'completed', NOW], ['TEST-bootstrap-1', 'reserved', NOW + 1], ['TEST-identity-1', 'reserved', NOW + RETENTION_MS]]);
});

const ENDPOINT = 'https://seller.example.invalid/TEST', LONG_DELEGATION = NOW + 86_400_000;
const EXPIRED = { code: 'seller_session_capability_expired' }, PRESENTATION = { code: 'seller_session_presentation_invalid' };
const CAPABILITY_MEMBERS = ['bindDelegatedAgreement', 'mintCapability', 'readBootstrapDelegation', 'readIdentityPresentation', 'requireDelegatedCapability', 'requirePaymentReadback'];
const PAYMENTS = '/dacs/v1/payments';
const NINE_ROUTES = ['/dacs/v1/agreements/proposals', '/dacs/v1/agreements/state', '/dacs/v1/commitments', PAYMENTS, '/dacs/v1/bundles/request',
  '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy', '/dacs/v1/agreements/context/challenge', '/dacs/v1/agreements/context'];

/** The wallet delegation of `job` to the session key of `claim`, expiring at `expiresAt`, with the fixed test signature. */
const delegationFor = (job, claim, expiresAt) => ({ payload: { version: '1', kind: 'seller-session-delegation', buyer: job.buyer, sessionPublicKey: claim.split(':').at(-1),
  seller: job.seller, listingPin: job.listingPin, jobId: job.jobId, notBefore: NOW, expiresAt, profile: 'TEST-profile' }, signature: SIGNATURE.toString('base64url') });
/** Canonical identity presentation bytes naming `nonce`, with `change` applied. */
const presentationOf = (nonce, change = {}) => Buffer.from(canonicalize({ kind: 'TEST-identity', sessionNonce: nonce, ...change }), 'utf8');
const withHash = (presentationBytes) => ({ presentationBytes, presentationHash: sha256Hex(presentationBytes) });
/** Begins `job` as number `n`, bootstraps it under a delegation expiring at `delegationExpiresAt`, and completes the bootstrap answer. */
function bootstrapped(w, job, n = 1, delegationExpiresAt = LONG_DELEGATION) {
  const { claim } = begin(w, job, `TEST-begin-${n}`), delegation = delegationFor(job, claim, delegationExpiresAt), delegationHash = w.answers.delegationDigest(delegation);
  const input = { ...reservation(w, job, `TEST-bootstrap-${n}`, BOOTSTRAP), delegationHash };
  w.answers.reservePreCapability(input);
  const answer = issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, input, { delegationExpiresAt })));
  w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, seller: seller.claim, requestId: input.requestId, expectedRevision: 2, proofHeader: 'TEST-proof-1',
    lease: w.lease }));
  return { claim, delegation, delegationHash, delegationExpiresAt, nonce: answer.sessionNonce, nonceExpiresAt: answer.expiresAt };
}
/** Reserves identity `requestId` for the bootstrapped `job` and returns its mint input. */
function identityFor(w, job, boot, requestId) {
  const input = { ...reservation(w, job, requestId, IDENTITY), delegationHash: boot.delegationHash };
  w.answers.reservePreCapability(input);
  return { store: w.answers, jobId: job.jobId, nonce: boot.nonce, ...withHash(presentationOf(boot.nonce)), scope: { buyer: job.buyer, seller: job.seller, jobId: job.jobId,
    listingPin: job.listingPin, contextScopeHash: job.challengeHash, allowedRoutes: [...NINE_ROUTES], expiresAt: job.expiresAt }, verifiedEndpoint: ENDPOINT, requestId,
  request: projection(job, input, { nonce: boot.nonce, expiresAt: boot.delegationExpiresAt }), expectedRevision: 1, lease: w.lease };
}
/** Job `n` (its session 20 minutes long unless `jobOptions` says otherwise), bootstrapped, with identity `TEST-identity-<n>` reserved. */
function identityJob(w, n = 1, { jobOptions = {}, delegationExpiresAt } = {}) {
  const job = jobFor(n, { expiresAt: NOW + 2 * LIFETIME_MS, ...jobOptions }), boot = bootstrapped(w, job, n, delegationExpiresAt);
  return { job, boot, input: identityFor(w, job, boot, `TEST-identity-${n}`) };
}
const mint = (w, input) => w.capabilities.mintCapability(input);
const mintedJob = (w, n, options) => { const prepared = identityJob(w, n, options); return { ...prepared, minted: mint(w, prepared.input) }; };
const digestOf = (w, minted) => w.answers.delegatedDigest(Buffer.from(minted.capability, 'utf8'));
const gateInput = (w, minted, boot, change = {}) => ({ capability: minted.capability, delegation: boot.delegation, requestId: 'TEST-command-1', route: NINE_ROUTES[0],
  bodyHash: hashOf('TEST-command-1'), now: w.clock.time, lease: w.lease, ...change });
const bindInput = (w, job, minted, change = {}) => ({ jobId: job.jobId, capabilityDigest: digestOf(w, minted), agreementHash: hashOf('agreement'),
  expectedGeneration: minted.generation, lease: w.lease, ...change });
const completeIdentity = (w, expectedRevision = 2) => w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, seller: seller.claim,
  requestId: 'TEST-identity-1', expectedRevision, proofHeader: 'TEST-proof-2', lease: w.lease }));
/** Makes every `event` on `table` throw `TEST cut`; the returned function removes the cut. */
const cutOn = (w, table, event) => {
  writeSql(w, `CREATE TRIGGER test_cut BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'TEST cut'); END`);
  return () => writeSql(w, 'DROP TRIGGER test_cut');
};

test('the capability store has exactly six members, sees no rows of another handle, and each member refuses a stale lease', async (t) => {
  const first = await storeWorld(t), { job, boot, minted } = mintedJob(first);
  assert.ok(Object.isFrozen(first.capabilities));
  assert.deepEqual(Object.keys(first.capabilities).sort(), CAPABILITY_MEMBERS);
  assert.ok(Object.values(first.capabilities).every((member) => typeof member === 'function'), 'no handle, database or key store member');
  const other = await storeWorld(t);
  assert.throws(() => other.capabilities.requireDelegatedCapability(gateInput(other, minted, boot)), CONFLICT, 'another handle does not know the capability');
  const w = await first.restart(), stale = first.lease, next = identityJob(w, 2);
  for (const work of [() => mint(w, { ...next.input, lease: stale }), () => w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot, { lease: stale })),
    () => w.capabilities.requirePaymentReadback(gateInput(w, minted, boot, { route: PAYMENTS, lease: stale })),
    () => w.capabilities.readIdentityPresentation({ jobId: job.jobId, capabilityDigest: digestOf(w, minted), lease: stale }),
    () => w.capabilities.bindDelegatedAgreement(bindInput(w, job, minted, { lease: stale })),
    () => w.capabilities.readBootstrapDelegation({ jobId: job.jobId, nonce: boot.nonce, lease: stale })]) unchanged(w, work, STOPPED);
  assert.equal(w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot)).jobId, job.jobId, 'the current lease is accepted');
});

test('a mint consumes the nonce, stores the capability, stages the sealed answer and advances the generation in one commit, and replays it after a restart', async (t) => {
  let w = await storeWorld(t);
  const { job, boot, input, minted } = mintedJob(w);
  assert.match(minted.capability, /^[A-Za-z0-9_-]{43}$/, 'the bearer is 32 random bytes as unpadded base64url');
  assert.deepEqual([minted.generation, minted.expiresAt, minted.status], [1, boot.nonceExpiresAt, 200]);
  const request = { ...input.request, expiresAt: boot.nonceExpiresAt, generation: 1 };
  const scope = { buyer: job.buyer, seller: job.seller, jobId: job.jobId, listingPin: job.listingPin, contextScopeHash: job.challengeHash, agreementHash: null,
    allowedRoutes: NINE_ROUTES, expiresAt: boot.nonceExpiresAt, generation: 1, delegationHash: boot.delegationHash, identityPresentationHash: input.presentationHash };
  assert.deepEqual(minted.bodyBytes, Buffer.from(canonicalize({ capability: minted.capability, scope, generation: 1, expiresAt: boot.nonceExpiresAt, request }), 'utf8'));
  w = await w.restart();
  const stored = tables(w);
  assert.deepEqual(stored.uses.map((use) => [use.state, use.consumedBy, use.revision]), [['consumed', 'TEST-identity-1', 2]]);
  assert.deepEqual(stored.sessions.map((session) => [session.generation, session.revision]), [[1, 2]]);
  assert.deepEqual(stored.capabilities.map((row) => [row.capabilityDigest, row.jobId, row.nonce, row.generation, row.expiresAt, row.endpoint, row.agreementHash,
    row.delegationHash, row.delegation_expires_at, row.revision]), [[digestOf(w, minted), job.jobId, boot.nonce, 1, boot.nonceExpiresAt, ENDPOINT, null,
    boot.delegationHash, LONG_DELEGATION, 1]]);
  assert.deepEqual(stored.capabilities[0].presentationBytes, input.presentationBytes);
  assert.equal(answerColumns(w, 'TEST-identity-1').bodyBytes, null, 'the identity answer row keeps no body of its own');
  const row = readRow(w, 'TEST-identity-1');
  assert.deepEqual([row.state, row.status, row.bodyBytes, row.request], ['answer-pending', 200, minted.bodyBytes, request]);
  assert.deepEqual(completeIdentity(w, row.revision), { status: 200, bodyBytes: minted.bodyBytes, proofHeader: 'TEST-proof-2' });
  const before = tables(w), retry = { ...input, store: w.answers, lease: w.lease };
  assert.deepEqual(mint(w, retry), minted, 'a retry returns the committed answer without minting again');
  assert.deepEqual(tables(w), before);
  for (const changed of [{ generation: 1 }, { bodyHash: hashOf('other body') }]) unchanged(w, () => mint(w, { ...retry, request: { ...input.request, ...changed } }), CONFLICT);
});

test('no table holds the bearer or the identity answer in plaintext, and an answer altered at rest is refused by both readers', async (t) => {
  let w = await storeWorld(t);
  const { minted } = mintedJob(w);
  w = await w.restart();
  const bearer = Buffer.from(minted.capability, 'utf8');
  for (const value of Object.values(tables(w)).flat().flatMap((row) => Object.values(row))) {
    const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value instanceof Uint8Array ? Buffer.from(value) : null;
    assert.ok(bytes === null || (!bytes.includes(bearer) && !bytes.includes(minted.bodyBytes)));
  }
  const sealed = tables(w).capabilities[0].sealedCiphertext;
  writeSql(w, 'UPDATE seller_delegated_capabilities SET sealedCiphertext = ?', sealed.map((byte, index) => (index === 0 ? byte ^ 1 : byte)));
  for (const read of [() => readRow(w, 'TEST-identity-1'), () => completeIdentity(w)]) unchanged(w, read, ROW_INVALID);
  writeSql(w, 'UPDATE seller_delegated_capabilities SET sealedCiphertext = ?', sealed);
  const request = JSON.parse(answerColumns(w, 'TEST-identity-1').request);
  writeSql(w, 'UPDATE seller_delegated_answers SET request = ? WHERE requestId = ?', canonicalize({ ...request, generation: 2 }), 'TEST-identity-1');
  for (const read of [() => readRow(w, 'TEST-identity-1'), () => completeIdentity(w)]) unchanged(w, read, ROW_INVALID);
});

test('an identity request with one changed, extra or missing member, or with a generation, is refused and writes nothing', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w), { request } = input;
  const cases = [...Object.keys(request).filter((key) => key !== 'expiresAt').map((key) => ({ ...request, [key]: changedValue(request[key]) })),
    { ...request, extra: null }, without(request, 'generation')];
  assert.equal(cases.length, 16);
  for (const changed of cases) unchanged(w, () => mint(w, { ...input, request: changed }), CONFLICT);
  assert.equal(mint(w, input).generation, 1);
});

test('a mint whose request expiry is missing, null or not the stored delegation expiry is refused, and its answer keeps the earliest of the four expiries', async (t) => {
  const w = await storeWorld(t), { input, boot } = identityJob(w);
  for (const request of [without(input.request, 'expiresAt'), { ...input.request, expiresAt: null }, { ...input.request, expiresAt: LONG_DELEGATION - 1 },
    { ...input.request, expiresAt: boot.nonceExpiresAt }]) unchanged(w, () => mint(w, { ...input, request }), INVALID);
  assert.equal(mint(w, input).expiresAt, boot.nonceExpiresAt, 'the nonce expiry, not the delegation expiry the route passed');
  assert.equal(mint(w, identityJob(w, 2, { delegationExpiresAt: NOW + 60_000 }).input).expiresAt, NOW + 60_000, 'the delegation expiry');
  w.clock.time = NOW + 1_000;
  assert.equal(mint(w, identityJob(w, 3, { jobOptions: { expiresAt: NOW + LIFETIME_MS } }).input).expiresAt, NOW + LIFETIME_MS, 'the session and scope expiry');
  assert.equal(readRow(w, 'TEST-identity-3').request.expiresAt, NOW + LIFETIME_MS);
});

test('a mint naming a stale or malformed identity row revision is refused before any write', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w);
  for (const expectedRevision of [0, 2]) unchanged(w, () => mint(w, { ...input, expectedRevision }), CONFLICT);
  for (const expectedRevision of [-1, 1.5, '1', null]) unchanged(w, () => mint(w, { ...input, expectedRevision }), INVALID);
  unchanged(w, () => mint(w, without(input, 'expectedRevision')), INVALID);
  assert.equal(mint(w, input).generation, 1);
});

test('a mint scope with a member removed, null, malformed or changed, an extra member or an endpoint is refused before any write', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w), { scope } = input;
  const malformed = { buyer: 'TEST-not-a-claim', seller: 'TEST-not-a-claim', jobId: 'TEST-not-a-job', listingPin: 'TEST-pin', contextScopeHash: 'TEST-hash',
    allowedRoutes: [...NINE_ROUTES, '/dacs/v1/unknown'], expiresAt: 'TEST' };
  for (const key of Object.keys(scope)) {
    for (const bad of [without(scope, key), { ...scope, [key]: null }, { ...scope, [key]: malformed[key] }]) unchanged(w, () => mint(w, { ...input, scope: bad }), INVALID);
  }
  const changed = { buyer: seller.claim, seller: buyer.claim, jobId: jobOf(2), listingPin: { ...PIN, version: 2 }, contextScopeHash: hashOf('other context'),
    expiresAt: scope.expiresAt + 1 };
  for (const [key, value] of Object.entries(changed)) unchanged(w, () => mint(w, { ...input, scope: { ...scope, [key]: value } }), CONFLICT);
  for (const extra of [{ endpoint: ENDPOINT }, { extra: null }, { allowedRoutes: NINE_ROUTES.slice(1) }]) {
    unchanged(w, () => mint(w, { ...input, scope: { ...scope, ...extra } }), INVALID);
  }
  assert.equal(mint(w, input).generation, 1);
});

test('a capability takes its endpoint from the verified Listing endpoint and its routes from the nine delegated command routes', async (t) => {
  assert.ok(Object.isFrozen(DELEGATED_COMMAND_ROUTES));
  assert.deepEqual(DELEGATED_COMMAND_ROUTES, NINE_ROUTES, 'the commitment signature route is not delegated');
  const w = await storeWorld(t), { input } = identityJob(w);
  for (const verifiedEndpoint of ['TEST not an endpoint', '', 7, null]) unchanged(w, () => mint(w, { ...input, verifiedEndpoint }), INVALID);
  const minted = mint(w, { ...input, verifiedEndpoint: `${ENDPOINT}/verified` });
  assert.equal(tables(w).capabilities[0].endpoint, `${ENDPOINT}/verified`);
  assert.deepEqual(JSON.parse(minted.bodyBytes).scope.allowedRoutes, NINE_ROUTES);
});

test('the command gate returns the eight-member scope of the capability, read again after an Agreement binds', async (t) => {
  const w = await storeWorld(t), { job, boot, input, minted } = mintedJob(w);
  const expected = { buyer: job.buyer, seller: job.seller, listingPin: job.listingPin, contextScopeHash: job.challengeHash, agreementHash: null, allowedRoutes: NINE_ROUTES,
    identityPresentationHash: input.presentationHash, endpoint: ENDPOINT };
  const first = w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot));
  assert.deepEqual(first, { jobId: job.jobId, scope: expected, generation: 1 });
  assert.ok(Object.isFrozen(first.scope));
  w.capabilities.bindDelegatedAgreement(bindInput(w, job, minted));
  assert.deepEqual(w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot)).scope, { ...expected, agreementHash: hashOf('agreement') });
});

for (const [name, member, route] of [['command', 'requireDelegatedCapability', NINE_ROUTES[0]], ['payment lookup', 'requirePaymentReadback', PAYMENTS]]) test(`the ${name} gate refuses a wrong route, request ID, body hash, bearer, delegation, generation or session key with its own code, and writes and signs nothing`, async (t) => {
  const w = await storeWorld(t), { boot, minted } = mintedJob(w), { delegation } = boot, { payload } = delegation;
  const gate = sellerCapabilityStore({ ...w.custody.internals, signDelegatedRequest: () => assert.fail('TEST the gate signs nothing') })[member];
  const call = (change = {}) => gate(gateInput(w, minted, boot, { route, ...change }));
  // A lookup is asked after its capability and delegation have expired; what it refuses then is the same.
  if (member === 'requirePaymentReadback') w.clock.time = Math.max(minted.expiresAt, payload.expiresAt) + 1;
  assert.equal(call({ delegation: { ...delegation, signature: SIGNATURE.toString('hex') } }).generation, 1, 'a hex signature hashes as its base64url form');
  const cases = [[{ route: IDENTITY }, CONFLICT], [{ route: '/dacs/v1/commitments/signature' }, CONFLICT], [{ requestId: 7 }, INVALID],
    [{ requestId: 'TEST id with spaces' }, INVALID], [{ bodyHash: hashOf('body').toUpperCase() }, INVALID], [{ capability: Buffer.alloc(32, 1).toString('base64url') }, CONFLICT],
    [{ capability: 'TEST-bearer' }, INVALID], [{ delegation: undefined }, INVALID], [{ delegation: { ...delegation, payload: 'TEST' } }, INVALID],
    [{ delegation: { ...delegation, signature: 'TEST-not-a-signature' } }, INVALID], [{ delegation: { ...delegation, payload: { ...payload, notBefore: Number.NaN } } }, INVALID],
    [{ delegation: { ...delegation, signature: Buffer.alloc(64, 8).toString('base64url') } }, CONFLICT],
    [{ delegation: { ...delegation, payload: { ...payload, expiresAt: payload.expiresAt - 1 } } }, CONFLICT],
    // Another session key changes the delegation's hash, which refuses it before the session key is compared.
    [{ delegation: { ...delegation, payload: { ...payload, sessionPublicKey: '0'.repeat(64) } } }, CONFLICT]];
  for (const [change, expected] of cases) unchanged(w, () => call(change), expected);
  const [capability] = tables(w).capabilities, [session] = tables(w).sessions;
  for (const [sql, value, restore, expected] of [
    ['UPDATE seller_delegated_capabilities SET delegation_expires_at = ?', LONG_DELEGATION + 1, LONG_DELEGATION, CONFLICT],
    ['UPDATE seller_delegated_capabilities SET presentationBytes = ?', presentationOf(boot.nonce, { kind: 'TEST-altered' }), capability.presentationBytes, ROW_INVALID],
    ['UPDATE seller_delegated_keys SET generation = ?', 2, session.generation, CONFLICT], ['UPDATE seller_delegated_keys SET claim = ?', buyer.claim, session.claim, CONFLICT]]) {
    writeSql(w, sql, value);
    unchanged(w, call, expected);
    writeSql(w, sql, restore);
  }
  assert.equal(call().generation, 1);
});

test('a capability minted with the signature commitment route allows it at the gate, and one minted with the nine routes does not', async (t) => {
  const w = await storeWorld(t), ten = delegatedCommandRoutes(true), signature = ten.at(-1);
  const signatureGate = ({ boot }, minted) => w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot, { route: signature }));
  const first = identityJob(w, 1), withSignature = mint(w, { ...first.input, scope: { ...first.input.scope, allowedRoutes: [...ten] } });
  assert.deepEqual(JSON.parse(withSignature.bodyBytes).scope.allowedRoutes, ten, 'the minted answer names the ten routes');
  assert.deepEqual(JSON.parse(tables(w).capabilities[0].scope).allowedRoutes, ten, 'the capability stores the ten routes');
  assert.equal(signatureGate(first, withSignature).jobId, first.job.jobId, 'its gate admits the signature commitment route');
  const second = identityJob(w, 2), nine = mint(w, second.input);
  unchanged(w, () => signatureGate(second, nine), CONFLICT);
});

test('the command gate and the Agreement bind refuse a capability once its own or its delegation expiry passes by the handle clock, whatever now the caller passes', async (t) => {
  const w = await storeWorld(t), long = mintedJob(w), short = mintedJob(w, 2, { delegationExpiresAt: NOW + 60_000 });
  const refused = ({ job, boot, minted }) => {
    unchanged(w, () => w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot, { now: NOW })), EXPIRED);
    unchanged(w, () => w.capabilities.bindDelegatedAgreement(bindInput(w, job, minted)), EXPIRED);
  };
  w.clock.time = NOW + 60_001;
  refused(short);
  assert.equal(w.capabilities.requireDelegatedCapability(gateInput(w, long.minted, long.boot)).generation, 1, 'a capability with a live delegation still answers');
  w.clock.time = long.minted.expiresAt + 1;
  refused(long);
});

test('the payment lookup gate admits an expired capability on the payments route only', async (t) => {
  const w = await storeWorld(t), { job, boot, minted } = mintedJob(w);
  const lookup = (route) => w.capabilities.requirePaymentReadback(gateInput(w, minted, boot, { route }));
  const live = w.capabilities.requireDelegatedCapability(gateInput(w, minted, boot, { route: PAYMENTS })), before = tables(w);
  for (const time of [w.clock.time, Math.max(minted.expiresAt, boot.delegation.payload.expiresAt) + 1]) {
    w.clock.time = time;
    assert.deepEqual(lookup(PAYMENTS), live);
    for (const route of NINE_ROUTES.filter((other) => other !== PAYMENTS)) unchanged(w, () => lookup(route), CONFLICT);
  }
  assert.equal(live.jobId, job.jobId);
  assert.deepEqual(tables(w), before, 'a lookup writes nothing');
});

test('an Agreement binds a capability once, a same-hash repeat returns the stored pair before and after a restart, and every other bind is refused', async (t) => {
  let w = await storeWorld(t);
  const { job, minted } = mintedJob(w), other = mintedJob(w, 2), stale = w.lease, pair = { agreementHash: hashOf('agreement'), generation: 1 };
  const bind = (change) => w.capabilities.bindDelegatedAgreement(bindInput(w, job, minted, change));
  assert.deepEqual(bind(), pair);
  assert.deepEqual(tables(w).capabilities.filter((row) => row.jobId === job.jobId).map((row) => [row.agreementHash, row.revision]), [[pair.agreementHash, 2]]);
  for (const restart of [false, true]) {
    if (restart) w = await w.restart();
    const before = tables(w);
    assert.deepEqual(bind(), pair, 'a same-hash repeat returns the stored pair');
    assert.deepEqual(tables(w), before);
  }
  for (const [change, expected] of [[{ agreementHash: hashOf('other agreement') }, CONFLICT], [{ expectedGeneration: 0 }, CONFLICT], [{ expectedGeneration: 2 }, CONFLICT],
    [{ lease: stale }, STOPPED], [{ capabilityDigest: hashOf('unknown') }, CONFLICT], [{ capabilityDigest: digestOf(w, other.minted) }, CONFLICT],
    [{ jobId: 'TEST-not-a-job' }, INVALID], [{ capabilityDigest: 'TEST' }, INVALID], [{ agreementHash: 'TEST' }, INVALID], [{ expectedGeneration: -1 }, INVALID],
    [{ extra: null }, INVALID]]) unchanged(w, () => bind(change), expected);
  assert.deepEqual(tables(w).sessions.map((session) => session.generation), [1, 1], 'binding never advances a generation');
});

test('the identity presentation reads back byte for byte with its hash, nonce and expiry after a restart, and is refused for any other capability or a lost lease', async (t) => {
  let w = await storeWorld(t);
  const { job, boot, input, minted } = mintedJob(w), other = mintedJob(w, 2), stale = w.lease;
  w = await w.restart();
  const read = (change = {}) => w.capabilities.readIdentityPresentation({ jobId: job.jobId, capabilityDigest: digestOf(w, minted), lease: w.lease, ...change });
  const before = tables(w);
  assert.deepEqual(read(), { presentationBytes: input.presentationBytes, presentationHash: input.presentationHash, nonce: boot.nonce, expiresAt: minted.expiresAt });
  assert.deepEqual(tables(w), before);
  for (const [change, expected] of [[{ capabilityDigest: digestOf(w, other.minted) }, PRESENTATION], [{ capabilityDigest: hashOf('unknown') }, PRESENTATION],
    [{ capabilityDigest: 'TEST' }, PRESENTATION], [{ lease: stale }, STOPPED]]) unchanged(w, () => read(change), expected);
  for (const [sql, value, restore] of [['UPDATE seller_delegated_capabilities SET presentationBytes = ? WHERE jobId = ?', presentationOf(boot.nonce, { kind: 'TEST-altered' }),
    input.presentationBytes], ['UPDATE seller_delegated_keys SET generation = ? WHERE jobId = ?', 2, 1]]) {
    writeSql(w, sql, value, job.jobId);
    unchanged(w, read, PRESENTATION);
    writeSql(w, sql, restore, job.jobId);
  }
  w.clock.time = minted.expiresAt;
  unchanged(w, read, PRESENTATION);
});

test('a mint whose presentation bytes changed, were reserialized, name another nonce, pass 32 KiB or are not UTF-8 is refused and writes nothing', async (t) => {
  const w = await storeWorld(t), { input, boot } = identityJob(w), presented = { kind: 'TEST-identity', sessionNonce: boot.nonce };
  const padded = (nonce, size) => presentationOf(nonce, { pad: 'x'.repeat(size - presentationOf(nonce, { pad: '' }).byteLength) });
  const cases = [{ presentationBytes: Buffer.from(input.presentationBytes.toString('utf8').replace('TEST-identity', 'TEST-identitx'), 'utf8') },
    withHash(Buffer.from(JSON.stringify(presented, null, 1), 'utf8')), withHash(presentationOf(hashOf('other nonce'))), withHash(padded(boot.nonce, 32 * 1024 + 1)),
    withHash(Buffer.from([0x7b, 0xff, 0x7d])), withHash(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input.presentationBytes])), { presentationBytes: 'TEST-presentation' }];
  for (const change of cases) unchanged(w, () => mint(w, { ...input, ...change }), PRESENTATION);
  const largest = identityJob(w, 2);
  assert.equal(mint(w, { ...largest.input, ...withHash(padded(largest.boot.nonce, 32 * 1024)) }).generation, 1, 'exactly 32 KiB is kept');
});

test('a mint is refused for a nonce with no challenge use, another job, buyer, claim or scope hash, or an expired nonce, and a consumed nonce mints once', async (t) => {
  const w = await storeWorld(t), { job, boot, input } = identityJob(w), second = identityJob(w, 2);
  // Job 3's nonce comes from the ledger with no bootstrap callback, so no challenge use names it.
  const third = jobFor(3);
  begin(w, third, 'TEST-begin-3');
  const direct = issue(w, third).sessionNonce;
  const unused = identityFor(w, third, { delegationHash: hashOf('delegation'), nonce: direct, delegationExpiresAt: LONG_DELEGATION }, 'TEST-identity-3');
  unchanged(w, () => mint(w, unused), CONFLICT);
  const foreign = second.boot.nonce;
  unchanged(w, () => mint(w, { ...input, nonce: foreign, ...withHash(presentationOf(foreign)), request: { ...input.request, nonce: foreign } }), CONFLICT);
  const [use] = tables(w).uses.filter((row) => row.jobId === job.jobId);
  for (const [column, value] of [['buyer', seller.claim], ['claim', buyer.claim], ['contextScopeHash', hashOf('other context')]]) {
    writeSql(w, `UPDATE seller_delegated_challenge_use SET ${column} = ? WHERE jobId = ?`, value, job.jobId);
    unchanged(w, () => mint(w, input), CONFLICT);
    writeSql(w, `UPDATE seller_delegated_challenge_use SET ${column} = ? WHERE jobId = ?`, use[column], job.jobId);
  }
  w.clock.time = boot.nonceExpiresAt;
  unchanged(w, () => mint(w, input), CONFLICT);
  w.clock.time = NOW;
  const minted = mint(w, input), again = identityFor(w, job, boot, 'TEST-identity-9');
  unchanged(w, () => mint(w, again), CONFLICT);
  assert.deepEqual(mint(w, input), minted, 'the first request ID replays its answer');
});

test('a mint whose capability insert or generation advance throws rolls back the challenge use, capability, answer and generation together', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w);
  for (const [table, event] of [['seller_delegated_capabilities', 'INSERT'], ['seller_delegated_keys', 'UPDATE']]) {
    const heal = cutOn(w, table, event);
    unchanged(w, () => mint(w, input), /TEST cut/);
    heal();
  }
  assert.equal(mint(w, input).generation, 1, 'the same identity mints once the cut is gone');
});

test('a mint that fails at its seal or at a row write after it leaves its plaintext answer zeroed, and a successful mint returns intact bytes', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w), { internals } = w.custody, held = [];
  const sealing = (fail) => sellerCapabilityStore({ ...internals, seal: (bytes, meta) => {
    held.push(bytes);
    if (fail) throw new Error('TEST seal');
    return internals.seal(bytes, meta);
  } });
  unchanged(w, () => sealing(true).mintCapability(input), /TEST seal/);
  const heal = cutOn(w, 'seller_delegated_capabilities', 'INSERT');
  unchanged(w, () => sealing(false).mintCapability(input), /TEST cut/);
  heal();
  const minted = sealing(false).mintCapability(input);
  assert.equal(held.length, 3);
  for (const bytes of held) assert.ok(bytes.every((byte) => byte === 0), 'the plaintext answer was zeroed');
  assert.equal(JSON.parse(minted.bodyBytes).capability, minted.capability, 'the returned answer is a copy made before the zeroing');
});

test('a mint consumes its challenge use through the session store it is given, with exactly the seven consume members', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w), seen = [];
  for (const store of [{}, null, w.capabilities]) unchanged(w, () => mint(w, { ...input, store }), INVALID);
  const store = { ...w.answers, consumeChallengeUse: (args) => { seen.push(Object.keys(args).sort()); return w.answers.consumeChallengeUse(args); } };
  mint(w, { ...input, store });
  assert.deepEqual(seen, [['buyer', 'consumedBy', 'contextScopeHash', 'jobId', 'nonce', 'seller', 'tx']]);
});

test('after an admitted identity refusal for the job, a new identity request ID still mints', async (t) => {
  const w = await storeWorld(t), { job, input } = identityJob(w), refused = unreserved('TEST-identity-0', IDENTITY);
  refuse(w, job, refused, { request: refusalRequest(refused, heldIdentity(job)) });
  assert.equal(readRow(w, 'TEST-identity-0').outcome, 'refusal');
  assert.equal(mint(w, input).generation, 1);
});

test('the bootstrap delegation reads back with its hash, expiry and nonce use, and is refused for an unknown nonce, another job, a changed claim or a stale lease', async (t) => {
  let w = await storeWorld(t);
  const { job, boot, input } = identityJob(w), other = identityJob(w, 2), stale = w.lease;
  const read = (change = {}) => w.capabilities.readBootstrapDelegation({ jobId: job.jobId, nonce: boot.nonce, lease: w.lease, ...change });
  const binding = { delegationHash: boot.delegationHash, delegationExpiresAt: LONG_DELEGATION, consumed: false };
  assert.deepEqual(read(), binding);
  w = await w.restart();
  const before = tables(w);
  assert.deepEqual(read(), binding, 'the same binding after a restart');
  assert.deepEqual(tables(w), before);
  for (const [change, expected] of [[{ nonce: hashOf('unknown') }, CONFLICT], [{ nonce: other.boot.nonce }, CONFLICT], [{ lease: stale }, STOPPED],
    [{ nonce: 'TEST' }, INVALID]]) unchanged(w, () => read(change), expected);
  writeSql(w, 'UPDATE seller_delegated_keys SET claim = ? WHERE jobId = ?', buyer.claim, job.jobId);
  unchanged(w, read, CONFLICT);
  writeSql(w, 'UPDATE seller_delegated_keys SET claim = ? WHERE jobId = ?', boot.claim, job.jobId);
  mint(w, { ...input, store: w.answers, lease: w.lease });
  assert.deepEqual(read(), { ...binding, consumed: true });
});

test('a challenge use naming a missing, pending, refused or altered bootstrap answer is refused by the delegation read with every row unchanged', async (t) => {
  const w = await storeWorld(t), { job, boot } = identityJob(w), pending = jobFor(2), refused = unreserved('TEST-bootstrap-9');
  begin(w, pending, 'TEST-begin-2');
  bootstrap(w, pending, 'TEST-bootstrap-2');
  refuse(w, job, refused, { request: refusalRequest(refused, heldIdentity(job)) });
  const read = () => w.capabilities.readBootstrapDelegation({ jobId: job.jobId, nonce: boot.nonce, lease: w.lease });
  const point = (requestId) => writeSql(w, 'UPDATE seller_delegated_challenge_use SET bootstrapRequestId = ? WHERE jobId = ?', requestId, job.jobId);
  for (const [requestId, expected] of [['TEST-none', CONFLICT], ['TEST-bootstrap-2', CONFLICT], ['TEST-bootstrap-9', ROW_INVALID]]) {
    point(requestId);
    unchanged(w, read, expected);
  }
  point('TEST-bootstrap-1');
  writeSql(w, 'UPDATE seller_delegated_answers SET delegation_expires_at = ? WHERE requestId = ?', NOW + 1, 'TEST-bootstrap-1');
  unchanged(w, read, ROW_INVALID);
});

test('the sealed identity answer for the largest Listing pin and request ID stays within the sealed value bound', async (t) => {
  const pin = { listingId: `TEST-${'L'.repeat(123)}`, version: Number.MAX_SAFE_INTEGER, contentHash: hashOf('largest pin') }, requestId = `TEST-${'I'.repeat(123)}`;
  const w = await storeWorld(t, { listingPin: pin });
  const job = jobFor(1, { expiresAt: NOW + 2 * LIFETIME_MS, challengeScope: { ...fixtureScope(jobOf(1), NOW), listingPin: pin } });
  const minted = mint(w, identityFor(w, job, bootstrapped(w, job), requestId));
  assert.ok(minted.bodyBytes.byteLength <= 8192, `${minted.bodyBytes.byteLength} bytes`);
  assert.deepEqual(readRow(w, requestId).bodyBytes, minted.bodyBytes);
});
