// The buyer's stored seller session requests, kept by request ID in the purchase row. A request's bytes are
// stored before any send; a retry of an unanswered ID sends the same stored bytes; an answer is stored only
// after the caller checked it, and a later start of that ID replays it without sending. Refused requests never
// reach the connector. The session paths and header names below are the oracle, not the product's lists.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { SELLER_REQUEST_POLICY } from '../src/dacs/seller-http.mjs';
import { createSellerHttpsConnector, SellerHttpsConnectorError } from '../src/dacs/seller-https-connector.mjs';
import { SELLER_ANSWER_CLASS } from '../src/dacs/seller-response-class.mjs';
import { startHttpsSeller } from './helpers/seller-https-rig.mjs';
import { errorCode, storedWorld } from './helpers/stored-request-fixture.mjs';

const SESSION_PATHS = ['/dacs/v1/sessions/begin', '/dacs/v1/sessions/bootstrap', '/dacs/v1/sessions/identity', '/dacs/v1/sessions/commands'];
const [BEGIN, , , COMMANDS] = SESSION_PATHS;
const PROOF = 'x-dacs-session-answer', PEER = 'x-dacs-seller-peer', DERIVED = 'x-dacs-derived-request';
const ROUTE_HEADERS = Object.fromEntries(SESSION_PATHS.map((path) => [path, path === COMMANDS ? [PEER, DERIVED] : [PROOF]]));
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
const { RESULT, UNKNOWN } = SELLER_ANSWER_CLASS;
const ORIGIN = 'https://seller.example.test';
const SEND = Object.freeze({
  method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
  deadlineMs: 10_000, maxResponseBytes: 512 * 1024, maxResponseHeaderBytes: 16 * 1024,
});
// The per-purchase bound on stored session strings, written out as the oracle.
const RECORDS_MAX_BYTES = 16777216;
const FULL_BODY_B64_LENGTH = 87382;

const digest = (...parts) => createHash('sha256').update(parts.join('\n')).digest('hex');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const encodeHeader = (value) => Buffer.from(canonicalize(value)).toString('base64url');
/**
 * The fixture's derived request header: the base64url of canonical `{envelope, request}`, bound to the request
 * and answer by `values`. With `n` it is padded to exactly n characters; without, it has its natural length.
 */
function derivedOf(n = null, ...values) {
  const value = { envelope: { payload: 'TEST-payload', signature: 'TEST-signature', delegation: 'TEST-delegation' }, request: digest('derived', ...values) };
  if (n === null) return encodeHeader(value);
  for (let pad = 0; ; pad++) {
    const text = encodeHeader({ ...value, pad: 'x'.repeat(pad) });
    if (text.length >= n) { assert.equal(text.length, n, 'derived header length is reachable'); return text; }
  }
}
// The headers each route's answer is finished with directly on the recorder, and the extra ones a snapshot must not keep.
const ANSWER_HEADERS = Object.fromEntries(SESSION_PATHS.map((path) => [path, path === COMMANDS ? { [PEER]: 'TEST-peer', [DERIVED]: derivedOf() } : { [PROOF]: 'TEST-proof' }]));
const EXTRA_HEADERS = { 'content-type': 'application/json', 'x-extra': 'a' };
const answerBody = (text) => new TextEncoder().encode(text);
const snapshotOf = (headers, body = answerBody('{"ok":true}')) => ({ status: 200, headers, body });
const ANSWERED = snapshotOf({ [PROOF]: 'TEST-proof' });
const sessionBody = (requestId) => ({ requestId, note: 'a', extra: 'b' });
const reordered = (requestId) => ({ extra: 'b', requestId, note: 'a' });
// A body object whose canonical text is exactly 65536 bytes: the request body cap.
const fullBody = (i) => ({ requestId: `E-${i}`, pad: 'x'.repeat(65511 - `E-${i}`.length) });

const protocolOf = (s) => s.p.get().state.protocol;
const fingerprint = (value) => sha256(JSON.stringify(value) ?? 'undefined');
const keyOf = (requestId) => `session:${requestId}`;
const assertReplay = (replay, snapshot) => {
  assert.equal(replay.status, snapshot.status);
  assert.deepEqual(replay.headers, snapshot.headers);
  assert.ok(Buffer.from(replay.body).equals(Buffer.from(snapshot.body)));
};
const changeOne = (value) => `${value[0] === 'A' ? 'B' : 'A'}${value.slice(1)}`;

