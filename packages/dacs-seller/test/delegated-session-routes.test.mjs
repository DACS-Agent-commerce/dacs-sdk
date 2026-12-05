// The delegated begin route through a real host with delegated custody, over real HTTP: the buyer proof, the challenge scope,
// reservation, the session claim, staged and signed answers and refusals, replay, restart, the in-flight request ID and the abort fences.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { BEGIN_PATH, beginWorld, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { rawExchange, requestText } from './helpers/listener-host.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';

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
function assertSignedRefusal(w, body, answer, code) {
  assert.equal(answer.status, 409);
  assert.equal(answer.bytes.toString('utf8'), canonicalize({ error: code, message: w.stores.at(-1).REFUSAL_MESSAGES[code] }));
  assert.ok(w.signedFor(body, answer), 'the seller signed the refusal for these request bytes');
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

test('begin refuses challenge scopes whose Listing terms differ, each with its own signed refusal', async (t) => {
  const w = await started(t);
  for (const [index, [term, edit]] of TERM_EDITS.entries()) {
    await t.test(`begin refuses a challenge scope whose ${term} the Listing does not name`, async () => {
      w.clear();
      const body = w.body({ requestId: `TEST-term-${index}`, challengeScope: edit });
      const answer = await w.post(body);
      assertSignedRefusal(w, body, answer, 'context_scope_invalid');
      const names = w.calls.map((call) => call.name);
      assert.ok(names.indexOf('stageRefusalAnswer') < names.indexOf('signer'), 'staged before it is signed');
      assert.equal(w.count('sessions.begin'), 0);
      assert.equal(w.running().sessions.state(body.scope.jobId), null, 'no claim');
    });
  }
});

test('begin refuses a generated time outside the allowed window', async (t) => {
  const w = await started(t);
  for (const [n, shift] of [[1, SKEW_MS + 1], [2, -SKEW_MS - 1]]) {
    const body = w.body({ requestId: `TEST-late-${n}`, challengeScope: { generatedAt: w.clock.time + shift } });
    assertSignedRefusal(w, body, await w.post(body), 'context_generated_at');
  }
  for (const [n, shift] of [[3, SKEW_MS], [4, -SKEW_MS]]) {
    const body = w.body({ requestId: `TEST-edge-${n}`, jobId: jobOf(n), challengeScope: { generatedAt: w.clock.time + shift } });
    assert.equal((await w.post(body)).status, 200, `exactly ${shift} ms is inside the window`);
  }
});

test('a refused begin replays the same signed refusal for the same request ID and bytes', async (t) => {
  const w = await started(t);
  const body = w.body(refusedTerms);
  const first = await w.post(body);
  assertSignedRefusal(w, body, first, 'context_scope_invalid');
  sameAnswer(first, await w.post(body));
  assert.equal(w.count('signer'), 1, 'no second signature');
});

test('a refused begin is staged under the job and buyer of its own body', async (t) => {
  const w = await started(t);
  for (const [n, requestId] of [[1, 'TEST-refused-1'], [2, 'TEST-refused-2']]) {
    w.clear();
    const body = w.body({ ...refusedTerms, requestId, jobId: jobOf(n) });
    const answer = await w.post(body);
    assertSignedRefusal(w, body, answer, 'context_scope_invalid');
    const [staged] = w.calls.filter((call) => call.name === 'stageRefusalAnswer');
    assert.deepEqual([staged.input.jobId, staged.input.buyer], [body.scope.jobId, body.scope.buyer]);
    assert.deepEqual(staged.input.request, refusalRequest(body), 'the five identity fields stay empty');
    assert.equal(w.count('signer'), 1);
    sameAnswer(answer, await w.post(body));
    assert.equal(w.count('signer'), 1, 'the replay signs nothing');
  }
  assert.deepEqual(w.rows().map((row) => [row.requestId, row.jobId, row.outcome]), [['TEST-refused-1', jobOf(1), 'refusal'], ['TEST-refused-2', jobOf(2), 'refusal']]);
});

test('a corrected begin for the same job under a new request ID succeeds right after a refused one', async (t) => {
  const w = await started(t);
  const refusedBody = w.body({ ...refusedTerms, requestId: 'TEST-refused' });
  assertSignedRefusal(w, refusedBody, await w.post(refusedBody), 'context_scope_invalid');
  const corrected = w.body({ requestId: 'TEST-corrected' });
  const answer = await w.post(corrected);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(corrected, answer));
});

