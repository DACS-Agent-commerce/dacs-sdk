// A delegated host's direct Base gate and command route (seller-delegated-commands.mjs), on the installed host over real HTTP: a
// direct request to a Base path is refused, and POST /dacs/v1/sessions/commands reaches a Base route only through the command's
// one dispatch under a spent grant. The command and its handlers are recording stand-ins; the routes, wire and agent are the host's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { globalAgent } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { COSIGNATURE_ANSWER } from '../src/dacs/cosignature-answer.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { requestChainCheck } from '../src/dacs/request-chain-check.mjs';
import { DELEGATED_COMMAND_ROUTES } from '../src/dacs/seller-delegated-capabilities.mjs';
import { SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from '../src/dacs/seller-http.mjs';
import { sellerContextScopeHash, SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { commandRows, effectCommand, mint, openContext, proposalOf, purchaseWorld, refused, send } from './helpers/delegated-command-world.mjs';
import { BOOTSTRAP_PATH, IDENTITY_PATH, beginWorld, buyer, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { assertClientAsksAgain, assertUnsigned, orderState } from './helpers/undecided-answer.mjs';
import { wireBuyer } from './helpers/wire-buyer.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const COMMANDS_PATH = '/dacs/v1/sessions/commands';
// The endpoint the host verifies and stores for a capability, not one a buyer names.
const PUBLIC_ENDPOINT = 'https://seller.example.invalid';
const DERIVED_HEADER = 'x-dacs-derived-request';
const IDENTITY_REQUIRED = 'seller_session_identity_required';
const { contextChallenge: CHALLENGE_PATH, context: CONTEXT_PATH, state: STATE_PATH, bundleBuyerCopy: BUYER_COPY_PATH, proposals: PROPOSALS_PATH } = DACS_SELLER_HTTP_PATHS;
const PATHS = DELEGATED_COMMAND_ROUTES;
const REQUEST_LIFETIME_MS = 20_000;
const LARGEST_DOCUMENTED_DERIVED_HEADER = 5022;
const fetch = fetchAsHost(), keptFetch = fetchAsHost({ agent: globalAgent });
const encodeJson = (value) => Buffer.from(canonicalize(value), 'utf8').toString('base64url');
const otherPath = (path) => PATHS.find((other) => other !== path);

/**
 * A delegated host whose handler is built with `slot` as its `delegatedCommands` (a recording slot by default: the command is
 * `hooks.command`, and each path in `fill` has a handler that runs `hooks.handler[path]` or else `ctx.run()`; `slot: null` keeps
 * the host's own). `counts` holds the bootstrap scope entries, the context challenge and context step calls, the credit checks,
 * the handler calls with their context keys, `hooks.creditFails` makes the agent's credit check throw, and `hooks.contextAnswer`, when
 * set, answers the context step in place of the host's (the fixture's context admission is never completed).
 */
async function commandWorld(t, { slot, fill = PATHS, withoutCustody = false } = {}) {
  const counts = { enter: 0, challengeOnWire: 0, handleContext: 0, credit: 0, handlers: [] };
  const hooks = { command: null, handler: {}, challenge: null, creditFails: false, contextAnswer: null };
  const scopes = [];
  const recording = { command: (ctx) => hooks.command(ctx),
    handlers: Object.fromEntries(fill.map((path) => [path, (ctx) => { counts.handlers.push({ path, keys: Object.keys(ctx) }); return (hooks.handler[path] ?? ((c) => c.run()))(ctx); }])) };
  const installed = slot === undefined ? recording : slot;
  const w = await beginWorld(t, {
    bootstrap: (bootstrap) => { scopes.push(bootstrap); return Object.freeze({ ...bootstrap, enter: (header) => { counts.enter++; return bootstrap.enter(header); } }); },
    handlerOptions: (agent, options) => {
      const credit = agent.assertSettlementCredit;
      agent.assertSettlementCredit = (jobId) => { counts.credit++; if (hooks.creditFails) throw new Error('TEST credit refused'); return credit(jobId); };
      const { challengeOnWire, handleContext } = options.context;
      const context = { ...options.context, challengeOnWire: async (...args) => { counts.challengeOnWire++; await hooks.challenge?.(...args); return challengeOnWire(...args); },
        handleContext: async (input) => { counts.handleContext++; return hooks.contextAnswer?.(input) ?? handleContext(input); } };
      return { ...options, context, ...(installed === null || options.delegatedCommands === null ? {} : { delegatedCommands: installed }) };
    },
  });
  await w.start({ withoutCustody });
  // The answer signatures: the read-only role's (reads and refusals) and the effect role's (other answers).
  const signatures = () => w.count('answerSigner') + w.count('effectSigner');
  const baseCalls = () => [counts.enter, counts.challengeOnWire, counts.handleContext, signatures()];
  return Object.assign(w, { counts, hooks, scopes, signatures, baseCalls,
    reset: () => { w.clear(); Object.assign(counts, { enter: 0, challengeOnWire: 0, handleContext: 0, credit: 0, handlers: [] }); } });
}

/** POSTs `text` to `path` (the command route by default); `{ status, text, json, peer, derived }`, or `{ withheld: true }` when the host closes with no answer. */
async function post(w, body, { path = COMMANDS_PATH, text = canonicalize(body), headers = {}, signal, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${w.running().url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text, signal });
    const bytes = Buffer.from(await response.arrayBuffer()).toString('utf8');
    let json = null;
    try { json = JSON.parse(bytes); } catch { /* an empty or non-JSON body */ }
    return { status: response.status, text: bytes, json, peer: response.headers.get(DACS_SELLER_HTTP_HEADER), derived: response.headers.get(DERIVED_HEADER),
      connection: response.headers.get('connection') };
  } catch {
    return { withheld: true };
  }
}
const refusedIdentity = (answer, leg) => assert.deepEqual([answer.status, answer.json?.error, answer.peer], [403, IDENTITY_REQUIRED, null], leg);

/** Begins job `n`: the session `claim` and the buyer's `delegation` to it; with `identity`, also bootstraps and presents identity. */
async function session(w, n = 1, { identity = true } = {}) {
  const begin = w.body({ requestId: `TEST-begin-${n}`, jobId: jobOf(n) });
  const { json: { claim } } = await w.post(begin);
  const s = { n, jobId: jobOf(n), begin, claim, delegation: w.delegation({ claim, jobId: jobOf(n) }) };
  if (!identity) return s;
  const bootstrap = await w.post({ requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation: s.delegation }, { path: BOOTSTRAP_PATH });
  const { sessionNonce } = bootstrap.json;
  const presented = await w.post({ requestId: `TEST-identity-${n}`, scope: begin.scope, claim, sessionNonce, delegation: s.delegation,
    buyerIdentityBundle: w.bundle({ sessionNonce }) }, { path: IDENTITY_PATH });
  assert.equal(presented.status, 200, presented.bytes.toString('utf8'));
  return s;
}

/** The Base body for `path` and the internal request envelope `{ payload, signature, delegation }` the session key signs for it. */
function envelope(w, s, path) {
  const body = path === CHALLENGE_PATH ? { scope: s.begin.challengeScope } : { jobId: s.jobId };
  const payload = { version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(canonicalize(body)), jobId: s.jobId, buyer: buyer.claim, seller: w.seller,
    listingPin: listingPin(w.listing), agreementHash: path === CHALLENGE_PATH ? sellerContextScopeHash(s.begin.challengeScope) : sha256Hex('TEST agreement'),
    nonce: randomBytes(16).toString('base64url'), expiresAt: w.clock.time + REQUEST_LIFETIME_MS, profile: { ...PUBLIC_PROFILE } };
  const { internals, hostLease } = w.captured.at(-1);
  const { signature } = internals.signDelegatedRequest({ jobId: s.jobId, request: payload, generation: w.running().sessions.state(s.jobId).generation, lease: hostLease });
  return { body, request: { payload, signature, delegation: s.delegation } };
}
const headerOf = (request) => Buffer.from(canonicalize(request), 'utf8').toString('base64url');

/** The four values a command returns for `text` (the answer `{ request, result }`'s request is `projection`), with `peerHeader`. */
const commandAnswer = (status, answer, env, peerHeader, projection = { path: env.request.payload.path }) => ({ status, text: canonicalize({ request: projection, result: { answer } }),
  derivedHeader: encodeJson({ envelope: env.request, request: projection }), peerHeader });
/**
 * A command that dispatches session `s`'s request for `path` (with `call` replacing members of the dispatch input) and signs the
 * final answer; `result` receives what it dispatched and the answer, whose `peerHeader` stays 'pending' when it is not signed.
 */
const dispatching = (w, s, path, { call = () => ({}), result = {} } = {}) => async (ctx) => {
  const env = envelope(w, s, path);
  const input = { path, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request };
  const dispatched = await ctx.dispatchSellerCommand({ ...input, ...call(input) });
  const answer = commandAnswer(dispatched.status, JSON.parse(dispatched.text), env, 'pending');
  Object.assign(result, { env, dispatched, answer });
  answer.peerHeader = await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: dispatched.status, text: answer.text });
  return answer;
};
const commandBody = (n = 1) => ({ requestId: `TEST-command-${n}`, body: { route: 'TEST' } });
/**
 * Asserts `answer`, the route's answer to a command that dispatched `path` as `result` records. The context challenge's result is
 * signed. On every other path this world's Base refuses the request and decides nothing by it, and an undecided answer is not signed: the buyer gets
 * no part of it and its client asks again, and session `s`'s order at the seller is as `before` (orderState).
 */
