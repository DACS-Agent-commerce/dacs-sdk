// The delegated session routes through a real host with delegated custody, over real HTTP. Begin: the buyer proof, the challenge
// scope, reservation, the session claim, staged and signed answers and refusals, replay, restart, the in-flight request ID and the
// abort fences. Bootstrap and identity: the wallet delegation, the internal context challenge, the capability mint, their signed
// answers and refusals, the wire refusals' codes, replay, restart and the resume of a reserved row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { WireError } from '@kynesyslabs/dacs/wire';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { packagedDeploymentRecordEnd } from '../src/devnet-demo/deployment-qualification.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { keyRows, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { onPackagedDeployment } from './helpers/order-deployment.mjs';
import { BEGIN_PATH, BOOTSTRAP_PATH, IDENTITY_PATH, LIFETIME_MS, beginWorld, buyer, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { enrollment } from './helpers/kit-wallet-session.mjs';
import { fetchAsHost, rawExchange, requestText } from './helpers/listener-host.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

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

test('begin refuses an order time past the last one for new orders, also inside the allowed window', async (t) => {
  let given, last;
  const w = await beginWorld(t, { routeOptions: (options) => { given = options.newOrdersUntil; return { ...options, newOrdersUntil: last }; } });
  last = w.clock.time + 1000;
  await w.start();
  assert.equal(given, (await packagedDeploymentRecordEnd()) - 26 * 3_600_000 - w.listing.terms.deadlineSecAfterCommit * 1000, 'the host passes the last order time for this Listing');
  const late = w.body({ requestId: 'TEST-past-last', challengeScope: { generatedAt: last + 1 } });
  assertSignedRefusal(w, late, await w.post(late), 'context_generated_at');
  assert.equal((await w.post(w.body({ requestId: 'TEST-at-last', jobId: jobOf(2), challengeScope: { generatedAt: last } }))).status, 200, 'the last time itself');
});

test('a host uses its own last order time up to the deployment limit, and the limit itself for a later one', async (t) => {
  let given;
  const w = await beginWorld(t, { routeOptions: (options) => { given = options.newOrdersUntil; return options; } });
  const limit = (await packagedDeploymentRecordEnd()) - 26 * 3_600_000 - w.listing.terms.deadlineSecAfterCommit * 1000;
  for (const [chosen, used] of [[limit + DAY_MS, limit], [limit, limit], [limit - DAY_MS, limit - DAY_MS]]) {
    const host = await w.start({ newOrdersUntil: chosen });
    assert.equal(given, used);
    const causes = async () => (await (await fetchAsHost()(host.url + '/ready')).json()).causes;
    w.clock.time = used;
    assert.deepEqual(await causes(), [], 'the last time itself still takes an order');
    w.clock.time = used + 1;
    assert.deepEqual(await causes(), ['deployment_record_ending']);
    await host.close();
  }
});

test('past the last time for new orders a begin with a new request ID is refused unsigned with nothing stored, and a stored one goes on', async (t) => {
  let last;
  const w = await beginWorld(t, { routeOptions: (options) => ({ ...options, newOrdersUntil: last }) });
  last = w.clock.time + 1000;
  await w.start();
  const [completed, refusedOnce, pending, reserved] = [{}, refusedTerms, {}, {}].map((change, n) => w.body({ requestId: `TEST-stored-${n}`, jobId: jobOf(n + 1), ...change }));
  const [first, refusal] = [await w.post(completed), await w.post(refusedOnce)];
  assertSignedRefusal(w, refusedOnce, refusal, 'context_scope_invalid');
  w.faults.before.signer = once(fail('signer unavailable'));
  assertUnsigned(await w.post(pending), 503, 'seller_session_answer_unavailable');
  w.faults.after.reservePreCapability = once(fail('killed after the reservation'));
  assertUnsigned(await w.post(reserved), 503, 'seller_session_unavailable');
  w.clock.time = last;
  assert.equal((await w.post(w.body({ requestId: 'TEST-at-last', jobId: jobOf(5) }))).status, 200, 'the last time itself');

  w.clock.time = last + 1;
  const rows = w.rows();
  assert.deepEqual(rows.map((row) => row.state), ['completed', 'completed', 'completed', 'answer-pending', 'reserved']);
  w.clear();
  for (const [requestId, generatedAt] of [['TEST-new-1', last], ['TEST-new-2', last + 1]]) {
    const body = w.body({ requestId, jobId: jobOf(6), challengeScope: { generatedAt } });
    assertUnsigned(await w.post(body), 503, 'seller_not_ready');
    assertNothingKept(w, requestId);
  }
  w.faults.before.readAnswerRow = once(fail('store failure'));
  assertUnsigned(await w.post(w.body({ requestId: 'TEST-new-3', jobId: jobOf(6) })), 503, 'seller_session_unavailable');
  for (const { requestId } of [completed, reserved]) {
    assertUnsigned(await w.post(w.body({ requestId, jobId: jobOf(6) })), 409, 'seller_session_request_conflict');
  }
  assert.deepEqual([w.rows(), w.count('signer')], [rows, 0], 'nothing was stored or signed');
  sameAnswer(first, await w.post(completed));
  sameAnswer(refusal, await w.post(refusedOnce));
  for (const body of [pending, reserved]) {
    const answer = await w.post(body);
    assert.equal(answer.status, 200, body.requestId);
    assert.ok(w.signedFor(body, answer), body.requestId);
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
// Only a two-sided sale is cleared after three hours: delegated-session-routes-two-sided.test.mjs has the same steps with that end.
test('after three hours a new begin keeps the expired, live and challenged sessions of ordinary orders', async (t) => {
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
  check(expired, true);
  check(active, true);
  check(challenged, true);
});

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

test('begin, bootstrap and identity answer with one claim, one nonce and one capability and keep every request field', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const scope = { ...s.begin.scope, expiresAt: s.begin.scope.expiresAt - 1 };
  const legs = [
    ['a changed scope at bootstrap', BOOTSTRAP_PATH, bootstrapBody(s, { requestId: 'TEST-leg-1', scope }), 409, 'seller_session_request_conflict'],
    ['a changed scope at identity', IDENTITY_PATH, identityBody(w, s, { requestId: 'TEST-leg-2', scope }), 409, 'seller_session_request_conflict'],
    ['a session key that is not the claim key', BOOTSTRAP_PATH, bootstrapBody(s, { requestId: 'TEST-leg-3', delegation: w.delegation({ claim: OTHER.claim, jobId: s.jobId }) }),
      409, 'peer_delegation_mismatch'],
  ];
  for (const [leg, path, body, status, code] of legs) {
    w.clear();
    assertUnsigned(await w.post(body, { path }), status, code);
    assert.equal(w.row(body.requestId), null, leg);
    assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability', 'signDelegatedRequest', 'signer'), [0, 0, 0, 0], leg);
  }
  const forged = identityBody(w, s, { requestId: 'TEST-leg-4', bundle: w.bundle({ sessionNonce: s.nonce, signWith: OTHER }) });
  const otherNonce = identityBody(w, s, { requestId: 'TEST-leg-5', bundle: w.bundle({ sessionNonce: sha256Hex('TEST other nonce') }) });
  for (const [body, status, code] of [[forged, 409, 'buyer_bundle_unauthenticated'], [otherNonce, 400, 'seller_session_presentation_invalid']]) {
    w.clear();
    assertUnsigned(await postIdentity(w, body), status, code);
    assert.equal(w.row(body.requestId).state, 'reserved');
    assert.deepEqual([capabilities(w).length, w.count('signer')], [0, 0]);
  }
  const identity = identityBody(w, s);
  const answer = await postIdentity(w, identity);
  assert.equal(answer.status, 200);
  const [issued] = nonces(w), [capability] = capabilities(w);
  assert.deepEqual(w.row(s.begin.requestId).request, successRequest(w, s.begin));
  assert.deepEqual(w.row(s.bootstrapBody.requestId).request, { ...routeRequest(w, s, s.bootstrapBody, BOOTSTRAP_PATH), nonce: s.nonce,
    expiresAt: Math.min(issued.expiresAt, s.delegation.payload.expiresAt) });
  assert.deepEqual(w.row(identity.requestId).request, { ...routeRequest(w, s, identity, IDENTITY_PATH), nonce: s.nonce, expiresAt: answer.json.expiresAt, generation: 1 });
  assert.deepEqual(answer.json.request, w.row(identity.requestId).request);
  assert.deepEqual([keyRows(w.path).length, nonces(w).length, capabilities(w).length, capability.generation], [1, 1, 1, 1]);
});

test('identity refuses a bundle presented by a wallet other than the session buyer', async (t) => {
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
  const valid = identityBody(w, s, { requestId: 'TEST-identity-valid' });
  assert.equal((await postIdentity(w, valid, { headers: { 'x-dacs-buyer': OTHER.claim } })).status, 200, 'a header naming another buyer changes nothing');
});

test('bootstrap and identity answers replay with the same signed proof after a seller restart', async (t) => {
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
  sameAnswer(lateAnswer, await postBootstrap(w, lateBody));
  sameAnswer(s.bootstrap, await postBootstrap(w, s.bootstrapBody));
  sameAnswer(refusedAnswer, await postIdentity(w, refusal));
  sameAnswer(minted, await postIdentity(w, identity));
  assert.equal(w.count('signer'), 0);
  const otherDelegation = w.delegation({ claim: s.claim, jobId: s.jobId, lifetimeMs: LIFETIME_MS - 1 });
  assertUnsigned(await postBootstrap(w, { ...s.bootstrapBody, delegation: otherDelegation }), 409, 'seller_session_request_conflict');
  const otherBundle = w.bundle({ sessionNonce: s.nonce, change: { presentedAt: 1 } });
  assertUnsigned(await postIdentity(w, { ...identity, buyerIdentityBundle: otherBundle }), 409, 'seller_session_request_conflict');
  const next = await session(w, 3);
  next.nonce = (await completedAfterSignerFailure(w, BOOTSTRAP_PATH, bootstrapBody(next))).json.sessionNonce;
  await completedAfterSignerFailure(w, IDENTITY_PATH, identityBody(w, next));
});

test("begin, bootstrap and identity write only answers completed with the host's signed proof", async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const identity = identityBody(w, s), minted = await postIdentity(w, identity);
  for (const [path, body, answer] of [[BEGIN_PATH, s.begin, s.beginAnswer], [BOOTSTRAP_PATH, s.bootstrapBody, s.bootstrap], [IDENTITY_PATH, identity, minted]]) {
    assert.ok(w.signedFor(body, answer, path), path);
    assert.equal(w.row(body.requestId).proofHeader, answer.header);
  }
  const completions = w.calls.filter((call) => call.name === 'completeAnswerRow');
  assert.equal(completions.length, 3);
  assert.ok(completions.every(({ input }) => input.lease === w.lease() && input.tx.readSession === w.captured.at(-1).internals.readSession));
  assert.equal(w.stores.length, 1, 'one session store per host');
  const late = await lateSession(w, 2);
  assertSignedRefusal(w, bootstrapBody(late), await postBootstrap(w, bootstrapBody(late)), 'context_generated_at', BOOTSTRAP_PATH);
  const stopped = await session(w, 3);
  const body = bootstrapBody(stopped);
  w.faults.before.signer = once(() => kill(w));
  const answer = await postBootstrap(w, body);
  assert.deepEqual([answer.status, answer.header], [503, null]);
  assert.deepEqual([w.row(body.requestId).state, w.row(body.requestId).proofHeader], ['answer-pending', null], 'a stopped host completes nothing');
});

test('a completed answer replays the same status, body and proof header after restart without a second effect', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const identity = identityBody(w, s), minted = await postIdentity(w, identity);
  await restarted(w);
  for (const [path, body, answer] of [[BEGIN_PATH, s.begin, s.beginAnswer], [BOOTSTRAP_PATH, s.bootstrapBody, s.bootstrap], [IDENTITY_PATH, identity, minted]]) {
    sameAnswer(answer, await w.post(body, { path }));
  }
  assert.deepEqual(counts(w, 'signer', 'challengeOnWire', 'mintCapability', 'sessions.begin', 'signDelegatedRequest'), [0, 0, 0, 0, 0]);
  assert.deepEqual([w.rows().length, nonces(w).length, capabilities(w).length], [3, 1, 1]);
});

test('a bootstrap nonce or identity capability committed before its proof is signed is completed once after restart', async (t) => {
  const w = await started(t);
  const s = await session(w);
  const booted = await completedAfterSignerFailure(w, BOOTSTRAP_PATH, bootstrapBody(s), { restart: true });
  s.nonce = booted.json.sessionNonce;
  assert.deepEqual(nonces(w).map((row) => row.nonce), [s.nonce]);
  const minted = await completedAfterSignerFailure(w, IDENTITY_PATH, identityBody(w, s), { restart: true });
  assert.deepEqual([capabilities(w).length, capabilities(w)[0].generation, minted.json.generation, generation(w, s.jobId)], [1, 1, 1, 1]);
});

test('bootstrap and identity read the begin row from the store, also after a restart', async (t) => {
  const w = await started(t);
  const s = await session(w);
  await restarted(w);
  const booted = await postBootstrap(w, bootstrapBody(s));
  assert.equal(booted.status, 200);
  const [, challenge] = w.calls.find((call) => call.name === 'challengeOnWire').input;
  assert.deepEqual([challenge.body, challenge.rawBody], [{ scope: s.begin.challengeScope }, Buffer.from(canonicalize({ scope: s.begin.challengeScope }), 'utf8')]);
  s.nonce = booted.json.sessionNonce;
  await restarted(w);
  const identity = identityBody(w, s);
  assert.equal((await postIdentity(w, identity)).status, 200);
  assert.deepEqual(Buffer.from(capabilities(w)[0].presentationBytes), Buffer.from(canonicalize(identity.buyerIdentityBundle), 'utf8'));
  const misses = [
    [bootstrapBody(s, { requestId: 'TEST-miss-1', claim: OTHER.claim }), 'peer_context_mismatch'],
    [bootstrapBody(s, { requestId: 'TEST-miss-2', scope: { ...s.begin.scope, jobId: jobOf(9) } }), 'peer_context_mismatch'],
    [bootstrapBody(s, { requestId: 'TEST-miss-3', scope: { ...s.begin.scope, route: `${s.begin.scope.route}x` } }), 'seller_session_request_conflict'],
  ];
  for (const [body, code] of misses) {
    assertUnsigned(await postBootstrap(w, body), 409, code);
    assert.equal(w.row(body.requestId), null);
  }
  // Eleven bootstraps in turn, the first refused at its challenge, each by its own buyer: more than the eight scopes live at once.
  const buyers = Array.from({ length: 11 }, (_, index) => testWallet(30 + index));
  await w.running().close();
  await w.start({ participantImplementations: enrollment(buyers.map((wallet) => wallet.claim)) });
  w.clear();
  const refused = await session(w, 2, { actor: buyers[0] });
  w.faults.before.challengeOnWire = once(fail('challenge refused'));
  assertUnsigned(await postBootstrap(w, bootstrapBody(refused)), 503, 'seller_session_unavailable');
  for (let n = 3; n <= 12; n++) await bootstrapped(w, n, { actor: buyers[n - 2] });
  assert.equal(w.count('enter'), 11);
});

test('admitted bootstrap and identity refusals are stored before they are signed and replay after restart', async (t) => {
  const w = await started(t);
  // Staged with the begin row's five members and empty nonce, expiry and generation; killed before completion, then restarted:
  // completed once and replayed.
  const stagedThenReplayed = async (s, path, body, code) => {
    let staged = null;
    w.faults.before.signer = once(() => { staged = w.row(body.requestId); throw new Error('TEST killed before completion'); });
    assertUnsigned(await w.post(body, { path }), 503, 'seller_session_answer_unavailable');
    assert.deepEqual([staged.state, staged.outcome, staged.status, staged.proofHeader], ['answer-pending', 'refusal', 409, null]);
    assert.deepEqual(staged.bodyBytes, Buffer.from(canonicalize({ error: code, message: w.stores.at(-1).REFUSAL_MESSAGES[code] }), 'utf8'));
    assert.deepEqual(staged.request, routeRequest(w, s, body, path));
    await restarted(w);
    const answer = await w.post(body, { path });
    assertSignedRefusal(w, body, answer, code, path);
    sameAnswer(answer, await w.post(body, { path }));
    assert.equal(w.count('signer'), 1);
  };
  const late = await lateSession(w, 1);
  await stagedThenReplayed(late, BOOTSTRAP_PATH, bootstrapBody(late), 'context_generated_at');
  const s = await bootstrapped(w, 2);
  await stagedThenReplayed(s, IDENTITY_PATH, identityBody(w, s, { bundle: w.bundle({ sessionNonce: s.nonce, actor: OTHER }) }), 'peer_context_mismatch');
  const conflicted = await session(w, 3);
  w.faults.after.bootstrapAnswerOnIssue = once(() => () => { throw new SellerTransportError('seller_session_request_conflict', 409); });
  await stagedThenReplayed(conflicted, BOOTSTRAP_PATH, bootstrapBody(conflicted), 'seller_session_request_conflict');
  assert.deepEqual([nonces(w).length, capabilities(w).length, generation(w, s.jobId)], [1, 0, 0], 'no nonce, capability or generation from a refusal');
  const unstaged = async (leg, path, body, status, code) => {
    w.clear();
    assertUnsigned(await w.post(body, { path }), status, code);
    assertNoStagedRow(w, body.requestId);
    assert.deepEqual(counts(w, 'stageRefusalAnswer', 'completeAnswerRow', 'signer'), [0, 0, 0], leg);
  };
  await unstaged('forged bundle', IDENTITY_PATH, identityBody(w, s, { requestId: 'TEST-forged', bundle: w.bundle({ sessionNonce: s.nonce, signWith: OTHER }) }),
    409, 'buyer_bundle_unauthenticated');
  const oversized = w.bundle({ sessionNonce: s.nonce, change: { claims: [{ ref: buyer.claim, note: 'x'.repeat(32 * 1024) }] } });
  w.clear();
  const oversizedAnswer = await postIdentity(w, identityBody(w, s, { requestId: 'TEST-oversized', bundle: oversized }));
  assert.deepEqual([oversizedAnswer.header, counts(w, 'stageRefusalAnswer', 'signer')], [null, [0, 0]]);
  assertNoStagedRow(w, 'TEST-oversized');
  const capped = await bootstrapped(w, 4);
  for (let n = 1; n <= 17; n++) {
    const body = identityBody(w, capped, { requestId: `TEST-capped-${n}`, bundle: w.bundle({ sessionNonce: capped.nonce, actor: OTHER }) });
    const answer = await postIdentity(w, body);
    if (n <= 16) assertSignedRefusal(w, body, answer, 'peer_context_mismatch', IDENTITY_PATH);
    else assertUnsigned(answer, 503, 'seller_session_refusal_capacity');
  }
  assert.equal(w.row('TEST-capped-17').state, 'reserved');
  const closed = await session(w, 5);
  await w.running().close();
  await w.start({ buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: OTHER.claim }) });
  await unstaged('closed buyer access', BOOTSTRAP_PATH, bootstrapBody(closed), 409, 'buyer_access_closed');
  kill(w);
  await unstaged('stopped host', BOOTSTRAP_PATH, bootstrapBody(closed, { requestId: 'TEST-stopped' }), 503, 'seller_stopped');
});