test('begin refuses a challenge scope with a missing or extra key or a different job, buyer, seller or Listing pin without a reserved row', async (t) => {
  const w = await started(t);
  const cases = [
    (s) => without(s, 'generatedAt'),
    (s) => ({ ...s, extra: 'TEST' }),
    (s) => ({ ...s, jobId: jobOf(9) }),
    (s) => ({ ...s, buyer: OTHER.claim }),
    (s) => ({ ...s, seller: OTHER.claim }),
    (s) => ({ ...s, listingPin: { ...s.listingPin, version: s.listingPin.version + 1 } }),
  ];
  for (const [index, edit] of cases.entries()) {
    w.clear();
    const body = w.body({ requestId: `TEST-mismatch-${index}`, challengeScope: edit });
    assertUnsigned(await w.post(body), 409, 'peer_context_mismatch');
    assertNothingKept(w, body.requestId);
  }
});

test('the context challenge route and begin refuse the same scope terms with the same codes', async (t) => {
  const edits = [...TERM_EDITS, ['generatedAt', (s) => ({ ...s, generatedAt: s.generatedAt + SKEW_MS + 1 })]];
  const w = await started(t);
  const beginCodes = [];
  for (const [index, [, edit]] of edits.entries()) beginCodes.push((await w.post(w.body({ requestId: `TEST-same-${index}`, challengeScope: edit }))).json.error);
  const challenge = await challengeWorld(t);
  const challengeCodes = [];
  for (const [, edit] of edits) challengeCodes.push((await challenge.post(await challenge.sign({ scope: edit(challenge.scopeFor()) }))).body.error);
  assert.deepEqual(beginCodes, [...Array(5).fill('context_scope_invalid'), 'context_generated_at']);
  assert.deepEqual(challengeCodes, beginCodes);
});

test('a refused begin stores all fifteen request fields with the five identity fields empty', async (t) => {
  const w = await started(t);
  const refusedBody = w.body({ ...refusedTerms, requestId: 'TEST-refused' });
  await w.post(refusedBody);
  assert.deepEqual(w.row(refusedBody.requestId).request, refusalRequest(refusedBody));
  const corrected = w.body({ requestId: 'TEST-corrected' });
  await w.post(corrected);
  assert.deepEqual(w.row(corrected.requestId).request, successRequest(w, corrected));
});

test('begin refuses an unauthenticated buyer proof, each without reserving a row', async (t) => {
  const w = await started(t);
  const proofFaults = [
    ['a forged signature', () => [{ ...w.body(), buyerProof: { ...w.body().buyerProof, signature: Buffer.alloc(64, 7).toString('base64url') } }]],
    ['a signature by another wallet', () => [w.body({ signWith: OTHER })]],
    ['a payload member that differs from the body', () => [w.body({ payload: { expiresAt: w.clock.time + 1 } })]],
    ['a wrong scope hash', () => [w.body({ payload: { scopeHash: sha256Hex('TEST other scope') } })]],
    ['a valid signature sent hex-encoded', () => {
      const body = w.body();
      return [{ ...body, buyerProof: { ...body.buyerProof, signature: Buffer.from(body.buyerProof.signature, 'base64url').toString('hex') } }];
    }],
    ['a missing or extra proof key', () => {
      const body = w.body();
      return [{ ...body, buyerProof: { payload: body.buyerProof.payload } }, { ...body, buyerProof: { ...body.buyerProof, extra: 'TEST' } }];
    }],
  ];
  for (const [proofFault, bodies] of proofFaults) {
    await t.test(`begin refuses ${proofFault} without reserving a row`, async () => {
      for (const body of bodies()) {
        w.clear();
        assertUnsigned(await w.post(body), 401, 'seller_session_proof_invalid');
        assertNothingKept(w, body.requestId);
      }
    });
  }
});

