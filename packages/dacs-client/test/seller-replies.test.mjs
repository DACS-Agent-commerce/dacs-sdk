import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { register } from 'node:module';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';

// Use a test verdict for just the signature primitive.
async function resolve(name, context, next) {
  const served = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
  if (name === '../signatures.mjs' && context.parentURL.endsWith('/session-answer-proof.mjs')) {
    return served(`export const addressForClaim = claim => claim;
      export const verifyDemosSignature = ({ address, signature }) => address === 'seller' && signature === 'A'.repeat(86);`);
  }
  return next(name, context);
}
register('data:text/javascript,' + encodeURIComponent('export ' + resolve.toString()), import.meta.url);

const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { createSellerHttpsConnector } = await import('../src/dacs/seller-https-connector.mjs');
const { sessionRequest, sessionRequestKey, sessionSnapshot, admitNewSessionRequest } = await import('../src/dacs/seller-session-records.mjs');
const { runSellerReplies } = await import('../src/dacs/seller-replies.mjs');

const endpoint = 'https://seller.example.test', path = '/dacs/v1/sessions/replies';
const scope = { seller: 'seller', buyer: 'buyer', jobId: 'job' };
const challenge = { ...scope, kind: 'challenge', idempotencyKey: '20000000-0000-4000-8000-000000000001' };
const identity = { ...scope, kind: 'identity', identityBundle: { sessionNonce: 'open' }, requirement: {} };
const record = { ...identity, kind: 'record' };
const none = { kind: 'none', jobId: 'job' };
const raw = value => Buffer.from(canonicalize(value));
const ok = body => ({ status: 200, body });
const state = { status: 'present' };
const proofHeader = 'x-dacs-session-answer';

function response(request, message, change) {
  const body = Buffer.isBuffer(message) ? message : raw(message);
  const proof = { version: '1', seller: scope.seller, endpoint, path, requestId: JSON.parse(request).requestId,
    requestHash: sha256Hex(request), bodyHash: sha256Hex(body), status: 200, issuedAt: 0, expiresAt: 10_000, signature: 'A'.repeat(86) };
  change?.(proof);
  return { status: 200, headers: { [proofHeader]: canonicalize(proof) }, body };
}

function world(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const command = { bodyB64: raw({ requestId: 'command' }).toString('base64url') };
  const rows = { 'session:command': command };
  const protocol = { sessionBegin: { scope, requestId: 'begin' }, sessionCommandCapability: { token: 'capability' },
    sessionDelegation: { payload: {}, signature: 'delegation' }, sellerRequests: rows };
  const sent = [], at = [], calls = [], counted = [], stored = [];
  const w = { protocol, command, sent, at, calls, counted, stored, open: true, full: false, accepted: null };
  w.row = n => rows[sessionRequestKey(protocol.sessionBegin.requestId + '-reply-' + n)];
  w.done = () => { command.answer = {}; };
  const requestRecords = {
    start(route, body) {
      const { key, text } = sessionRequest(body, canonicalize(body));
      const bodyB64 = Buffer.from(text).toString('base64url');
      w.compete?.(body, key);
      if (!rows[key]) {
        admitNewSessionRequest(protocol, bodyB64);
        rows[key] = { path: route, bodyB64 };
      }
      stored.push(rows[key].bodyB64);
      return { text: Buffer.from(rows[key].bodyB64, 'base64url').toString(), check() {}, finish() {} };
    },
  };
  const connector = {
    async send(call) {
      call.beforeTransmit();
      const request = JSON.parse(call.body);
      sent.push(call.body);
      at.push(Date.now());
      w.last = call;
      if (sent.length > (w.maxSent ?? 30)) { w.open = false; throw new Error('unexpected request'); }
      const result = await w.respond(request, call.body);
      return result?.kind ? response(call.body, result) : result;
    },
  };
  const presentation = {
    accepted() { calls.push('accepted'); return w.accepted; },
    async limited(input, act) {
      calls.push('limited');
      w.input = input;
      const message = JSON.parse(Buffer.from(input.bytes));
      if (w.full && message.identityBundle?.sessionNonce !== 'open') return { refusal: 'too-many', reply: { status: 503, code: 'too_many' } };
      const result = input.sender() ? await act(message, input.sender()) : { refusal: 'sender-unknown' };
      if (result.refusal && !(result.reply?.status >= 500)) counted.push(result.refusal);
      if (counted.length === 20) w.full = true;
      w.afterLimited?.();
      return result;
    },
    issue(input) {
      calls.push('issue');
      return this.limited(input, message => message.idempotencyKey === challenge.idempotencyKey
        ? { refusal: null, challenge: { nonce: 'open' } }
        : w.stillOpen && message.idempotencyKey !== 'bad'
          ? { refusal: 'still-open', reply: { status: 503, code: 'context_attempt_pending' } }
          : { refusal: 'bad-key', reply: { status: 400, code: 'request_key_invalid' } });
    },
    receive(input) {
      calls.push('receive');
      return this.limited(input, message => {
        if (w.end) { w.open = false; return { refusal: 'late' }; }
        if (message.identityBundle.sessionNonce !== 'open') return { refusal: 'unknown' };
        w.accepted = { presented: { bundle: message.identityBundle }, claims: [] };
        return { refusal: null, accepted: w.accepted };
      });
    },
  };
  w.signedRecord = () => { calls.push('sign'); return ok({ signed: true }); };
  w.savedRecord = () => { calls.push('read'); return ok(state); };
  w.start = () => {
    w.controller = new AbortController();
    const client = createSellerSessionCommandClient({ endpoint, seller: scope.seller, connector: w.connector ?? connector, requestRecords,
      admission: { binding: {}, currentLocal: () => ({}) }, now: () => 1, assertNotStopped() {} });
    return runSellerReplies({ client, read: () => w.open ? protocol : null, commandId: 'command', presentation,
      signal: w.controller.signal, signedRecord: w.signedRecord, savedRecord: w.savedRecord });
  };
  w.tick = async ms => { await flush(); t.mock.timers.tick(ms); await flush(); };
  w.requests = () => sent.map(bytes => JSON.parse(bytes));
  return w;
}