test('a bootstrap refusal whose begin hold was released after the frozen begin was read stages nothing and signs nothing', async (t) => {
  const w = await started(t);
  // The begin scope outlasts the 30 s internal request, so signing it succeeds and the bootstrap reaches its challenge.
  const s = await session(w, 1, { scope: { expiresAt: w.clock.time + 60_000 }, lifetimeMs: HOUR_MS });
  let hookRan = false;
  // While the bootstrap waits in its challenge, the clock passes the begin scope's expiry and a second begin for the job, under a new
  // ID, releases the hold.
  w.faults.before.challengeOnWire = once(async () => {
    hookRan = true;
    w.clock.time = s.begin.scope.expiresAt;
    const second = w.body({ requestId: 'TEST-begin-1b', jobId: s.jobId });
    assert.equal((await w.post(second)).status, 409);
    assert.equal(w.rows().find((row) => row.requestId === 'TEST-begin-1').job_hold, 0, 'the second begin released the hold');
    w.clear(); // the second begin's own refusal is not counted below
    throw new SellerTransportError('peer_context_mismatch', 409);
  });
  const body = bootstrapBody(s);
  w.clear();
  // The refusal is not staged: the held begin it names is gone, so the buyer gets an unsigned answer and the row stays reserved.
  assertUnsigned(await postBootstrap(w, body), 503, 'seller_session_unavailable');
  assert.ok(hookRan, 'the bootstrap reached its challenge');
  assert.equal(w.rows().find((row) => row.requestId === 'TEST-begin-1').job_hold, 0, 'the hold is released');
  assert.equal(w.count('stageRefusalAnswer'), 1, 'the refusal was offered to the writer, which refused it');
  assert.equal(w.row(body.requestId).state, 'reserved', 'the bootstrap row was left reserved');
  assert.deepEqual(counts(w, 'completeAnswerRow', 'signer'), [0, 0], 'nothing was completed or signed');
  assert.deepEqual(nonces(w), [], 'no nonce was issued');
});