test('a valid begin for the same job succeeds after a refused one, under a new or the same request ID', async (t) => {
  const w = await started(t);
  for (const [n, forgedId, validId] of [[1, 'TEST-begin-1', 'TEST-begin-1'], [2, 'TEST-forged-2', 'TEST-begin-2']]) {
    assertUnsigned(await w.post(w.body({ requestId: forgedId, jobId: jobOf(n), signWith: OTHER })), 401, 'seller_session_proof_invalid');
    const body = w.body({ requestId: validId, jobId: jobOf(n) });
    const answer = await w.post(body);
    assert.equal(answer.status, 200);
    assert.ok(w.signedFor(body, answer));
  }
});

test('begin refuses malformed bodies, each without reserving a row', async (t) => {
  const w = await started(t);
  const text = (body) => canonicalize(body);
  const bodyFaults = [
    ['a missing top-level key', () => text(without(w.body(), 'buyerProof'))],
    ['an extra top-level key', () => text({ ...w.body(), extra: 'TEST' })],
    ['non-canonical bytes', () => JSON.stringify(w.body(), null, 1)],
    ['a requestId of 129 characters', () => text(w.body({ requestId: 'a'.repeat(129) }))],
    ['a requestId with a space', () => text(w.body({ requestId: 'TEST begin' }))],
    ['a scope with a missing key', () => text(w.body({ scope: (s) => without(s, 'route') }))],
    ['a scope with an extra key', () => text(w.body({ scope: { extra: 'TEST' } }))],
    ['expiresAt not after now', () => text(w.body({ scope: { expiresAt: w.clock.time } }))],
    ['expiresAt beyond 24 hours', () => text(w.body({ scope: { expiresAt: w.clock.time + DAY_MS + 1 } }))],
    ['a route of 129 characters', () => text(w.body({ scope: { route: 'r'.repeat(129) } }))],
    ['a non-canonical jobId', () => text(w.body({ scope: { jobId: jobOf(1).toLowerCase() } }))],
    ['a non-canonical buyer', () => text(w.body({ scope: (s) => ({ ...s, buyer: `did:demos:agent:${s.buyer.slice('did:demos:agent:'.length).toUpperCase()}` }) }))],
  ];
  for (const [bodyFault, build] of bodyFaults) {
    await t.test(`begin refuses a body with ${bodyFault} without reserving a row`, async () => {
      w.clear();
      assertUnsigned(await w.post(null, { text: build() }), 400, 'seller_session_request_invalid');
      assert.deepEqual(w.calls, [], 'no store call');
      assert.deepEqual(w.rows(), []);
    });
  }
});

test('begin refuses a stopped host without reserving a row', async (t) => {
  const w = await started(t);
  kill(w);
  const body = w.body();
  assertUnsigned(await w.post(body), 503, 'seller_stopped');
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.rows(), []);
});

test('a host started under KILL refuses begin, then serves it once the stop ends', async (t) => {
  const w = await beginWorld(t);
  kill(w);
  await w.start();
  const body = w.body();
  assertUnsigned(await w.post(body), 503, 'seller_stopped');
  assert.deepEqual(w.stores, [], 'no session store was made under KILL');
  unlinkSync(join(w.dataDirectory, 'KILL'));
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
  assert.equal(w.stores.length, 1);
});

test("a second buyer's begin for a held job is refused with no row and no session call", async (t) => {
  const w = await started(t);
  assert.equal((await w.post(w.body())).status, 200);
  const second = w.body({ requestId: 'TEST-begin-2', actor: OTHER });
  assertUnsigned(await w.post(second), 409, 'seller_session_request_conflict');
  assert.equal(w.row(second.requestId), null);
  assert.equal(w.count('sessions.begin'), 1);
});

// Begins job 1 under two request IDs: the second reserves while the first is between its reservation and its staging, so the first
// holds the job and the second loses the held-job index when it stages.
async function raceForJob(w) {
  const first = w.body({ requestId: 'TEST-begin-1' }), second = w.body({ requestId: 'TEST-begin-2' });
  let pending = null;
  w.faults.before['sessions.begin'] = once(() => { pending = w.handle(second, live()); });
  const firstAnswer = await w.post(first);
  return { first, second, firstAnswer, secondAnswer: toAnswer(await pending) };
}

