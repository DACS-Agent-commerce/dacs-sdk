// Test world for the delegated command path: a real delegated host (beginWorld) whose command factory, custody handle, capability
// gate and agent are seen through spies, with the buyer's steps to mint a capability, build a command, send it through the installed
// `POST /dacs/v1/sessions/commands` route, open the context and propose through it, and hold a job through an ordinary host on the
// same directory.
import assert from 'node:assert/strict';
import { canonicalize, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, verifyWireResponse } from '@kynesyslabs/dacs/wire';
import { agreementInput, contributionVerifier, listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { SELLER_REQUIREMENT } from '../../src/devnet-demo/agreement-context.mjs';
import { withDatabase } from './delegated-custody-fixture.mjs';
import { BOOTSTRAP_PATH, IDENTITY_PATH, LIFETIME_MS, beginWorld, buyer, jobOf } from './delegated-session-routes-world.mjs';
import { fetchAsHost } from './listener-host.mjs';
import { proposalForInput } from './proposal-admission-fixture.mjs';
import { signedBuyerClient } from './signed-buyer-driver.mjs';
import { fixtureRecord, seller as sellerKey } from './protocol-fixture.mjs';
import { askedToSign, orderState } from './undecided-answer.mjs';
import { TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';
import { wireAuthentication } from './wire-buyer.mjs';

const COMMANDS_PATH = '/dacs/v1/sessions/commands';
const DERIVED_HEADER = 'x-dacs-derived-request';
const fetch = fetchAsHost();

/**
 * A delegated host whose command path is seen through spies: `spy.gate` (each `requireDelegatedCapability` lease), `spy.store`
 * (command transactions), `spy.signer` (each `signDelegatedRequest` lease the endpoint proof's signer passes), `spy.reads` (the
 * endpoint proof's discovery reads), `spy.proofCalls` (each argument the command path passes the endpoint proof's `current`),
 * `spy.dispatches`, `spy.answerSigns` (each `signCommandAnswer` call), `spy.sources` (the agent's
 * Agreement reads), and `seen` the factory's options and return, the endpoint proof's options and the proof maker it made, the handler's
 * `delegatedCommands` option and `answer`, what `command` last resolved with. `faults.sign` makes the next signature throw,
 * `faults.dispatch` the next dispatch throw before it reaches the Base route, `faults.reader(read)`, while
 * set, answers each discovery read in place of the host's own `read()`, `faults.answer(input)`, while set, returns what the mount's
 * `signCommandAnswer` gets in place of the command's own `input`, and `faults.transaction(n)` runs before the nth command
 * transaction since the last reset and may throw; `storeFaults` are the session world's faults around the recorded session and
 * capability store members (beginWorld's `faults`). With `barrier`, every command
 * waits at `globalThis[Symbol.for('TEST-command-barrier')]` right after its read-only row lookup. `onAgent(agent)`, when given, sees
 * each started host's agent before its HTTP handler is built, and `onContext(context)` may return the context route its HTTP handler
 * runs in place of the host's own. The host's files are in `dataDirectory` when given, else in a new private directory.
 * `asked` lists what the command path asked the key to sign, signed or not, since the last reset (askedToSign), and `order(jobId)` is
 * the state of a job's order at the seller (orderState).
 */
export async function commandWorld(t, { barrier = false, onAgent, onContext, dataDirectory } = {}) {
  const asked = [];
  const spy = { gate: [], store: 0, signer: [], reads: 0, proofCalls: [], dispatches: 0, answerSigns: 0, sources: 0 }, seen = {};
  const faults = { sign: null, dispatch: null, reader: null, answer: null, transaction: null };
  const commandSource = barrier ? (source) => {
    const lookup = 'const stored = inStore((tx) => readCommand(tx, key));';
    if (!source.includes(lookup)) throw new Error('TEST the command module no longer has its row lookup');
    return source.replace(lookup, `${lookup}\n    await globalThis[Symbol.for('TEST-command-barrier')]?.();`);
  } : undefined;
  let at = 0;
  const w = await beginWorld(t, {
    ...(dataDirectory === undefined ? {} : { dataDirectory }),
    commandSource,
    endpointProof: (create, options) => {
      const { handle, readDiscovery } = options;
      seen.proofOptions = options;
      const proof = seen.proof = create({ ...options, readDiscovery: () => { spy.reads++; return faults.reader === null ? readDiscovery() : faults.reader(readDiscovery); },
        handle: { ...handle, signDelegatedRequest: (input) => { spy.signer.push(input.lease); const fault = faults.sign; faults.sign = null; fault?.(); return handle.signDelegatedRequest(input); } } });
      return Object.freeze({ ...proof, current: (...args) => { spy.proofCalls.push(args); return proof.current(...args); } });
    },
    delegatedCommand: (create, options) => {
      const { handle, capabilities } = options;
      seen.options = options;
      const spied = { ...options, capabilities: { requireDelegatedCapability: (input) => { spy.gate.push(input.lease); return capabilities.requireDelegatedCapability(input); } },
        handle: { ...handle, transaction: (fn) => { spy.store++; faults.transaction?.(spy.store); return handle.transaction(fn); } } };
      const made = create(spied);
      const command = async (ctx) => {
        seen.answer = await made.command({ ...ctx, dispatchSellerCommand: (input) => {
          const fault = faults.dispatch;
          faults.dispatch = null;
          fault?.();
          spy.dispatches++;
          return ctx.dispatchSellerCommand(input);
        },
          signCommandAnswer: (input) => { spy.answerSigns++; asked.push(askedToSign(input)); return ctx.signCommandAnswer(faults.answer === null ? input : faults.answer(input)); } });
        return seen.answer;
      };
      seen.made = made;
      seen.returned = { command, handlers: made.handlers };
      return seen.returned;
    },
    handlerOptions: (agent, options) => {
      const read = agent.transportAgreementOf;
      agent.transportAgreementOf = (jobId) => { spy.sources++; return read(jobId); };
      onAgent?.(agent);
      seen.option = options.delegatedCommands;
      return { ...options, now: () => (at += 6_000), context: onContext === undefined ? options.context : onContext(options.context) };
    },
  });
  await w.start();
  // The session world's faults around the recorded store members, which `faults` below replaces on the returned world.
  const storeFaults = w.faults;
  const reset = () => {
    w.clear();
    Object.assign(spy, { gate: [], store: 0, signer: [], reads: 0, proofCalls: [], dispatches: 0, answerSigns: 0, sources: 0 });
    seen.answer = undefined;
    asked.length = 0;
  };
  return Object.assign(w, { spy, seen, faults, storeFaults, reset, asked, order: (jobId) => orderState(w.path, jobId) });
}

/**
 * A command world whose HTTP handler's context routes are recorded: `base.challenges` and `base.contexts` hold, for each Base
 * context challenge and context step call, the internal request its envelope carries and its exact body text. `base.challenge(result)`,
 * while set, answers in place of the challenge's own result, and `base.clear()` empties both lists.
 */
export async function contextWorld(t) {
  const base = { challenges: [], contexts: [], challenge: null };
  const callOf = (input) => ({ request: JSON.parse(Buffer.from(input.header, 'base64url').toString('utf8')).payload, body: Buffer.from(input.rawBody).toString('utf8') });
  const onContext = (context) => ({ ...context,
    challengeOnWire: async (wire, input) => {
      base.challenges.push(callOf(input));
      const result = await context.challengeOnWire(wire, input);
      return base.challenge === null ? result : base.challenge(result);
    },
    handleContext: async (input) => { base.contexts.push(callOf(input)); return context.handleContext(input); } });
  const w = await commandWorld(t, { onContext });
  base.clear = () => { base.challenges.length = 0; base.contexts.length = 0; };
  return Object.assign(w, { base });
}
/** The context command of session `s` for `route` (the challenge or the context step) under `requestId`, with `payload`, `{}` by default. */
export const contextCommand = (s, route, requestId, payload = {}) => commandOf(s, { requestId, route, payload });

/** POSTs `text` (the canonical command by default) to the command route; `{ status, text, json, peer, derived }`. */
export async function send(w, body, { text = canonicalize(body) } = {}) {
  const response = await fetch(`${w.running().url}${COMMANDS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
  const bytes = Buffer.from(await response.arrayBuffer()).toString('utf8');
  let json = null;
  try { json = JSON.parse(bytes); } catch { /* not JSON */ }
  return { status: response.status, text: bytes, json, peer: response.headers.get(DACS_SELLER_HTTP_HEADER), derived: response.headers.get(DERIVED_HEADER) };
}
/** Asserts that `answer` is the unsigned refusal `code` with `status`, with neither command header. */
export const refused = (answer, status, code, leg) => assert.deepEqual([answer.status, answer.json?.error, answer.peer, answer.derived], [status, code, null, null], leg);
/** The decoded `{ envelope, request }` of an answer's derived header. */
export const derivedOf = (answer) => JSON.parse(Buffer.from(answer.derived, 'base64url').toString('utf8'));
/** The four values a command answer is sent with. */
export const sentAnswer = (answer) => [answer.status, answer.text, answer.derived, answer.peer];
/**
 * Resolves once `answer`'s peer header verifies under a buyer's own binding, as a buyer verifies a Base answer, for the signed
 * request its derived header carries and its exact status and text; rejects otherwise.
 */
export async function peerVerifies(w, answer) {
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  return verifyWireResponse(derivedOf(answer).envelope.payload, { header: answer.peer, status: answer.status, body: Buffer.from(answer.text, 'utf8'), now: w.clock.time,
    binding, local: TEST_CONNECTION });
}

/** Every command row, read through a separate connection; none before the host has made the table. */
export const commandRows = (w) => withDatabase(w.path, (db) => (db.prepare('SELECT 1 FROM sqlite_master WHERE name = \'delegated_command_requests\'').get() === undefined
  ? [] : db.prepare('SELECT * FROM delegated_command_requests ORDER BY requestId').all()));

/**
 * Mints the capability of job `n` through begin, bootstrap and identity, with the session lasting `sessionMs` and the delegation
 * `delegationMs`. Returns `{ jobId, capability, delegation, scope, minted, begin, claim, sessionNonce, bundle }`: `scope` is the
 * supplied scope for the state route, its expiry the earlier of the session's and the delegation's, `minted` the identity answer,
 * `begin` the begin body, `claim` the session claim, `sessionNonce` the bootstrap's nonce and `bundle` the identity bundle presented.
 */
export async function mint(w, n = 1, { sessionMs = LIFETIME_MS, delegationMs = LIFETIME_MS } = {}) {
  if (n > 3) w.clock.time += 450_000;
  const jobId = jobOf(n), begin = w.body({ requestId: `TEST-begin-${n}`, jobId, scope: { expiresAt: w.clock.time + sessionMs } });
  const { json: { claim } } = await w.post(begin);
  const delegation = w.delegation({ claim, jobId, lifetimeMs: delegationMs });
  const { json: { sessionNonce } } = await w.post({ requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation }, { path: BOOTSTRAP_PATH });
  const bundle = w.bundle({ sessionNonce });
  const presented = await w.post({ requestId: `TEST-identity-${n}`, scope: begin.scope, claim, sessionNonce, delegation, buyerIdentityBundle: bundle }, { path: IDENTITY_PATH });
  assert.equal(presented.status, 200, presented.bytes.toString('utf8'));
  const scope = { buyer: buyer.claim, seller: w.seller, jobId, listingPin: listingPin(w.listing), contextScopeHash: begin.scope.contextScopeHash, agreementHash: null,
    route: DACS_SELLER_HTTP_PATHS.state, expiresAt: Math.min(begin.scope.expiresAt, delegation.payload.expiresAt) };
  return { jobId, capability: presented.json.capability, delegation, scope, minted: presented.json, begin, claim, sessionNonce, bundle };
}

/** A command of session `s` with its `bodyHash` computed over what is sent; `scope` and `body` replace the members they name. */
export function commandOf(s, { requestId = 'TEST-command-1', route = DACS_SELLER_HTTP_PATHS.state, payload = { transportIdentity: { jobId: s.jobId } }, scope = {}, body = {} } = {}) {
  const unhashed = { capability: s.capability, requestId, scope: { ...s.scope, route, ...scope }, delegation: s.delegation, body: { route, jobId: s.jobId, payload, ...body } };
  return { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
}

/** A signed buyer client of `host` (a started ordinary host) at the world's clock, for the Agreement of `request`'s plan. */
export const ordinaryClient = (w, host, request) => signedBuyerClient({ url: host.url, timeoutMs: 60000, fetchImpl: fetch,
  authentication: wireAuthentication({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: sellerKey.claim, sign: sellerKey.signBytes },
    listingPin: host.listingPin, clock: () => w.clock.time }, () => request.proposal.plan.agreementHash) });

/**
 * Holds job `s.jobId` through an ordinary host on the same directory: the delegated host stops, an ordinary host accepts the job's
 * context and proposal, runs `more(client, request, answer)` when given, stops, and the delegated host starts again. Returns
 * `{ request, answer }`: the proposal request, whose transport identity a state read names, and the proposal answer.
 */
export async function holdThroughOrdinaryHost(w, s, more) {
  await w.running().close();
  const ordinary = await w.start({ withoutCustody: true });
  const request = await w.fixture.proposal(ordinary, s.jobId);
  const client = ordinaryClient(w, ordinary, request);
  const answer = await client.propose(request);
  assert.equal(answer.disposition, 'complete', JSON.stringify(answer));
  await more?.(client, request, answer);
  await ordinary.close();
  await w.start();
  return { request, answer };
}
/** Stops the running host cleanly and starts it again over the same directory, with `options` (delegatedHostWorld's start options). */
export const restart = async (w, options) => { await w.running().close(); await w.start(options); };

/**
 * A command world whose agent's Base calls are recorded at every start, in order, in `base.calls`: 'proposal', 'commit', 'payment',
 * 'state' and 'evidence' (a read of the job's retained commitment evidence); `base.commits` keeps each commit answer and `base.agent`
 * the last started agent. While set, `base.settle(outcome)` maps the outcome a proposal settles its route with (the answer is
 * `outcome.value`); `base.credit(run)` answers a credit check in place of `run()`, the agent's own; and `base.retained(run)` answers
 * a read of the retained Agreement. `reset()` also empties `base.calls`. `options` are commandWorld's.
 */
export async function purchaseWorld(t, options = {}) {
  const base = { calls: [], commits: [], agent: null, settle: null, credit: null, retained: null };
  const recorded = (name, run) => { base.calls.push(name); return run(); };
  // The proposal route's transport, whose settled outcome `base.settle` maps while set.
  const settling = (transport) => (base.settle === null || transport === undefined ? transport
    : Object.freeze({ ...transport, settle: (outcome) => transport.settle(base.settle(outcome)) }));
  const onAgent = (agent) => {
    const { receiveProposal, commit, submitPayment, submitDelegatedPayment, agreementState, assertSettlementCredit, transportAgreementOf, continuationEvidenceOf } = agent;
    base.agent = agent;
    agent.receiveProposal = (body, options) => recorded('proposal', () => receiveProposal.call(agent, body, { ...options, transport: settling(options?.transport) }));
    agent.commit = async (...args) => { base.calls.push('commit'); const answer = await commit.apply(agent, args); base.commits.push(answer); return answer; };
    agent.submitPayment = (...args) => recorded('payment', () => submitPayment.apply(agent, args));
    agent.submitDelegatedPayment = (...args) => recorded('payment', () => submitDelegatedPayment.apply(agent, args));
    agent.agreementState = (...args) => recorded('state', () => agreementState.apply(agent, args));
    agent.continuationEvidenceOf = (jobId) => recorded('evidence', () => continuationEvidenceOf.call(agent, jobId));
    agent.assertSettlementCredit = (jobId) => (base.credit === null ? assertSettlementCredit.call(agent, jobId) : base.credit(() => assertSettlementCredit.call(agent, jobId)));
    agent.transportAgreementOf = (jobId) => (base.retained === null ? transportAgreementOf.call(agent, jobId) : base.retained(() => transportAgreementOf.call(agent, jobId)));
  };
  const w = await commandWorld(t, { ...options, onAgent });
  const reset = w.reset;
  return Object.assign(w, { base, reset: () => { reset(); base.calls.length = 0; } });
}

/** Opens the Agreement context of session `s` through its two context commands, each answered 200. */
export async function openContext(w, s) {
  for (const route of [DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context]) {
    const answer = await send(w, contextCommand(s, route, `TEST-${route.split('/').pop()}-${s.jobId}`));
    assert.equal(answer.status, 200, answer.text);
  }
}

/**
 * The proposal request of session `s`'s job as the buyer's client builds it, for the identity bundle the session presented, with
 * the buyer's and the seller's Vet records the seller's context provider names for the job.
 */
export async function proposalOf(w, s) {
  const { listing, admission, contexts } = w.fixture, sellerParty = { claim: sellerKey.claim, sign: sellerKey.signBytes };
  const base = agreementInput({ jobId: s.jobId, listing, buyerBundle: s.bundle, generatedAt: w.clock.time });
  const buyerRef = await admission.vetRecord(s.jobId, buyer.claim, s.bundle, { requirement: listing.buyerRequirement });
  const sellerRef = await admission.vetRecord(s.jobId, sellerKey.claim, listing.seller.identity, { requirement: SELLER_REQUIREMENT, verifier: sellerParty });
  const input = { ...base, buyer: { ...base.buyer, vetRecordRef: buyerRef }, seller: { ...base.seller, identityBundle: listing.seller.identity, vetRecordRef: sellerRef } };
  const vetRequirements = [['buyer', buyer.claim, listing.buyerRequirement], ['seller', sellerKey.claim, SELLER_REQUIREMENT]].map(([role, evaluatedParty, requirement]) => (
    { vetRecordRef: input[role].vetRecordRef, evaluatedParty, verifier: sellerKey.claim, requirement, freshness: [], dealSpecific: [] }));
  contexts.set(s.jobId, structuredClone({ input, vetRequirements }));
  return proposalForInput(input);
}

/**
 * Anchors the Agreement of `request` that the seller's proposal `answer` co-signed, as the buyer anchors it before it commits. The
 * fixture's Agreement anchor then answers each read with the Agreement anchored at the address read, through its own read.
 */
export async function anchorAgreement(w, request, answer) {
  const agreement = await finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, answer.contribution], contributionVerifier);
  const { controls, config: { agreementAnchor } } = w.fixture, address = fixedPriceAgreementLogicalAddress(agreement.jobId);
  controls.anchored ??= new Map();
  controls.anchored.set(address, fixtureRecord(address, agreement, buyer));
  controls.read ??= (query) => {
    const read = controls.read;
    Object.assign(controls, { agreement: controls.anchored.get(query.logicalAddress) ?? null, read: null });
    try { return agreementAnchor.readAgreement(query); } finally { controls.read = read; }
  };
}

/** The command of session `s` for the effect `route` under `requestId`, with `payload` and the bound `agreementHash` in its scope. */
export const effectCommand = (s, route, requestId, payload, agreementHash = null) => commandOf(s, { requestId, route, payload, scope: { agreementHash } });

/**
 * Opens session `s`'s context, proposes its job under `requestId` and anchors the Agreement the seller co-signed. Returns
 * `{ request, h, answer }`: the proposal request, its Agreement hash and the command answer.
 */
export async function proposeAndAnchor(w, s, requestId = `TEST-proposal-${s.jobId}`) {
  await openContext(w, s);
  const request = await proposalOf(w, s);
  const answer = await send(w, effectCommand(s, DACS_SELLER_HTTP_PATHS.proposals, requestId, request));
  assert.equal(answer.status, 200, answer.text);
  await anchorAgreement(w, request, JSON.parse(answer.text).result.answer);
  return { request, h: request.transportIdentity.agreementHash, answer };
}
