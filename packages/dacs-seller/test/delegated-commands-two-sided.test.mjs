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
import { commandOf, commandRows, effectCommand, mint, openContext, proposalOf, purchaseWorld, refused, send } from './helpers/delegated-command-world.mjs';
import { BOOTSTRAP_PATH, IDENTITY_PATH, beginWorld, buyer, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { assertClientAsksAgain, assertUnsigned, orderState } from './helpers/undecided-answer.mjs';
import { wireBuyer } from './helpers/wire-buyer.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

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
    nonce: randomBytes(16).toString('base64url'), expiresAt: w.clock.time + REQUEST_LIFETIME_MS, profile: { ...FIXTURE_PROFILE } };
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

test('held commands stay unsigned and resume with the same request ID', async (t) => {
  const w = await purchaseWorld(t), s = await mint(w);
  await openContext(w, s);
  const request = await proposalOf(w, s);
  const proposal = effectCommand(s, PROPOSALS_PATH, 'TEST-proposal-held', request);
  const state = commandOf(s, { requestId: 'TEST-state-held', payload: { transportIdentity: request.transportIdentity },
    scope: { agreementHash: request.proposal.plan.agreementHash } });
  for (const [command, route] of [[proposal, 'proposal'], [state, 'state']]) {
    const calls = () => w.base.calls.filter(call => call === route).length;
    const before = calls(), signed = w.spy.answerSigns;
    w.base.agent.refuseHeldJob = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
    refused(await send(w, command), 503, 'PROFILE-JOB-HELD', route);
    assert.deepEqual([calls(), w.spy.answerSigns], [before, signed]);
    delete w.base.agent.refuseHeldJob;
    const answer = await send(w, command);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(typeof answer.peer, 'string');
    assert.equal(typeof answer.derived, 'string');
    assert.equal(calls(), before + 1);
  }
});
