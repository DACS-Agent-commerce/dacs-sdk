import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { canonicalize, challengeDigest, checkPresentation, expectedEvaluations, identityBundleHash, presentedRefusal, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER } = await import('@kynesyslabs/dacs/wire');
const { attemptBuyerAnswer, buyerBundleMayLeave, challengeOfRow, checkAnswer, createRefusedMessageLimit, prepareSellerAnswer } = await import('../src/dacs/seller-presentation.mjs');
const { createWireSellerContextRoute } = await import('../src/dacs/seller-context-route.mjs');
const { createSellerHttpHandler } = await import('../src/dacs/seller-http.mjs');
const { CHALLENGE_LIFETIME_MS, watchSql } = await import('./helpers/challenge-route-fixture.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { testWallet } = await import('./helpers/protocol-fixture.mjs');
const { refusalIdentity } = await import('../src/seller-diagnostics.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { contextWireWorld, JOB, JOB2, T0, presentationFor } = await import('./helpers/context-wire-world.mjs');
import { syncBuiltinESMExports } from 'node:module';

const limitError = { code: 'refused_message_limit', status: 503 };
const places = (w) => w.internals.db.prepare('SELECT source, count(*) AS n FROM kit_refused_messages GROUP BY source ORDER BY source').all();
const total = (w) => places(w).reduce((n, row) => n + row.n, 0);
const unknown = '0'.repeat(64);
const connection = '127.0.0.1';
const fill = (w, n = 20, message = { connection }) => {
  for (let i = 0; i < n; i++) w.route.messageLimit.enter(message).answered(409);
};
const kinds = [{ kind: 'siwd', message: 'm', signature: 's', address: 'a' }, { kind: 'session-key', key: 'k', signature: 's' },
  { kind: 'sr1-root', rootClaim: 'did:demos:agent:' + '1'.repeat(64), aggregateSignature: 's' }];
const unread = (presentation) => ({ bundleTamper: (bundle) => { bundle.presentation = presentation; } });

// The counter, attempt hook and signing input use only the transport store.
function storeWorld(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-answers-')), path = join(directory, 'transport.sqlite');
  const state = { time: T0 }, now = () => state.time;
  const buyer = testWallet(1), seller = testWallet(2), other = testWallet(3);
  let store;
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = () => {
    store = createSellerTransportStore({ path, now });
    const internals = sellerStoreInternals(store), ledger = store.challenges;
    function issueFor(jobId, challengeScopeHash, deadline = null) {
      const request = { jobId, buyer: buyer.claim };
      const evaluationInputs = canonicalize({ ...request, challengeScopeHash, profile: FIXTURE_PROFILE });
      return ledger.issue(request, challengeScopeHash, { evaluationInputs, assertStillLive() {} }, undefined, deadline);
    }
    const issue = () => issueFor(JOB, sha256Hex(String(now()))).sessionNonce;
    return { path, state, internals, buyer, seller, other, listing: fixtureListing(seller, { now: T0 }), issue, issueFor,
      route: { messageLimit: createRefusedMessageLimit({ ...internals, now }) }, advance: (ms) => { state.time += ms; },
      challenges: () => ledger, challengeOf: ledger.retained, restartHost: () => { store.close(); return open(); },
      startContext: () => { const nonce = issue(); return { nonce, bundle: presentationFor(buyer, nonce, now()) }; },
      rows: () => internals.db.prepare('SELECT * FROM kit_challenges').all() };
  };
  return open();
}

async function listen(t, w) {
  const server = createServer(w.handler);
  server.listen(0, connection);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async ({ url, text, header }, change = {}) => {
    const response = await fetch(`http://${connection}:${server.address().port}${url}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: header, connection: 'close', ...change }, body: text,
    });
    const body = await response.json();
    if (response.status === 503 && body.error === 'refused_message_limit') assert.equal(response.headers.get(DACS_SELLER_HTTP_HEADER), null);
    return [response.status, body.error];
  };
}
async function worker(t, w, input, action = 'enter') {
  const child = fork(new URL('./helpers/seller-presentation-worker.mjs', import.meta.url), [w.path, action, JSON.stringify({ time: w.state.time, count: 1, message: { connection }, ...input })],
    { execArgv: [...process.execArgv, '--import', privateProfile] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, 'exit');
  const receive = () => Promise.race([once(child, 'message').then(([value]) => value), exited.then((status) => assert.fail(`worker exited ${status}`))]);
  assert.equal(await receive(), 'ready');
  return { send: () => child.send('go'), receive, exited, finish: async () => { const result = await receive(); assert.deepEqual(await exited, [0, null]); return result; } };
}

test('an open code still passes a full connection on another socket', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w);
  const good = await w.startContext(), bad = await w.startContext({ actor: w.other, nonce: unknown });
  for (let i = 0; i < 20; i++) assert.deepEqual(await post(bad), [409, 'context_challenge_mismatch']);
  for (let i = 0; i < 3; i++) assert.deepEqual(await post(bad), [503, 'refused_message_limit']);
  assert.equal(w.challengeOf(good.nonce).state, 'issued');
  assert.equal((await post(good))[0], 200);
  assert.deepEqual(places(w), [{ source: 'connection ' + connection, n: 20 }]);
});

function wrongSignature(w, request) {
  const envelope = JSON.parse(Buffer.from(request.header, 'base64url'));
  return { ...request, ...w.envelope(envelope.payload, w.other, envelope.delegation) };
}
test('a job with twenty refused envelopes waits one minute independently of other jobs', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w);
  const first = await w.startContext(), second = await w.startContext({ jobId: JOB2 }), bad = wrongSignature(w, first);
  for (let i = 0; i < 20; i++) assert.equal((await post(bad))[0], 401);
  for (const request of [bad, first]) assert.deepEqual(await post(request), [503, 'refused_message_limit']);
  assert.equal(w.challengeOf(first.nonce).state, 'issued');
  assert.equal((await post(second))[0], 200);
  w.advance(59_999);
  assert.deepEqual(await post(first), [503, 'refused_message_limit']);
  w.advance(1);
  const again = await w.startContext({ nonce: first.nonce, scopeChange: (scope) => { scope.generatedAt = T0; } });
  assert.equal((await post(again))[0], 200);
});

test('the byte limit precedes the code lookup even with a locked store', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w), good = await w.startContext();
  const large = { ...good, text: good.text.padEnd(65_537) };
  const lock = await worker(t, w, {}, 'lock');
  assert.deepEqual(await post(large), [413, 'body_too_large']);
  lock.send();
  assert.deepEqual(await lock.exited, [0, null]);
  for (let i = 0; i < 21; i++) assert.deepEqual(await post(large), [413, 'body_too_large']);
  assert.deepEqual(places(w), [{ source: 'connection ' + connection, n: 20 }]);
  assert.equal(w.challengeOf(good.nonce).state, 'issued');
  assert.equal((await post(good))[0], 200);
});

test('unverified envelopes take places without reaching the challenge attempt', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w), request = wrongSignature(w, await w.startContext());
  // The message counter prepares its own lookup at its first message. Count what the others prepare.
  assert.equal((await post(request))[0], 401);
  const sql = watchSql(t);
  for (let i = 1; i < 20; i++) assert.equal((await post(request))[0], 401);
  assert.deepEqual([sql.reads(), sql.writes(), w.counts.validations], [0, 0, 0]);
  assert.deepEqual(places(w), [{ source: 'job ' + JOB, n: 20 }]);
  assert.equal(w.challengeOf(request.nonce).state, 'issued');
});

test('only the first mismatched answer with a replaced code counts for its job', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w), nonce = await w.issue();
  w.advance(CHALLENGE_LIFETIME_MS);
  const good = await w.startContext(), old = await w.startContext({ nonce, actor: w.other });
  for (let i = 0; i < 21; i++) assert.deepEqual(await post(old), [409, 'context_challenge_mismatch']);
  assert.deepEqual(await post(old), [503, 'refused_message_limit']);
  assert.deepEqual(places(w).map((r) => r.n), [20, 1]);
  assert.equal((await post(good))[0], 200);
});

test('only committed places survive termination and a restart', async (t) => {
  const w = storeWorld(t);
  fill(w, 19);
  for (const kill of ['before', 'after']) {
    const child = await worker(t, w, { kill });
    child.send();
    assert.deepEqual(await child.exited, [null, 'SIGKILL']);
    assert.equal(total(w), kill === 'before' ? 19 : 20);
  }
  const next = w.restartHost();
  assert.throws(() => next.route.messageLimit.enter({ connection, code: unknown, jobId: JOB }), limitError);
  next.route.messageLimit.enter({ connection, jobId: JOB, code: next.issue() }).answered(200);
});

test('a full counter compares every open code at full length in one indexed lookup without writes', async (t) => {
  const w = storeWorld(t), db = w.internals.db;
  const codes = [];
  for (let i = 0; i < 4; i++) { codes.push(await w.issue()); w.advance(CHALLENGE_LIFETIME_MS); }
  const used = codes.pop();
  db.prepare("UPDATE kit_challenges SET state = 'failed' WHERE nonce = ?").run(used);
  fill(w);
  fill(w, 20, { connection, jobId: JOB, code: codes[0] });
  const compare = crypto.timingSafeEqual;
  const calls = [];
  t.mock.method(crypto, 'timingSafeEqual', (a, b) => { calls.push([a.length, b.length]); return compare(a, b); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const statements = [];
  db.pragma('query_only = ON');
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  for (const key of ['get', 'all']) {
    const run = proto[key];
    t.mock.method(proto, key, function (...args) { statements.push(this.source); return run.apply(this, args); });
  }
  for (const code of [...codes, used, unknown, undefined, 42, 'x'.repeat(60_000)]) {
    statements.length = calls.length = 0;
    assert.throws(() => w.route.messageLimit.enter({ connection, jobId: JOB, code }), limitError);
    assert.deepEqual(calls, Array(3).fill([32, 32]));
    assert.equal(statements.filter((sql) => /kit_challenges|kit_refused_messages/.test(sql)).length, 2);
  }
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + statements.find((sql) => sql.includes('kit_challenges'))).all(JOB);
  assert.match(plan[0].detail, /SEARCH .*kit_challenges_job/);
  db.pragma('query_only = OFF');
});

test('only client errors keep a place for sixty seconds and an invalid clock takes none', async (t) => {
  const w = storeWorld(t), { enter, refused } = w.route.messageLimit;
  for (const status of [200, 399, 500, 503]) { enter({ connection }).answered(status); assert.equal(total(w), 0); }
  for (const status of [400, 499]) enter({ connection }).answered(status);
  fill(w, 18);
  refused('other');
  enter({ connection, jobId: JOB, code: await w.issue() }).answered(200);
  w.advance(59_999);
  assert.throws(() => refused(connection), limitError);
  w.advance(1);
  refused(connection);
  assert.equal(total(w), 1);
  for (const time of [-1, 0.1, null]) {
    w.state.time = time;
    assert.throws(() => refused(connection), { code: 'peer_clock_invalid', status: 503 });
    assert.equal(total(w), 1);
  }
});

function seed(w, count) {
  const insert = w.internals.db.prepare('INSERT INTO kit_refused_messages (source, at) VALUES (?, ?)');
  w.internals.transaction(() => { for (let i = 0; i < count; i++) insert.run('connection ' + i, w.state.time); });
}
test('a late successful answer leaves refused messages in place in the next minute', (t) => {
  const w = storeWorld(t);
  const late = w.route.messageLimit.enter({ connection });
  w.advance(60_000);
  fill(w);
  late.answered(200);
  assert.equal(total(w), 20);
  assert.throws(() => w.route.messageLimit.enter({ connection }), limitError);
});

test('the seller reports the challenge clock and refused message codes', () => {
  for (const code of ['context_challenge_already_ended', 'refused_message_limit']) {
    assert.equal(refusalIdentity({ code }).code, code);
  }
});

test('moving the clock back releases future places in both counters', async (t) => {
  const w = storeWorld(t);
  fill(w);
  for (const n of [0, 999]) {
    seed(w, n);
    w.advance(-3_600_000);
    w.route.messageLimit.refused(connection);
    assert.equal(total(w), 1);
  }
});

async function race(w, children, inside = () => {}) {
  const db = w.internals.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    await Promise.all(children.map(async (child) => { child.send(); assert.equal(await child.receive(), 'waiting'); }));
    inside(db);
  } finally { db.exec('COMMIT'); }
  return (await Promise.all(children.map((child) => child.finish()))).flat().sort();
}

test('a place taken while waiting for the lock counts at the new time', async (t) => {
  const w = storeWorld(t);
  fill(w, 19);
  const child = await worker(t, w, { wait: true, advance: 1 });
  assert.deepEqual(await race(w, [child], (db) => db.prepare('INSERT INTO kit_refused_messages (source, at) VALUES (?, ?)').run('connection ' + connection, T0 + 1)), [limitError.code]);
  assert.equal(total(w), 20);
});

test('two processes take at most twenty places including a race for the last place', async (t) => {
  const w = storeWorld(t);
  const children = await Promise.all([1, 2].map(() => worker(t, w, { count: 15 })));
  const results = [];
  for (let i = 0; i < 15; i++) {
    results.push(...await Promise.all(children.map((child) => { child.send(); return child.receive(); })));
  }
  for (const child of children) assert.deepEqual(await child.exited, [0, null]);
  assert.equal(results.filter((result) => result === 'taken').length, 20);
  assert.equal(results.filter((result) => result === limitError.code).length, 10);
  w.advance(60_000);
  fill(w, 19);
  assert.deepEqual(await race(w, await Promise.all([1, 2].map(() => worker(t, w, { wait: true })))), [limitError.code, 'taken']);
  assert.equal(total(w), 20);
});

test('a thousand connection places still leave room for an open code and expire together', async (t) => {
  const w = storeWorld(t);
  seed(w, 1000);
  w.advance(60_000);
  const good = await w.startContext();
  const { db } = w.internals;
  const batch = createRefusedMessageLimit({ db, now: () => w.state.time, transaction: (work) => db.transaction(work).immediate() });
  db.transaction(() => { for (let i = 0; i < 1000; i++) batch.refused(String(i)); }).immediate();
  assert.equal(total(w), 1000);
  assert.throws(() => w.route.messageLimit.refused('new'), limitError);
  w.route.messageLimit.enter({ connection, jobId: JOB, code: good.nonce }).answered(200);
  w.advance(60_000);
  w.route.messageLimit.refused('new');
  const next = await w.restartHost();
  assert.equal(total(next), 1);
  seed(next, 998);
  const children = await Promise.all(['a', 'b'].map((name) => worker(t, next, { wait: true, message: { connection: name } })));
  assert.deepEqual(await race(next, children), [limitError.code, 'taken']);
  assert.equal(total(next), 1000);
});

function addChallengeUse(db, code) {
  db.exec('CREATE TABLE seller_delegated_challenge_use (jobId TEXT, nonce TEXT, state TEXT, PRIMARY KEY(jobId, nonce))');
  db.prepare("INSERT INTO seller_delegated_challenge_use VALUES (?, ?, 'issued')").run(JOB, code);
}

test('a consumed session use closes the code even between the two lookups', async (t) => {
  const w = storeWorld(t), code = await w.issue(), db = w.internals.db;
  fill(w);
  addChallengeUse(db, code);
  const message = { connection, jobId: JOB, code };
  const child = await worker(t, w, { wait: true, message });
  assert.deepEqual(await race(w, [child], () => db.exec("UPDATE seller_delegated_challenge_use SET state = 'consumed'")), [limitError.code]);
  const next = await worker(t, w, { message });
  next.send();
  assert.deepEqual(await next.finish(), [limitError.code]);
  assert.equal(total(w), 20);
});

function inputFor(w, request) {
  return { path: 'context', nonce: request.nonce, jobId: JOB, buyer: w.buyer.claim, challengeScopeHash: w.challengeOf(request.nonce).challengeScopeHash,
    presentationHash: sha256Hex(canonicalize(request.bundle)) };
}
function evaluations(w) {
  const session = { job: JOB, parties: { buyer: w.buyer.claim, seller: w.seller.claim }, profile: { name: 'test' }, chain: 'test', orchestrator: 'local', extra: 1 };
  const requirement = w.listing.buyerRequirement;
  return expectedEvaluations(session, { sellerAboutBuyer: requirement, buyerAboutSeller: requirement }).evaluations;
}

test('the presentation and its challenge digest bind the complete saved evaluation', async (t) => {
  const w = storeWorld(t), request = await w.startContext(), input = inputFor(w, request);
  const saved = evaluations(w).sellerAboutBuyer;
  const result = attemptBuyerAnswer(w.challenges(), input, request.bundle, { seller: w.seller.claim, savedEvaluation(jobId) {
    assert.equal(w.internals.db.inTransaction, true);
    assert.equal(w.challengeOf(request.nonce).state, 'attempted');
    assert.equal(jobId, JOB);
    return saved;
  } });
  assert.deepEqual(result.evaluation, saved);
  const challenge = challengeOfRow(w.challengeOf(request.nonce), result.evaluation);
  const { presented } = checkAnswer(request.bundle, challenge);
  assert.deepEqual(presented, { for: saved, bundle: request.bundle, challenge: challengeDigest({ for: saved, nonce: request.nonce, until: T0 + CHALLENGE_LIFETIME_MS }) });
  for (const member of ['profile', 'chain', 'orchestrator', 'extra', 'requirement']) {
    const changed = structuredClone(saved);
    (member === 'requirement' ? changed : changed.session)[member] = 'different';
    assert.equal(presentedRefusal(presented, changed), 'other-evaluation');
  }
});

test('only a synchronous saved evaluation of this session admits the first answer', async (t) => {
  const w = await contextWireWorld(t), request = await w.startContext(), post = await listen(t, w);
  const saved = evaluations(w).sellerAboutBuyer;
  assert.throws(() => createWireSellerContextRoute({ ...w.routeOptions, savedEvaluation: undefined }), TypeError);
  const base = { path: request.url, challengePath: (await w.sign()).url, challengeOnWire() {}, handleContext: w.route.handleContext };
  assert.throws(() => createSellerHttpHandler(w.agent, { wire: w.wire, context: { ...base, messageLimit: undefined } }), TypeError);
  const other = w.other.claim;
  const failures = [() => null, () => { throw new Error('unavailable'); }, () => Promise.resolve(saved), () => ({ ...saved, requirement: null }),
    () => ({ ...saved, session: { ...saved.session, job: JOB2 } }), ...['seller', 'buyer'].map((key) => () => ({
      ...saved, session: { ...saved.session, parties: { ...saved.session.parties, [key]: other } } })),
    () => ({ ...saved, subject: other }), () => ({ ...saved, evaluator: other })];
  for (const read of failures) {
    w.behaviour.savedEvaluation = read;
    assert.deepEqual(await post(request), [503, 'session_admission_unavailable']);
    assert.equal(w.challengeOf(request.nonce).state, 'issued');
    assert.deepEqual([w.counts.validations, w.counts.holds.length, w.counts.vetWrites, total(w)], [0, 0, 0, 0]);
  }
  w.behaviour.savedEvaluation = () => saved;
  assert.equal((await post(request))[0], 200);
  assert.equal(w.counts.holds.length, 1);
});

async function competingRequests(t, other) {
  const w = await contextWireWorld(t);
  if (other) { await w.issue(); w.advance(CHALLENGE_LIFETIME_MS); }
  const child = await worker(t, w, { time: w.state.time + 1, other }, 'route');
  const challenge = await w.sign();
  child.send();
  const childIssue = child.receive();
  if (other) await childIssue;
  const [ours, theirs] = await Promise.all([w.post(challenge), childIssue]);
  const first = ours.status === 200;
  assert.deepEqual([ours.status, theirs.status].sort(), [200, 409]);
  if (other) assert.equal(first, true);
  assert.equal(first ? theirs.error : ours.body.error, 'context_challenge_mismatch');
  child.send();
  const right = child.finish();
  const left = await w.post(await w.startContext({ nonce: ours.body.sessionNonce ?? unknown }));
  const result = await right;
  assert.deepEqual([left.status, result.status], first ? [200, 409] : [409, 200]);
  assert.deepEqual([w.counts.holds.length, result.holds], first ? [1, 0] : [0, 1]);
  assert.deepEqual([w.counts.vetWrites, result.writes], first ? [2, 0] : [0, 2]);
  assert.equal(w.rows().length, other ? 2 : 1);
  assert.equal(w.rows().filter((row) => row.state === 'accepted').length, 1);
  assert.equal(w.challenges().jobBinding(JOB).buyer, w.buyer.claim);
  assert.equal(w.internals.db.prepare("SELECT count(*) AS n FROM kit_allocations WHERE state = 'live'").get().n, 1);
}
test('only the original buyer replaces an expired challenge across processes', (t) => competingRequests(t, true));
test('two processes requesting different terms for one buyer receive one challenge', (t) => competingRequests(t, false));

test('each unsupported kind replays its own refusal after restart only for the same bytes', async (t) => {
  for (const proof of kinds) {
    const w = await contextWireWorld(t), request = await w.startContext(unread(proof)), post = await listen(t, w);
    const answer = await w.post(request);
    assert.deepEqual([answer.status, answer.body], [409, { error: 'unsupported', message: `unsupported (cause: ${proof.kind})` }]);
    assert.deepEqual(await post(request), [409, 'unsupported']);
    assert.deepEqual([w.challengeOf(request.nonce).failure.code, w.counts.validations, w.counts.vetWrites], ['unsupported', 0, 0]);
    const next = await w.restartHost();
    next.behaviour.savedEvaluation = () => null;
    assert.equal((await next.post(request)).text, answer.text);
    assert.equal((await next.post(await next.startContext({ nonce: request.nonce }))).body.error, 'context_challenge_consumed');
  }
});

test('the presenting buyer proves control beside a second unsigned claim', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w);
  const bundleChange = (b) => b.claims.push({ ref: w.other.claim });
  assert.equal((await post(await w.startContext({ bundleChange })))[0], 200);
  const bundleTamper = (b) => { b.presentation.signatures[0].signature = w.other.signBytes(Buffer.from('test')).toString('base64url'); };
  assert.deepEqual(await post(await w.startContext({ jobId: JOB2, bundleChange, bundleTamper })), [409, 'buyer_bundle_unauthenticated']);
});

test('refusals and diagnostics omit the nonce on first attempts and repeats', async (t) => {
  const w = await contextWireWorld(t), post = await listen(t, w);
  const lines = [];
  for (const method of ['log', 'error', 'warn', 'info']) t.mock.method(console, method, (...args) => lines.push(...args));
  for (const request of [await w.startContext({ presenter: w.other }), await w.startContext({ jobId: JOB2, ...unread(kinds[0]) })]) {
    const answers = [await w.post(request), await w.post(request)];
    assert.equal((await post(request))[0], 409);
    assert.ok(answers.every(({ status }) => status === 409));
    assert.equal(JSON.stringify([answers, lines]).includes(request.nonce), false);
  }
});

test('a new challenge ends by the job deadline and keeps its full lifetime', async (t) => {
  const w = storeWorld(t), until = T0 + CHALLENGE_LIFETIME_MS;
  const issue = (deadline, jobId = JOB) => w.issueFor(jobId, sha256Hex(jobId), deadline);
  assert.throws(() => issue(until - 1), { code: 'context_challenge_ends_after_job', status: 409 });
  assert.equal(w.rows().length, 0);
  assert.equal(issue(until).expiresAt, until);
  assert.deepEqual(issue(until - 1), issue(until));
  assert.equal(issue(null, JOB2).expiresAt, until);
});

test('an answer carries judged claims and distinguishes kind, presenter and nonce', async (t) => {
  const w = storeWorld(t), { nonce, bundle } = await w.startContext();
  const evaluation = evaluations(w).sellerAboutBuyer, challenge = challengeOfRow(w.challengeOf(nonce), evaluation);
  assert.deepEqual(checkAnswer(bundle, challenge), { presented: { for: evaluation, challenge: challengeDigest(challenge), bundle },
    claims: [{ ref: w.buyer.claim, standing: 'control proved' }] });
  assert.throws(() => checkAnswer({ ...bundle, presentation: kinds[1] }, challenge), { code: 'unsupported', cause: 'session-key' });
  assert.throws(() => checkAnswer(bundle, { ...challenge, for: { subject: w.other.claim } }), { code: 'peer_context_mismatch' });
  assert.throws(() => checkAnswer(bundle, { ...challenge, nonce: unknown }), { code: 'context_challenge_mismatch' });
});

test('the seller prepares only a live buyer challenge for this job and preserves the signing bytes', async (t) => {
  const w = storeWorld(t), evaluation = evaluations(w).buyerAboutSeller;
  const issued = { issuer: w.buyer.claim, jobId: JOB, seller: w.seller.claim, sessionNonce: 'a'.repeat(32), expiresAt: T0 + 1 };
  const use = { evaluation, identity: w.listing.seller.identity, now: T0 };
  for (const edit of [{ issuer: w.other.claim }, { seller: w.other.claim }, { jobId: JOB2 }, { sessionNonce: 'a'.repeat(31) }, { sessionNonce: 'A'.repeat(32) }, { expiresAt: T0 }]) {
    assert.throws(() => prepareSellerAnswer({ ...issued, ...edit }, use), { code: 'seller_challenge_invalid', status: 409 });
  }
  const { bundle, challenge, signedBytes } = prepareSellerAnswer(issued, use);
  assert.equal(bundle.presentation, undefined);
  assert.deepEqual(bundle.claims, use.identity.claims);
  assert.equal(Buffer.from(signedBytes).toString(), 'dacs-bundle-presentation:v1:' + identityBundleHash(bundle));
  const signature = w.seller.signBytes(signedBytes).toString('base64url');
  assert.equal(checkPresentation({ ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: bundle.presentedBy, signature }] } }, challenge).ok, true);
});

test('a buyer bundle stays private until its challenge is used up', async (t) => {
  const w = await contextWireWorld(t), unused = await w.issue();
  const mayLeave = (nonce) => buyerBundleMayLeave(w.challenges(), nonce);
  assert.equal(mayLeave(unknown), false);
  assert.equal(mayLeave(unused), false);
  w.advance(CHALLENGE_LIFETIME_MS);
  assert.equal(mayLeave(unused), false);
  const request = await w.startContext();
  assert.equal((await w.post(request)).status, 200);
  assert.equal(mayLeave(request.nonce), true);
});

test('a throwing or asynchronous attempt callback rolls both rows back across restart', async (t) => {
  let w = storeWorld(t);
  const request = await w.startContext(), input = inputFor(w, request);
  addChallengeUse(w.internals.db, request.nonce);
  for (const asynchronous of [false, true]) {
    assert.throws(() => w.challenges().attempt(input, (answer, db) => {
      assert.equal(answer.kind, 'validate');
      assert.equal(db.inTransaction, true);
      db.exec("UPDATE seller_delegated_challenge_use SET state = 'consumed'");
      if (asynchronous) return Promise.resolve();
      throw new Error('rollback');
    }), asynchronous ? /synchronously/ : /rollback/);
    w = await w.restartHost();
    assert.equal(w.challengeOf(request.nonce).state, 'issued');
    assert.equal(w.internals.db.prepare('SELECT state FROM seller_delegated_challenge_use').get().state, 'issued');
  }
});