// A connector over doubles that count each lookup and request; the request double throws, so no socket opens.
function countingConnector() {
  const resolved = [], requests = [], sentinel = new Error('request double reached');
  const connector = createSellerHttpsConnector({
    resolveHost: async (host) => { resolved.push(host); return ['8.8.8.8']; },
    request: (options) => { requests.push({ path: options.path, method: options.method }); throw sentinel; },
  });
  return { connector, resolved, requests, sentinel, contacts: () => resolved.length + requests.length };
}

/**
 * The buyer side of one session request: a replay is returned with nothing sent; otherwise the stored text is sent
 * and the answer is stored by `finish` only when every header its route requires equals `expected(...)`.
 */
async function sendSession(connector, origin, path, attempt, expected = () => ({})) {
  if (attempt.replay !== null) return attempt.replay;
  const answer = await connector.send({ ...SEND, origin, path, body: Buffer.from(attempt.text), beforeTransmit: attempt.check });
  const required = expected(path, attempt.text, answer.status, Buffer.from(answer.body).toString('utf8'));
  if (ROUTE_HEADERS[path].every((name) => answer.headers[name] === required[name])) {
    attempt.finish(RESULT, { status: answer.status, headers: Object.fromEntries(ROUTE_HEADERS[path].map((name) => [name, answer.headers[name]])), body: answer.body });
  }
  return answer;
}

/**
 * A seller that keeps its answers by request ID outside the buyer's world, so a buyer restart does not clear it. A new ID
 * counts one effect; the same ID and body answers from the ledger; another body is 409. Per-ID instructions: `lose`
 * (close the socket before replying, once), `drop` or `change` (a header name), `derivedBytes` (the derived header's length).
 */
function sessionSeller() {
  const ledger = new Map(), effects = new Map(), instructions = new Map();
  const headersFor = (path, text, status, bodyText) => {
    const { requestId } = JSON.parse(text), values = [requestId, sha256(text), status, bodyText];
    if (path !== COMMANDS) return { [PROOF]: digest('proof', ...values) };
    return { [PEER]: digest('peer', ...values), [DERIVED]: derivedOf(instructions.get(requestId)?.derivedBytes ?? null, ...values) };
  };
  const respond = (_req, res, record) => {
    const text = record.body.toString('utf8'), { requestId } = JSON.parse(text);
    let answer = ledger.get(requestId);
    if (answer && answer.bodyHash !== sha256(text)) { res.writeHead(409); res.end(); return; }
    if (!answer) {
      const bodyText = JSON.stringify({ ok: true, requestId });
      answer = { bodyHash: sha256(text), status: 200, bodyText, headers: headersFor(record.path, text, 200, bodyText) };
      ledger.set(requestId, answer);
      effects.set(requestId, (effects.get(requestId) ?? 0) + 1);
    }
    const instruction = instructions.get(requestId) ?? {};
    if (instruction.lose) { instruction.lose = false; res.socket.destroy(); return; }
    const headers = { ...answer.headers };
    if (instruction.drop) delete headers[instruction.drop];
    if (instruction.change) headers[instruction.change] = changeOne(headers[instruction.change]);
    res.writeHead(answer.status, { 'content-type': 'application/json', ...headers });
    res.end(answer.bodyText);
  };
  return { respond, expected: headersFor, ledger, effects: (requestId) => effects.get(requestId) ?? 0, instruct: (requestId, instruction) => instructions.set(requestId, instruction) };
}

// Starts and finishes `requestId` on `path` directly on the recorder, with the given answer headers.
function answered(s, path, requestId, headers) {
  s.records().start(path, sessionBody(requestId)).finish(RESULT, snapshotOf({ ...headers, ...EXTRA_HEADERS }));
  return s.record(keyOf(requestId));
}
// Writes a damaged copy of a stored record, then restarts so the next start reads it from storage.
function damage(s, requestId, change) {
  const record = structuredClone(s.record(keyOf(requestId)));
  change(record);
  s.patch({ sellerRequests: { ...protocolOf(s).sellerRequests, [keyOf(requestId)]: record } });
  s.restart();
}