async function assertAnswered(w, s, { path, result, answer, before }, leg = path) {
  if (path === CHALLENGE_PATH) {
    assert.deepEqual([answer.status, typeof answer.peer, answer.peer], [200, 'string', result.answer.peerHeader], leg);
    return;
  }
  const code = path === CONTEXT_PATH ? 'peer_job_invalid' : 'peer_delegation_agreement_required';
  assert.deepEqual([result.dispatched.status, JSON.parse(result.dispatched.text).error, result.answer.peerHeader], [409, code, 'pending'], `${leg}: the Base's own answer`);
  assertUnsigned(answer, leg);
  assert.deepEqual(orderState(w.path, s.jobId), before, `${leg}: the order, what is held for it and the seller's writes stay as they are`);
  await assertClientAsksAgain({ seller: w.seller, body: commandBody(), answer }, leg);
}

test('a delegated host refuses every direct Base path before and after identity, with no Base work', async (t) => {
  const w = await commandWorld(t);
  w.hooks.command = async () => assert.fail('TEST no command runs for a direct request');
  const s = await session(w, 1, { identity: false });
  for (const stage of ['before identity', 'after identity']) {
    if (stage === 'after identity') {
      const bootstrap = await w.post({ requestId: 'TEST-bootstrap-1', scope: s.begin.scope, claim: s.claim, delegation: s.delegation }, { path: BOOTSTRAP_PATH });
      const { sessionNonce } = bootstrap.json;
      assert.equal((await w.post({ requestId: 'TEST-identity-1', scope: s.begin.scope, claim: s.claim, sessionNonce, delegation: s.delegation,
        buyerIdentityBundle: w.bundle({ sessionNonce }) }, { path: IDENTITY_PATH })).status, 200);
    }
    for (const path of PATHS) {
      // A request signed by the session key under the buyer's own valid delegation is refused like an unsigned one.
      for (const headers of [{}, { [DACS_SELLER_HTTP_HEADER]: headerOf(envelope(w, s, path).request) }]) {
        w.reset();
        const refused = await post(w, envelope(w, s, path).body, { path, headers });
        refusedIdentity(refused, `${stage} ${path}`);
        // The refusal comes before the body is read, so the connection closes rather than carry the unread body.
        assert.equal(refused.connection, 'close', `${stage} ${path}`);
        assert.deepEqual([...w.baseCalls(), w.counts.credit, w.counts.handlers.length, w.count('signDelegatedRequest')], [0, 0, 0, 0, 0, 0, 0], `${stage} ${path}`);
      }
    }
  }
  // Only a dispatched command reaches Base: the same state read through the command route runs there, and its undecided answer is not signed.
  w.reset();
  const result = {}, before = orderState(w.path, s.jobId);
  w.hooks.command = dispatching(w, s, STATE_PATH, { result });
  await assertAnswered(w, s, { path: STATE_PATH, result, answer: await post(w, commandBody()), before });
  assert.deepEqual([w.counts.enter >= 1, w.counts.handlers.length], [true, 1]);
});

