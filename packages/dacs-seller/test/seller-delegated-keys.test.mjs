// The delegated session store over a real custody, transport store, challenge ledger and state lock: answer rows and the begin
// hold, the bootstrap callback inside the ledger's issue transaction, and the challenge-use rows. A restart closes the host side and
// opens the same files again with a new lease.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { openDelegatedCustody, sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerContextScopeHash } from '../src/dacs/seller-transport-auth.mjs';
import { CHALLENGE_PATH, JOB as ROUTE_JOB, challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { KEY, LIFETIME_MS, NOW, PIN, buyer, custodyWorld, jobOf, seller, withDatabase } from './helpers/delegated-custody-fixture.mjs';

const BEGIN = '/dacs/v1/sessions/begin', BOOTSTRAP = '/dacs/v1/sessions/bootstrap';
const MEMBERS = ['bootstrapAnswerOnIssue', 'completeAnswerRow', 'consumeChallengeUse', 'delegatedDigest', 'delegationDigest', 'readAnswerRow', 'readFrozenBegin',
  'reservePreCapability', 'stageBeginAnswer'];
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

test('the session store has exactly nine members and hashes a delegation through its one digest helper', async (t) => {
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