test('session request IDs survive restart and replay their recorded bytes without a second seller send', async (t) => {
  for (const path of SESSION_PATHS) {
    const s = await storedWorld(t);
    const id = `TEST-${nameOf(path)}`, key = keyOf(id), body = sessionBody(id), headers = ANSWER_HEADERS[path];
    // (1) The canonical bytes are stored before any send.
    const firstAttempt = s.records().start(path, body);
    assert.equal(firstAttempt.text, canonicalize(body));
    assert.notEqual(firstAttempt.text, JSON.stringify(body));
    assert.equal(firstAttempt.replay, null);
    const first = s.record(key);
    assert.deepEqual([first.path, first.bodyB64, first.bodyHash, first.attempts, first.lastClass],
      [path, Buffer.from(firstAttempt.text).toString('base64url'), sha256(firstAttempt.text), 1, UNKNOWN]);
    // (2) An unanswered ID resends the stored bytes after a restart.
    s.restart();
    const retryAttempt = s.records().start(path, reordered(id));
    assert.equal(retryAttempt.text, firstAttempt.text);
    assert.equal(retryAttempt.replay, null);
    assert.equal(s.record(key).attempts, 2);
    // (3) A finished answer keeps only the route's headers and replays after a restart with no new attempt or write.
    const answer = snapshotOf(headers);
    retryAttempt.finish(RESULT, { ...answer, headers: { ...headers, ...EXTRA_HEADERS } });
    s.restart();
    const revision = protocolOf(s).revision;
    const replayed = s.records().start(path, body);
    assertReplay(replayed.replay, answer);
    assert.deepEqual([s.record(key).attempts, protocolOf(s).revision], [2, revision]);
    // (4) The same ID with another body, or on another session path, is a mismatch and writes nothing.
    const before = fingerprint(protocolOf(s));
    const otherPath = path === BEGIN ? COMMANDS : BEGIN;
    assert.throws(() => s.records().start(path, { ...body, note: 'changed' }), errorCode('stored_request_mismatch'));
    assert.throws(() => s.records().start(otherPath, body), errorCode('stored_request_mismatch'));
    assert.equal(fingerprint(protocolOf(s)), before);
    // (5) Damaged stored records are refused as corrupt and are never replayed or rebuilt.
    const assertCorrupt = (requestId) => {
      const stored = fingerprint(s.record(keyOf(requestId)));
      assert.throws(() => s.records().start(path, sessionBody(requestId)), errorCode('stored_request_corrupt'), requestId);
      assert.equal(fingerprint(s.record(keyOf(requestId))), stored, requestId);
    };
    s.records().start(path, sessionBody(`${id}-request`));
    damage(s, `${id}-request`, (record) => { record.bodyB64 = Buffer.from(canonicalize({ ...sessionBody(`${id}-request`), note: 'z' })).toString('base64url'); });
    assertCorrupt(`${id}-request`);
    answered(s, path, `${id}-answer`, headers);
    damage(s, `${id}-answer`, (record) => {
      const bytes = Buffer.from(record.answer.bodyB64, 'base64url');
      bytes[0] ^= 1;
      record.answer.bodyB64 = bytes.toString('base64url');
    });
    assertCorrupt(`${id}-answer`);
    const largest = path === COMMANDS ? { [PEER]: 'TEST-peer', [DERIVED]: derivedOf(8192) } : headers;
    for (const name of ROUTE_HEADERS[path]) {
      answered(s, path, `${id}-changed-${name}`, largest);
      damage(s, `${id}-changed-${name}`, (record) => { record.answer.headers[name] = changeOne(record.answer.headers[name]); });
      assertCorrupt(`${id}-changed-${name}`);
      if (path !== COMMANDS) continue;
      answered(s, path, `${id}-removed-${name}`, headers);
      damage(s, `${id}-removed-${name}`, (record) => { delete record.answer.headers[name]; });
      assertCorrupt(`${id}-removed-${name}`);
    }
    // (6) A recorder whose row was read before newer progress is stale and writes nothing.
    const stale = s.records();
    s.patch({ stage: 'agreement-anchored' });
    const moved = fingerprint(s.p.get());
    assert.throws(() => stale.start(path, sessionBody(`${id}-stale`)), errorCode('protocol_check_stale'));
    assert.equal(fingerprint(s.p.get()), moved);
    s.restart();
    // (7) finish refuses a snapshot without the route's headers, over a per-name bound or with a malformed value.
    let fresh = 0;
    const refusedFinish = (snapshotHeaders, label) => {
      const requestId = `${id}-refused-${++fresh}`, records = s.records(), attempt = records.start(path, sessionBody(requestId));
      const stored = JSON.stringify(s.record(keyOf(requestId)));
      assert.throws(() => attempt.finish(RESULT, snapshotOf(snapshotHeaders)), errorCode('seller_request_invalid'), label);
      assert.equal(JSON.stringify(s.record(keyOf(requestId))), stored, label);
      assert.deepEqual([s.record(keyOf(requestId)).answer, s.record(keyOf(requestId)).lastClass], [undefined, UNKNOWN], label);
      const again = records.start(path, sessionBody(requestId));
      assert.deepEqual([again.replay, again.text], [null, attempt.text], label);
    };
    refusedFinish({}, 'no headers');
    if (path === COMMANDS) {
      refusedFinish(ANSWER_HEADERS[BEGIN], 'the admission header set');
      refusedFinish({ [PEER]: headers[PEER] }, 'the peer header alone');
      refusedFinish({ [DERIVED]: headers[DERIVED] }, 'the derived header alone');
      refusedFinish({ ...headers, [PEER]: 'A'.repeat(4097) }, 'a 4097-byte peer header');
      refusedFinish({ ...headers, [DERIVED]: `${derivedOf(8192)}A` }, 'an 8193-byte derived header');
    } else {
      refusedFinish(ANSWER_HEADERS[COMMANDS], 'the command header set');
      refusedFinish({ [PROOF]: 'A'.repeat(4097) }, 'a 4097-byte proof header');
    }
    for (const name of ROUTE_HEADERS[path]) {
      for (const value of [42, '', ['a']]) refusedFinish({ ...headers, [name]: value }, `${name} as ${JSON.stringify(value)}`);
    }
    const boundaries = path === COMMANDS
      ? [{ [PEER]: 'A'.repeat(4096), [DERIVED]: derivedOf(8192) }, { [PEER]: 'TEST-peer', [DERIVED]: derivedOf(5022) }, { [PEER]: 'TEST-peer', [DERIVED]: `${derivedOf(4096)}A` }]
      : [{ [PROOF]: 'A'.repeat(4096) }];
    boundaries.forEach((boundary, i) => answered(s, path, `${id}-boundary-${i}`, boundary));
    s.restart();
    boundaries.forEach((boundary, i) => {
      const requestId = `${id}-boundary-${i}`, attempts = s.record(keyOf(requestId)).attempts, revisionBefore = protocolOf(s).revision;
      assertReplay(s.records().start(path, sessionBody(requestId)).replay, snapshotOf(boundary));
      assert.deepEqual([s.record(keyOf(requestId)).attempts, protocolOf(s).revision], [attempts, revisionBefore], requestId);
    });
  }
  // (8) Two recorders on one ID are serialised; only the later attempt can store the answer.
  const s = await storedWorld(t);
  let currentB = s.p.get();
  const holderB = { get: () => currentB, set: (next) => { currentB = next; } };
  const recorderA = s.records(), recorderB = s.records(holderB), key = keyOf('TEST-two');
  const attemptA = recorderA.start(BEGIN, sessionBody('TEST-two'));
  const attemptB = recorderB.start(BEGIN, reordered('TEST-two'));
  assert.deepEqual([attemptB.text, attemptA.replay, attemptB.replay, s.record(key).attempts], [attemptA.text, null, null, 2]);
  const beginSnapshot = snapshotOf({ [PROOF]: 'TEST-proof' });
  const [record, revision] = [JSON.stringify(s.record(key)), protocolOf(s).revision];
  attemptA.finish(RESULT, beginSnapshot);
  assert.deepEqual([JSON.stringify(s.record(key)), protocolOf(s).revision], [record, revision]);
  assert.deepEqual([s.record(key).lastClass, s.record(key).answer], [UNKNOWN, undefined]);
  attemptB.finish(RESULT, beginSnapshot);
  s.restart();
  const finished = protocolOf(s).revision;
  assertReplay(s.records().start(BEGIN, sessionBody('TEST-two')).replay, beginSnapshot);
  assert.deepEqual([s.record(key).attempts, protocolOf(s).revision], [2, finished]);
});