test('a delegated host serves its public paths with no identity refusal and no Base work', async (t) => {
  const w = await commandWorld(t);
  for (const path of ['/.well-known/dacs-seller.json', '/health', '/ready', '/status']) {
    w.reset();
    const response = await fetch(`${w.running().url}${path}`, { method: 'GET' });
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    assert.ok([200, 503].includes(response.status), `${path} ${response.status}`);
    assert.ok(!text.includes(IDENTITY_REQUIRED), path);
    // The discovery document is signed as a document; nothing opens a request or enters a scope.
    assert.deepEqual(w.baseCalls().slice(0, 3), [0, 0, 0], path);
  }
});

test('an ordinary host serves direct Base requests and has no command route', async (t) => {
  const w = await commandWorld(t, { withoutCustody: true });
  for (const path of [STATE_PATH, BUYER_COPY_PATH]) {
    w.reset();
    const answer = await post(w, { jobId: jobOf(1) }, { path, headers: { [DACS_SELLER_HTTP_HEADER]: 'TEST-not-an-envelope' } });
    assert.notEqual(answer.json?.error, IDENTITY_REQUIRED, path);
    assert.equal(w.counts.enter, 1, `${path} reaches the wire`);
  }
  assert.deepEqual([(await post(w, commandBody())).status, (await post(w, commandBody())).json.error], [404, 'not_found']);
});

test('each delegated command keeps its own request through the handler', async t => {
  const w = await commandWorld(t), seen = [];
  w.hooks.command = async () => {
    seen.push([requestChainCheck(), await Promise.resolve().then(requestChainCheck)]);
    throw new SellerTransportError('session_scope_refused', 403);
  };
  for (const id of [1, 2]) assert.equal((await post(w, commandBody(id))).status, 403);
  for (const [first, second] of seen) assert.ok(first && first === second);
  assert.notEqual(seen[0][0], seen[1][0]);
});

test('an ordinary order is never held: its proposal and state commands are answered and signed', async (t) => {
  const w = await purchaseWorld(t), s = await mint(w);
  await openContext(w, s);
  const request = await proposalOf(w, s);
  w.reset();
  w.base.agent.refuseHeldJob = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
  for (const [path, payload, agreementHash] of [[PROPOSALS_PATH, request, null], [STATE_PATH, { transportIdentity: request.transportIdentity }, request.transportIdentity.agreementHash]]) {
    const answer = await send(w, effectCommand(s, path, `TEST-ordinary-${path.split('/').pop()}`, payload, agreementHash));
    assert.deepEqual([answer.status, typeof answer.peer, typeof answer.derived], [200, 'string', 'string'], answer.text);
  }
  assert.deepEqual([w.base.calls.filter((call) => call !== 'evidence'), w.spy.answerSigns], [['proposal', 'state'], 2]);
});

test('a handler given delegated commands needs a wire that requires delegation', async (t) => {
  const w = await beginWorld(t, { handlerOptions: (agent, options) => ({ ...options, delegatedCommands: { command: null, handlers: {} } }) });
  await assert.rejects(w.start({ withoutCustody: true }), (error) => error instanceof TypeError && /requireDelegation/.test(error.message));
});

test('after a valid identity a direct state read is refused while the same read through a command runs, and its undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  w.reset();
  refusedIdentity(await post(w, envelope(w, s, STATE_PATH).body, { path: STATE_PATH, headers: { [DACS_SELLER_HTTP_HEADER]: headerOf(envelope(w, s, STATE_PATH).request) } }));
  assert.deepEqual(w.baseCalls(), [0, 0, 0, 0]);
  const result = {}, before = orderState(w.path, s.jobId);
  w.hooks.command = dispatching(w, s, STATE_PATH, { result });
  await assertAnswered(w, s, { path: STATE_PATH, result, answer: await post(w, commandBody()), before });
  assert.equal(w.signatures(), 1, 'the key is asked once');
});

test('the command route refuses every command while its command slot is empty, with no Base work', async (t) => {
  for (const slot of [{ command: null, handlers: {} }, { command: null, handlers: { [STATE_PATH]: async () => assert.fail('TEST'), [BUYER_COPY_PATH]: async () => assert.fail('TEST') } }]) {
    const w = await commandWorld(t, { slot });
    const s = await session(w);
    w.reset();
    refusedIdentity(await post(w, commandBody()));
    assert.deepEqual([...w.baseCalls(), w.count('signDelegatedRequest')], [0, 0, 0, 0, 0]);
    assert.ok(s.claim);
  }
});

test('the command route forwards the exact body bytes in a frozen seven-member context, and a handler gets eight members', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const text = `{"body":{"route":"TEST"},"requestId":"TEST-command-1","unknown":[1,2]}`;
  const seen = [];
  const command = dispatching(w, s, STATE_PATH);
  w.hooks.command = async (ctx) => {
    seen.push({ keys: Object.keys(ctx), frozen: Object.isFrozen(ctx), raw: Buffer.from(ctx.rawBody).toString('utf8'), body: structuredClone(ctx.body),
      explicitResumeScope: ctx.explicitResumeScope });
    return command(ctx);
  };
  const answer = await post(w, null, { text });
  assert.equal(answer.status >= 200 && answer.status < 600, true);
  // The six members the mount always gave come first, in order; the request's resume scope pointer, null without one, is the seventh.
  assert.deepEqual(seen, [{ keys: ['rawBody', 'body', 'wire', 'agent', 'dispatchSellerCommand', 'signCommandAnswer', 'explicitResumeScope'], frozen: true, raw: text,
    body: JSON.parse(text), explicitResumeScope: null }]);
  assert.deepEqual(w.counts.handlers.map((call) => call.keys.sort()), [['agent', 'body', 'encode', 'header', 'path', 'rawBody', 'run', 'wire']]);
});