test('the wallet delegation is verified once at bootstrap, with the exact bytes and the host\'s own scope', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const [[bytes, scope]] = w.calls.filter((call) => call.name === 'verify').map((call) => call.input);
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(bytes), Buffer.from(canonicalize(s.delegation), 'utf8'));
  assert.deepEqual(Object.keys(scope).sort(), ['binding', 'buyer', 'jobId', 'listingPin', 'local', 'seller', 'time']);
  assert.deepEqual([scope.buyer, scope.seller, scope.listingPin, scope.jobId, scope.time], [buyer.claim, w.seller, listingPin(w.listing), s.jobId, w.clock.time]);
  const [signed] = w.calls.filter((call) => call.name === 'signDelegatedRequest');
  const largestPin = { ...listingPin(w.listing), listingId: 'L'.repeat(128) };
  const largest = Buffer.from(canonicalize({ payload: { ...signed.input.request, listingPin: largestPin }, signature: 'S'.repeat(86),
    delegation: { ...s.delegation, payload: { ...s.delegation.payload, listingPin: largestPin } } }), 'utf8').toString('base64url');
  assert.ok(largest.length < 4096, `the largest internal header is ${largest.length} characters`);
  const time = w.clock.time, { claim, jobId } = s;
  const faults = [
    ['another buyer', w.delegation({ claim, jobId, actor: OTHER }), 409, 'peer_delegation_mismatch'],
    ['another seller', w.delegation({ claim, jobId, payload: { seller: OTHER.claim } }), 409, 'peer_delegation_mismatch'],
    ['another Listing pin', w.delegation({ claim, jobId, payload: { listingPin: largestPin } }), 409, 'peer_delegation_mismatch'],
    ['another job', w.delegation({ claim, jobId: jobOf(9) }), 409, 'peer_delegation_mismatch'],
    ['an expired delegation', w.delegation({ claim, jobId, payload: { notBefore: time - 2000, expiresAt: time } }), 408, 'peer_delegation_expired'],
    ['a delegation not yet valid', w.delegation({ claim, jobId, payload: { notBefore: time + 1, expiresAt: time + 60_000 } }), 408, 'peer_delegation_expired'],
    ['a signature by another wallet', w.delegation({ claim, jobId, signWith: OTHER }), 401, 'peer_delegation_signature_invalid'],
    ['a session key that is not the claim key', w.delegation({ claim: OTHER.claim, jobId }), 409, 'peer_delegation_mismatch'],
  ];
  for (const [index, [fault, delegation, status, code]] of faults.entries()) {
    w.clear();
    const body = bootstrapBody(s, { requestId: `TEST-fault-${index}`, delegation });
    assertUnsigned(await postBootstrap(w, body), status, code);
    assert.equal(w.row(body.requestId), null, fault);
    assert.deepEqual(counts(w, 'signDelegatedRequest', 'challengeOnWire', 'signer'), [0, 0, 0], fault);
  }
  const resigned = (payload) => w.delegation({ claim, jobId, payload: { ...s.delegation.payload, ...payload } });
  const presented = [
    [resigned({ notBefore: s.delegation.payload.notBefore + 1 }), 409, 'peer_delegation_mismatch'],
    [resigned({ expiresAt: s.delegation.payload.expiresAt + 1 }), 409, 'peer_delegation_mismatch'],
  ];
  for (const [index, [delegation, status, code]] of presented.entries()) {
    w.clear();
    const body = identityBody(w, s, { requestId: `TEST-presented-${index}`, delegation });
    assertUnsigned(await postIdentity(w, body), status, code);
    assert.equal(w.row(body.requestId), null);
    assert.deepEqual(counts(w, 'verify', 'mintCapability', 'signer'), [0, 0, 0]);
  }
  w.clear();
  assert.equal((await postIdentity(w, identityBody(w, s))).status, 200);
  assert.equal(w.count('verify'), 0, 'identity verifies no delegation');
  w.clock.time = s.delegation.payload.expiresAt;
  const lapsed = identityBody(w, s, { requestId: 'TEST-lapsed' });
  assertUnsigned(await postIdentity(w, lapsed), 408, 'peer_delegation_expired');
  assert.equal(w.row(lapsed.requestId), null);
});