// Starts a request and hands it to the sending adapter over the counting connector; the start must refuse with `code`,
// writing nothing and contacting nobody.
async function assertRefusedSend(s, counting, path, body, code) {
  const before = fingerprint(protocolOf(s));
  await assert.rejects(async () => sendSession(counting.connector, ORIGIN, path, s.records().start(path, body)), errorCode(code), JSON.stringify(body) ?? String(body));
  assert.equal(fingerprint(protocolOf(s)), before);
  assert.equal(counting.contacts(), 0);
}

// Unknown session paths, bad request IDs and bodies, and the count cap of 1024 session records.
async function routeIdAndCountRefusals(t) {
  const s = await storedWorld(t);
  const counting = countingConnector();
  for (const path of ['/dacs/v1/sessions/other', '/dacs/v1/sessions/begin/', '/dacs/v1/sessions', '/dacs/v1/sessions/Begin']) {
    await assertRefusedSend(s, counting, path, sessionBody('TEST-unknown'), 'seller_request_unknown_route');
  }
  const badBodies = [{ note: 'a' }, ...['', 123, null, [], {}, 'a'.repeat(129), 'a b', 'é', 'a:b', 'a/b', 'a\n'].map((requestId) => ({ requestId })),
    ['TEST-array'], 'TEST-string', { requestId: 'TEST-undefined', extra: undefined }];
  for (const body of badBodies) await assertRefusedSend(s, counting, BEGIN, body, 'seller_request_invalid');
  const longest = `${'Az09_-'.repeat(21)}ab`;
  assert.equal(longest.length, 128);
  assert.equal(s.records().start(BEGIN, { requestId: longest }).replay, null);
  // The first ID is answered directly on the recorder, before the cap is reached; it still replays at the cap.
  const world = await storedWorld(t);
  world.records().start(BEGIN, { requestId: 'E-first' }).finish(RESULT, ANSWERED);
  for (let i = 2; i <= 1024; i++) world.records().start(BEGIN, { requestId: `C-${i}` });
  assert.equal(Object.keys(protocolOf(world).sellerRequests).filter((key) => key.startsWith('session:')).length, 1024);
  await assertRefusedSend(world, counting, BEGIN, { requestId: 'C-1025' }, 'seller_request_limit');
  assertReplay(await sendSession(counting.connector, ORIGIN, BEGIN, world.records().start(BEGIN, { requestId: 'E-first' })), ANSWERED);
  assert.equal(counting.contacts(), 0);
}