test('the command route withholds an answer whose derived proof, text or peer header fails its checks', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const env = envelope(w, s, STATE_PATH);
  const valid = commandAnswer(200, { ok: true }, env, 'TEST-peer');
  const otherRequest = commandAnswer(200, { ok: true }, env, 'TEST-peer', { path: CONTEXT_PATH });
  const runs = [
    ['the derived request differs from the text', { ...valid, derivedHeader: otherRequest.derivedHeader }],
    ['the text request differs from the derived request', { ...valid, text: otherRequest.text }],
    ['a padded derived header', { ...valid, derivedHeader: `${valid.derivedHeader}=` }],
    ['a derived header outside the alphabet', { ...valid, derivedHeader: `${valid.derivedHeader.slice(1)}+` }],
    ['a derived header that is not JSON', { ...valid, derivedHeader: Buffer.from('TEST not json').toString('base64url') }],
    ['a text that is not canonical JSON', { ...valid, text: JSON.stringify(JSON.parse(valid.text), null, 1) }],
    ['a derived header over its limit', { ...valid, derivedHeader: 'A'.repeat(SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH + 2) }],
    ['no peer header', { ...valid, peerHeader: undefined }],
    ['an empty peer header', { ...valid, peerHeader: '' }],
    ['an answer pass with no send', { ...valid, answerPass: {} }],
    ['a sixth member', { ...valid, extra: true }],
  ];
  for (const [leg, returned] of runs) {
    w.hooks.command = async () => returned;
    assert.deepEqual(await post(w, commandBody()), { withheld: true }, leg);
  }
  w.hooks.command = async () => valid;
  assert.deepEqual((await post(w, commandBody())).peer, 'TEST-peer', 'the valid answer is written');
});

test('a text over the response limit is never signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  let refusal = null;
  w.hooks.command = async (ctx) => {
    const env = envelope(w, s, STATE_PATH);
    const dispatched = await ctx.dispatchSellerCommand({ path: STATE_PATH, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
    w.clear();
    try { await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: dispatched.status, text: 'x'.repeat(DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes + 1) }); } catch (error) { refusal = error; }
    throw refusal;
  };
  const answer = await post(w, commandBody());
  assert.deepEqual([refusal?.code, answer.status, answer.json.error, answer.peer, w.signatures()], ['seller_response_too_large', 503, 'seller_response_too_large', null, 0]);
});

test('derived headers of 5022 and 8192 characters are written whole and read by a client', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const env = envelope(w, s, STATE_PATH);
  for (const length of [LARGEST_DOCUMENTED_DERIVED_HEADER, SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH]) {
    let projection = { path: STATE_PATH, pad: '' };
    while (encodeJson({ envelope: env.request, request: projection }).length < length) projection = { ...projection, pad: `${projection.pad}p` };
    const answer = commandAnswer(200, { ok: true }, env, 'P'.repeat(DACS_SELLER_HTTP_LIMITS.maxHeaderLength), projection);
    assert.equal(answer.derivedHeader.length, length);
    w.hooks.command = async () => answer;
    const written = await post(w, commandBody());
    assert.deepEqual([written.status, written.text, written.derived, written.peer], [200, answer.text, answer.derivedHeader, answer.peerHeader], String(length));
  }
});

test('the handler table refuses a malformed delegated commands option at construction', async (t) => {
  const handler = async () => ({ status: 200, text: '{}' });
  const malformed = [
    { command: null, handlers: { '/dacs/v1/sessions/begin': handler } },
    { command: null, handlers: { state: handler } },
    { command: null, handlers: { [STATE_PATH]: 'TEST' } },
    { command: null, handlers: {}, sessionStore: {} },
    { command: 'TEST', handlers: {} },
    { command: null, handlers: [handler] },
    { command: null },
  ];
  for (const slot of malformed) {
    const w = await beginWorld(t, { handlerOptions: (agent, options) => ({ ...options, delegatedCommands: slot }) });
    await assert.rejects(w.start(), (error) => error instanceof TypeError && /delegatedCommands/.test(error.message), canonicalize(Object.keys(slot)));
  }
});

test('with only the state and buyer-copy handlers installed, those two paths run, with an undecided answer that is not signed, and the other seven are refused', async (t) => {
  const w = await commandWorld(t, { fill: [STATE_PATH, BUYER_COPY_PATH] });
  const s = await session(w);
  for (const path of PATHS) {
    w.reset();
    const result = {}, before = orderState(w.path, s.jobId);
    w.hooks.command = dispatching(w, s, path, { result });
    const answer = await post(w, commandBody());
    if ([STATE_PATH, BUYER_COPY_PATH].includes(path)) {
      await assertAnswered(w, s, { path, result, answer, before });
      assert.equal(w.counts.handlers.length, 1, path);
    } else {
      refusedIdentity(answer, path);
      assert.deepEqual(w.baseCalls(), [0, 0, 0, 0], path);
    }
  }
});

test('a command refused with session_scope_refused answers 403 and its other refusals keep their own status', async (t) => {
  const w = await commandWorld(t);
  for (const [thrown, status, code] of [[new SellerTransportError('session_scope_refused', 409), 403, 'session_scope_refused'],
    [new SellerTransportError('seller_session_capability_expired', 408), 408, 'seller_session_capability_expired'], [new Error('TEST'), 503, 'operation_uncertain']]) {
    w.hooks.command = async () => { throw thrown; };
    const answer = await post(w, commandBody());
    assert.deepEqual([answer.status, answer.json.error, answer.peer], [status, code, null]);
  }
});