test('the three questions use consecutive saved requests until the command is answered', async t => {
  const w = world(t);
  const messages = [challenge, record, identity];
  w.respond = () => messages.shift() ?? (w.done(), challenge);
  await w.start();
  assert.equal(w.last.path, path);
  assert.equal(w.last.method, 'POST');
  assert.equal(w.last.deadlineMs, 15_000);
  assert.equal(w.input.connection, endpoint);
  assert.equal(w.input.sender(), scope.seller);
  assert.deepEqual(w.calls, ['issue', 'limited', 'limited', 'read', 'accepted', 'receive', 'limited', 'sign']);
  assert.deepEqual(w.sent, [null, ok({ nonce: 'open' }), ok(state), ok({ signed: true })].map((answer, i) => raw({
    requestId: 'begin-reply-' + (i + 1), jobId: 'job', delegation: w.protocol.sessionDelegation, capability: 'capability',
    answer: answer && { to: 'begin-reply-' + i, ...answer },
  })));
  const snapshot = sessionSnapshot(path, response(w.sent[0], challenge));
  assert.deepEqual(Object.keys(snapshot.headers), [proofHeader]);
});

test('lost replies resume from the saved bytes for each question', async t => {
  const w = world(t);
  const questions = [challenge, record, identity];
  const seen = new Map();
  w.respond = ({ requestId }, bytes) => {
    if (!questions.length) { w.done(); return none; }
    if (!seen.has(requestId)) {
      seen.set(requestId, response(bytes, questions[0]));
      w.controller.abort();
      throw new Error('lost');
    }
    questions.shift();
    return seen.get(requestId);
  };
  for (let i = 0; i < 4; i++) await w.start();
  assert.equal(w.sent.length, 7);
  for (let i = 0; i < 6; i += 2) assert.deepEqual(w.sent[i], w.sent[i + 1]);
  assert.deepEqual(w.stored, w.sent.map(bytes => bytes.toString('base64url')));
  for (const step of ['issue', 'receive', 'read', 'sign']) assert.equal(w.calls.filter(call => call === step).length, 1);
});

test('a saved acceptance resumes with the same bundle under the limit', async t => {
  const w = world(t);
  w.respond = ({ answer }) => answer ? (w.done(), none) : identity;
  const sign = w.signedRecord;
  w.signedRecord = () => { w.controller.abort(); throw new Error('interrupted'); };
  await w.start();
  w.signedRecord = sign;
  await w.start();
  assert.deepEqual(w.sent[0], w.sent[1]);
  assert.deepEqual(w.calls, ['accepted', 'receive', 'limited', 'accepted', 'limited', 'sign']);
  assert.deepEqual(w.requests()[2].answer.body, { signed: true });
});