// The sixteen wire refusals bootstrap answers with their own code and status.
const WIRE_REFUSALS = [['peer_delegation_invalid', 401], ['peer_delegation_signature_invalid', 401], ['peer_signature_invalid', 401], ['peer_delegation_expired', 408],
  ['peer_expired', 408], ['peer_delegation_mismatch', 409], ['tp1_profile_missing', 409], ['tp1_profile_revision_missing', 409], ['tp1_profile_revision_unknown', 409],
  ['tp1_profile_mismatch', 409], ['tp1_participant_profile_mismatch', 500], ['tp1_authority_required', 500], ['tp1_connection_unverified', 500],
  ['tp1_binding_required', 500], ['tp1_local_binding_changed', 500], ['wire_input_invalid', 500]];

test('bootstrap answers each wire refusal with its own status and code instead of 503', async (t) => {
  const w = await started(t);
  const s = await session(w);
  const { claim, jobId } = s, time = w.clock.time;
  let index = 0;
  const refusedUnsigned = async (leg, delegation, status, code) => {
    w.clear();
    const body = bootstrapBody(s, { requestId: `TEST-wire-${++index}`, delegation });
    assertUnsigned(await postBootstrap(w, body), status, code);
    assertNoStagedRow(w, body.requestId);
    assert.equal(w.count('signer'), 0, leg);
    return body;
  };
  const legs = [
    ['a broken wallet signature', { ...s.delegation, signature: w.delegation({ claim, jobId, signWith: OTHER }).signature }, 401, 'peer_delegation_signature_invalid'],
    ['a delegation with an extra key', { ...s.delegation, extra: 'TEST' }, 401, 'peer_delegation_invalid'],
    ['an expired delegation', w.delegation({ claim, jobId, payload: { notBefore: time - 2000, expiresAt: time } }), 408, 'peer_delegation_expired'],
    ['a delegation for another job', w.delegation({ claim, jobId: jobOf(9) }), 409, 'peer_delegation_mismatch'],
    ['a delegation for another seller', w.delegation({ claim, jobId, payload: { seller: OTHER.claim } }), 409, 'peer_delegation_mismatch'],
    ['a delegation for another Listing pin', w.delegation({ claim, jobId, payload: { listingPin: { ...listingPin(w.listing), version: 2 } } }), 409, 'peer_delegation_mismatch'],
    ['a delegation by another buyer', w.delegation({ claim, jobId, actor: OTHER }), 409, 'peer_delegation_mismatch'],
    ['an unknown profile revision', w.delegation({ claim, jobId, payload: { profile: { ...PUBLIC_PROFILE, revision: 'TEST-unknown' } } }), 409, 'tp1_profile_revision_unknown'],
    ['another chain identity', w.delegation({ claim, jobId, payload: { profile: { ...PUBLIC_PROFILE, chainIdentity: 'f'.repeat(64) } } }), 409, 'tp1_profile_mismatch'],
    ['no profile', w.delegation({ claim, jobId, payload: (payload) => without(payload, 'profile') }), 409, 'tp1_profile_missing'],
  ];
  for (const [leg, delegation, status, code] of legs) await refusedUnsigned(leg, delegation, status, code);
  for (const [code, status] of WIRE_REFUSALS) {
    w.faults.before.verify = () => { throw new WireError(code, status); };
    await refusedUnsigned(code, s.delegation, status, code);
  }
  for (const [leg, thrown] of [['an unnamed wire code', new WireError('tp1_local_binding_invalid', 500)], ['a named code with another status', new WireError('peer_delegation_expired', 401)],
    ['a plain error', new Error('TEST verifier failed')]]) {
    w.faults.before.verify = () => { throw thrown; };
    await refusedUnsigned(leg, s.delegation, 503, 'seller_session_unavailable');
  }
  delete w.faults.before.verify;
  w.faults.before.challengeOnWire = once(() => { w.clock.time += SIGNED_LIFETIME_MS + 1; });
  const expired = await refusedUnsigned('a request expired at the challenge', s.delegation, 408, 'peer_expired');
  assert.deepEqual([w.row(expired.requestId).state, nonces(w).length], ['reserved', 0]);
  await w.running().close();
  await w.start({ participantImplementations: enrollment([]) });
  const unlisted = await session(w, 2);
  assertUnsigned(await postBootstrap(w, bootstrapBody(unlisted)), 500, 'tp1_participant_profile_mismatch');
});