test('a replayed answer after a restart is written only inside its answer pass, once, and a refused or silent pass writes only a refusal', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const result = {}, before = orderState(w.path, s.jobId);
  // An undecided answer is not signed, so it leaves nothing to replay; the answer replayed below is the context challenge's signed one.
  w.hooks.command = dispatching(w, s, PROPOSALS_PATH, { result });
  await assertAnswered(w, s, { path: PROPOSALS_PATH, result, answer: await post(w, commandBody()), before });
  w.hooks.command = dispatching(w, s, CHALLENGE_PATH, { result });
  const first = await post(w, commandBody());
  await assertAnswered(w, s, { path: CHALLENGE_PATH, result, answer: first, before });
  // The command's completed row is kept in a file and read back by the restarted command.
  const rowFile = join(mkdtempSync(join(tmpdir(), 'TEST-command-row-')), 'row.json');
  t.after(() => rmSync(dirname(rowFile), { recursive: true, force: true }));
  const { status: rowStatus, text: rowText, peerHeader: rowPeer, derivedHeader: rowDerived } = result.answer;
  assert.equal(first.peer, rowPeer);
  writeFileSync(rowFile, JSON.stringify({ status: rowStatus, text: rowText, peerHeader: rowPeer, derivedHeader: rowDerived }));
  const rowBytes = readFileSync(rowFile, 'utf8');
  await w.running().close();
  await w.start();
  const stored = JSON.parse(readFileSync(rowFile, 'utf8'));
  assert.deepEqual(stored, { status: rowStatus, text: rowText, peerHeader: rowPeer, derivedHeader: rowDerived });
  const replay = (send) => { const calls = []; w.hooks.command = async () => ({ ...stored, answerPass: { send: (input) => { calls.push(input); return send(input); } } }); return calls; };
  const replayed = (answer) => assert.deepEqual([answer.status, answer.text, answer.peer, answer.derived], [stored.status, stored.text, stored.peerHeader, stored.derivedHeader]);
  const storedBytesAbsent = (answer, leg) => { assert.ok(!answer.text.includes(stored.text), leg); assert.deepEqual([answer.peer, answer.derived], [null, null], leg); };

  w.reset();
  const order = [];
  const calls = replay(({ recheck, write }) => { recheck({ readback: false }); order.push('recheck'); write(); order.push('write'); });
  replayed(await post(w, commandBody()));
  assert.deepEqual([calls.length, order, ...w.baseCalls(), w.counts.handlers.length], [1, ['recheck', 'write'], 0, 0, 0, 0, 0]);

  for (const [refusal, status, code] of [[new SellerTransportError('operation_uncertain', 503), 503, 'operation_uncertain'], [new SellerTransportError('cosignature_answer_unavailable', 409), 409, 'cosignature_answer_unavailable']]) {
    replay(async () => { throw refusal; });
    const answer = await post(w, commandBody());
    assert.deepEqual([answer.status, answer.json.error], [status, code]);
    storedBytesAbsent(answer, code);
  }

  // The pass waits, turn by turn, until the host sees the client's close, then its recheck refuses; the client got nothing.
  const controller = new AbortController();
  let closed = null, wrote = false, passEnded;
  const passDone = new Promise((resolve) => { passEnded = resolve; });
  replay(async ({ recheck, write }) => {
    controller.abort();
    for (let turn = 0; turn < 1000 && closed === null; turn++) {
      try { recheck({ readback: false }); } catch (error) { closed = error; }
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (closed === null) { wrote = true; write(); }
    passEnded();
    throw closed;
  });
  assert.deepEqual(await post(w, commandBody(), { signal: controller.signal }), { withheld: true });
  await passDone;
  assert.deepEqual([closed?.code, wrote], ['response_closed', false]);

  replay(async () => {});
  const silent = await post(w, commandBody());
  assert.deepEqual([silent.status, silent.json.error], [503, 'operation_uncertain']);
  storedBytesAbsent(silent, 'silent pass');

  w.hooks.command = async () => stored;
  replayed(await post(w, commandBody()));
  w.hooks.command = async () => ({ ...stored, answerPass: { send: 'TEST' } });
  assert.deepEqual(await post(w, commandBody()), { withheld: true });
  assert.deepEqual([...w.baseCalls(), w.counts.handlers.length], [0, 0, 0, 0, 0]);
  assert.equal(readFileSync(rowFile, 'utf8'), rowBytes, 'no refusal changed the stored row');
});

test('a dispatched route reads the granted path, not the command route path, and its undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  for (const path of [STATE_PATH, CHALLENGE_PATH]) {
    w.reset();
    const result = {}, before = orderState(w.path, s.jobId);
    w.hooks.command = dispatching(w, s, path, { result });
    const answer = await post(w, commandBody());
    assert.equal(result.dispatched.openedRequest.path, path);
    assert.notEqual(result.dispatched.status, 404, `${path} found its route`);
    await assertAnswered(w, s, { path, result, answer, before });
  }
});

test('each mapped path is dispatched once through a spent grant and the key is asked once for its opened request, and an undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  for (const path of PATHS) {
    w.reset();
    const result = {}, before = orderState(w.path, s.jobId);
    w.hooks.command = dispatching(w, s, path, { result });
    const answer = await post(w, commandBody());
    await assertAnswered(w, s, { path, result, answer, before });
    // The opened request is the one the route's own opening received: the dispatched envelope's payload.
    assert.deepEqual([result.dispatched.openedRequest?.path, result.dispatched.openedRequest?.nonce], [path, result.env.request.payload.nonce], path);
    assert.deepEqual([w.counts.challengeOnWire, w.counts.handleContext, w.counts.handlers.length, w.signatures()],
      [path === CHALLENGE_PATH ? 1 : 0, path === CONTEXT_PATH ? 1 : 0, 1, 1], path);
  }
});

