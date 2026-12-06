// The delegated session store over a real custody, transport store, challenge ledger and state lock: answer rows and the begin
// hold, the bootstrap callback inside the ledger's issue transaction, the challenge-use rows, and the refusal rows with their bounds.
// A restart closes the host side and opens the same files again with a new lease.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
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

/** A custody world with the session store over its handle; `restart()` closes the host side and opens the same files anew. */
async function storeWorld(t, dataDirectory) {
  const w = await custodyWorld(t, dataDirectory === undefined ? {} : { dataDirectory });
  return { ...w, answers: sellerSessionStore(w.custody.internals), lease: w.custody.hostLease,
    restart: async () => { w.close(); const next = await storeWorld(t, w.dataDirectory); next.clock.time = w.clock.time; return next; } };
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
  sessions: db.prepare('SELECT * FROM seller_delegated_keys ORDER BY jobId').all() }));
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