test('identity derives its expiry and refuses a consumed or expired nonce through the capability store', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const minted = await postIdentity(w, identityBody(w, s));
  const [use] = table(w, 'seller_delegated_challenge_use'), live = w.running().sessions.state(s.jobId);
  assert.equal(minted.json.expiresAt, Math.min(live.expiresAt, use.nonceExpiresAt, s.delegation.payload.expiresAt, s.begin.scope.expiresAt));
  assert.equal(w.calls.find((call) => call.name === 'mintCapability').input.request.expiresAt, s.delegation.payload.expiresAt, 'the stored delegation expiry');
  const second = identityBody(w, s, { requestId: 'TEST-identity-second' });
  assertSignedRefusal(w, second, await postIdentity(w, second), 'seller_session_request_conflict', IDENTITY_PATH);
  assert.deepEqual([capabilities(w).length, generation(w, s.jobId)], [1, 1]);
  const unknown = identityBody(w, s, { requestId: 'TEST-identity-unknown', sessionNonce: sha256Hex('TEST unknown nonce') });
  assertUnsigned(await postIdentity(w, unknown), 409, 'seller_session_request_conflict');
  assert.equal(w.row(unknown.requestId), null);
  const scoped = await bootstrapped(w, 2, { scope: { expiresAt: w.clock.time + 300_000 }, lifetimeMs: 2 * HOUR_MS });
  const scopedAnswer = await postIdentity(w, identityBody(w, scoped));
  assert.equal(scopedAnswer.json.expiresAt, scoped.begin.scope.expiresAt, 'no session outlives the begin scope');
  assert.equal(w.row(`TEST-identity-${scoped.n}`).request.expiresAt, scoped.begin.scope.expiresAt);
  const stale = await bootstrapped(w, 3, { scope: { expiresAt: w.clock.time + HOUR_MS }, lifetimeMs: 2 * HOUR_MS });
  w.clock.time = nonces(w).find((row) => row.jobId === stale.jobId).expiresAt;
  const expired = identityBody(w, stale);
  assertSignedRefusal(w, expired, await postIdentity(w, expired), 'seller_session_request_conflict', IDENTITY_PATH);
  assert.deepEqual([capabilities(w).length, generation(w, stale.jobId)], [2, 0]);
});