test('a path outside the nine, a mismatched request ID or a mismatched envelope path or job is refused before any Base work', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const legs = (path) => [
    ['the call names another request ID', { call: () => ({ requestId: 'TEST-command-other' }) }],
    ['the body names another request ID', { body: { ...commandBody(), requestId: 'TEST-command-other' }, call: () => ({ requestId: commandBody().requestId }) }],
    ['the envelope names another path', { call: ({ request }) => ({ request: { ...request, payload: { ...request.payload, path: otherPath(path) } } }) }],
    ['the envelope names another job', { call: ({ request }) => ({ request: { ...request, payload: { ...request.payload, jobId: jobOf(9) } } }) }],
  ];
  // A path outside the nine is named in the call; the envelope is a mapped path's, which that call cannot reach either.
  const outside = (path) => [['a path outside the nine', { signedFor: STATE_PATH, call: () => ({ path }) }]];
  for (const path of [...PATHS, '/dacs/v1/commitments/signature', '/.well-known/dacs-seller.json', COMMANDS_PATH]) {
    for (const [leg, { call = () => ({}), body = commandBody(), signedFor = path }] of PATHS.includes(path) ? legs(path) : outside(path)) {
      w.reset();
      let refusal = null;
      const command = dispatching(w, s, signedFor, { call });
      w.hooks.command = async (ctx) => { try { return await command(ctx); } catch (error) { refusal = error; throw error; } };
      refusedIdentity(await post(w, body), `${path}: ${leg}`);
      assert.equal(refusal?.code, IDENTITY_REQUIRED, `${path}: ${leg}`);
      assert.deepEqual([...w.baseCalls(), w.counts.handlers.length], [0, 0, 0, 0, 0], `${path}: ${leg}`);
    }
  }
});

test('an envelope that is over the header limit or not canonical JSON is refused 403 before the grant is spent, with no Base work', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const legs = [
    ['over the header limit', () => ({ padding: 'x'.repeat(DACS_SELLER_HTTP_LIMITS.maxHeaderLength) })],
    ['a member that is not JSON', () => ({ junk: () => 1 })],
  ];
  for (const path of PATHS) {
    for (const [leg, extra] of legs) {
      w.reset();
      let refusal = null;
      const command = dispatching(w, s, path, { call: ({ request }) => ({ request: { ...request, ...extra() } }) });
      w.hooks.command = async (ctx) => { try { return await command(ctx); } catch (error) { refusal = error; throw error; } };
      refusedIdentity(await post(w, commandBody()), `${path}: ${leg}`);
      assert.deepEqual([refusal?.code, refusal?.status], [IDENTITY_REQUIRED, 403], `${path}: ${leg}`);
      assert.deepEqual([...w.baseCalls(), w.counts.handlers.length, w.count('signDelegatedRequest')], [0, 0, 0, 0, 0, 0], `${path}: ${leg}`);
    }
  }
});

test('a request changed after its dispatch starts changes nothing: the route gets the envelope as the dispatch read it, and an undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  for (const path of PATHS) {
    w.reset();
    let seen = null;
    const result = {}, before = orderState(w.path, s.jobId);
    w.hooks.handler[path] = (ctx) => { seen = ctx.header; return ctx.run(); };
    w.hooks.command = async (ctx) => {
      const env = envelope(w, s, path), original = structuredClone(env);
      const pending = ctx.dispatchSellerCommand({ path, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
      Object.assign(env.request.payload, { path: otherPath(path), jobId: jobOf(9), buyer: testWallet(13).claim });
      const dispatched = await pending;
      const answer = commandAnswer(dispatched.status, JSON.parse(dispatched.text), original, 'pending');
      Object.assign(result, { dispatched, answer });
      seen = [seen, headerOf(original.request), dispatched.openedRequest.path, dispatched.openedRequest.jobId];
      answer.peerHeader = await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: dispatched.status, text: answer.text });
      return answer;
    };
    await assertAnswered(w, s, { path, result, answer: await post(w, commandBody()), before });
    assert.deepEqual(seen, [seen[1], seen[1], path, s.jobId], path);
    assert.deepEqual([w.counts.handlers.length, w.signatures()], [1, 1], path);
    delete w.hooks.handler[path];
  }
});

test('a command whose outer request names another buyer in the peer header still acts for the verified delegation\'s buyer, and its undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const result = {}, before = orderState(w.path, s.jobId);
  w.hooks.command = dispatching(w, s, STATE_PATH, { result });
  const own = envelope(w, s, STATE_PATH).request;
  const naming = headerOf({ ...own, payload: { ...own.payload, buyer: testWallet(13).claim } });
  const answer = await post(w, commandBody(), { headers: { [DACS_SELLER_HTTP_HEADER]: naming } });
  await assertAnswered(w, s, { path: STATE_PATH, result, answer, before });
  assert.deepEqual([result.dispatched.openedRequest.buyer, result.dispatched.openedRequest.jobId], [buyer.claim, s.jobId]);
  assert.deepEqual([w.counts.handlers.length, w.signatures()], [1, 1]);
});

test('an ordinary host does not close the connection on a refusal sent before the body is read', async (t) => {
  const w = await commandWorld(t, { withoutCustody: true });
  for (const path of [STATE_PATH, BUYER_COPY_PATH]) {
    const refused = await post(w, { jobId: jobOf(1) }, { path, headers: { 'x-dacs-seller-resume': '!' }, fetchImpl: keptFetch });
    assert.deepEqual([refused.status, refused.json?.error], [401, 'explicit_resume_invalid'], path);
    assert.notEqual(refused.connection, 'close', path);
  }
});

test('the identity route refuses an endpoint or route list from the buyer and stores the verified endpoint and the nine routes', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w, 1, { identity: false });
  const bootstrap = await w.post({ requestId: 'TEST-bootstrap-1', scope: s.begin.scope, claim: s.claim, delegation: s.delegation }, { path: BOOTSTRAP_PATH });
  const { sessionNonce } = bootstrap.json;
  const identity = (change = {}) => ({ requestId: 'TEST-identity-1', scope: s.begin.scope, claim: s.claim, sessionNonce, delegation: s.delegation,
    buyerIdentityBundle: w.bundle({ sessionNonce }), ...change });
  const stored = () => withDatabase(w.path, (db) => db.prepare('SELECT endpoint, scope FROM seller_delegated_capabilities').all());
  const legs = [
    ['a top-level endpoint', identity({ endpoint: 'https://other.example' })],
    ['a top-level route list', identity({ allowedRoutes: [STATE_PATH] })],
    ['an endpoint in the scope', identity({ scope: { ...s.begin.scope, endpoint: 'https://other.example' } })],
    ['a route list in the scope', identity({ scope: { ...s.begin.scope, allowedRoutes: [STATE_PATH] } })],
  ];
  for (const [leg, body] of legs) {
    const before = w.rows();
    const refused = await w.post(body, { path: IDENTITY_PATH });
    assert.ok(refused.status >= 400, `${leg}: ${refused.status}`);
    assert.deepEqual([stored().length, w.rows()], [0, before], `${leg} writes nothing`);
  }
  assert.equal((await w.post(identity(), { path: IDENTITY_PATH })).status, 200);
  const [capability] = stored();
  assert.equal(stored().length, 1);
  assert.deepEqual([capability.endpoint, JSON.parse(capability.scope).allowedRoutes], [PUBLIC_ENDPOINT, [...PATHS]]);
});