for (const [label, first, genuine] of [
  ['another nonce', { ...identity, identityBundle: { sessionNonce: 'other' } }, identity],
  ['a challenge on a full connection', challenge, challenge],
  ['a record on a full connection', { ...record, identityBundle: { sessionNonce: 'used' } }, record],
]) test(label + ' waits three seconds and keeps the request', async t => {
  const w = world(t);
  w.accepted = { presented: { bundle: identity.identityBundle } };
  w.respond = () => {
    if (w.sent.length === 1) { w.full = first.kind !== 'identity'; return first; }
    w.full = false;
    return w.sent.length === 2 ? genuine : (w.done(), none);
  };
  const run = w.start();
  await w.tick(3000);
  await run;
  assert.deepEqual(w.at, [0, 3000, 3000]);
  assert.deepEqual(w.sent[0], w.sent[1]);
  assert.equal(w.requests()[2].answer.status, 200);
});

test('an invalid challenge key carries the issue refusal', async t => {
  const w = world(t);
  w.respond = () => w.sent.length === 1 ? { ...challenge, idempotencyKey: 'bad' } : (w.done(), none);
  const run = w.start();
  await w.tick(3000);
  await run;
  assert.deepEqual(w.requests()[1].answer, { to: 'begin-reply-1', status: 400, body: { error: 'request_key_invalid' } });
});

test('a terminal presentation refusal reaches the caller', async t => {
  const w = world(t);
  w.end = true;
  w.respond = () => identity;
  assert.equal(await w.start(), 'late');
  assert.equal(w.sent.length, 1);
});

for (const accepted of [false, true]) test('unproved answers are counted before checking acceptance, accepted ' + accepted, async t => {
  const w = world(t);
  if (accepted) w.accepted = { presented: { bundle: identity.identityBundle } };
  w.respond = (request, bytes) => {
    const result = response(bytes, identity, proof => {
      if (w.sent.length === 2) proof.requestHash = sha256Hex(raw({ ...request, jobId: 'other' }));
      if (w.sent.length === 4) proof.signature = Buffer.alloc(64, 1).toString('base64url');
    });
    if (w.sent.length === 1) result.headers = {};
    if (w.sent.length === 3) result.body = raw({ ...identity, identityBundle: { sessionNonce: 'Open' } });
    if (w.sent.length === 5) w.done();
    return result;
  };
  const run = w.start();
  for (let i = 0; i < 4; i++) await w.tick(3000);
  await run;
  assert.deepEqual(w.counted, Array(4).fill('sender-unknown'));
  assert.deepEqual(w.calls, Array(4).fill('limited'));
  assert.equal(w.row(2), undefined);
  assert.equal(Boolean(w.accepted), accepted);
});

test('one minute of refusals permits twenty attempts and the open nonce still reaches receive', async t => {
  const w = world(t);
  w.respond = () => w.sent.length <= 20 ? { status: 409, headers: {}, body: raw({ error: 'refused' }) }
    : w.sent.length === 21 ? identity : (w.done(), none);
  const run = w.start();
  for (let i = 0; i < 20; i++) await w.tick(3000);
  await run;
  assert.equal(w.at.filter(time => time < 60_000).length, 20);
  assert.equal(w.full, true);
  assert.equal(w.calls.includes('receive'), true);
  assert.deepEqual(w.requests().at(-1).answer.body, { signed: true });
});

test('the exact body limit fits and escaping or the full delegation can exceed the budget', async t => {
  const w = world(t);
  let body = 'a'.repeat(61_438);
  w.savedRecord = () => ok(body);
  w.respond = ({ answer }) => answer ? (w.done(), none) : record;
  w.protocol.sessionDelegation.payload = { data: '' };
  w.protocol.sessionDelegation.payload.data = 'x'.repeat(4096 - raw(w.protocol.sessionDelegation).length);
  await assert.rejects(w.start(), { code: 'seller_request_invalid' });
  assert.equal(w.row(2), undefined);
  assert.equal(w.sent.length, 1);
  w.protocol.sessionDelegation.payload.data = '';
  // Changing the delegation cannot rewrite the already reserved first poll.
  await assert.rejects(w.start(), { code: 'stored_request_mismatch' });
  assert.equal(w.sent.length, 1);
  w.protocol.sessionBegin.requestId = 'next-begin';
  body = '"'.repeat(30_720);
  await assert.rejects(w.start(), { code: 'seller_request_invalid' });
  assert.equal(w.row(2), undefined);
  assert.equal(w.sent.length, 2);
  body = '"'.repeat(30_719);
  await w.start();
  assert.equal(w.requests().at(-1).answer.body, body);
  assert.equal(raw(body).length, 61_440);
});