// The per-purchase byte bound: start counts the stored request strings, finish counts request and answer strings.
async function byteBoundRefusals(t) {
  const s = await storedWorld(t);
  const counting = countingConnector();
  s.records().start(BEGIN, { requestId: 'E-first' }).finish(RESULT, ANSWERED);
  let refusedAt = null, last = null;
  for (let i = 1; i <= 300; i++) {
    assert.equal(Buffer.byteLength(canonicalize(fullBody(i))), 65536);
    try {
      last = { i, attempt: s.records().start(BEGIN, fullBody(i)) };
    } catch (error) {
      assert.equal(error.code, 'seller_request_limit');
      refusedAt = i;
      break;
    }
    assert.equal(last.attempt.text, canonicalize(fullBody(i)));
    assert.equal(s.record(keyOf(`E-${i}`)).bodyB64.length, FULL_BODY_B64_LENGTH);
  }
  assert.equal(refusedAt, 192);
  const fullLengths = Object.entries(protocolOf(s).sellerRequests).filter(([key]) => /^session:E-\d+$/.test(key)).reduce((sum, [, record]) => sum + record.bodyB64.length, 0);
  assert.equal(fullLengths, 191 * FULL_BODY_B64_LENGTH);
  assert.ok(fullLengths > RECORDS_MAX_BYTES - FULL_BODY_B64_LENGTH);
  // Leg 1: the refusing start wrote nothing and contacts nobody; after a restart the row reads back.
  await assertRefusedSend(s, counting, BEGIN, fullBody(192), 'seller_request_limit');
  s.restart();
  const resent = s.records().start(BEGIN, fullBody(1));
  assert.deepEqual([resent.replay, resent.text], [null, canonicalize(fullBody(1))]);
  assert.ok(Buffer.from(s.record(keyOf('E-1')).bodyB64, 'base64url').equals(Buffer.from(canonicalize(fullBody(1)))));
  assertReplay(await sendSession(counting.connector, ORIGIN, BEGIN, s.records().start(BEGIN, { requestId: 'E-first' })), ANSWERED);
  // Leg 2: the last accepted ID is retried after the restart; an answer that would pass the bound is not stored,
  // and the ID stays unanswered.
  const lastKey = keyOf(`E-${last.i}`), retry = s.records().start(BEGIN, fullBody(last.i)), unanswered = JSON.stringify(s.record(lastKey));
  assert.deepEqual([retry.replay, retry.text], [null, last.attempt.text]);
  retry.finish(RESULT, snapshotOf({ [PROOF]: 'TEST-proof' }, new Uint8Array(512 * 1024).fill(7)));
  assert.equal(JSON.stringify(s.record(lastKey)), unanswered);
  assert.equal(s.record(lastKey).answer, undefined);
  const retried = s.records().start(BEGIN, fullBody(last.i));
  assert.deepEqual([retried.replay, retried.text], [null, last.attempt.text]);
  assertReplay(s.records().start(BEGIN, { requestId: 'E-first' }).replay, ANSWERED);
  assert.equal(counting.contacts(), 0);
}