test('a wallet delegation valid longer than the internal request is stored with its own expiry and still presents identity', async (t) => {
  const w = await started(t);
  const t0 = w.clock.time;
  const s = await bootstrapped(w, 1, { scope: { expiresAt: t0 + HOUR_MS }, lifetimeMs: 2 * HOUR_MS });
  const short = await bootstrapped(w, 2, { scope: { expiresAt: t0 + HOUR_MS }, lifetimeMs: 45_000 });
  const [signed] = w.calls.filter((call) => call.name === 'signDelegatedRequest');
  assert.equal(signed.input.request.expiresAt, t0 + SIGNED_LIFETIME_MS);
  assert.equal(w.calls.find((call) => call.name === 'bootstrapAnswerOnIssue').input.delegationExpiresAt, t0 + 2 * HOUR_MS);
  let stored = null;
  w.faults.after.readBootstrapDelegation = once((input, result) => { stored = result; });
  w.clock.time = t0 + 60_000;
  const answer = await postIdentity(w, identityBody(w, s));
  assert.equal(answer.status, 200);
  assert.equal(stored.delegationExpiresAt, t0 + 2 * HOUR_MS);
  const nonceExpiry = nonces(w).find((row) => row.jobId === s.jobId).expiresAt;
  assert.deepEqual([answer.json.expiresAt, answer.json.request.expiresAt, w.row(`TEST-identity-${s.n}`).request.expiresAt], [nonceExpiry, nonceExpiry, nonceExpiry]);
  assertUnsigned(await postIdentity(w, identityBody(w, short)), 408, 'peer_delegation_expired');
});