test('command and poll resume before transmission, during the wait and after an answer', async t => {
  const w = world(t);
  const original = w.command.bodyB64;
  delete w.protocol.sellerRequests['session:command'];
  w.respond = () => { w.controller.abort(); return none; };
  await w.start();
  assert.equal(w.row(1), undefined);
  w.protocol.sellerRequests['session:command'] = w.command;
  const send = async () => { w.controller.abort(); throw new Error('interrupted'); };
  w.connector = { send };
  await w.start();
  assert.ok(w.row(1));
  delete w.connector;
  w.respond = send;
  await w.start();
  w.respond = ({ answer }) => answer ? send() : challenge;
  await w.start();
  assert.ok(w.row(2));
  w.respond = () => { w.done(); return none; };
  await w.start();
  assert.equal(w.command.bodyB64, original);
  assert.deepEqual(w.sent[0], w.sent[1]);
  assert.deepEqual(w.sent[2], w.sent[3]);
  assert.equal(w.calls.filter(x => x === 'issue').length, 1);
});

test('a concurrent answer at reservation wins the next request', async t => {
  const w = world(t);
  const other = { to: 'begin-reply-1', ...ok({ nonce: 'winner' }) };
  const { OperationError } = await import('../src/client-errors.mjs');
  w.compete = (body, key) => {
    if (body.answer && !w.row(2)) {
      w.protocol.sellerRequests[key] = { path, bodyB64: raw({ ...body, answer: other }).toString('base64url') };
      throw new OperationError('stored_request_mismatch', 'another request is saved');
    }
  };
  w.respond = ({ answer }) => answer ? (w.done(), none) : challenge;
  await assert.doesNotReject(w.start());
  assert.deepEqual(w.requests()[1].answer, other);
});

test('a refused reservation with no saved request ends the run instead of asking again', async t => {
  const w = world(t);
  const { OperationError } = await import('../src/client-errors.mjs');
  let asked = 0;
  w.compete = () => {
    // Without an end the loop never yields, so the test closes the purchase after 50 turns.
    if (++asked === 50) w.open = false;
    throw new OperationError('stored_request_mismatch', 'the saved request cannot be used');
  };
  await assert.rejects(w.start(), { code: 'stored_request_mismatch' });
  assert.deepEqual([asked, w.sent.length], [1, 0]);
});

test('a concurrent advance discards a late question', async t => {
  const w = world(t);
  let release;
  w.respond = () => w.sent.length === 1 ? new Promise(resolve => { release = resolve; })
    : w.sent.length === 2 ? challenge : (w.controller.abort(), none);
  const first = w.start();
  await w.start();
  w.respond = () => { w.done(); return none; };
  release(challenge);
  await first;
  assert.equal(w.calls.filter(call => call === 'issue').length, 1);
  assert.deepEqual(w.sent[2], w.sent[3]);
});

test('idle and malformed messages keep the same request and a pending record waits one second', async t => {
  const w = world(t);
  let reads = 0;
  w.savedRecord = () => ++reads === 1 ? ok({ status: 'indeterminate' }) : ok(state);
  const messages = [none, { ...none, jobId: 'other' }, { ...identity, extra: true }, { ...none, kind: 'unknown' }, record];
  w.respond = () => messages.shift() ?? (w.done(), none);
  const run = w.start();
  for (let i = 0; i < 4; i++) await w.tick(3000);
  await w.tick(999);
  assert.equal(w.sent.length, 5);
  await w.tick(1);
  await run;
  assert.deepEqual(w.at, [0, 3000, 6000, 9000, 12000, 13000]);
  assert.deepEqual(w.counted, Array(3).fill('malformed'));
  assert.deepEqual(w.requests().at(-1).answer.body, state);
});

