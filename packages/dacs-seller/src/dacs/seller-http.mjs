import { admitRawJson } from '@kynesyslabs/dacs';
// Narrow HTTP transport for the seller agent (seller-agent.mjs) and the
// buyer-side client the plugin uses to reach it.
//
// The server runs behind the host's listener policy (`listener`, see host.mjs): the right `Host`, and in proxy mode a loopback socket. Without
// a policy it answers loopback sockets only and checks no `Host`. The client stays loopback-only. The server's only authenticator is the wire context (`wire`, made by
// createWireContext in seller-wire-requests.mjs): it opens each request and signs each answer through `./wire`.
// The delegated session routes (`sessionRoutes`) are the exception: their buyer proves its wallet inside the body, and their answers
// carry the session answer proof.
// The wire journal owns the effects of the routes, the reservation coordinator accounts for them, the completion port ends each
// attempt (by the rule of the route's row in seller-effect-routes.mjs, where it has one), and read routes reserve nowhere.
// With `context`, the challenge (`context.challengeOnWire`) is on the wire too, before any Agreement and with no journal; so is the
// context step when `context.handleContext` (from `createWireSellerContextRoute`) is given, and without it that path is not found.
// The client never signs: it refuses an `authentication` adapter, and a buyer that signs its requests uses the client package.
import { checkRequestText } from './request-text.mjs';
import { assertKitAnswerText, isPaymentOrLaterRoute } from './kit-answer-text.mjs';
import { completeWireEffect, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, inspectWireOperation, isReadRoute, WireError } from '@kynesyslabs/dacs/wire';
import { transportOutcome, UNCERTAIN } from './seller-agent.mjs';
import { createRefusalDiagnostics, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { boundedCall } from './bounded-call.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { OperationError } from '../operations.mjs';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { twoSidedProfile } from './session-admission.mjs';
import { capture, peerCode, peerRefusalText } from '@kynesyslabs/dacs/ingress/v1';
import { SellerTransportError, sellerStoreInternals } from './seller-transport-auth.mjs';
import { heldJobRefusal } from './seller-saved-request.mjs';
import { wireAuthenticator } from './seller-wire-requests.mjs';
import { createCompletionRecords } from './seller-completion-records.mjs';
import { ownsPurchaseCapacity } from './seller-purchase-capacity.mjs';
import { createSellerEffectRoutes } from './seller-effect-routes.mjs';
import { COSIGNATURE_ANSWER } from './cosignature-answer.mjs';
import { carryResumeHeader, carryResumeScope, EXPLICIT_RESUME_SCOPE_HEADER, resumeRequired, resumeRouteKinds } from './explicit-resume.mjs';
import { asOneRequest } from './request-chain-check.mjs';
import { carryReplayOnly, createDelegatedCommands, DELEGATED_COMMANDS_PATH, REPLAY_ONLY_HEADER } from './seller-delegated-commands.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from './seller-capacity-defaults.mjs';
import { createRequestPlaces } from './seller-request-places.mjs';
import { delegatedCommandRoutes } from './seller-delegated-capabilities.mjs';
import { createPaymentDispatch, DispatchedAnswer, SELLER_BACKGROUND_PAYMENTS_MAX } from './seller-payment-dispatch.mjs';
import { commitmentBody } from './commit-on-signature.mjs';
import { ASK_LEASE_MARGIN_MS, createPaymentAskTurns } from './payment-ask-turns.mjs';
import { failureCause, SellerRefusedError, SellerUnavailableError } from './seller-client-failures.mjs';
export { SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from './seller-delegated-commands.mjs';
export { sellerFailureAttempt, sellerFailureCause, SellerRefusedError, SellerTlsUnusableError, SellerUnavailableError } from './seller-client-failures.mjs';

const MAX_BODY = 64 * 1024;
/** How many general requests one handler serves at once unless its `maxConcurrent` says otherwise. */
export const SELLER_HTTP_MAX_CONCURRENT = 8;
// General, start and unsigned requests, plus the active and late requests that can
// overlap at expiry for each order. A detached payment keeps its own scope.
const OPEN_REQUESTS = 2 * SELLER_HTTP_MAX_CONCURRENT - Math.floor(SELLER_HTTP_MAX_CONCURRENT / 4);
export const SELLER_HTTP_MAX_SCOPES = 2 * SELLER_HTTP_MAX_CONCURRENT + OPEN_REQUESTS
  + (3 + 2) * DEFAULT_SELLER_MAX_JOBS + SELLER_BACKGROUND_PAYMENTS_MAX;
const MAX_RESPONSE_LIST = 256;
// A refusal whose string `cause` names what the buyer can act on carries it in its answer's message.
const CAUSE_ANSWERED_REFUSALS = new Set(['context_challenge_failed', 'seller_stopped', 'seller_source_unavailable']);
/** A refusal answer's `message`: `message`, then ` (cause: <cause>)` when there is a cause. A direct refusal carries `{ error, message }`. */
export const refusalMessage = (message, cause) => (cause === undefined ? message : `${message} (cause: ${cause})`);
// The longest client deadline a Node timer holds (2^31 - 1 ms).
const MAX_CLIENT_TIMEOUT_MS = 2 ** 31 - 1;
// How long a wire route waits for the agent's settlement-credit check before it withholds a signed 200.
const SETTLEMENT_CREDIT_TIMEOUT_MS = 10000;
// How long an order keeps its place in the ask queue between two claims: the length of an attempt's lease.
const ASK_PLACE_KEPT_MS = 300_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// A request that repeats one of these is refused before its body is read: Node joins or drops the later copies in `req.headers`.
const SINGLE_VALUE_HEADERS = Object.freeze(['content-type', 'content-encoding', DACS_SELLER_HTTP_HEADER, EXPLICIT_RESUME_SCOPE_HEADER, REPLAY_ONLY_HEADER]);
const DEFAULT_HTTPS_PORT = 443;
// The header that carries a session route answer's seller-signed proof (seller-session-answer.mjs).
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
export const loopbackSocket = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
export { SELLER_PRE_EFFECT_REFUSALS } from './seller-agent.mjs';
// Unfinished proposals (`waiting` or `indeterminate`) retain their retry
// slot and resume through the durable responder on a fresh request nonce.
// Payment answers that are not final are never cached as final. Before the
// evidence checkpoint the agent keeps nothing and answers `indeterminate`
// (for example a transfer not yet included): a no-effect answer, so the same
// claim reaches intake again. After it, the agent retains its work and its
// next call reads back first, so a `held` evidence answer or a delivery that
// is not done yet runs the route again (journal retry). The agent sends its
// evidence anchor again only when that readback proves it absent. A claim
// whose effect a thrown error or a crash left uncertain runs again through
// reconciliation, from that retained work or, when the claim ended before the
// checkpoint (nothing sent), from its start, and goes back to the retry (or,
// when that run kept nothing and answered `rejected` or `indeterminate`, is
// released as a no-effect answer). Whether a claim's effect may be released
// is the agent's retained payment work for the job (retainsPaymentWork),
// never its answer alone: once work is retained, no answer or refusal of any
// claim for the job ends its attempt with no outcome, so another claim cannot
// take it. A final answer is stored only after its sources are read again.
const PROPOSAL_PATH = '/dacs/v1/agreements/proposals';
const PAYMENT_PATH = '/dacs/v1/payments';
const COMMITMENT_PATH = '/dacs/v1/commitments';
const COMMITMENT_SIGNATURE_PATH = '/dacs/v1/commitments/signature';
// The refusal of an answer whose signed CREATE pointer cannot be looked up because the seller's store cannot be read.
const SIGNED_CREATE_UNAVAILABLE = 'signed_create_unavailable';
// What a concluded attempt whose answer was not written sends.
const unsentAnswer = (error) => (error instanceof SellerTransportError && error.code === SIGNED_CREATE_UNAVAILABLE
  ? { status: 503, value: { error: error.code, message: error.message } } : { status: 503, value: UNCERTAIN });
const retainsPayment = (agent, jobId) => { try { return agent.retainsPaymentWork?.(jobId) !== false; } catch { return true; } };
// A proposal effect is released only on the agent's proof that it signed and kept nothing.
const retainsProposal = (agent, jobId) => { try { return agent.retainsProposalWork?.(jobId) !== false; } catch { return true; } };
const retainedBy = (agent, path, jobId) => path === PAYMENT_PATH ? retainsPayment(agent, jobId) : path === PROPOSAL_PATH && retainsProposal(agent, jobId);
// The answer pass of a completed proposal answer served from the cache, when that answer carries the Agreement
// co-signature: the one the agent names for the same proposal. A co-signature the agent no longer names is refused.
function cachedCosignature(agent, path, { status, text }, body) {
  if (path !== PROPOSAL_PATH || status !== 200 || typeof JSON.parse(text)?.contribution?.signature?.value !== 'string') return undefined;
  const cosignature = agent.agreementState(body.transportIdentity)?.[COSIGNATURE_ANSWER];
  if (cosignature === undefined) throw new SellerTransportError('cosignature_answer_unavailable', 409);
  return cosignature;
}

// What the agent holds for a table route's job, for the row's end rule. The agent settles inside its job lock, so a route
// that retains nothing has no worker either. A route the agent cannot answer for is `unknown`, never `none`.
function routeEvidence(agent, path, jobId, outcome) {
  const commitment = path === COMMITMENT_PATH || path === COMMITMENT_SIGNATURE_PATH;
  let work;
  try {
    work = path === PROPOSAL_PATH ? agent.retainsProposalWork?.(jobId) : commitment ? agent.retainsCommitmentWork?.(jobId) : agent.retainsUnfinishedWork?.({ jobId, path });
    // Any payment work of the job retains it, whatever transaction or payer this request names.
    if (path === PAYMENT_PATH && work === false) work = agent.retainsPaymentWork?.(jobId);
  } catch { work = undefined; }
  const retained = work === true ? 'work' : work === false ? 'none' : 'unknown';
  // Settlement checks the explicit resume answer inside the job lock.
  const stopped = outcome.status === 503 && outcome.value?.error === 'seller_stopped' && outcome.value.cause === 'explicit_resume_required';
  let withheldNeverInvoked = false;
  try { withheldNeverInvoked = path === PAYMENT_PATH && agent.paymentWithheldNeverInvoked?.(jobId, stopped) === true; } catch { /* not proved */ }
  return Object.freeze({ retained, workerQuiescent: retained === 'none', signatureIntent: path === PROPOSAL_PATH && retained === 'work', createIntent: commitment && retained === 'work',
    final: outcome.status === 200 && !outcome.retry && !outcome.noEffect, withheldNeverInvoked });
}

const ROUTES = {
  '/dacs/v1/agreements/proposals': (agent, body, options) => agent.receiveProposal(body, options),
  // A state answer with a proposal also carries, on the same object, the read-only hint of the job's one withheld CREATE.
  '/dacs/v1/agreements/state': async (agent, { transportIdentity }) => {
    const state = agent.agreementState(transportIdentity), hint = state?.proposal ? await agent.resumeHint?.(transportIdentity) : null;
    return hint ? Object.assign(state, { resumeHint: hint }) : state;
  },
  '/dacs/v1/commitments': (agent, body, options) => agent.commit(commitmentBody(body), options),
  '/dacs/v1/payments': (agent, body, options) => agent.submitPayment(body, options),
  '/dacs/v1/bundles/request': (agent, body, options) => agent.bundleRequest(body, options),
  '/dacs/v1/bundles/countersignature': (agent, body, options) => agent.countersign(body, options),
  '/dacs/v1/bundles/buyer-copy': (agent, body, options) => agent.confirmBuyerCopy(body, options),
};
// The routes whose successful answers may carry publicSignedCreates; the buyer takes pointers only from these answers. The host's
// callback adds the commitment's signed CREATE to the commit answer, and the Deliverable's and the delivery evidence's to a payments
// answer that reports its delivery ready (public-signed-creates.mjs). The buyer never reads the answer to
// /dacs/v1/commitments/signature (DACS_COMMIT_ON_SIGNATURE=on sends it without waiting); its commitment pointer comes with the ordinary
// commit answer that follows its own Agreement readback, so the early route is not pointed.
const POINTED_ROUTES = new Set(['/dacs/v1/commitments', '/dacs/v1/payments']);
// Registered only with DACS_COMMIT_ON_SIGNATURE=on; off keeps main's route table.
const SIGNATURE_ROUTES = { ...ROUTES, '/dacs/v1/commitments/signature': (agent, body, options) => agent.commitOnSignature(commitmentBody(body), options) };

// The ordinary completion port. A port is made for one journal and store; a receipt is issued by that port for one coordinator-issued
// effect. Both are known only by these maps, so a copy or a look-alike object is not accepted.
const completionPorts = new WeakMap();
const completionReceipts = new WeakMap();
const END_CLEANUPS = new Set(['route', 'purchase-final']);

function capacityClassOf(row) {
  if (row.class === 'purchase' && typeof row.allocationId === 'string') return { class: 'purchase-stage', allocationId: row.allocationId, route: row.route };
  if (row.class === 'general') return { class: 'general' };
  throw new SellerTransportError('wire_input_invalid', 500);
}

/**
 * Creates the port that issues receipts for the coordinator's effects and takes their ends. `store` is the transport store and
 * `capacity` the purchase capacity built on it; `journal` is the wire journal the effects were issued from. Returns a frozen port whose
 * `capture({ effect, key })` binds a `new` or `recover` effect to its committed accounting row (`key` is the request's nonce key) and
 * returns the frozen receipt `{ effect, capacityClass }`, the class being the one the row persisted. Capture throws a TypeError for input
 * that is not such an effect and key, and SellerTransportError wire_input_invalid (500) when no row matches the effect.
 * Throws a TypeError when the capacity is not the one built on `store` or `journal` is missing.
 */
export function createOrdinaryCompletionPort({ journal, store, capacity }) {
  if (typeof journal !== 'object' || journal === null || !ownsPurchaseCapacity(store, capacity)) {
    throw new TypeError('a completion port needs the wire journal and the purchase capacity built on its own store');
  }
  const records = createCompletionRecords({ store, capacity });
  const port = Object.freeze({
    capture({ effect, key }) {
      if (!['new', 'recover'].includes(effect?.state) || typeof effect.operationId !== 'string' || !Number.isSafeInteger(effect.attempt) || effect.attempt < 0 || typeof key !== 'string') {
        throw new TypeError('a capture needs the new or recover effect the coordinator issued and its request key');
      }
      const row = records.reservationRow(key);
      if (row === undefined || row.operationId !== effect.operationId || row.state !== effect.state) throw new SellerTransportError('wire_input_invalid', 500);
      const capacityClass = Object.freeze(capacityClassOf(row));
      const receipt = Object.freeze({ effect, capacityClass });
      completionReceipts.set(receipt, { port, effect, operationId: row.operationId, attempt: effect.attempt, requestHash: row.requestHash, jobId: row.jobId, buyer: row.buyer, route: row.route, capacityClass });
      return receipt;
    },
  });
  completionPorts.set(port, { journal, records });
  return port;
}

/**
 * Ends the attempt a receipt stands for. `decision` is `{ kind: 'outcome', outcome, cleanup }` (`cleanup` is `route` or `purchase-final`),
 * `{ kind: 'no-effect' }` or `{ kind: 'open' }`. An outcome is published through completeWireEffect and then, in one store transaction,
 * recorded and its capacity returned: the receipt's own route slot, and for `purchase-final` what remains of its allocation. A
 * no-effect decision publishes a null end and returns nothing; it also ends progress that may still finish later, so a null end is
 * never proof of no effect. An open one does nothing. Throws a TypeError, before any write, for a port
 * or receipt it did not issue and for a malformed decision. The journal's WireErrors propagate unchanged and return nothing. A failure of
 * the store transaction propagates after the outcome is published: ending again with the same outcome finishes the cleanup once.
 */
export function endWireAttempt(completion, reservation, decision) {
  const port = completionPorts.get(completion);
  const held = completionReceipts.get(reservation);
  if (port === undefined || held === undefined || held.port !== completion) throw new TypeError('an attempt is ended with the completion port and a receipt it issued');
  const { kind } = decision ?? {};
  if (kind === 'open') return;
  if (kind === 'no-effect') { completeWireEffect(port.journal, held.effect, null); return; }
  if (kind !== 'outcome' || !END_CLEANUPS.has(decision.cleanup) || typeof decision.outcome !== 'object' || decision.outcome === null) {
    throw new TypeError('an end decision is an outcome with a cleanup, no-effect or open');
  }
  completeWireEffect(port.journal, held.effect, decision.outcome);
  port.records.complete(held, { status: decision.outcome.status, cleanup: decision.cleanup });
}

const OPERATION_BINDING = /^[0-9a-f]{64}$/;
const EFFECT_PATHS = new Set(Object.values(DACS_SELLER_HTTP_PATHS).filter((path) => !isReadRoute(path)));

/**
 * Creates the reader of completed operations that answers without a reservation. `journal` is the wire journal and `seller` the
 * seller's claim. The returned `completedOutcomeWithoutReservation({ path, jobId, binding, revalidate })` inspects the operation
 * and resolves with its stored `{ status, text }` after `revalidate` accepted a detached copy of it, with null when the operation
 * is not completed, and never reserves, records a nonce, completes, repairs or changes anything: the same signed request may be
 * answered again. Throws a TypeError for a malformed path, job, binding or callback before it reads anything,
 * SellerTransportError peer_operation_mismatch (409) for a completed operation under another binding, and
 * seller_source_unavailable (503) with the callback's own error as its cause when `revalidate` throws or rejects. The journal's own errors propagate.
 */
export function createCompletedOutcomeReader({ journal, seller }) {
  if (typeof journal !== 'object' || journal === null || typeof seller !== 'string' || seller.length === 0) throw new TypeError('a completed-outcome reader needs the wire journal and the seller claim');
  return Object.freeze({
    async completedOutcomeWithoutReservation({ path, jobId, binding, revalidate }) {
      if (!EFFECT_PATHS.has(path) || !isCanonicalJobId(jobId) || !OPERATION_BINDING.test(binding) || typeof revalidate !== 'function') {
        throw new TypeError('a completed outcome is read for an effect path, a canonical job id, a binding and a revalidation');
      }
      const view = inspectWireOperation(journal, { seller, jobId, path });
      if (view.state !== 'completed') return null;
      if (view.binding !== binding) throw new SellerTransportError('peer_operation_mismatch', 409);
      const { status, text } = view.outcome;
      try { await revalidate({ status, text }); } catch (cause) {
        throw cause instanceof SellerTransportError && cause.code === 'seller_source_unavailable' ? cause : new SellerTransportError('seller_source_unavailable', 503, { cause });
      }
      return { status, text };
    },
  });
}

// `context` (seller-context-route.mjs, seller context route) mounts the
// Vet and Agreement-context route. Without it the route table is unchanged.
// `wire` (a createWireContext context made for this `agent`) is the only authenticator. It opens each request and signs each
// answer of the routes of WIRE_ROUTE_PATHS through `./wire`, with the raw transport store as their only journal. Its signer names the seller
// and its `requireDelegation` the delegation rule; the listing pin is the agent's own. Throws a TypeError for the removed
// `authentication` option, and for a `wire` that createWireContext did not make for this agent.
// `publicRoutes` (createPublicRoutes) serves the paths it names (discovery, `/health`, `/ready`, `/status`) unsigned, after the Host and
// duplicate-header checks and before the POST-only checks: another method is refused 405 and a request with a body 413. Without it
// those paths answer 404.
// `listener` is the host's policy, `{ mode: 'proxy' | 'tls', expectedHost }`: `expectedHost` is the authority of the Listing's endpoint, the
// one `Host` served (with `:443` added when it names no port), and `tls` mode serves non-loopback sockets. `now` reads the clock of the rate window.
// General requests take a place after the socket check. Delegated commands, bootstrap, identity and replies take one after
// the bounded read, before JSON admission. Host, duplicate headers, method, media type and length precede that read.
// With `explicitResume` (createExplicitResume) a malformed resume header is refused 401 explicit_resume_invalid, and one on a public route, the
// context challenge or a signed read 409 explicit_resume_mismatch; a new or live recovered attempt of a route that can resume hands
// the agent a one-use `admitResume`, the context step hands the header to its route (which uses it only to recover an accepted
// admission), and every other request ignores it. Without it the header is neither read nor refused.
// `sessionRoutes` (createDelegatedSessionRoutes) serves each exact path its `handlers` name after the checks above, the method, content
// type and encoding, and the body limit and deadline, and before any wire envelope is read. A handler's answer is written with its status,
// exact body and `x-dacs-session-answer` proof; its SellerTransportError is written unsigned, and any other error as 503
// seller_session_unavailable. A connection that closes first aborts the handler's signal. Without it those paths answer 404.
// `delegatedCommands` ({ command, handlers }, seller-delegated-commands.mjs) makes the handler a delegated host's and needs a `wire`
// made with `requireDelegation: true` (else a TypeError). A direct request to any Base route other than the public ones is then refused
// 403 seller_session_identity_required after route and method admission, unsigned, and POST /dacs/v1/sessions/commands serves the
// command, which reaches a Base route only through its dispatch. Without it that path answers 404.
// `trackPaymentWork(start)` starts a command's payment as the host's own work and returns its promise: the payment may go on after its
// command was answered (seller-payment-dispatch.mjs), and the host waits for it before it closes. By default it is only started.
// `hostClosing()` says whether the host has begun to close; a command then no longer waits for a running payment.
export function createSellerHttpHandler(agent, options = {}) {
  assertKitOperationAdmitted('createSellerHttpHandler');
  const { authentication, bodyTimeoutMs = 5000, maxRequestsPerWindow = 120, rateWindowMs = 60000, maxConcurrent = SELLER_HTTP_MAX_CONCURRENT, commitOnSignature = false, publicSignedCreates = null, context = null, wire, listener, now = () => performance.now(), explicitResume = null, publicRoutes = null, sessionRoutes = null, delegatedCommands = null, hostClosing = () => false, trackPaymentWork = (start) => start() } = options;
  if (authentication !== undefined) throw new TypeError('createSellerHttpHandler no longer takes `authentication`: the `wire` context is its only authenticator');
  if (listener !== undefined && (!['proxy', 'tls'].includes(listener?.mode) || typeof listener.expectedHost !== 'string')) throw new TypeError('listener is { mode: "proxy" | "tls", expectedHost }');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (['retainsPaymentWork', 'assertSettlementCredit'].some((name) => typeof agent[name] !== 'function')) throw new TypeError('the wire routes need the agent\'s retainsPaymentWork and assertSettlementCredit');
  const auth = wireAuthenticator(wire, agent);
  if (![bodyTimeoutMs, maxRequestsPerWindow, rateWindowMs, maxConcurrent].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('seller transport limits must be positive integers');
  if (typeof commitOnSignature !== 'boolean') throw new TypeError('commitOnSignature must be boolean');
  const routes = commitOnSignature ? SIGNATURE_ROUTES : ROUTES;
  const effectRoutes = createSellerEffectRoutes({ commitOnSignature });
  const runPaymentClaim = createPaymentAskTurns({ keepMs: ASK_PLACE_KEPT_MS });
  if (wire.signer.claim !== agent.claim) throw new Error('seller transport identity must match the independently configured agent');
  if (wire.requireDelegation && typeof agent.transportAgreementOf !== 'function') throw new Error('delegated seller transport needs retained Agreement scope');
  if (context !== null && (context?.path !== DACS_SELLER_HTTP_PATHS.context || context?.challengePath !== DACS_SELLER_HTTP_PATHS.contextChallenge || typeof context.challengeOnWire !== 'function' || (context.handleContext !== undefined && typeof context.handleContext !== 'function'))) throw new TypeError('the seller context route needs its paths and its wire challenge (challengeOnWire), and its context step (handleContext) must be a function when given');
  if (typeof wire.stopped !== 'function') throw new TypeError('the wire routes need the host\'s stop predicate (wire.stopped)');
  if (publicSignedCreates !== null && typeof publicSignedCreates !== 'function') throw new Error('publicSignedCreates must be the seller\'s signed CREATE pointer function');
  if (sessionRoutes !== null && (sessionRoutes?.handlers === null || typeof sessionRoutes?.handlers !== 'object' || !Object.values(sessionRoutes.handlers).every((handler) => typeof handler === 'function'))) {
    throw new TypeError('sessionRoutes must be { handlers: { [path]: handler } }');
  }
  const jobOf = sessionRoutes?.jobOf ?? null;
  if (jobOf !== null && typeof jobOf !== 'function') throw new TypeError('sessionRoutes.jobOf must be a function');
  if (delegatedCommands !== null && wire.requireDelegation !== true) throw new TypeError('delegatedCommands needs a wire context made with requireDelegation: true');
  if ((context?.handleContext || sessionRoutes?.handlers[DACS_SELLER_SESSION_PATHS.identity])
    && (typeof context?.messageLimit?.enter !== 'function' || typeof context.messageLimit.refused !== 'function')) throw new TypeError('identity and context need a refused message limit');
  const diagnostic = createRefusalDiagnostics(new Set([...Object.values(DACS_SELLER_HTTP_PATHS), DELEGATED_COMMANDS_PATH, ...Object.keys(sessionRoutes?.handlers ?? {})]), now);
  const report = (res, status, error) => {
    if (status < 500 || error?.code === 'PROFILE-JOB-HELD' || res instanceof DispatchedAnswer || res.headersSent || res.destroyed) return;
    const line = diagnostic(res.req?.url, status, error);
    if (line) writeDiagnosticLine(JSON.stringify(line));
  };
  // Offers a successful commit or payment answer to `publicSignedCreates(jobId, answer, path)`, which may add the seller's current verified
  // signed CREATEs for its job. Direct recovery stores the text the buyer will receive. An addition too large to send is
  // left out. A callback that throws (the seller's store cannot be read) refuses the answer signed_create_unavailable.
  const pointed = async (status, text, jobId, path) => {
    if (!publicSignedCreates || status !== 200 || !POINTED_ROUTES.has(path)) return text;
    const answer = JSON.parse(text);
    let decorated;
    try { decorated = await publicSignedCreates(jobId, answer, path); } catch (cause) { throw new SellerTransportError(SIGNED_CREATE_UNAVAILABLE, 503, { cause }); }
    if (decorated === answer) return text;
    const pointedText = JSON.stringify(decorated);
    return Buffer.byteLength(pointedText) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes ? text : pointedText;
  };
  const servedHosts = listener === undefined ? null : new Set([listener.expectedHost, ...(new URL(`https://${listener.expectedHost}`).port === '' ? [`${listener.expectedHost}:${DEFAULT_HTTPS_PORT}`] : [])]);
  // `headersDistinct` keeps every copy of a header; `headers.host` keeps only the first.
  const hostServed = (req) => { const hosts = req.headersDistinct.host; return hosts?.length === 1 && servedHosts.has(hosts[0].toLowerCase()); };
  const repeatsSingleValueHeader = (req) => SINGLE_VALUE_HEADERS.some((name) => req.headersDistinct[name]?.length > 1);
  const places = createRequestPlaces({ now, maxConcurrent,
    maxRequestsPerWindow, windowMs: rateWindowMs, jobOf }, SellerTransportError);
  // The headers of one answer, signed over its exact text by the wire when there is an authenticated request.
  const signedHeaders = async (status, text, request, close = false) => {
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', ...(close ? { connection: 'close' } : {}) };
    if (Buffer.byteLength(text) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) throw new SellerTransportError('seller_response_too_large', 503);
    if (request) {
      const signature = await auth.sign(request, status, text);
      if (signature !== undefined) headers[DACS_SELLER_HTTP_HEADER] = signature;
    }
    return headers;
  };
  const write = (res, status, headers, text) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, headers);
    res.end(text);
  };
  // What a request whose own answer cannot be sent gets: 503 operation_uncertain, unsigned, never a definite refusal.
  const writeUncertain = (res, error) => {
    report(res, 503, error);
    if (!res.headersSent && !res.destroyed) { res.writeHead(503, { 'content-type': 'application/json', connection: 'close' }); res.end('{"error":"operation_uncertain"}'); }
  };
  // The co-signature pass checks the connection and (except acknowledged readback) the session before writing.
  const assertAnswerable = (res, request) => ({ readback = false } = {}) => {
    if (res.destroyed || res.writableEnded) throw new SellerTransportError('response_closed', 503);
    if (!readback) auth.store.assertSession(request);
  };
  // A route sends a signed 200 only once the agent's credit check has settled within its deadline. A failure, a rejection or
  // a missed deadline throws, and a result that comes later releases nothing.
  // A dispatched answer records that its check passed.
  const creditHeld = async (jobId, res) => {
    await boundedCall(() => agent.assertSettlementCredit(jobId), { timeoutMs: SETTLEMENT_CREDIT_TIMEOUT_MS });
    if (res instanceof DispatchedAnswer) res.creditOk = true;
  };
  // A dispatched answer is signed by its command, so its route signs nothing.
  const signerOf = (res, request) => (res instanceof DispatchedAnswer ? null : request);
  // Writes an answer inside its co-signature pass; a dispatched answer is written at once and keeps the pass for the command mount.
  const writeThroughPass = (res, request, cosignature, writeAnswer) => {
    if (!(res instanceof DispatchedAnswer)) return cosignature.send({ recheck: assertAnswerable(res, request), write: writeAnswer });
    res.pass = cosignature;
    writeAnswer();
  };
  // Sends one answer: signed, then for a 200 the credit check, then written. An answer that carries the Agreement
  // co-signature is written inside its answer pass (`cosignature`), right after the pass's checks; a refusal writes nothing.
  const send = async (res, status, body, request, { close = false, text = JSON.stringify(body), cosignature, error } = {}) => {
    const headers = await signedHeaders(status, text, signerOf(res, request), close);
    if (status === 200 && request) await creditHeld(request.jobId, res);
    if (!request) report(res, status, error);
    if (cosignature === undefined) write(res, status, headers, text);
    else await writeThroughPass(res, request, cosignature, () => write(res, status, headers, text));
  };
  // An unsigned refusal: a SellerTransportError's or WireError's own status and code, anything else 503 operation_uncertain.
  const refuseUnsigned = (res, error, options) => {
    const known = error instanceof SellerTransportError || error instanceof WireError;
    return send(res, known ? error.status : 503, known ? { error: error.code, message: error.message } : UNCERTAIN, null, { ...options, error });
  };
  // The public routes carry no response envelope (the discovery document is signed as a document); only a GET with no body is served.
  const servePublic = async (req, res) => {
    if (req.method !== 'GET') return await send(res, 405, { error: 'method_not_allowed' }, null, { close: true });
    if ((req.headers['content-length'] ?? '0') !== '0' || req.headers['transfer-encoding'] !== undefined) return await send(res, 413, { error: 'body_too_large' }, null, { close: true });
    const { status, bytes } = await publicRoutes.answer(req.url);
    write(res, status, await signedHeaders(status, bytes, null), bytes);
  };
  // A session route's answer and proof within their bounds, or its refusal unsigned; the handler's signal aborts if the connection closes first.
  const serveSession = async (handler, res, rawBody, body, connection) => {
    const controller = new AbortController();
    const abortOnClose = () => { if (!res.writableFinished) controller.abort(); };
    res.once('close', abortOnClose);
    try {
      const { status, bodyBytes, proofHeader } = await handler({ rawBody, body, signal: controller.signal, connection });
      const headers = await signedHeaders(status, bodyBytes, null);
      if (Buffer.byteLength(proofHeader) > DACS_SELLER_HTTP_LIMITS.maxHeaderLength) throw new SellerTransportError('seller_response_too_large', 503);
      write(res, status, { ...headers, [SESSION_ANSWER_HEADER]: proofHeader }, bodyBytes);
    } catch (error) {
      // A delegation read can time out directly, or inside the key's check of a staged session answer.
      const timedOut = SellerTransportError.isAuthorityTimeout(error);
      if (timedOut) return await refuseUnsigned(res, new SellerTransportError('operation_uncertain', 503, { cause: error }));
      const refusal = error instanceof SellerTransportError ? error : new SellerTransportError('seller_session_unavailable', 503, { cause: error });
      await refuseUnsigned(res, refusal);
    } finally {
      res.off('close', abortOnClose);
    }
  };
  // The public routes, the context challenge and a signed read run no effect, so a resume header there is refused before any work.
  const refuseMisplacedResume = (resumeHeader) => { if (resumeHeader !== null) throw new SellerTransportError('explicit_resume_mismatch', 409); };
  // The Base route of an exact request path, if any: its table entry, or the context challenge or context step.
  const baseRouteOf = (path, table = routes) => ({ route: table[path], contextChallenge: context !== null && path === DACS_SELLER_HTTP_PATHS.contextChallenge,
    contextStep: typeof context?.handleContext === 'function' && path === DACS_SELLER_HTTP_PATHS.context });
  // Runs one admitted request on the Base route of `path` and writes its answer to `res`, an HTTP response or a DispatchedAnswer.
  // `header` is the signed request envelope and `onOpened` receives the request the wire opened, before the answer is written.
  // `beforeReserve(request)` may refuse, by throwing, before anything is reserved; `onReserved(request)` is told once the attempt is, before its work runs.
  const finishingPayments = new Set();
  const runRoute = async (res, { path, method, header, rawBody, body: admittedBody, resumeHeader, onOpened, beforeReserve = () => {}, onReserved = () => {}, table, accepted = null }) => {
    let request;
    let reservation;
    let body = admittedBody;
    let bootstrapScope;
    const { route, contextChallenge, contextStep } = baseRouteOf(path, table);
    // An attempt is answered once, in this order: sign its exact bytes, await the credit check of a 200, end the attempt
    // through `end` (which first checks the attempt is still current), write. Nothing is awaited between that check and the write.
    // Only the routes the wire serves have table rows, looked up by their exact path.
    const rowOfRoute = () => effectRoutes[path];
    let concluded = false, delivered = false;
    // A payment's final answer is stored and signed only after its sources are read again, passively. A failure throws before anything
    // is concluded: the attempt stays open and the refusal is answered with its cause.
    const revalidateFinalPayment = async (outcome) => {
      const row = rowOfRoute();
      if (row === undefined || path !== PAYMENT_PATH || outcome.status !== 200) return;
      let text;
      try { text = auth.encode(JSON.stringify(outcome.value)); } catch { return; /* an answer that cannot be stored is refused below */ }
      if (row.endAfter({ ...outcome, text }, routeEvidence(agent, path, request.jobId, outcome)).kind === 'outcome') {
        await row.revalidate({ agent, jobId: request.jobId, outcome: { status: outcome.status, text } });
      }
    };
    // The answer pass of a stored answer that carries the Agreement co-signature, set by `conclude` and run by `transmitted`
    // once the agent's job lock is released, so the buyer's next request does not meet a job the pass still holds.
    let transmit = null, written = false;
    // A refusal that withheld an answer carrying the Agreement co-signature (the reservation check's before it is stored, or
    // the answer pass's): the refusal is answered, with its own code and status.
    const answerWithheld = (error) => send(res, Number.isSafeInteger(error.status) ? error.status : 503, { error: String(error.code ?? 'answer_withheld'), message: String(error.message) }, request);
    let withheld = null;
    // Runs that pass, whose own checks decide whether the answer goes out: it is written to the response inside the pass,
    // after the pass's checks and before its acknowledgement. A refusal withholds it: the stored answer is sent only through
    // a later pass. Once written, a lost acknowledgement record leaves the history at `dispatch-started`, which reads as unknown.
    const transmitted = async () => {
      const pass = transmit;
      if (pass === null) return;
      transmit = null;
      try { await pass(); } catch (error) { if (!written) await answerWithheld(error); }
    };
    // A payment's work can outlast its request. No answer is signed for a request that has expired since it was reserved: it is refused,
    // unsigned, and the buyer's next request reads what the attempt left. A dispatched answer is signed by its command, which checks this too.
    const outlived = () => path === PAYMENT_PATH && !(res instanceof DispatchedAnswer) && reservation !== undefined && request.expiresAt <= wire.now();
    const refuseOutlived = async () => {
      const refusal = JSON.stringify({ error: 'peer_expired', message: 'peer_expired' });
      return write(res, 408, await signedHeaders(408, refusal, null, true), refusal);
    };
    // An answer whose request expired while its signature waited is refused `peer_expired` by its signer: `refused()` stands in for it.
    const unlessOutlived = async (signed, refused) => { try { return await signed; } catch (error) { if (path === PAYMENT_PATH && error?.code === 'peer_expired') return refused(); throw error; } };
    const reply = (status, value, options) => (outlived() ? refuseOutlived() : unlessOutlived(send(res, status, value, request, options), refuseOutlived));
    const conclude = async (outcome, end, recheck = () => {}) => {
      if (concluded) throw new SellerTransportError('peer_reconciliation_conflict', 503);
      await revalidateFinalPayment(outcome);
      if (concluded) throw new SellerTransportError('peer_reconciliation_conflict', 503);
      concluded = true;
      // A dispatched answer is not pointed here: its command decorates it.
      // A direct commitment reports its retained suspension in the signed refusal format.
      const { value } = outcome;
      const commitmentStop = !(res instanceof DispatchedAnswer) && (path === COMMITMENT_PATH || path === COMMITMENT_SIGNATURE_PATH)
        && outcome.disposition === 'refused' && outcome.status === 503 && value?.error === 'seller_stopped'
        && ((value.cause === 'explicit_resume_required' && value.message === resumeRequired().message) || (value.cause === 'agreement_deadline_passed'
          && value.message === 'explicit_resume_refused: agreement_deadline_passed: the commitment is closed to transmission'));
      const text = auth.encode(JSON.stringify(commitmentStop ? { error: value.error, message: refusalMessage(value.message, value.cause) } : value));
      const expired = outlived(), sent = expired || res instanceof DispatchedAnswer ? text : await pointed(outcome.status, text, request.jobId, path);
      const headers = expired ? null : await unlessOutlived(signedHeaders(outcome.status, sent, signerOf(res, request)), () => null);
      if (outcome.status === 200) await creditHeld(request.jobId, res);
      // An answer that carries the co-signature is that signature's transmission: it is stored here, after its reservation check,
      // and written only by its answer pass (`transmitted`), as a repeat served from the cache and a state read are.
      const cosignature = outcome.status === 200 ? outcome.value?.[COSIGNATURE_ANSWER] : undefined;
      // The attempt of an expired payment request still ends with its outcome; the answer, signed in time or not, is not sent.
      if (headers === null || cosignature === undefined) { end(text); delivered = true; return headers === null || outlived() ? refuseOutlived() : write(res, outcome.status, headers, sent); }
      try { recheck(); } catch (error) { withheld = error; throw error; }
      end(text);
      delivered = true;
      transmit = () => writeThroughPass(res, request, cosignature, () => { write(res, outcome.status, headers, sent); written = true; });
    };
    // The options an answer is stored with: its classification and, for a route with a row, the row's end decision for the exact text.
    const endOptions = (outcome, text) => {
      const row = rowOfRoute();
      return { noEffect: outcome.noEffect, retry: outcome.retry, ...(row === undefined ? {} : { decision: row.endAfter({ ...outcome, text }, routeEvidence(agent, path, request.jobId, outcome)) }) };
    };
    // A payment route's work runs as a payment claim, whose operator asks take turns. An order's first claim does not ask, so it ends
    // without waiting for an operator; a claim that finds an earlier attempt does.
    const asPaymentClaim = (work) => (path === PAYMENT_PATH ? runPaymentClaim({ jobId: request.jobId, asks: reservation.disposition !== 'perform',
      windowMs: () => reservation.leaseUntil - ASK_LEASE_MARGIN_MS - wire.now() }, work) : work());
    const finishWith = (outcome) => conclude(outcome, (text) => auth.store.finish(reservation, outcome.status, text, endOptions(outcome, text)), () => auth.store.assertPending(reservation));
    try {
      // Before the wire opens the request: the buyer's own signature (refused here before any authority read), then a scope for this request only.
      if (accepted === null) bootstrapScope = wire.bootstrap?.enter(header, path);
      // The context step answers unsigned text; it is signed here under the opened request, and a request that never opened is sent unsigned.
      if (contextStep) {
        const answer = await context.handleContext({ rawBody, header, method, path, resumeHeader });
        if (answer.request) onOpened(answer.request);
        return await send(res, answer.status, null, answer.request, { text: answer.text });
      }
      const opening = (authenticated) => { request = authenticated; onOpened(authenticated); };
      if (contextChallenge) {
        refuseMisplacedResume(resumeHeader);
        const answer = await context.challengeOnWire(wire, { header, method, path, rawBody, body, onOpened: opening });
        return await send(res, 200, answer, request, { text: auth.encode(JSON.stringify(answer)) });
      }
      const opened = accepted === null ? await auth.open({ header, method, path, rawBody, body, onOpened: opening }) : (opening(accepted.request), auth.reopen(accepted, body));
      if (agent.refuseHeldJob) await checkHeldJob(wire, agent, request);
      body = opened.body;
      // The one-use explicit resume of this request, made only for a route that can resume a CREATE; it verifies nothing until used.
      const admitResume = () => (resumeHeader !== null && resumeRouteKinds(path).length > 0
        ? { admitResume: explicitResume.admitterFor({ header: resumeHeader, request, delegation: opened.delegation }) } : {});
      // A signed read reserves and completes nowhere: it answers from the agent's current state.
      if (opened.read) {
        refuseMisplacedResume(resumeHeader);
        const outcome = transportOutcome(path, { answer: await route(agent, body, {}) }, { retained: false });
        // A read that carries the Agreement co-signature transmits it too, inside its answer pass.
        return await send(res, outcome.status, outcome.value, request, { cosignature: outcome.value?.[COSIGNATURE_ANSWER] });
      }
      // A stopped host (shutdown or KILL) answers every effect route with a signed refusal before it reserves or runs anything,
      // replays and uncertain reconciliations included.
      const stop = readStopPredicate(wire.stopped);
      if (stop.stopped) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
      // Payment evidence is taken only on an assembled settlement profile.
      if (path === PAYMENT_PATH) agent.assertAuthenticatedPayment?.();
      // A commitment whose projection text cannot be read is refused before anything is reserved.
      if (path === COMMITMENT_PATH || path === COMMITMENT_SIGNATURE_PATH) commitmentBody(body);
      if (path === PAYMENT_PATH && !accepted && res instanceof DispatchedAnswer && finishingPayments.has(request.jobId)) {
        throw new SellerTransportError('seller_effect_pending', 503);
      }
      beforeReserve(request);
      reservation = await auth.store.reserve(request);
      const readbackOnly = opened.readbackOnly();
      if (reservation.disposition === 'cached') {
        // A completed answer is signed again only after its sources are read again; a refusal withholds it and rewrites nothing.
        // A payment replay is rechecked on a fresh clock first, unless an expired delegation admitted it for stored readback only.
        // A completed payment answers only the claim it was made for: another transaction or payer is refused, as the payment itself refuses it.
        if (path === PAYMENT_PATH) {
          if (!readbackOnly) await opened.recheck();
          if (agent.retainsPaymentWork(request.jobId) && !agent.retainsPaymentClaim(request.jobId, body)) throw new SellerTransportError('payment_already_recorded', 409);
        }
        await rowOfRoute()?.revalidate({ agent, jobId: request.jobId, outcome: { status: reservation.status, text: reservation.text } });
        const text = res instanceof DispatchedAnswer ? reservation.text : await pointed(reservation.status, reservation.text, request.jobId, path);
        return await reply(reservation.status, null, { text, cosignature: cachedCosignature(agent, path, reservation, body) });
      }
      onReserved(request);
      if (reservation.disposition === 'uncertain') {
        // A request its expired delegation admits only for readback reconciles read only.
        // A reserved payment is accepted work: neither its request's age nor its session's end makes its recovery read only.
        const readOnly = path !== PAYMENT_PATH && opened.readbackOnly();
        // One fenced recovery (seller-agent.mjs reconcileTransport): the
        // agent claims this exact effect inside its job fence before it
        // restores or runs anything, and settles it there. Only an answer
        // the store settled is sent; anything else stays uncertain.
        let claimed = null;
        const reconcile = (outcome) => (text) => auth.store.reconcile(claimed, request, outcome.status, text, endOptions(outcome, text));
        const transport = Object.freeze({
          claim: () => (claimed = auth.store.claim(reservation, request, { live: !readOnly })),
          settle: (outcome) => {
            if (!claimed) throw new SellerTransportError('peer_reconciliation_conflict', 503);
            return conclude(outcome, reconcile(outcome), () => claimed.check());
          },
        });
        if (typeof agent.reconcileTransport === 'function') {
          // The stored request keeps its body as received; the agent takes a commitment's projection text parsed.
          const row = rowOfRoute(), resume = readOnly ? {} : admitResume(), agentBody = path === COMMITMENT_PATH || path === COMMITMENT_SIGNATURE_PATH ? commitmentBody(body) : body;
          await (row === undefined ? agent.reconcileTransport({ request, body: agentBody, rawBody, readOnly, transport, ...resume })
            : asPaymentClaim(() => (accepted?.recover ?? row.recover)({ agent, request, body: agentBody, rawBody, transport, ...resume })));
        }
        if (delivered) return await transmitted();
        return await reply(503, { error: 'operation_uncertain', message: 'A retained operation needs authenticated reconciliation; its outcome is not established.' });
      }
      // One classification (seller-agent.mjs transportOutcome). An agent run checks its reservation inside its job fence before
      // any work and settles there, so the attempt is answered where it is settled.
      const classified = (result) => transportOutcome(path, result, { retained: retainedBy(agent, path, request?.jobId ?? body?.jobId) });
      const transport = Object.freeze({ path, check: () => auth.store.assertPending(reservation), settle: finishWith });
      const answer = await asPaymentClaim(() => route(agent, body, { transport, ...admitResume() }));
      if (!delivered) await finishWith(classified({ answer }));
      await transmitted();
    } catch (error) {
      if (!reservation && (error?.code === 'PROFILE-JOB-HELD' || (error?.code === 'buyer_access_closed' && error.status === 403 && (contextChallenge || contextStep)))) throw error;
      if (delivered) return await transmitted();
      if (withheld !== null) return await answerWithheld(withheld);
      const beforeEffect = !reservation || reservation.disposition !== 'perform';
      // A refusal keeps its code, status and cause, never `operation_uncertain`. After the effect started, only the
      // refusal to store an unsignable answer and a source that cannot confirm a final answer do; any other error leaves the effect uncertain.
      const refusal = !concluded && (error instanceof SellerTransportError || error instanceof WireError) && (beforeEffect || ['outgoing_body_rejected', 'seller_source_unavailable'].includes(error.code));
      // An attempt whose answer failed before it was written (a superseded attempt, a failed signer or credit check) never sends that
      // answer: its outcome is uncertain. An answer whose signed CREATE could not be looked up is refused with that code instead; it is
      // not stored either, and the attempt stays open.
      const outcome = concluded ? unsentAnswer(error) : (refusal ? { status: error.status, value: { error: error.code, message: refusalMessage(error.message, CAUSE_ANSWERED_REFUSALS.has(error.code) && typeof error.cause === 'string' ? error.cause : undefined) } }
        : transportOutcome(path, { error }, { retained: retainedBy(agent, path, request?.jobId ?? body?.jobId) }));
      let { status, value: answer } = outcome;
      if (reservation?.disposition === 'perform' && !concluded) {
        try { return await finishWith(outcome); } catch { if (delivered) return; ({ status, value: answer } = { status: 503, value: UNCERTAIN }); }
      }
      const close = status === 408 || status === 413;
      try { return await reply(status, answer, { close, error }); } catch (failure) {
        // A refusal before any effect that cannot be signed still goes out as itself, unsigned: its cause is never lost.
        try { if (refusal && beforeEffect && request) return await send(res, status, answer, null, { close, error }); } catch { /* the 503 below */ }
        // A failed seller signer or journal cannot turn into a definite refusal.
        writeUncertain(res, failure);
      }
    } finally {
      bootstrapScope?.end();
    }
  };
  // The Base routes a dispatched command runs: a payment enters the agent's delegated payment entry; the ordinary route keeps the direct one.
  const commandRoutes = Object.freeze({ ...routes, [PAYMENT_PATH]: (agent, body, options) => agent.submitDelegatedPayment(body, options) });
  // A payment command is answered inside its request's life, and its payment may go on after that (seller-payment-dispatch.mjs).
  const dispatchPayment = delegatedCommands === null ? null : createPaymentDispatch({ agent, now: wire.now, journal: wire.journal, trackWork: trackPaymentWork, runRoute, send, uncertain: UNCERTAIN, stopped: () => hostClosing() || readStopPredicate(wire.stopped).stopped });
  // A dispatched command's Base route: run as a direct request runs it, and its unsigned answer returned (seller-delegated-commands.mjs).
  const runBaseRoute = async ({ path, header, rawBody, body, request, onOpened }) => {
    const options = { path, method: 'POST', header, rawBody, body, resumeHeader: null, onOpened, table: commandRoutes };
    if (path === PAYMENT_PATH) return dispatchPayment({ ...options, request });
    const answer = new DispatchedAnswer();
    await runRoute(answer, options);
    return answer;
  };
  const delegated = delegatedCommands === null ? null
    : createDelegatedCommands({ delegatedCommands, wire, agent, auth, runBaseRoute, assertAnswerable, write, refuseUnsigned, routes: delegatedCommandRoutes(commitOnSignature) });
  return Object.assign(async (req, res) => {
    let place = null, awaitingLookup = false, beforeReply = false, limited = false, message = null;
    const rateRefusal = () => send(res, 429, { error: 'seller_rate_limited' }, null, { close: true });
    const refuseEarly = (status, error) => {
      awaitingLookup = false;
      place ??= places.take(null);
      return place === null ? rateRefusal() : send(res, status, { error }, null, { close: true });
    };
    try {
      if (listener?.mode !== 'tls' && (!loopbackSocket(req.socket.remoteAddress) || !loopbackSocket(req.socket.localAddress))) return await send(res, 403, { error: 'loopback_only' }, null, { close: true });
      const commandRoute = delegated !== null && req.url === DELEGATED_COMMANDS_PATH;
      awaitingLookup = jobOf !== null && req.method === 'POST' && (commandRoute || req.url === DACS_SELLER_SESSION_PATHS.bootstrap
        || req.url === DACS_SELLER_SESSION_PATHS.identity || req.url === DACS_SELLER_SESSION_PATHS.replies);
      if (!awaitingLookup) {
        place = places.take(null);
        if (place === null) return await rateRefusal();
      }
      if (servedHosts !== null && !hostServed(req)) return await refuseEarly(421, 'host_not_served');
      if (repeatsSingleValueHeader(req)) return await refuseEarly(400, 'duplicate_header');
      const resumeHeader = explicitResume === null ? null : carryResumeHeader(req.headers);
      if (publicRoutes?.serves(req.url)) { refuseMisplacedResume(resumeHeader); return await servePublic(req, res); }
      // Match the raw request target exactly: query strings, alternate paths
      // and encoded aliases cannot evade the path authenticated by the peer.
      const { route, contextChallenge, contextStep } = baseRouteOf(req.url);
      const sessionHandler = sessionRoutes !== null && Object.hasOwn(sessionRoutes.handlers, req.url) ? sessionRoutes.handlers[req.url] : null;
      if (!route && !contextChallenge && !contextStep && sessionHandler === null && !commandRoute) return await refuseEarly(404, 'not_found');
      beforeReply = sessionHandler !== null && req.url === DACS_SELLER_SESSION_PATHS.replies;
      if (req.method !== 'POST') return await refuseEarly(405, 'method_not_allowed');
      limited = (context?.messageLimit ?? null) !== null && (contextStep || req.url === DACS_SELLER_SESSION_PATHS.identity);
      // A delegated host serves a Base route only to a dispatched command, never to a direct request; the refusal leaves the body unread.
      if (delegated !== null && sessionHandler === null && !commandRoute) {
        try { delegated.admitDelegatedBasePath({ path: req.url, dispatch: null }); } catch (error) { return await refuseUnsigned(res, error, { close: true }); }
      }
      // A command's buyer holds no session key to sign a resume proof, so the command path refuses one and reads only the unsigned
      // scope pointer, before the command is admitted.
      let explicitResumeScope = null, replayOnly = false;
      if (commandRoute) { refuseMisplacedResume(resumeHeader); explicitResumeScope = carryResumeScope(req.headers); replayOnly = carryReplayOnly(req.headers); }
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) return await refuseEarly(415, 'json_required');
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') return await refuseEarly(415, 'encoded_body_unsupported');
      if (req.headers['content-length'] && Number(req.headers['content-length']) > MAX_BODY) return await refuseEarly(413, 'body_too_large');
      const rawBody = await places.read(req, { timeoutMs: bodyTimeoutMs, maxBytes: MAX_BODY });
      if (awaitingLookup) {
        awaitingLookup = false;
        place = places.take(rawBody, req.url);
        if (place === null) return await rateRefusal();
      }
      const taken = capture(rawBody);
      if (!taken.ok) return await send(res, 400, { error: 'bad_json' }, null);
      const body = taken.value.value;
      if (!body || typeof body !== 'object' || Array.isArray(body)) return await send(res, 400, { error: 'bad_request' }, null);
      try { if (!isPaymentOrLaterRoute(req.url)) checkRequestText({ wire, agent, path: req.url, header: req.headers[DACS_SELLER_HTTP_HEADER], body, rawBody }); }
      catch (error) {
        if (error.code !== 'canonical.combining_mark_limit') throw error;
        return await send(res, 400, { error: error.code }, null);
      }
      if (beforeReply && isCanonicalJobId(body.jobId)) {
        // The ledger returns only this job's stored tuple. wire.tuple can also
        // reconstruct a profile for payment recovery and cannot select a route.
        let enabled;
        try { enabled = twoSidedProfile(wire.store.challenges.purchaseProfile(body.jobId)); }
        catch { return await refuseEarly(503, 'seller_session_answer_unavailable'); }
        if (!enabled) {
          beforeReply = false;
          return await refuseEarly(404, 'not_found');
        }
      }
      if (limited) message = context.messageLimit.enter({ connection: req.socket.remoteAddress, jobId: body.scope?.jobId, code: body.buyerIdentityBundle?.sessionNonce });
      // A session route carries no wire envelope: its buyer proof is in the body, and its answer's proof is the session answer header.
      beforeReply = false;
      if (sessionHandler !== null) return await serveSession(sessionHandler, res, rawBody, body, req.socket.remoteAddress);
      if (commandRoute) return await asOneRequest(() => delegated.serve(res, rawBody, body, { explicitResumeScope, replayOnly }));
      return await asOneRequest(() => runRoute(res, { path: req.url, method: req.method, header: req.headers[DACS_SELLER_HTTP_HEADER], rawBody, body, resumeHeader, onOpened: () => {} }));
    } catch (error) {
      if (awaitingLookup) {
        place = places.take(null);
        if (place === null) return await rateRefusal();
      }
      // A request refused before its route ran was never opened: its refusal goes out unsigned.
      try { await refuseUnsigned(res, error, { close: error?.status === 408 || error?.status === 413 }); } catch (failure) { writeUncertain(res, failure); }
    } finally {
      place?.end();
      try {
        if (message !== null) message.answered(res.statusCode);
        else if ((beforeReply || limited) && res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429) context?.messageLimit?.refused(req.socket.remoteAddress);
      } catch { /* The response is final. A held place expires with its window. */ }
    }
  // The seller's own attempt for a payment request it accepted before (seller-open-payments.mjs); its unsigned answer goes to nobody.
  }, { finishAccepted: async (accepted, rawBody, body) => {
    const { jobId } = accepted.request;
    finishingPayments.add(jobId);
    try {
      await runRoute(new DispatchedAnswer(), { path: PAYMENT_PATH, method: 'POST', header: null, rawBody, body, resumeHeader: null, onOpened: () => {}, table: commandRoutes, accepted });
    } finally { finishingPayments.delete(jobId); }
  } });
}