test('a begin that loses the held-job index is refused with a signed conflict that replays', async (t) => {
  const w = await started(t);
  const { first, second, firstAnswer, secondAnswer } = await raceForJob(w);
  assert.equal(firstAnswer.status, 200);
  assertSignedRefusal(w, second, secondAnswer, 'seller_session_request_conflict');
  assert.deepEqual(w.calls.filter((call) => call.name === 'stageRefusalAnswer').map((call) => call.input.requestId), [second.requestId]);
  assert.deepEqual(w.rows().map((row) => [row.requestId, row.outcome, row.job_hold]), [[first.requestId, 'success', 1], [second.requestId, 'refusal', 0]]);
  const signatures = w.count('signer');
  sameAnswer(secondAnswer, await w.post(second));
  assert.equal(w.count('signer'), signatures);
});

test('a begin whose scope the session store refuses is refused with a signed conflict', async (t) => {
  const w = await started(t);
  const body = w.body();
  const { claim } = w.running().sessions.begin({ jobId: body.scope.jobId, buyer: body.scope.buyer, listingPin: body.scope.listingPin, expiresAt: body.scope.expiresAt - 1 });
  assertSignedRefusal(w, body, await w.post(body), 'seller_session_request_conflict');
  assert.equal(w.running().sessions.state(body.scope.jobId).claim, claim, 'the earlier session is unchanged');
  w.faults.before['sessions.begin'] = once(() => { throw Object.assign(new Error('TEST expired'), { code: 'seller_session_expired' }); });
  const expired = w.body({ requestId: 'TEST-begin-2', jobId: jobOf(2) });
  assertSignedRefusal(w, expired, await w.post(expired), 'seller_session_request_conflict');
  assert.deepEqual(w.rows().map((row) => [row.outcome, row.job_hold]), [['refusal', 0], ['refusal', 0]], 'no begin row holds a job');
});

test('the first claim wins and the second ID replays its signed conflict', async (t) => {
  const w = await started(t);
  const { first, second, firstAnswer, secondAnswer } = await raceForJob(w);
  assert.equal(firstAnswer.json.claim, w.running().sessions.state(first.scope.jobId).claim);
  sameAnswer(firstAnswer, await w.post(first));
  sameAnswer(secondAnswer, await w.post(second));
  assert.equal(firstAnswer.json.claim, w.running().sessions.state(first.scope.jobId).claim, 'the first claim is unchanged');
});

// Leaves `body`'s row reserved and nothing else, as a process killed right after the reservation does, then restarts the host.
async function reservedThenRestarted(w, body) {
  w.faults.after.reservePreCapability = once(fail('killed after the reservation'));
  assertUnsigned(await w.post(body), 503, 'seller_session_unavailable');
  assert.equal(w.row(body.requestId).state, 'reserved');
  await restarted(w);
}

test('a reserved begin row left by a kill resumes exactly once after restart', async (t) => {
  const w = await started(t);
  const body = w.body();
  await reservedThenRestarted(w, body);
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
  assert.deepEqual(['sessions.begin', 'stageBeginAnswer', 'signer'].map(w.count), [1, 1, 1]);
  sameAnswer(answer, await w.post(body));
  assert.equal(w.count('signer'), 1);
});

test('two same-ID begin requests after a restart resume once and answer the other with a retryable error', async (t) => {
  const w = await started(t);
  const body = w.body();
  await reservedThenRestarted(w, body);
  let other = null;
  w.faults.before['sessions.begin'] = once(() => { other = settled(w.handle(body, live())); });
  assert.equal((await w.post(body)).status, 200);
  assert.ok(refused('seller_session_request_in_flight', 503)(await other));
  assert.equal(w.count('sessions.begin'), 1);
});

test('an answer-pending begin completes and a completed begin replays', async (t) => {
  const w = await started(t);
  const body = w.body();
  w.faults.before.signer = once(fail('signer unavailable'));
  assertUnsigned(await w.post(body), 503, 'seller_session_answer_unavailable');
  assert.equal(w.row(body.requestId).state, 'answer-pending');
  const completed = await w.post(body);
  assert.equal(completed.status, 200);
  assert.equal(w.row(body.requestId).state, 'completed');
  sameAnswer(completed, await w.post(body));
  assert.equal(w.count('signer'), 2, 'the failed signature and the completing one, none for the replay');
  assert.equal(w.count('sessions.begin'), 1);
});