// Stored answers that fill the byte bound: answer strings are not counted when a new ID starts, so it starts and sends once.
async function answersFillTheBound(t) {
  const s = await storedWorld(t);
  const counting = countingConnector();
  const fillers = Array.from({ length: 24 }, (_, k) => ({ requestId: `F-${String(k + 1).padStart(2, '0')}`, body: new Uint8Array(k < 23 ? 524288 : 490866).fill(k + 1) }));
  for (const { requestId, body } of fillers) {
    s.records().start(BEGIN, { requestId }).finish(RESULT, snapshotOf({ [PROOF]: 'TEST-proof' }, body));
    assert.equal(s.record(keyOf(requestId)).lastClass, RESULT, requestId);
  }
  for (const k of [0, 11, 23]) assertReplay(s.records().start(BEGIN, { requestId: fillers[k].requestId }).replay, snapshotOf({ [PROOF]: 'TEST-proof' }, fillers[k].body));
  const sessionRecords = Object.values(protocolOf(s).sellerRequests);
  const requestLength = sessionRecords.reduce((sum, record) => sum + record.bodyB64.length, 0);
  const answerLength = sessionRecords.reduce((sum, record) => sum + record.answer.bodyB64.length + record.answer.headers[PROOF].length, 0);
  assert.deepEqual([requestLength, requestLength + answerLength], [648, 16733549]);
  const attempt = s.records().start(BEGIN, fullBody(1));
  assert.deepEqual([attempt.replay, attempt.text, s.record(keyOf('E-1')).attempts], [null, canonicalize(fullBody(1)), 1]);
  assert.ok(requestLength + answerLength + FULL_BODY_B64_LENGTH > RECORDS_MAX_BYTES);
  await assert.rejects(sendSession(counting.connector, ORIGIN, BEGIN, attempt), (error) => error instanceof SellerHttpsConnectorError
    && error.phase === 'connect' && error.dispatched === false && error.cause === counting.sentinel);
  assert.deepEqual([counting.resolved, counting.requests], [['seller.example.test'], [{ path: BEGIN, method: 'POST' }]]);
  s.restart();
  assertReplay(s.records().start(BEGIN, { requestId: 'F-01' }).replay, snapshotOf({ [PROOF]: 'TEST-proof' }, fillers[0].body));
  const resent = s.records().start(BEGIN, fullBody(1));
  assert.deepEqual([resent.replay, resent.text], [null, attempt.text]);
}

test('unknown session paths and exhausted request records refuse before a seller send', async (t) => {
  await routeIdAndCountRefusals(t);
  await byteBoundRefusals(t);
  await answersFillTheBound(t);
});