export function createSellerAgentClient(options) {
  assertKitOperationAdmitted('createSellerAgentClient');
  const { url, fetchImpl = globalThis.fetch, timeoutMs = 15000, authentication, commitOnSignature = false } = options;
  if (authentication !== undefined) throw new OperationError('seller_client_signing_unsupported', 'the kit client sends unsigned requests only; a buyer that signs uses the client package');
  const base = new URL(String(url).replace(/\/$/, ''));
  if (!LOOPBACK_HOSTS.has(base.hostname) || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('seller agent endpoint must be loopback without credentials, query or fragment');
  }
  // The deadline is a Node timer, so it must be a duration a timer holds.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CLIENT_TIMEOUT_MS) throw new TypeError('timeoutMs must be an integer from 1 to 2^31 - 1');
  const origin = base.origin;
  const prefix = base.pathname.replace(/\/$/, '');
  let lastFailureCause;

  async function post(path, body) {
    lastFailureCause = undefined;
    let phase = 'other', signal;
    try {
      const text = JSON.stringify(body);
      if (Buffer.byteLength(text) > MAX_BODY) throw new Error('request exceeds byte limit');
      signal = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(`${origin}${prefix}${path}`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: text, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal });
      phase = 'response-auth';
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) { await response.body?.cancel().catch(() => {}); throw new Error('response exceeds byte limit'); }
      const chunks = [];
      let size = 0;
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) { await reader.cancel().catch(() => {}); throw new Error('response exceeds byte limit'); }
          chunks.push(value);
        }
      }
      const responseBytes = Buffer.concat(chunks);
      const answer = admitRawJson(responseBytes);
      assertKitAnswerText(path, response.status, body, answer);
      const pending=[answer];
      while(pending.length){
        const member=pending.pop();
        if(Array.isArray(member)&&member.length>MAX_RESPONSE_LIST)throw new Error('response collection exceeds item limit');
        if(member&&typeof member==='object')for(const value of Object.values(member))pending.push(value);
      }
      if (response.status >= 500 && response.status <= 599) phase = 'status-5xx';
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '')) throw new Error('response did not return JSON');
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('response JSON is not an object');
      if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status) && typeof answer.error === 'string') {
        const code = peerCode(answer.error);
        throw new SellerRefusedError(code, peerRefusalText(code), response.status);
      }
      if (!response.ok) throw new Error('seller did not return success');
      return answer;
    } catch (error) {
      if (error instanceof SellerRefusedError) throw error;
      lastFailureCause = failureCause(error, phase, signal);
      throw new SellerUnavailableError('seller agent response is unavailable or unauthenticated; the operation outcome may be unknown', lastFailureCause);
    }
  }

  return {
    origin,
    // The durable Agreement coordinator retains only disposition/reason.
    // Its caller records the last failed HTTP call's bounded cause separately.
    get failureCause() { return lastFailureCause; },
    // Each method checks the kit operation guard when it is called, so a client built while admitted sends nothing after a re-hold.
    propose: (body) => { assertKitOperationAdmitted('sellerAgentClient.propose'); return post('/dacs/v1/agreements/proposals', body); },
    agreementState: (transportIdentity) => { assertKitOperationAdmitted('sellerAgentClient.agreementState'); return post('/dacs/v1/agreements/state', { transportIdentity }); },
    commit: (jobId, { signedProjection } = {}) => { assertKitOperationAdmitted('sellerAgentClient.commit'); return post('/dacs/v1/commitments', { jobId, ...(signedProjection === undefined ? {} : { signedProjection }) }); },
    ...(commitOnSignature ? { commitOnSignature: (jobId, agreement, signedProjection) => { assertKitOperationAdmitted('sellerAgentClient.commitOnSignature'); return post('/dacs/v1/commitments/signature', { jobId, agreement, signedProjection }); } } : {}),
    submitPayment: (body) => { assertKitOperationAdmitted('sellerAgentClient.submitPayment'); return post('/dacs/v1/payments', body); },
    bundleRequest: (jobId) => { assertKitOperationAdmitted('sellerAgentClient.bundleRequest'); return post('/dacs/v1/bundles/request', { jobId }); },
    countersign: (jobId, buyerSignature) => { assertKitOperationAdmitted('sellerAgentClient.countersign'); return post('/dacs/v1/bundles/countersignature', { jobId, buyerSignature }); },
    confirmBuyerCopy: (jobId) => { assertKitOperationAdmitted('sellerAgentClient.confirmBuyerCopy'); return post('/dacs/v1/bundles/buyer-copy', { jobId }); },
    // Only a seller that mounts the context route answers this (seller-context-route.mjs).
    agreementContext: (body) => { assertKitOperationAdmitted('sellerAgentClient.agreementContext'); return post(DACS_SELLER_HTTP_PATHS.context, body); },
    contextChallenge: (body) => { assertKitOperationAdmitted('sellerAgentClient.contextChallenge'); return post(DACS_SELLER_HTTP_PATHS.contextChallenge, body); },
  };
}

async function checkHeldJob(wire, agent, { jobId, buyer: caller }) {
  const { db } = sellerStoreInternals(wire.store);
  try {
    let buyer;
    try { buyer = db.prepare('SELECT buyer FROM kit_job_owners WHERE job = ?').get(jobId)?.buyer ?? null; }
    catch { throw heldJobRefusal(jobId, () => {}, 'This job is held because its recorded buyer could not be read.'); }
    if (buyer !== null && caller !== buyer) throw new SellerTransportError('peer_job_conflict', 409);
    await agent.refuseHeldJob(jobId, buyer, () => {});
  } catch (error) {
    if (error?.code !== 'PROFILE-JOB-HELD') throw error;
    try {
      if (db.prepare('INSERT OR IGNORE INTO kit_profile_holds VALUES (?, ?)').run(jobId, wire.now()).changes === 1) {
        writeDiagnosticLine(`seller-profile-gate: ${JSON.stringify({ code: error.code, jobId })}`);
      }
    } catch { /* a failed diagnostic cannot release a hold */ }
    throw error;
  }
}