test('begin frees its request ID when the session store throws, and the same ID then resumes', async (t) => {
  const w = await started(t);
  const body = w.body();
  w.faults.before['sessions.begin'] = once(fail('session store failure'));
  assertUnsigned(await w.post(body), 503, 'seller_session_unavailable');
  assert.equal(w.row(body.requestId).state, 'reserved');
  assert.equal(w.running().sessions.state(body.scope.jobId), null);
  assert.equal(w.count('signer'), 0);
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
});

test('begin frees its request ID when completion fails, and the same ID then completes', async (t) => {
  const w = await started(t);
  const body = w.body();
  w.faults.before.signer = once(fail('signer unavailable'));
  assertUnsigned(await w.post(body), 503, 'seller_session_answer_unavailable');
  assert.equal(w.row(body.requestId).state, 'answer-pending');
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
});

test('a connection closed before the first write leaves no row and frees the request ID', async (t) => {
  const w = await started(t);
  const body = w.body();
  const closed = new AbortController();
  closed.abort();
  await assert.rejects(w.handle(body, closed.signal), refused('response_closed', 503));
  assert.deepEqual(w.calls, [], 'no store call');
  assert.deepEqual(w.rows(), []);
  for (const [after, unreached] of [['reservePreCapability', 'sessions.begin'], ['sessions.begin', 'stageBeginAnswer']]) {
    w.clear();
    const closing = new AbortController();
    w.faults.after[after] = once(() => closing.abort());
    await assert.rejects(w.handle(body, closing.signal), refused('response_closed', 503));
    assert.equal(w.count(unreached), 0);
    assert.equal(w.row(body.requestId).state, 'reserved');
  }
  const answer = await w.post(body);
  assert.equal(answer.status, 200, 'the same ID resumes');
  assert.ok(w.signedFor(body, answer));
});

test('a connection closed after the claim is staged leaves the pending answer for the same ID to complete', async (t) => {
  const w = await started(t);
  const body = w.body();
  const closing = new AbortController();
  w.faults.after.stageBeginAnswer = once(() => closing.abort());
  await assert.rejects(w.handle(body, closing.signal), refused('response_closed', 503));
  assert.equal(w.row(body.requestId).state, 'answer-pending');
  assert.equal(w.count('signer'), 0, 'no header was made');
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.equal(w.count('signer'), 1);
  assert.equal(w.count('sessions.begin'), 1);
});

test('begin returns one claim and a signed answer carrying all fifteen request fields', async (t) => {
  const w = await started(t);
  const body = w.body();
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  assert.ok(w.signedFor(body, answer));
  assert.deepEqual(Object.keys(answer.json).sort(), ['claim', 'request']);
  assert.deepEqual(answer.json.request, successRequest(w, body));
  assert.deepEqual(w.row(body.requestId).request, successRequest(w, body));
  assert.equal(answer.json.claim, w.running().sessions.state(body.scope.jobId).claim);
});

test('begin accepts the largest valid body and keeps its hash and fields', async (t) => {
  const w = await started(t);
  const body = w.body({ requestId: 'r'.repeat(128), scope: { route: '"'.repeat(128) } });
  const text = canonicalize(body);
  assert.ok(Buffer.byteLength(text) <= LARGEST_BEGIN_BYTES, `${Buffer.byteLength(text)} bytes`);
  const answer = await w.post(body);
  assert.equal(answer.status, 200);
  const row = w.row(body.requestId);
  assert.equal(row.bodyHash, sha256Hex(text));
  assert.deepEqual(row.request, successRequest(w, body));
  const frozen = w.stores.at(-1).readFrozenBegin({ seller: w.seller, jobId: body.scope.jobId, claim: answer.json.claim, lease: w.lease() });
  assert.deepEqual([frozen.scope, frozen.challengeScope], [body.scope, body.challengeScope]);
});