test('a second run or a second dispatch in one command is refused with no further Base work, and an undecided answer is not signed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  for (const path of PATHS) {
    w.reset();
    let second = null, firstCalls = null, secondCalls = null;
    const once = {}, before = orderState(w.path, s.jobId);
    w.hooks.command = dispatching(w, s, path, { result: once });
    w.hooks.handler[path] = async (ctx) => {
      const first = await ctx.run();
      firstCalls = w.baseCalls();
      try { await ctx.run(); } catch (error) { second = error; }
      secondCalls = w.baseCalls();
      return first;
    };
    await assertAnswered(w, s, { path, result: once, answer: await post(w, commandBody(), {}), before }, `${path} second run`);
    assert.deepEqual([second?.code, second?.status], [IDENTITY_REQUIRED, 403], `${path} second run`);
    assert.deepEqual(secondCalls, firstCalls, `${path} second run adds no Base call or signature`);
    assert.equal(w.signatures(), 1, `${path} the key is asked once in all`);
    delete w.hooks.handler[path];

    w.reset();
    const result = {};
    let again = null, calls = null, callsAgain = null;
    const command = dispatching(w, s, path, { result });
    w.hooks.command = async (ctx) => {
      let answer = null, unsigned = null;
      try { answer = await command(ctx); } catch (error) { unsigned = error; }
      calls = w.baseCalls();
      const env = envelope(w, s, path);
      try { await ctx.dispatchSellerCommand({ path, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request }); } catch (error) { again = error; }
      callsAgain = w.baseCalls();
      if (unsigned !== null) throw unsigned;
      return answer;
    };
    await assertAnswered(w, s, { path, result, answer: await post(w, commandBody()), before }, `${path} second dispatch`);
    assert.deepEqual([calls?.length, callsAgain], [4, calls], `${path} second dispatch adds no Base call or signature`);
    assert.deepEqual([again?.code, w.counts.handlers.length, w.signatures()], [IDENTITY_REQUIRED, 1, 1], `${path} second dispatch`);
  }
});

test('signCommandAnswer refuses a copied, already signed or other request\'s opened request', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  let kept = null;
  const runs = {
    copy: (dispatched) => ({ ...dispatched.openedRequest }),
    clone: (dispatched) => structuredClone(dispatched.openedRequest),
    'another command': () => kept,
  };
  for (const [leg, pick] of [['already signed', null], ...Object.entries(runs)]) {
    w.reset();
    let refusal = null;
    w.hooks.command = async (ctx) => {
      const env = envelope(w, s, STATE_PATH);
      const dispatched = await ctx.dispatchSellerCommand({ path: STATE_PATH, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
      if (pick === null) { await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: dispatched.status, text: dispatched.text }); kept = dispatched.openedRequest; }
      const signed = w.signatures();
      try { await ctx.signCommandAnswer({ openedRequest: pick === null ? dispatched.openedRequest : pick(dispatched), status: dispatched.status, text: dispatched.text }); } catch (error) { refusal = error; }
      assert.equal(w.signatures(), signed, leg);
      throw refusal;
    };
    refusedIdentity(await post(w, commandBody()), leg);
    assert.equal(refusal?.code, IDENTITY_REQUIRED, leg);
  }
});

test('a context challenge answer is signed as 200 only when its credit check passed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  for (const creditFails of [false, true]) {
    w.reset();
    w.hooks.creditFails = creditFails;
    let refusal = null, dispatched = null;
    w.hooks.command = async (ctx) => {
      const env = envelope(w, s, CHALLENGE_PATH);
      dispatched = await ctx.dispatchSellerCommand({ path: CHALLENGE_PATH, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
      try {
        const answer = commandAnswer(200, JSON.parse(dispatched.text), env, 'pending');
        answer.peerHeader = await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: 200, text: answer.text });
        return answer;
      } catch (error) { refusal = error; throw error; }
    };
    const answer = await post(w, commandBody());
    assert.equal(w.counts.credit, 1, String(creditFails));
    if (creditFails) {
      assert.equal(dispatched.status, 503);
      refusedIdentity(answer, 'credit refused');
      assert.deepEqual([refusal?.code, w.signatures()], [IDENTITY_REQUIRED, 0]);
    } else {
      assert.deepEqual([dispatched.status, answer.status, typeof answer.peer, w.signatures()], [200, 200, 'string', 1]);
    }
  }
});

test('a context step answer is signed as 200 only when its credit check passed', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  // The host's own step answers 409 here, so the 200 is the answer a completed admission gives: the opened request is the signed one's payload.
  w.hooks.contextAnswer = ({ header }) => ({ status: 200, text: canonicalize({ ok: true }), request: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).payload });
  for (const creditFails of [false, true]) {
    w.reset();
    w.hooks.creditFails = creditFails;
    let refusal = null, dispatched = null;
    w.hooks.command = async (ctx) => {
      const env = envelope(w, s, CONTEXT_PATH);
      dispatched = await ctx.dispatchSellerCommand({ path: CONTEXT_PATH, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
      try {
        const answer = commandAnswer(200, JSON.parse(dispatched.text), env, 'pending');
        answer.peerHeader = await ctx.signCommandAnswer({ openedRequest: dispatched.openedRequest, status: 200, text: answer.text });
        return answer;
      } catch (error) { refusal = error; throw error; }
    };
    const answer = await post(w, commandBody());
    assert.deepEqual([w.counts.handleContext, w.counts.credit], [1, 1], String(creditFails));
    if (creditFails) {
      assert.equal(dispatched.status, 503);
      refusedIdentity(answer, 'credit refused');
      assert.deepEqual([refusal?.code, w.signatures()], [IDENTITY_REQUIRED, 0]);
    } else {
      assert.deepEqual([dispatched.status, answer.status, typeof answer.peer, w.signatures()], [200, 200, 'string', 1]);
    }
  }
});