test('a retried session request sends the same stored bytes and the seller counts one effect', async (t) => {
  const s = await storedWorld(t);
  const fixture = sessionSeller();
  const seller = await startHttpsSeller(t, fixture.respond);
  const send = (path, attempt) => sendSession(seller.connector, seller.origin, path, attempt, fixture.expected);
  const sentFor = (requestId) => seller.seen.requests.filter((request) => JSON.parse(request.body.toString('utf8')).requestId === requestId);
  const assertUnanswered = (path, requestId, text) => {
    assert.equal(s.record(keyOf(requestId)).lastClass, UNKNOWN, requestId);
    const next = s.records().start(path, sessionBody(requestId));
    assert.deepEqual([next.replay, next.text], [null, text], requestId);
  };
  for (const path of SESSION_PATHS) {
    const id = `TEST-${nameOf(path)}`, key = keyOf(id);
    // (1) The seller records the request but the answer is lost.
    fixture.instruct(id, { lose: true });
    const first = s.records().start(path, sessionBody(id));
    await assert.rejects(send(path, first), (error) => error instanceof SellerHttpsConnectorError && error.dispatched === 'unknown');
    assert.deepEqual([fixture.effects(id), s.record(key).lastClass], [1, UNKNOWN]);
    // (2) After a restart the same stored bytes are sent again; the seller answers from its ledger.
    s.restart();
    const retry = s.records().start(path, reordered(id));
    assert.deepEqual([retry.replay, retry.text], [null, first.text]);
    await send(path, retry);
    const sent = sentFor(id);
    assert.equal(sent.length, 2);
    assert.ok(sent.every((request) => request.body.equals(Buffer.from(s.record(key).bodyB64, 'base64url'))));
    assert.equal(fixture.effects(id), 1);
    assert.equal(s.record(key).lastClass, RESULT);
    // (3) After another restart the stored answer is replayed and nothing is sent.
    s.restart();
    const { attempts } = s.record(key), revision = protocolOf(s).revision;
    const replayed = await send(path, s.records().start(path, sessionBody(id)));
    const kept = fixture.ledger.get(id);
    assertReplay(replayed, { status: 200, headers: kept.headers, body: answerBody(kept.bodyText) });
    assert.deepEqual([sentFor(id).length, fixture.effects(id), s.record(key).attempts, protocolOf(s).revision], [2, 1, attempts, revision]);
    // (4, 5) An answer with a changed or a missing required header is not stored.
    for (const name of ROUTE_HEADERS[path]) {
      for (const instruction of ['change', 'drop']) {
        const requestId = `${id}-${instruction}-${name}`;
        fixture.instruct(requestId, { [instruction]: name });
        const attempt = s.records().start(path, sessionBody(requestId));
        await send(path, attempt);
        assert.equal(fixture.effects(requestId), 1);
        assertUnanswered(path, requestId, attempt.text);
      }
    }
  }
  // (6) Command answers whose derived header is longer than 4096 bytes are stored and replayed whole.
  for (const derivedBytes of [5022, 8192]) {
    const requestId = `TEST-commands-${derivedBytes}`;
    fixture.instruct(requestId, { derivedBytes });
    await send(COMMANDS, s.records().start(COMMANDS, sessionBody(requestId)));
    assert.deepEqual([fixture.effects(requestId), s.record(keyOf(requestId)).lastClass], [1, RESULT]);
    s.restart();
    const { attempts } = s.record(keyOf(requestId)), revision = protocolOf(s).revision, sent = seller.seen.requests.length;
    const replayed = await send(COMMANDS, s.records().start(COMMANDS, sessionBody(requestId)));
    assert.equal(replayed.headers[DERIVED].length, derivedBytes);
    assert.deepEqual(replayed.headers, fixture.ledger.get(requestId).headers);
    assert.deepEqual([seller.seen.requests.length, fixture.effects(requestId), s.record(keyOf(requestId)).attempts, protocolOf(s).revision], [sent, 1, attempts, revision]);
  }
});

test('a route name that is not a policy row is refused before any request record is written', async (t) => {
  const s = await storedWorld(t);
  const records = s.records();
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__', '/dacs/v1/made-up']) {
    const before = JSON.stringify(protocolOf(s).sellerRequests ?? {});
    assert.throws(() => records.start(name, {}), errorCode('seller_request_unknown_route'), name);
    assert.equal(JSON.stringify(protocolOf(s).sellerRequests ?? {}), before, name);
  }
  const control = records.start(DACS_SELLER_HTTP_PATHS.proposals, {});
  assert.equal(control.text, '{}');
  assert.deepEqual(Object.keys(protocolOf(s).sellerRequests ?? {}), [DACS_SELLER_HTTP_PATHS.proposals]);
  assert.equal(Object.getPrototypeOf(SELLER_REQUEST_POLICY), null);
  assert.ok(Object.isFrozen(SELLER_REQUEST_POLICY));
  assert.deepEqual(Reflect.ownKeys(SELLER_REQUEST_POLICY).sort(), [...Object.values(DACS_SELLER_HTTP_PATHS), ...SESSION_PATHS].sort());
});