test('begin admits a body of exactly 64 KiB to the handler and refuses one byte more at the shared admission', async (t) => {
  const w = await started(t);
  const padded = (bytes) => `{"pad":"${'p'.repeat(bytes - 10)}"}`;
  assert.equal(Buffer.byteLength(padded(65_536)), 65_536);
  assertUnsigned(await w.post(null, { text: padded(65_536) }), 400, 'seller_session_request_invalid');
  const over = padded(65_537), port = Number(new URL(w.running().url).port);
  const declared = await rawExchange({ port, text: requestText({ target: BEGIN_PATH, headers: [['content-type', 'application/json']], body: over }) });
  const chunked = await rawExchange({ port, text: requestText({ target: BEGIN_PATH, headers: [['content-type', 'application/json'], ['transfer-encoding', 'chunked']],
    body: `${Buffer.byteLength(over).toString(16)}\r\n${over}\r\n0\r\n\r\n` }) });
  for (const answer of [declared, chunked]) {
    assert.equal(answer.status, 413);
    assert.equal(JSON.parse(answer.body).error, 'body_too_large');
  }
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.rows(), []);
});

test('a host started without delegated custody answers not found for the begin path', async (t) => {
  const w = await beginWorld(t);
  await w.start({ withoutCustody: true });
  const answer = await w.post(w.body());
  assertUnsigned(answer, 404, 'not_found');
  assert.deepEqual(w.routes, [], 'no session route was built');
});

test('begin writes no unsigned success when signing fails', async (t) => {
  const w = await started(t);
  w.faults.before.signer = fail('signer unavailable');
  const answer = await w.post(w.body());
  assertUnsigned(answer, 503, 'seller_session_answer_unavailable');
  assert.ok(!answer.bytes.toString('utf8').includes('claim'), 'no success body');
});

test('begin completes nothing under a stale lease and writes no header', async (t) => {
  const w = await started(t);
  const body = w.body();
  w.faults.before.signer = once(fail('signer unavailable'));
  await w.post(body);
  const staleHandler = w.routes.at(-1).handlers[BEGIN_PATH];
  await restarted(w);
  const pending = w.row(body.requestId);
  await assert.rejects(staleHandler({ rawBody: Buffer.from(canonicalize(body), 'utf8'), body, signal: live() }), refused('seller_session_unavailable', 503));
  assert.deepEqual(w.row(body.requestId), pending, 'the row is unchanged');
  assert.equal(w.count('signer'), 0);
});

test("begin completes with the host's own handle, store and lease", async (t) => {
  const w = await started(t);
  assert.equal((await w.post(w.body())).status, 200);
  const leased = w.calls.filter((call) => Object.hasOwn(call.input ?? {}, 'lease'));
  assert.ok(leased.length >= 5 && leased.every((call) => call.input.lease === w.lease()), 'every store call carries the host lease');
  assert.equal(w.stores.length, 1, 'one session store per host');
  const [completion] = w.calls.filter((call) => call.name === 'completeAnswerRow');
  assert.equal(completion.input.tx.readSession, w.captured.at(-1).internals.readSession, 'completed in the custody handle\'s transaction');
});

test('a kill after the claim is staged completes the same bytes once after restart', async (t) => {
  const w = await started(t);
  const body = w.body();
  w.faults.after.stageBeginAnswer = once(fail('killed after staging'));
  assertUnsigned(await w.post(body), 503, 'seller_session_unavailable');
  const staged = w.row(body.requestId);
  assert.equal(staged.state, 'answer-pending');
  await restarted(w);
  const answer = await w.post(body);
  assert.deepEqual([answer.status, answer.bytes], [200, staged.bodyBytes]);
  assert.equal(answer.json.claim, w.running().sessions.state(body.scope.jobId).claim);
  assert.deepEqual(['sessions.begin', 'signer'].map(w.count), [0, 1]);
});

test('a completed begin replays its status, body and header after restart without a second signer call', async (t) => {
  const w = await started(t);
  const body = w.body();
  const answer = await w.post(body);
  await restarted(w);
  sameAnswer(answer, await w.post(body));
  assert.equal(w.count('signer'), 0);
});