test('ending a purchase before a late answer prevents admission and transmission', async t => {
  const w = world(t);
  w.respond = () => { w.open = false; return identity; };
  await w.start();
  await w.start();
  assert.deepEqual(w.calls, []);
  assert.equal(w.sent.length, 1);
});

function transport(w, onWrite) {
  function stream() {
    const value = new EventEmitter();
    value.destroy = () => { value.destroyed = true; };
    return value;
  }
  w.connector = createSellerHttpsConnector({
    resolveHost: async () => ['8.8.8.8'],
    request(options, receive) {
      const req = stream(), socket = stream();
      w.req = req;
      req.end = bytes => { w.sent.push(bytes); queueMicrotask(() => onWrite(receive, stream())); };
      queueMicrotask(() => { req.emit('socket', socket); socket.emit('secureConnect'); });
      return req;
    },
  });
}

test('the connector stops at byte 65537 before using the open nonce', async t => {
  const w = world(t);
  let stream;
  transport(w, (receive, res) => {
    stream = res;
    Object.assign(res, { statusCode: 200, headers: {} });
    receive(res);
    res.emit('data', Buffer.from(JSON.stringify(identity).padEnd(65_536)));
    w.atLimit = res.destroyed;
    res.emit('data', Buffer.from(' '));
    w.open = false;
  });
  const result = w.start();
  await flush();
  assert.equal(w.atLimit, undefined);
  assert.equal(stream.destroyed, true);
  assert.equal(await result, 'too-large');
  assert.deepEqual(w.calls, []);
});

test('cancellation closes a waiting connector and leaves the request unanswered', async t => {
  const w = world(t);
  transport(w, () => { w.open = false; w.controller.abort(); });
  const run = w.start();
  await flush();
  assert.equal(w.req.destroyed, true);
  await run;
  assert.deepEqual(w.calls, []);
  assert.equal(w.sent.length, 1);
});

for (const question of [challenge, identity, record]) {
  for (const key of ['jobId', 'buyer', 'seller', 'kind']) test('reject a proved ' + question.kind + ' with foreign ' + key, async t => {
    const w = world(t);
    w.respond = () => w.sent.length === 1 ? { ...question, [key]: 'unknown' } : (w.done(), none);
    const run = w.start();
    await w.tick(3000);
    await run;
    assert.deepEqual(w.calls, ['limited']);
    assert.deepEqual(w.counted, ['malformed']);
    assert.deepEqual(w.sent[1], w.sent[0]);
    assert.equal(w.row(2), undefined);
  });
}

for (const status of ['present', 'unattempted']) test('repeated ' + status + ' answers wait before using another request ID', async t => {
  const w = world(t);
  w.savedRecord = () => ok({ status });
  w.respond = () => w.sent.length <= 3 ? record : (w.done(), none);
  const run = w.start();
  await w.tick(999);
  assert.equal(w.sent.length, 2);
  await w.tick(1);
  assert.equal(w.sent.length, 3);
  await w.tick(1000);
  await run;
  assert.deepEqual(w.at, [0, 0, 1000, 2000]);
});

test('temporary 503s never use presentation refusals or advance the poll', async t => {
  const w = world(t);
  w.respond = () => w.sent.length <= 21 ? { status: 503, headers: {}, body: raw({ error: 'unavailable' }) }
    : w.sent.length === 22 ? challenge : (w.done(), none);
  const run = w.start();
  for (let i = 0; i < 21; i++) await w.tick(3000);
  assert.equal(w.counted.length, 0);
  await run;
  assert.equal(w.requests()[21].requestId, 'begin-reply-1');
  assert.equal(w.requests()[22].answer.body.nonce, 'open');
});

