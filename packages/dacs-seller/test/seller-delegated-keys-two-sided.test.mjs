// The delegated session store over a real custody, transport store, challenge ledger and state lock: answer rows and the begin
// hold, the bootstrap callback inside the ledger's issue transaction, the challenge-use rows, the refusal rows with their bounds,
// and the capability store: mint, the command gate, the identity presentation, the Agreement bind and the bootstrap delegation.
// A restart closes the host side and opens the same files again with a new lease.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once as event } from 'node:events';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DELEGATED_COMMAND_ROUTES, delegatedCommandRoutes, sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { openDelegatedCustody, sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerContextScopeHash } from '../src/dacs/seller-transport-auth.mjs';
import { CHALLENGE_PATH, JOB as ROUTE_JOB, challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { KEY, LIFETIME_MS, NOW, PIN, buyer, custodyWorld, jobOf, seller, withDatabase } from './helpers/delegated-custody-fixture.mjs';

const BEGIN = '/dacs/v1/sessions/begin', BOOTSTRAP = '/dacs/v1/sessions/bootstrap', IDENTITY = '/dacs/v1/sessions/identity';
const MEMBERS = ['REFUSAL_MESSAGES', 'bootstrapAnswerOnIssue', 'completeAnswerRow', 'consumeChallengeUse', 'consumeUseOnAttempt', 'delegatedDigest', 'delegationDigest', 'readAnswerRow',
  'readFrozenBegin', 'reservePreCapability', 'stageBeginAnswer', 'stageRefusalAnswer'];
const ROW_KEYS = ['bodyBytes', 'bodyHash', 'outcome', 'permissionExpiresAt', 'proofHeader', 'request', 'requestId', 'revision', 'route', 'scopeExpiresAt', 'state', 'status'];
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
const MESSAGES = { unsupported: 'This kind of identity presentation is not supported. The supported kind is per-claim.',
  context_scope_invalid: 'The context scope is not acceptable.', context_generated_at: 'The context scope time is outside the allowed window.',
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

test('the session store has exactly twelve members and hashes a delegation through its one digest helper', async (t) => {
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

test('an answer row reads back with exactly its twelve members in each state', async (t) => {
  const w = await storeWorld(t), job = jobFor(1), input = reservation(w, job, 'TEST-begin-1');
  assert.equal(readRow(w, 'TEST-none'), null);
  w.answers.reservePreCapability(input);
  assert.deepEqual(readRow(w, 'TEST-begin-1'), { requestId: 'TEST-begin-1', route: BEGIN, bodyHash: input.bodyHash, state: 'reserved', outcome: null, status: null,
    bodyBytes: null, request: null, revision: 1, proofHeader: null, scopeExpiresAt: job.expiresAt, permissionExpiresAt: job.expiresAt });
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
  assert.deepEqual([row.scopeExpiresAt, row.permissionExpiresAt], [job.expiresAt, DELEGATION_EXPIRES]);
  assert.deepEqual([row.state, row.revision, row.request], ['answer-pending', 2, request]);
  assert.deepEqual(row.bodyBytes, Buffer.from(canonicalize({ sessionNonce: answer.sessionNonce, expiresAt: DELEGATION_EXPIRES, request }), 'utf8'));
  const columns = answerColumns(w, input.requestId);
  assert.deepEqual([columns.delegationHash, columns.delegation_expires_at], [w.answers.delegationDigest(DELEGATION), DELEGATION_EXPIRES]);
  assert.equal(issue(w, job).sessionNonce, answer.sessionNonce, 'a later issue of the same frozen scope reuses the nonce');
});

test('the earliest bootstrap delegation bounds a repeated begin on a shared nonce', async (t) => {
  const w = await storeWorld(t), job = jobFor();
  const { input } = begin(w, job);
  const first = bootstrap(w, job);
  const second = reservation(w, job, 'TEST-bootstrap-short', BOOTSTRAP);
  w.answers.reservePreCapability(second);
  const delegationExpiresAt = DELEGATION_EXPIRES - 1;
  const again = issue(w, job, w.answers.bootstrapAnswerOnIssue(callbackInput(w, job, second, { delegationExpiresAt })));
  assert.equal(again.sessionNonce, first.answer.sessionNonce);
  assert.equal(readRow(w, input.requestId).permissionExpiresAt, delegationExpiresAt);
  assert.equal(readRow(await w.restart(), input.requestId).permissionExpiresAt, delegationExpiresAt);
});

test('the answer reader checks the stored scope hash and expiry on a reservation', async (t) => {
  const w = await storeWorld(t), job = jobFor();
  const input = reservation(w, job, 'TEST-scope');
  w.answers.reservePreCapability(input);
  const read = () => readRow(w, input.requestId);
  assert.equal(read().scopeExpiresAt, job.expiresAt);
  writeSql(w, 'UPDATE seller_delegated_answers SET scopeHash = ?', hashOf('altered'));
  assert.throws(read, ROW_INVALID);
  writeSql(w, 'UPDATE seller_delegated_answers SET scopeHash = ?, scope_expires_at = ?', job.scopeHash, job.expiresAt + 1);
  assert.throws(read, ROW_INVALID);
});

test('a challenge use stays issued until the clock gives a valid time', async (t) => {
  const w = await storeWorld(t), job = jobFor();
  begin(w, job);
  const { answer } = bootstrap(w, job);
  const input = consumeInput(job, answer.sessionNonce);
  const direct = { ...w, answers: sellerSessionStore({ ...w.custody.internals, now: () => w.clock.time }) };
  for (const time of [NaN, Infinity, -Infinity, -1, 0.5]) {
    w.clock.time = time;
    for (const store of [w, direct]) unchanged(w, () => consume(store, input), { code: 'peer_clock_invalid', status: 503 });
  }
  w.clock.time = NOW;
  assert.equal(consume(w, input).nonceExpiresAt, answer.expiresAt);
  unchanged(w, () => consume(w, input), CONFLICT);
});

test('an inserted bootstrap refusal retains its delegation end after restart', async (t) => {
  const w = await storeWorld(t), job = jobFor(), input = unreserved('TEST-insert');
  refuse(w, job, input, { delegationExpiresAt: DELEGATION_EXPIRES });
  assert.equal(readRow(await w.restart(), input.requestId).permissionExpiresAt, DELEGATION_EXPIRES);
});

test('a refusal with a zero delegation end leaves no row', async (t) => {
  const w = await storeWorld(t);
  unchanged(w, () => refuse(w, jobFor(), unreserved('TEST-zero'), { delegationExpiresAt: 0 }), INVALID);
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

const ENDPOINT = 'https://seller.example.invalid/TEST', LONG_DELEGATION = NOW + 86_400_000;
const EXPIRED = { code: 'seller_session_capability_expired' }, PRESENTATION = { code: 'seller_session_presentation_invalid' };
const CAPABILITY_MEMBERS = ['bindDelegatedAgreement', 'mintCapability', 'readBootstrapDelegation', 'readCapabilityJob', 'readIdentityPresentation', 'requireDelegatedCapability', 'requirePaymentReadback'];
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

test('the capability store has exactly seven members, sees no rows of another handle, and its leased operations refuse a stale lease', async (t) => {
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

test('minting requires the issued ledger row for this job, buyer and scope', async (t) => {
  const w = await storeWorld(t), { input } = identityJob(w);
  const [issued] = tables(w).challenges;
  for (const [column, value] of [['jobId', jobOf(2)], ['buyer', seller.claim], ['challengeScopeHash', hashOf('other scope')], ['state', 'attempted']]) {
    const update = (next) => writeSql(w, `UPDATE kit_challenges SET ${column} = ? WHERE nonce = ?`, next, input.nonce);
    update(value);
    unchanged(w, () => mint(w, input), CONFLICT);
    update(issued[column]);
  }
  writeSql(w, 'DELETE FROM kit_challenges WHERE nonce = ?', input.nonce);
  unchanged(w, () => mint(w, input), CONFLICT);
});

async function waitingWriter(t, script, path, action, input) {
  const child = fork(new URL(script, import.meta.url), [path, action, JSON.stringify(input)]);
  const exit = event(child, 'exit');
  t.after(() => { if (child.connected) child.kill('SIGKILL'); });
  const [message] = await Promise.race([event(child, 'message'), exit]);
  assert.equal(message, 'ready');
  return async () => {
    child.send('go');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  };
}

for (const first of ['failure', 'mint']) test(`two processes commit ${first} first and recover one identity decision`, async (t) => {
  const w = await storeWorld(t), { job, boot, input } = identityJob(w);
  const second = identityFor(w, job, boot, 'TEST-second');
  w.close();
  const request = { nonce: input.nonce, jobId: job.jobId, buyer: seller.claim, path: 'context', challengeScopeHash: job.challengeHash, presentationHash: hashOf('other') };
  const fail = (point) => waitingWriter(t, './helpers/challenge-ledger-worker.mjs', w.path, 'attempt-then-die',
    { now: NOW, generation: hashOf('other process'), request, cut: { step: 1, point } });
  const grant = (cut) => waitingWriter(t, './helpers/seller-presentation-worker.mjs', w.dataDirectory, 'mint',
    { cut, mint: { ...input, store: undefined, lease: undefined, presentationBytes: input.presentationBytes.toString() } });
  const check = (state, count) => {
    const { challenges, uses, capabilities, sessions } = tables(w);
    assert.deepEqual([challenges[0].state, uses[0].state, capabilities.length, sessions[0].generation], [state, count ? 'consumed' : 'issued', count, count]);
  };
  const start = await grant(first === 'failure' ? 'conflict' : 'before');
  await (await fail('before'))();
  check('issued', 0);
  const commitFailure = await fail('after');
  if (first === 'failure') {
    await commitFailure();
    check('failed', 0);
    await start();
  } else {
    await start();
    check('issued', 0);
    await (await grant('after'))();
    check('issued', 1);
    await commitFailure();
  }
  check('failed', first === 'failure' ? 0 : 1);
  const next = await storeWorld(t, { dataDirectory: w.dataDirectory });
  const retry = (args) => mint(next, { ...args, store: next.answers, lease: next.lease });
  unchanged(next, () => retry(second), CONFLICT);
  if (first === 'failure') unchanged(next, () => retry(input), CONFLICT);
  else {
    const saved = readRow(next, input.requestId);
    assert.deepEqual(retry(input).bodyBytes, saved.bodyBytes);
    check('failed', 1);
  }
});

test('the ledger, session use and refusal commit together through process termination', async (t) => {
  const w = await storeWorld(t), job = jobFor();
  begin(w, job);
  const { sessionNonce: nonce } = bootstrap(w, job).answer;
  const input = reservation(w, job, 'TEST-identity-1', IDENTITY);
  w.answers.reservePreCapability(input);
  const refusal = refusalInput(w, job, input, { status: 409, code: 'peer_context_mismatch', message: MESSAGES.peer_context_mismatch,
    expectedRevision: 1, request: refusalRequest(input, heldIdentity(job)), lease: null });
  const consume = { jobId: job.jobId, nonce, consumedBy: input.requestId, refusal, lease: null };
  const attempt = { jobId: job.jobId, nonce, buyer: seller.claim, path: 'context', challengeScopeHash: job.challengeHash, presentationHash: hashOf(input.requestId) };
  w.close();
  for (const kill of ['before', 'after']) {
    const data = JSON.stringify({ kill, attempt, consume, time: w.clock.time });
    const child = fork(new URL('./helpers/seller-presentation-worker.mjs', import.meta.url), [w.path, 'refusal', data]);
    assert.deepEqual(await event(child, 'exit'), [null, 'SIGKILL']);
    const { uses, challenges } = tables(w);
    const row = answerColumns(w, input.requestId);
    assert.deepEqual([challenges[0].state, uses[0].state, row.state], kill === 'before'
      ? ['issued', 'issued', 'reserved'] : ['failed', 'consumed', 'answer-pending']);
  }
  const next = await storeWorld(t, { dataDirectory: w.dataDirectory });
  const pending = readRow(next, input.requestId);
  assert.deepEqual(pending.bodyBytes, refusalBody('peer_context_mismatch'));
  assert.equal(pending.proofHeader, null);
});