test('a refusal is staged before it is signed', async (t) => {
  const w = await started(t);
  const body = w.body(refusedTerms);
  let seen = null;
  w.faults.before.signer = once(() => { seen = w.row(body.requestId); });
  const answer = await w.post(body);
  assertSignedRefusal(w, body, answer, 'context_scope_invalid');
  assert.deepEqual([seen.state, seen.outcome, seen.status, seen.proofHeader], ['answer-pending', 'refusal', 409, null]);
  assert.deepEqual(seen.bodyBytes, answer.bytes);
});

test('a kill between staging and completion of a refusal resumes the same bytes', async (t) => {
  const w = await started(t);
  const body = w.body(refusedTerms);
  w.faults.before.signer = once(fail('killed before completion'));
  assertUnsigned(await w.post(body), 503, 'seller_session_answer_unavailable');
  const staged = w.row(body.requestId);
  await restarted(w);
  const answer = await w.post(body);
  assertSignedRefusal(w, body, answer, 'context_scope_invalid');
  assert.deepEqual(answer.bytes, staged.bodyBytes);
  sameAnswer(answer, await w.post(body));
  assert.equal(w.count('signer'), 1, 'completed once, replayed once');
});

test('the seventeenth refusal for one job inside the retention window gets an unsigned refusal and its row stays reserved', async (t) => {
  const w = await started(t);
  const bodies = Array.from({ length: 17 }, (_, n) => w.body({ ...refusedTerms, requestId: `TEST-refusal-${n + 1}` }));
  const answers = [];
  for (const body of bodies.slice(0, 16)) {
    answers.push(await w.post(body));
    assertSignedRefusal(w, body, answers.at(-1), 'context_scope_invalid');
  }
  w.clear();
  assertUnsigned(await w.post(bodies[16]), 503, 'seller_session_refusal_capacity');
  assert.deepEqual(['completeAnswerRow', 'signer'].map(w.count), [0, 0]);
  const row = w.row(bodies[16].requestId);
  assert.deepEqual([row.state, row.status, row.bodyBytes, row.proofHeader, row.revision], ['reserved', null, null, null, 1]);
  sameAnswer(answers[0], await w.post(bodies[0]));
  const otherJob = w.body({ ...refusedTerms, requestId: 'TEST-refusal-job-2', jobId: jobOf(2) });
  assertSignedRefusal(w, otherJob, await w.post(otherJob), 'context_scope_invalid');
});

test('a host that has stopped stages and signs no refusal', async (t) => {
  const w = await started(t);
  kill(w);
  assertUnsigned(await w.post(w.body(refusedTerms)), 503, 'seller_stopped');
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(['stageRefusalAnswer', 'signer'].map(w.count), [0, 0]);
});

test("while the winner's row is reserved and its ID is claimed, the same-ID loser gets a retryable error and writes nothing", async (t) => {
  const w = await started(t);
  const body = w.body();
  let loser = null, during = null, before = null, after = null;
  w.faults.before['sessions.begin'] = once(() => {
    before = w.row(body.requestId);
    const mark = w.calls.length;
    loser = settled(w.handle(body, live()));
    during = w.calls.slice(mark).map((call) => call.name);
    after = w.row(body.requestId);
  });
  assert.equal((await w.post(body)).status, 200);
  assert.ok(refused('seller_session_request_in_flight', 503)(await loser));
  assert.deepEqual(during, ['reservePreCapability', 'readAnswerRow'], 'no session call, staging, completion or signature');
  assert.deepEqual(after, before);
  assert.equal(w.count('sessions.begin'), 1);
});

test("once the winner's answer is pending, the loser completes it and gets the winner's bytes", async (t) => {
  const w = await started(t);
  const body = w.body();
  let loser = null;
  w.faults.before.signer = once(() => { loser = w.handle(body, live()); });
  const winner = await w.post(body);
  const loserAnswer = toAnswer(await loser);
  assert.equal(winner.status, 200);
  sameAnswer(winner, loserAnswer);
  assert.equal(w.row(body.requestId).proofHeader, winner.header, 'one header');
  assert.equal(w.rows().length, 1);
  assert.equal(w.count('sessions.begin'), 1);
});