test('bootstrap and identity refuse malformed bodies before any row is reserved', async (t) => {
  const w = await started(t);
  const s = await bootstrapped(w);
  const mutations = (body, record) => [
    ...Object.keys(body).map((key) => [`no ${key}`, without(body, key)]),
    ['an extra key', { ...body, extra: 'TEST' }],
    [`a ${record} that is not a record`, { ...body, [record]: 'TEST' }],
    ['an extra scope key', { ...body, scope: { ...body.scope, extra: 'TEST' } }],
    ['an extra delegation key', { ...body, delegation: { ...body.delegation, extra: 'TEST' } }],
  ];
  const corrected = [[BOOTSTRAP_PATH, bootstrapBody(s, { requestId: 'TEST-malformed-bootstrap' }), 'delegation'],
    [IDENTITY_PATH, identityBody(w, s, { requestId: 'TEST-malformed-identity' }), 'buyerIdentityBundle']];
  for (const [path, body, record] of corrected) {
    for (const [leg, mutated, text] of [...mutations(body, record), ['non-canonical bytes', body, JSON.stringify(body, null, 1)]]) {
      w.clear();
      const answer = await w.post(mutated, { path, text });
      assert.ok(answer.status >= 400 && answer.status < 500 && answer.header === null, `${path} ${leg}: ${answer.status}`);
      assert.equal(w.row(body.requestId), null, leg);
      assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability', 'completeAnswerRow', 'signer'), [0, 0, 0, 0], leg);
    }
    // A request ID that is not a valid ID is the session store's refusal of the reservation, as it is for begin.
    w.clear();
    assertUnsigned(await w.post({ ...body, requestId: 'TEST id' }, { path }), 400, 'seller_session_request_invalid');
    assert.equal(w.row('TEST id'), null);
    assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability', 'completeAnswerRow', 'signer'), [0, 0, 0, 0], 'a request ID with a space');
    assert.equal((await w.post(body, { path })).status, 200, `the corrected ${path} body succeeds under the same ID`);
  }
});