test('signCommandAnswer refuses another command\'s unsigned opened request, also when a handler returns it or the command dispatched another path', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const dispatchOn = (ctx, path) => {
    const env = envelope(w, s, path);
    return ctx.dispatchSellerCommand({ path, jobId: s.jobId, requestId: ctx.body.requestId, body: env.body, wire: ctx.wire, agent: ctx.agent, request: env.request });
  };
  // The first command dispatches, leaves its opened request unsigned and ends.
  let kept = null;
  w.hooks.command = async (ctx) => { kept = (await dispatchOn(ctx, STATE_PATH)).openedRequest; throw new Error('TEST the command ends without signing'); };
  await post(w, commandBody(1));
  assert.ok(kept, 'the first command opened a request');

  const legs = [['own handler', STATE_PATH, false], ['handler returns it', STATE_PATH, true], ['issued for another path', otherPath(STATE_PATH), false]];
  for (const [n, [leg, path, returned]] of legs.entries()) {
    w.reset();
    if (returned) w.hooks.handler[path] = async (ctx) => ({ ...(await ctx.run()), openedRequest: kept });
    let refusal = null, dispatched = null;
    w.hooks.command = async (ctx) => {
      dispatched = await dispatchOn(ctx, path);
      try { await ctx.signCommandAnswer({ openedRequest: kept, status: dispatched.status, text: dispatched.text }); } catch (error) { refusal = error; }
      assert.equal(w.signatures(), 0, leg);
      throw refusal;
    };
    refusedIdentity(await post(w, commandBody(n + 2)), leg);
    assert.equal(refusal?.code, IDENTITY_REQUIRED, leg);
    assert.notEqual(dispatched.openedRequest, kept, `the request this command opened is its own, whatever its handler returns (${leg})`);
    delete w.hooks.handler[path];
  }
});

test('an ordinary host answers a validly signed state read from its Base route', async (t) => {
  const w = await commandWorld(t, { withoutCustody: true });
  const sign = (signer) => ({ claim: signer.claim, sign: signer.sign ?? signer.signBytes });
  const wire = await wireBuyer({ buyer: sign(buyer), seller: sign(w.options.signer), listingPin: listingPin(w.listing), clock: () => w.clock.time });
  const body = { jobId: jobOf(1) };
  const signed = await wire.signRequest(STATE_PATH, body, { jobId: jobOf(1), agreementHash: sha256Hex('TEST agreement') });
  const answer = await post(w, body, { path: STATE_PATH, text: signed.text, headers: { [DACS_SELLER_HTTP_HEADER]: signed.header } });
  // The wire accepted the buyer's signature and the Base route answered: an unknown job, signed.
  assert.deepEqual([answer.status, answer.json?.error, typeof answer.peer, w.counts.enter], [404, 'peer_unknown_job', 'string', 1]);
});

test('eight concurrent granted context challenges each run inside their own bootstrap scope and leave none live', async (t) => {
  const w = await commandWorld(t);
  const s = await session(w);
  const parked = [];
  let release;
  const allIn = new Promise((resolve) => { release = resolve; });
  w.reset();
  w.hooks.challenge = async () => {
    parked.push(w.scopes.at(-1).current(s.jobId));
    if (parked.length === 8) release();
    await allIn;
  };
  w.hooks.command = (ctx) => dispatching(w, s, CHALLENGE_PATH)(ctx);
  const answers = await Promise.all(Array.from({ length: 8 }, (unused, n) => post(w, commandBody(n + 1))));
  assert.equal(parked.length, 8);
  assert.ok(parked.every((scope) => scope?.jobId === s.jobId), 'each challenge saw its scope');
  assert.deepEqual(answers.map((answer) => [answer.status, typeof answer.peer]), Array(8).fill([200, 'string']));
  w.hooks.challenge = null;
  const after = await post(w, commandBody(9));
  assert.deepEqual([after.status, typeof after.peer], [200, 'string']);
});

test('a fresh dispatched co-signature write goes out inside the pass and a refusing pass writes no bytes', async (t) => {
  const w = await purchaseWorld(t);
  const pass = { refuse: false, writes: 0 };
  // The co-signature pass a fresh proposal answer carries, recorded around the agent's own; with `refuse` it refuses before writing.
  w.base.settle = (outcome) => {
    const own = outcome.value?.[COSIGNATURE_ANSWER];
    if (own === undefined) return outcome;
    const recorded = Object.freeze({ ...own, send: async ({ recheck, write }) => {
      if (pass.refuse) throw new SellerTransportError('cosignature_answer_unavailable', 409);
      return own.send({ recheck, write: () => { pass.writes++; write(); } });
    } });
    return { ...outcome, value: Object.defineProperty({ ...outcome.value }, COSIGNATURE_ANSWER, { value: recorded }) };
  };
  for (const [n, refuse] of [[1, false], [2, true]]) {
    const s = await mint(w, n);
    await openContext(w, s);
    const request = await proposalOf(w, s);
    Object.assign(pass, { refuse, writes: 0 });
    const answer = await send(w, effectCommand(s, PROPOSALS_PATH, `TEST-proposal-${n}`, request));
    const row = commandRows(w).find((stored) => stored.requestId === `TEST-proposal-${n}`);
    assert.equal(typeof JSON.parse(row.text).result.answer.contribution.signature.value, 'string', 'the stored answer carries the co-signature');
    if (refuse) {
      refused(answer, 409, 'cosignature_answer_unavailable', 'a refusing pass');
      assert.ok(!answer.text.includes(JSON.parse(row.text).result.answer.contribution.signature.value), 'no byte of the stored answer is written');
      assert.equal(pass.writes, 0);
    } else {
      assert.deepEqual([answer.status, answer.text, answer.peer, answer.derived, pass.writes], [200, row.text, row.peerHeader, row.derivedHeader, 1], 'written once, inside the pass');
    }
  }
});