test('repeated still-open answers pace even with alternating records, cannot be reset, end with their own code, and allow a new check', async t => {
  const w = world(t);
  w.stillOpen = true;
  w.maxSent = 60;
  w.savedRecord = () => ok({ status: 'unattempted' });
  const freshKey = n => '20000000-0000-4000-8000-' + String(n).padStart(12, '0');
  let phase = 0, beforeRetry = 0;
  const script = [
    challenge,
    ...Array.from({ length: 20 }, (_, i) => [
      { ...challenge, idempotencyKey: freshKey(i + 2) },
      ...(i === 2 ? [{ ...challenge, idempotencyKey: 'bad' }] : []),
      record,
    ]).flat(),
    { ...challenge, idempotencyKey: freshKey(99) },
  ];
  w.respond = () => {
    if (phase === 1) return w.sent.length === beforeRetry + 1 ? identity : (w.done(), none);
    return script.shift() ?? (w.done(), none);
  };
  let rejected;
  const run = w.start().catch(error => { rejected = error; });
  // First challenge returns immediately; next 20 still-open + 20 record + 1 bad-key all pace.
  for (let i = 0; i < 45 && !rejected; i++) await w.tick(5000);
  await run;
  assert.equal(rejected?.code, 'seller_reply_repeat_limit');
  assert.equal(w.counted.includes('still-open'), false);
  assert.ok(w.counted.includes('bad-key'));
  const sentBefore = w.requests();
  assert.equal(sentBefore.filter(r => r.answer?.status === 503 && r.answer?.body?.error === 'context_attempt_pending').length, 20);
  for (let i = 1; i < sentBefore.length; i++) {
    const cur = sentBefore[i].answer, prev = sentBefore[i - 1].answer;
    if (cur?.body?.error === 'context_attempt_pending' || (['present', 'unattempted'].includes(cur?.body?.status) && prev?.body?.error === 'context_attempt_pending')) {
      const wait = w.at[i] - w.at[i - 1];
      assert.ok(wait >= 5000, `poll ${i} waited only ${wait}ms before ${JSON.stringify(cur)}`);
    }
  }
  const slotsBefore = Object.keys(w.protocol.sellerRequests).length;
  // A new check can still complete when the seller answers the open challenge.
  phase = 1;
  beforeRetry = w.sent.length;
  await w.start();
  assert.deepEqual(w.requests().at(-1).answer.body, { signed: true });
  assert.ok(Object.keys(w.protocol.sellerRequests).length <= slotsBefore + 2);
});

test('a non-retryable unproved answer returns its refusal when the order closes right after', async t => {
  const w = world(t);
  w.respond = () => ({ status: 200, headers: {}, body: raw(identity) });
  w.afterLimited = () => { w.open = false; };
  assert.equal(await w.start(), 'sender-unknown');
  assert.deepEqual(w.counted, ['sender-unknown']);
});

test('a record that needs 40 seconds polls once per second below the seller rate limit and goes on', async t => {
  const w = world(t);
  w.maxSent = 60;
  let ready = false;
  w.savedRecord = () => ready ? ok({ status: 'present', record: { ok: true } }) : ok({ status: 'unattempted' });
  w.respond = () => {
    if (Date.now() >= 40_000) ready = true;
    return ready && w.requests().at(-1).answer?.body?.status === 'present' ? (w.done(), none) : record;
  };
  const run = w.start();
  for (let i = 0; i < 42; i++) await w.tick(1_000);
  await run;
  assert.equal(ready, true);
  assert.equal(w.requests().at(-1).answer.body.status, 'present');
  for (let i = 2; i < w.at.length; i++) {
    assert.ok(w.at[i] - w.at[i - 1] >= 1_000, `poll ${i} waited only ${w.at[i] - w.at[i - 1]}ms`);
  }
  const perMinute = w.at.filter(time => time < 60_000).length;
  assert.ok(perMinute <= 60 && perMinute < 120, `sent ${perMinute} requests in 60 s`);
});

test('a restart during a write accepts still-open answers for 60 seconds at 5 second intervals and goes on', async t => {
  const w = world(t);
  w.stillOpen = true;
  w.maxSent = 30;
  const freshKey = n => '20000000-0000-4000-8000-' + String(n).padStart(12, '0');
  let n = 0;
  w.respond = () => {
    n++;
    if (n === 1) return challenge;
    if (n === 2) {
      w.controller.abort();
      return { ...challenge, idempotencyKey: freshKey(2) };
    }
    if (n <= 14) return { ...challenge, idempotencyKey: freshKey(n) };
    if (n === 15) return identity;
    w.done();
    return none;
  };
  await w.start();
  const run = w.start();
  for (let i = 0; i < 15; i++) await w.tick(5_000);
  await run;
  const pending = w.requests().filter(r => r.answer?.status === 503 && r.answer?.body?.error === 'context_attempt_pending');
  assert.equal(pending.length, 12);
  assert.equal(w.requests().at(-1).answer.body.signed, true);
  assert.equal(w.at.at(-1), 60_000);
  assert.equal(w.counted.includes('still-open'), false);
});