test("a second request with the same ID gets the winner's answer or a retry answer and never a second effect", async (t) => {
  const w = await started(t);
  // While the winner's bootstrap is inside its challenge, and its identity is about to mint, the same-ID loser is refused unchanged.
  // A bootstrap loser is sent over HTTP: each request then runs in its own context and holds its own bootstrap scope.
  const s = await session(w);
  const boot = bootstrapBody(s);
  w.clear();
  let loser = null, before = null, after = null;
  w.faults.before.challengeOnWire = once(() => {
    before = w.row(boot.requestId);
    loser = postBootstrap(w, boot).then((answer) => { after = w.row(boot.requestId); return answer; });
    return loser;
  });
  const booted = await postBootstrap(w, boot);
  assert.equal(booted.status, 200);
  s.nonce = booted.json.sessionNonce;
  assertUnsigned(await loser, 503, 'seller_session_request_in_flight');
  assert.deepEqual([after, counts(w, 'challengeOnWire', 'signDelegatedRequest', 'signer')], [before, [1, 1, 1]]);
  const identity = identityBody(w, s);
  let during = null;
  w.faults.before.mintCapability = once(() => {
    before = w.row(identity.requestId);
    const mark = w.calls.length;
    loser = settled(w.handle(identity, live(), IDENTITY_PATH));
    during = w.calls.slice(mark).map((call) => call.name);
    after = w.row(identity.requestId);
  });
  assert.equal((await postIdentity(w, identity)).status, 200);
  assert.ok(refused('seller_session_request_in_flight', 503)(await loser));
  assert.deepEqual([during, after], [['readFrozenBegin', 'readBootstrapDelegation', 'delegationDigest', 'reservePreCapability', 'readAnswerRow'], before]);
  // Once the winner's answer is pending, the loser completes it and gets the winner's bytes.
  const pending = await session(w, 2), pendingBody = bootstrapBody(pending);
  w.faults.before.signer = once(() => { loser = postBootstrap(w, pendingBody); });
  const winner = await postBootstrap(w, pendingBody);
  sameAnswer(winner, await loser);
  assert.equal(w.row(pendingBody.requestId).proofHeader, winner.header);
  // A reserved row left by a closed connection or a kill is resumed once by the next same-ID request, then replayed.
  const cuts = { closed: async (path, body) => {
    const controller = new AbortController();
    w.faults.after.readAnswerRow = once(() => { controller.abort(); });
    await assert.rejects(w.handle(body, controller.signal, path), refused('response_closed', 503));
  }, killed: async (path, body) => {
    w.faults.after.readAnswerRow = once(fail('killed after reservation'));
    assertUnsigned(await w.post(body, { path }), 503, 'seller_session_unavailable');
    await restarted(w);
  } };
  for (const [n, cut] of [[3, 'closed'], [4, 'killed']]) {
    const left = await session(w, n);
    for (const [path, body] of [[BOOTSTRAP_PATH, bootstrapBody(left)], [IDENTITY_PATH, null]]) {
      const sent = body ?? identityBody(w, left);
      await cuts[cut](path, sent);
      assert.equal(w.row(sent.requestId).state, 'reserved', `${cut} ${path}`);
      w.clear();
      const answer = await w.post(sent, { path });
      assert.equal(answer.status, 200, `${cut} ${path} resumes`);
      assert.ok(w.signedFor(sent, answer, path));
      assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability'), path === BOOTSTRAP_PATH ? [1, 0] : [0, 1]);
      left.nonce ??= answer.json.sessionNonce;
      w.clear();
      sameAnswer(answer, await w.post(sent, { path }));
      assert.deepEqual(counts(w, 'challengeOnWire', 'mintCapability', 'signer'), [0, 0, 0]);
    }
    assert.deepEqual([capabilities(w).filter((row) => row.jobId === left.jobId).length, generation(w, left.jobId)], [1, 1]);
  }
  // The first same-ID request resumes a left-behind row and holds the ID; the second meanwhile gets a retry answer and calls nothing.
  // An hour later, so the buyer's hourly challenge count starts again.
  w.clock.time += HOUR_MS;
  const held = await session(w, 5), heldBody = bootstrapBody(held);
  await cuts.killed(BOOTSTRAP_PATH, heldBody);
  let second = null;
  w.faults.before.challengeOnWire = once(() => { second = postBootstrap(w, heldBody); return second; });
  assert.equal((await postBootstrap(w, heldBody)).status, 200);
  assertUnsigned(await second, 503, 'seller_session_request_in_flight');
  assert.deepEqual(counts(w, 'challengeOnWire', 'bootstrapAnswerOnIssue', 'signer'), [1, 1, 1]);
  // A resume whose challenge fails frees the ID, so the next same-ID request resumes it.
  const retried = await session(w, 6), retriedBody = bootstrapBody(retried);
  await cuts.killed(BOOTSTRAP_PATH, retriedBody);
  w.faults.before.challengeOnWire = once(fail('challenge failed'));
  assertUnsigned(await postBootstrap(w, retriedBody), 503, 'seller_session_unavailable');
  assert.equal(w.row(retriedBody.requestId).state, 'reserved');
  assert.equal((await postBootstrap(w, retriedBody)).status, 200);
});

test('ordinary delegated status omits the start wait', async (t) => {
  const w = await beginWorld(t);
  await w.start();
  const status = await fetchAsHost()(`${w.running().url}/status`, { method: 'GET' });
  assert.equal(status.status, 200);
  assert.equal(Object.hasOwn(await status.json(), 'nextStartFreeInMs'), false);
});

test('the packaged build refuses a fresh begin unsigned and resumes stored begins', async t => {
  const w = await beginWorld(t);
  const host = await w.start();
  const completed = w.body({ requestId: 'TEST-completed' });
  const first = await w.post(completed);
  assert.equal(first.status, 200);
  const reserved = w.body({ requestId: 'TEST-reserved', jobId: jobOf(2) });
  w.faults.after.reservePreCapability = once(fail('killed after the reservation'));
  assertUnsigned(await w.post(reserved), 503, 'seller_session_unavailable');
  await host.close();
  await onPackagedDeployment(w.start, { newOrdersUntil: Number.MAX_SAFE_INTEGER });
  const rows = w.rows();
  w.clear();
  const fresh = w.body({ requestId: 'TEST-new', jobId: jobOf(3) });
  const answer = await w.post(fresh);
  assertUnsigned(answer, 503, 'seller_not_ready');
  assert.match(answer.json.message, /no proven execution window/);
  assertNothingKept(w, fresh.requestId);
  assert.deepEqual([w.rows(), w.count('signer'), w.count('effectSigner')], [rows, 0, 0]);
  sameAnswer(first, await w.post(completed));
  const resumed = await w.post(reserved);
  assert.equal(resumed.status, 200);
  assert.ok(w.signedFor(reserved, resumed));
});
