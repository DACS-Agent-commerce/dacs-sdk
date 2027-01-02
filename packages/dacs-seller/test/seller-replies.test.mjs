import nodeTest from 'node:test';
import { Worker, workerData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { saveTwoSidedOrder } = await import('./helpers/saved-two-sided-order.mjs');
const { verifySessionAnswer } = await import('../../dacs-client/src/dacs/session-answer-proof.mjs');
const { ENDPOINT, buyer, pendingIdentity, seller, sessionAnswerWorld } = await import('./helpers/session-answer-world.mjs');
const { testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { PIN } = await import('./helpers/delegated-custody-fixture.mjs');
const { createWireContext } = await import('../src/dacs/seller-wire-requests.mjs');
const { LISTING } = await import('./helpers/wire-routes-world.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');
const { createRequestPlaces } = await import('../src/dacs/seller-request-places.mjs');
const { createDelegatedSessionRoutes } = await import('../src/dacs/seller-delegated-sessions.mjs');
const { createSellerHttpHandler, SELLER_HTTP_MAX_CONCURRENT } = await import('../src/dacs/seller-http.mjs');

const path = DACS_SELLER_SESSION_PATHS.replies;
const bytes = (value) => Buffer.from(canonicalize(value));
const conflict = { status: 409, code: 'seller_session_request_conflict' };
const invalid = { status: 400, code: 'seller_session_request_invalid' };
const unavailable = { status: 503, code: 'seller_session_answer_unavailable' };
const next = (request, body = { status: 'indeterminate' }, status = 200) => ({ ...request,
  requestId: request.requestId.replace(/\d+$/, (n) => String(Number(n) + 1)), answer: { to: request.requestId, status, body } });

// The context route supplies this counter. Exercise the lookup before and inside the store transaction.
function limitFor(internals) {
  const counts = new Map();
  const count = (id) => counts.set(id, (counts.get(id) ?? 0) + 1);
  return {
    counts, refused: count,
    enter({ connection, jobId, opens }) {
      const pick = () => {
        const id = opens(jobId) ? jobId : connection;
        if (counts.get(id) >= 20) throw new SellerTransportError('refused_message_limit', 503);
        return id;
      };
      pick();
      const id = internals.transaction(pick);
      return { answered(status) { if (status >= 400 && status < 500) count(id); } };
    },
  };
}

async function start(t, previous = null) {
  const w = previous ? await previous.restart() : await sessionAnswerWorld(t);
  const { internals, sessions } = w.custody, { db } = internals;
  const messageLimit = limitFor(internals);
  const context = { messageLimit, path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge, challengeOnWire() {} };
  const now = () => w.clock.time;
  const sessionRoutes = createDelegatedSessionRoutes({ listing: LISTING, store: w.answers, internals, sessions, hostLease: w.lease,
    wire: { ...w.wire, binding: w.binding, policyDigest: null, tuple: jobId => w.store.purchaseProfile(jobId) },
    publicEndpoint: ENDPOINT, now, context, maxStartsPerHour: 12, capabilityStore: w.capabilities });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const ask = (method, input) => {
    const answer = sessionRoutes.counterparty[method](input, { signal: controller.signal });
    answer.catch(() => {});
    return answer;
  };
  const job = async (n) => {
    const { jobId, delegation, minted } = await pendingIdentity(w, n);
    return { jobId, requestId: `TEST-begin-${n}-reply-1`, capability: minted.capability, delegation, answer: null };
  };
  const request = previous?.request ?? await job(1);
  const parties = { jobId: request.jobId, buyer: buyer.claim, seller: seller.claim };
  const challenge = { ...parties, idempotencyKey: '00000000-0000-4000-8000-000000000001' };
  const identity = { ...parties, identityBundle: { sessionNonce: 'test' }, requirement: {} };
  const send = (body = request, rawBody = bytes(body), signal = controller.signal) => sessionRoutes.handlers[path]({ body, rawBody, signal, connection: 'loopback' });
  const verify = ({ status, bodyBytes, proofHeader }, body = request, changes = {}) => verifySessionAnswer({ header: proofHeader, status, bodyBytes,
    path, requestBytes: bytes(body), requestId: body.requestId, seller: seller.claim, endpoint: ENDPOINT, now, ...changes });
  const rows = () => db.prepare('SELECT * FROM seller_replies').all();
  const others = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'seller_replies' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
  return { ...w, db, send, job, ask, verify, rows, others, challenge, identity, request, context, sessionRoutes, messageLimit };
}

for (const first of ['question', 'request']) test(`the signed challenge binds the request when the ${first} arrives first`, async (t) => {
  const w = await start(t);
  const waiting = first === 'request' ? w.send() : null;
  w.ask('issueChallenge', w.challenge);
  const reply = await (waiting ?? w.send());
  assert.deepEqual(reply.bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
  w.verify(reply);
  assert.throws(() => w.verify(reply, { ...w.request, jobId: 'other' }));
  assert.throws(() => w.verify(reply, w.request, { requestId: 'other' }));
  assert.throws(() => w.verify(reply, w.request, { seller: buyer.claim }));
});

test('a saved question is signed again on repeat and after a restart', async (t) => {
  const w = await start(t);
  w.ask('issueChallenge', w.challenge);
  const reply = await w.send();
  assert.equal(w.rows().length, 1);
  const repeated = await w.send();
  assert.deepEqual(repeated.bodyBytes, reply.bodyBytes);
  w.verify(repeated);
  const reopened = await start(t, w);
  reopened.clock.time += 61000;
  assert.throws(() => reopened.verify(reply));
  const fresh = await reopened.send();
  assert.deepEqual(fresh.bodyBytes, reply.bodyBytes);
  reopened.verify(fresh);
  const saved = reopened.rows();
  await assert.rejects(reopened.send(next(w.request)), { status: 408, code: 'seller_session_answer_expired' });
  assert.deepEqual(reopened.rows(), saved);

  // Only a new question gets a new deadline. Ask on the next job with the same seller.
  const second = await reopened.job(2);
  const challenge = { ...w.challenge, jobId: second.jobId };
  const answer = reopened.ask('issueChallenge', challenge);
  const question = await reopened.send(second);
  assert.deepEqual(question.bodyBytes, bytes({ kind: 'challenge', ...challenge }));
  reopened.verify(question, second);
  const response = next(second, { issued: 'fresh' });
  const pending = reopened.send(response);
  assert.deepEqual(await answer, response.answer.body);
  const identity = { ...w.identity, jobId: second.jobId };
  reopened.ask('evaluate', identity);
  assert.deepEqual((await pending).bodyBytes, bytes({ kind: 'identity', ...identity }));
});

test('the question is saved before signing and remains available after a failed save', async (t) => {
  const w = await start(t);
  w.db.exec("CREATE TRIGGER pause BEFORE INSERT ON seller_replies BEGIN SELECT RAISE(ABORT, 'pause'); END");
  const before = w.others(), signatures = w.roles.counts.readOnly;
  w.ask('issueChallenge', w.challenge);
  await assert.rejects(w.send(), unavailable);
  assert.equal(w.roles.counts.readOnly, signatures);
  assert.deepEqual(w.others(), before);
  assert.deepEqual(w.rows(), []);
  w.db.exec('DROP TRIGGER pause');
  assert.deepEqual((await w.send()).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
});

test('old, changed, out of sequence and foreign requests leave every row intact', async (t) => {
  const w = await start(t), second = await w.job(2);
  const r = w.request, s = next(r);
  const first = w.ask('issueChallenge', w.challenge);
  await w.send();
  const pending = w.send(s);
  await first;
  w.ask('readRecord', w.identity);
  await pending;
  const saved = w.rows(), before = w.others();
  for (const body of [r, { ...s, answer: { ...s.answer, body: {} } }, { ...next(s), answer: s.answer }, { ...next(s), answer: null },
    next(next(s)), { ...second, capability: r.capability, delegation: r.delegation }]) {
    await assert.rejects(w.send(body), conflict);
    assert.deepEqual(w.rows(), saved);
  }
  assert.deepEqual(w.others(), before);
});

test('a record answer reaches its question once and the repeated question goes out again', async (t) => {
  const w = await start(t);
  const answer = w.ask('readRecord', w.identity);
  const first = await w.send();
  const second = w.send(next(w.request));
  assert.deepEqual(await answer, { status: 'indeterminate' });
  w.ask('readRecord', w.identity);
  assert.deepEqual((await second).bodyBytes, first.bodyBytes);
  assert.equal(w.rows()[0].requestId, next(w.request).requestId);
});

test('a different question receives no answer to the saved question', async (t) => {
  const w = await start(t);
  w.ask('readRecord', w.identity);
  await w.send();
  const reopened = await start(t, w);
  const pending = reopened.send(next(w.request));
  reopened.ask('evaluate', w.identity);
  assert.deepEqual((await pending).bodyBytes, bytes({ kind: 'identity', ...w.identity }));
});

test('an idle request ends after five seconds without saving and can be repeated', async (t) => {
  const w = await start(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = w.send();
  t.mock.timers.tick(4999);
  const signatures = w.roles.counts.readOnly;
  t.mock.timers.tick(1);
  const idle = await pending;
  assert.equal(w.roles.counts.readOnly, signatures + 1);
  assert.deepEqual(idle.bodyBytes, bytes({ kind: 'none', jobId: w.request.jobId }));
  w.verify(idle);
  assert.deepEqual(w.rows(), []);
  const older = w.send(), newer = w.send();
  assert.deepEqual((await older).bodyBytes, idle.bodyBytes);
  w.ask('issueChallenge', w.challenge);
  assert.deepEqual((await newer).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
});

test('a question expires after ten seconds and a disconnected request leaves no waiter', async (t) => {
  const w = await start(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const question = w.ask('issueChallenge', w.challenge);
  t.mock.timers.tick(10000);
  await assert.rejects(question);
  const controller = new AbortController();
  const pending = w.send(w.request, bytes(w.request), controller.signal);
  controller.abort();
  await assert.rejects(pending, unavailable);
  assert.deepEqual(w.rows(), []);
});

test('malformed, stopped and expired requests preserve challenge, slot and hold state', async (t) => {
  const w = await start(t), r = w.request, s = next(r);
  const before = w.others();
  for (const body of [{ ...r, extra: true }, { ...r, requestId: 'bad' }, { ...r, capability: {} }, { ...r, delegation: null },
    { ...r, answer: {} }, next(r, { data: 'a'.repeat(61440) }), next(r, {}, 400), next(r, {}, 201), { ...s, answer: { ...s.answer, extra: 1 } }]) {
    await assert.rejects(w.send(body), invalid);
  }
  await assert.rejects(w.send(r, Buffer.from(JSON.stringify(r, null, 2))), invalid);
  w.flags.stopped = true;
  await assert.rejects(w.send(), { status: 503, code: 'seller_stopped' });
  w.flags.stopped = false;
  w.clock.time += 86400000;
  await assert.rejects(w.send(), { status: 408, code: 'seller_session_capability_expired' });
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(w.others(), before);
});

test('only a live capability of the current session generation identifies its job', async (t) => {
  const w = await start(t), { jobId, capability } = w.request;
  const digest = sha256Hex(Buffer.from(capability)), lookup = w.capabilities.readCapabilityJob;
  const { expiresAt } = w.db.prepare('SELECT expiresAt FROM seller_delegated_capabilities').get();
  const time = w.clock.time;
  w.clock.time = expiresAt - 1;
  assert.deepEqual(lookup(digest), { jobId, stage: 'open' });
  assert.equal(lookup({}), null);
  w.clock.time++;
  assert.equal(lookup(digest), null);
  w.clock.time = time;
  w.db.prepare('UPDATE seller_delegated_capabilities SET delegation_expires_at = ?').run(time);
  assert.equal(lookup(digest), null);
  w.db.prepare('UPDATE seller_delegated_capabilities SET delegation_expires_at = ?, agreementHash = ?').run(expiresAt, sha256Hex('agreement'));
  assert.deepEqual(lookup(digest), { jobId, stage: 'signed' });
  w.db.exec('UPDATE seller_delegated_keys SET generation = generation + 1');
  assert.equal(lookup(digest), null);
  w.db.exec("UPDATE seller_delegated_keys SET generation = generation - 1, status = 'retired'");
  assert.equal(lookup(digest), null);
});

// Only the two-sided listener exposes replies. Run the selected case with that wire
// loaded before the SDK, leaving the ordinary identity and reply checks on TP-1.
function test(name, run) {
  if (!workerData || workerData === name) nodeTest(name, run);
}
async function onTwoSidedHost(t) {
  const profile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
  // Keep the worker's test output for diagnostics without reporting its case twice.
  const worker = new Worker(new URL(import.meta.url), {
    workerData: t.name, execArgv: [...process.execArgv.filter(flag => flag === '--experimental-vm-modules' || flag.startsWith('--import=')), '--import', profile],
    stdout: true, env: { ...process.env, NODE_TEST_CONTEXT: '' },
  });
  let output = '';
  worker.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  assert.deepEqual(await once(worker, 'exit'), [0], output);
  assert.ok(output.includes(t.name), output);
}

async function http(t, w, route = path) {
  const unused = () => assert.fail('session replies use no wire command');
  const agent = { claim: seller.claim, listingPin: PIN, transportAgreementOf: unused, continuationEvidenceOf: unused, retainsPaymentWork: unused, assertSettlementCredit: unused };
  const wire = createWireContext({ agent, binding: w.binding, tp1Network: { connection: unused }, effectBoundary: testEffectBoundary({ binding: w.binding }).effectBoundary,
    signer: { claim: seller.claim, sign: unused, readOnlyAnswerSigner: unused }, store: w.store, journal: {}, ready: unused, readCommitmentReceipt: unused,
    stopped: w.wire.stopped, now: () => w.clock.time, requireDelegation: false });
  const listener = createServer(createSellerHttpHandler(agent, { wire, context: w.context, sessionRoutes: w.sessionRoutes }));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  return async (request, expected, body = canonicalize(request)) => {
    const reply = await fetch(`http://127.0.0.1:${listener.address().port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const data = await reply.json();
    assert.equal(reply.status, expected, JSON.stringify(data));
    if (expected !== 200) assert.equal(reply.headers.get('x-dacs-session-answer'), null);
    return data;
  };
}

test('the connection and each live job have independent refusal counters', async (t) => {
  if (!workerData) return onTwoSidedHost(t);
  assert.equal(SELLER_HTTP_MAX_CONCURRENT, 8);
  const w = await start(t), post = await http(t, w), second = await w.job(2);
  for (const { jobId } of [w.request, second]) saveTwoSidedOrder(w.db, jobId, w.clock.time);
  const before = w.others();
  const guessed = { ...w.request, capability: 'x'.repeat(43) };
  for (let n = 0; n < 20; n++) await post(guessed, 409);
  assert.equal((await post(guessed, 503)).error, 'refused_message_limit');
  w.ask('issueChallenge', w.challenge);
  assert.equal((await post(w.request, 200)).kind, 'challenge');
  for (let n = 0; n < 20; n++) await post({ ...w.request, extra: true }, 400);
  assert.equal((await post(w.request, 503)).error, 'refused_message_limit');
  w.ask('issueChallenge', { ...w.challenge, jobId: second.jobId });
  assert.equal((await post(second, 200)).kind, 'challenge');
  assert.deepEqual(w.others(), before);
});

test('an oversized request is refused before capability lookup', async (t) => {
  const w = await start(t), post = await http(t, w);
  const enter = t.mock.method(w.messageLimit, 'enter');
  const before = w.others();
  const text = canonicalize(w.request);
  assert.equal((await post(w.request, 404, text.padEnd(65537))).error, 'not_found');
  assert.equal(enter.mock.callCount(), 0);
  assert.equal(w.messageLimit.counts.size, 0);
  assert.deepEqual(w.others(), before);
});

test('a two-sided listener refuses oversized replies before lookup and charges the connection once', async t => {
  if (!workerData) return onTwoSidedHost(t);
  const w = await start(t), post = await http(t, w);
  saveTwoSidedOrder(w.db, w.request.jobId, w.clock.time);
  const enter = t.mock.method(w.messageLimit, 'enter');
  const before = w.others();
  const text = canonicalize(w.request);
  assert.equal((await post(w.request, 413, text.padEnd(65537))).error, 'body_too_large');
  assert.equal(enter.mock.callCount(), 0);
  assert.deepEqual([...w.messageLimit.counts], [['127.0.0.1', 1]]);
  assert.deepEqual(w.others(), before);
});

test('an ended order keeps its two places and 240 requests a minute while 1024 others are active', () => {
  const places = createRequestPlaces({ now: () => 0, maxConcurrent: SELLER_HTTP_MAX_CONCURRENT, maxRequestsPerWindow: 120, windowMs: 60_000,
    jobOf: body => ({ jobId: body.toString(), stage: 'ended' }) });
  const held = Array.from({ length: 1024 }, (_, i) => places.take(Buffer.from(String(i))));
  assert.ok(held.every(Boolean));
  const body = Buffer.from('delivery');
  const first = places.take(body), second = places.take(body);
  assert.ok(first && second);
  assert.equal(places.take(body), null);
  first.end();
  second.end();
  for (let i = 0; i < 238; i++) places.take(body).end();
  assert.equal(places.take(body), null);
  for (const place of held) place.end();
});

test('loopback admits two requests of each ended order alongside eight strangers and nine open requests', async (t) => {
  if (!workerData) return onTwoSidedHost(t);
  const { openCodes } = await import('./helpers/request-place-rows.mjs');
  const w = await sessionAnswerWorld(t);
  const { internals } = w.custody, { db, now } = internals;
  const [ended, other, ...open] = openCodes(w.custody, 5).map((code) => ({ ...code, delegation: { payload: { jobId: code.jobId } } }));
  for (const { jobId } of [ended, other, ...open]) saveTwoSidedOrder(db, jobId, now());
  db.prepare('UPDATE seller_delegated_capabilities SET expiresAt = ?, agreementHash = ? WHERE jobId IN (?, ?)').run(now(), sha256Hex('agreement'), ended.jobId, other.jobId);
  const { jobOf } = createDelegatedSessionRoutes({ listing: LISTING, wire: w.wire, internals, now, maxStartsPerHour: 12, capabilityStore: w.capabilities });
  const held = [], release = Promise.withResolvers();
  let arrived = 0, group;
  const handlers = { [path]: async ({ body }) => {
    if (body.wait) {
      if (++arrived === held.length) group.resolve();
      await release.promise;
    }
    return { status: 200, bodyBytes: bytes({}), proofHeader: 'test' };
  } };
  const post = await http(t, { ...w, sessionRoutes: { handlers, jobOf } });
  const fill = async (requests) => {
    group = Promise.withResolvers();
    for (const body of requests) held.push(post({ ...body, wait: true }, 200));
    await Promise.race([group.promise, Promise.race(held).then(() => assert.fail('request finished before release'))]);
  };
  const stranger = { ...ended, capability: 'x'.repeat(43) };
  const limited = async (body) => assert.equal((await post(body, 429)).error, 'seller_rate_limited');
  try {
    await fill(Array(8).fill(stranger));
    await limited(stranger);
    await fill([...open, ...open, ...open]);
    await limited(open[0]);
    await limited(stranger);
    await fill([ended, ended]);
    await limited(ended);
    await fill([other, other]);
    assert.equal(arrived, 21);
    await limited(other);
  } finally {
    release.resolve();
    await Promise.all(held);
  }
  await post(ended, 200);
});

test('an ordinary identity enters no limit and a handled reply refusal is charged only by its handler', async t => {
  const w = await start(t), events = [];
  const context = { ...w.context, messageLimit: {
    enter(input) { events.push(input); return { answered: status => events.push(status) }; },
    refused(address) { events.push(['refused', address]); },
  } };
  const handler = async ({ connection }) => {
    events.push(connection);
    throw new SellerTransportError('bad_request', 400);
  };
  const identity = DACS_SELLER_SESSION_PATHS.identity;
  const fixture = { ...w, context, sessionRoutes: { handlers: { [path]: handler, [identity]: handler } } };
  const reply = await http(t, fixture);
  if (workerData) {
    saveTwoSidedOrder(w.db, w.request.jobId, w.clock.time);
    await reply({ jobId: w.request.jobId }, 400);
    assert.deepEqual(events, ['127.0.0.1']);
    return;
  }
  await onTwoSidedHost(t);
  assert.equal((await reply(w.request, 404)).error, 'not_found');
  assert.deepEqual(events, []);
  const identify = await http(t, fixture, identity);
  await identify({ scope: { jobId: 'job' }, buyerIdentityBundle: { sessionNonce: 'nonce' } }, 400);
  assert.deepEqual(events, ['127.0.0.1']);
});

test('a disconnected answer survives a second restart and only the identical question consumes it once', async t => {
  const first = await start(t);
  first.ask('issueChallenge', first.challenge);
  const original = await first.send();
  const waiting = await start(t, first);
  const controller = new AbortController();
  const reply = next(first.request, { issued: 'one' });
  const pending = waiting.send(reply, bytes(reply), controller.signal);
  controller.abort();
  await assert.rejects(pending, unavailable);
  const saved = waiting.rows();
  const after = await start(t, waiting);
  assert.deepEqual(after.rows(), saved);
  assert.deepEqual((await after.send()).bodyBytes, original.bodyBytes);
  await assert.rejects(after.send(next(first.request, { issued: 'two' })), conflict);
  assert.deepEqual(after.rows(), saved);
  assert.deepEqual(await after.ask('issueChallenge', first.challenge), reply.answer.body);
  const repeated = after.ask('issueChallenge', first.challenge);
  assert.deepEqual((await after.send(reply)).bodyBytes, original.bodyBytes);
  const final = next(reply, { issued: 'again' });
  const response = after.send(final);
  assert.deepEqual(await repeated, final.answer.body);
  after.ask('evaluate', first.identity);
  await response;
});

test('a duplicate or changed answer cannot replace the waiting request or feed a later question', async t => {
  const w = await start(t);
  const question = w.ask('readRecord', w.identity);
  await w.send();
  const reply = next(w.request);
  const pending = w.send(reply);
  assert.deepEqual(await question, reply.answer.body);
  const saved = w.rows();
  await assert.rejects(w.send(reply), conflict);
  await assert.rejects(w.send(next(w.request, { status: 'changed' })), conflict);
  assert.deepEqual(w.rows(), saved);
  w.ask('evaluate', w.identity);
  const response = await pending;
  assert.deepEqual(response.bodyBytes, bytes({ kind: 'identity', ...w.identity }));
  const committed = w.rows();
  assert.deepEqual((await w.send(reply)).bodyBytes, response.bodyBytes);
  assert.deepEqual(w.rows(), committed);
});

test('foreign buyers and answer targets cannot cancel a matching question', async t => {
  const w = await start(t);
  const other = await w.job(2);
  const answer = w.ask('issueChallenge', w.challenge);
  await w.send();
  const reply = next(w.request);
  const before = w.rows();
  await assert.rejects(w.send({ ...reply, answer: { ...reply.answer, to: other.requestId } }), conflict);
  await assert.rejects(w.send({ ...reply, delegation: other.delegation, capability: other.capability }), conflict);
  const change = w.db.prepare("UPDATE seller_delegated_answers SET buyer = ? WHERE jobId = ? AND job_hold = 1");
  change.run(seller.claim, w.request.jobId);
  await assert.rejects(w.send(reply), conflict);
  await assert.rejects(w.send(), conflict);
  change.run(buyer.claim, w.request.jobId);
  assert.deepEqual(w.rows(), before);
  const pending = w.send(reply);
  assert.deepEqual(await answer, reply.answer.body);
  w.ask('readRecord', w.identity);
  await pending;
});

test('a different challenge key cannot receive the retained answer for the same parties', async t => {
  const w = await start(t);
  w.ask('issueChallenge', w.challenge);
  await w.send();
  const after = await start(t, w);
  const changed = { ...w.challenge, idempotencyKey: '00000000-0000-4000-8000-000000000002' };
  const pending = after.send(next(w.request));
  after.ask('issueChallenge', changed);
  assert.deepEqual((await pending).bodyBytes, bytes({ kind: 'challenge', ...changed }));
});

test('the persistent refusal limit gives an ordinary order no allowance of its own', async t => {
  const { openReplies } = await import('./helpers/seller-replies-store.mjs');
  const { PUBLIC_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
  const w = await openReplies(t);
  w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(w.request.jobId, canonicalize(PUBLIC_PROFILE), w.clock.time);
  for (let i = 0; i < 20; i++) await assert.rejects(w.send({ ...w.request, capability: 'x'.repeat(43) }), conflict);
  await assert.rejects(w.send(), { status: 503, code: 'refused_message_limit' });
  assert.deepEqual(w.db.prepare('SELECT source, count(*) AS n FROM kit_refused_messages GROUP BY source').all().map(row => ({ ...row })), [{ source: 'connection loopback', n: 20 }]);
});
