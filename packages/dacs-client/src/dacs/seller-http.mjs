// Buyer-side HTTP transport the plugin uses to reach the seller agent.
//
// The client reaches one public https seller origin (`isPublicEndpoint`) through the
// pinned connector (seller-https-connector.mjs), which bounds the answer and reports
// whether any request byte was written. Calls carry a wire authentication: signed peer
// requests and independently signed seller responses, with an optional durable intent journal.
// An answer is classified (seller-response-class.mjs) only after the wire verified its
// exact received bytes. Only a definite refusal or failed bootstrap becomes
// SellerRefusedError; unsigned, malformed, interrupted, ambiguous, held, suspended or
// readback-only answers are unavailable, with their class and cause kept.
import { checkSellerAnswer, isPaymentOrLaterRoute } from './seller-answer-text.mjs';
import { isIP } from 'node:net';
import { peerCode, peerRefusalText } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_RESUME_HEADER, DACS_SELLER_SESSION_PATHS, TP1_PROFILE_REVISION, isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { activeRig } from '../util/network-selection.mjs';
import { settleOnAbort } from '../util/http.mjs';
import { isDacsPublicAddressV1, RawJsonAdmissionError } from '@kynesyslabs/dacs';
import { classifySellerAnswer, SELLER_ANSWER_CLASS, SELLER_EFFECT_UNRESOLVED } from './seller-response-class.mjs';
import { createSellerHttpsConnector, SellerHttpsConnectorError } from './seller-https-connector.mjs';
import { commitOnSignatureConfig } from './commit-on-signature.mjs';
import { isHostStopRefusal } from '../host-stop.mjs';
import { OperationError } from '../client-errors.mjs';
import { DISPATCH_STATE } from './seller-wire-dispatch-history.mjs';

const MAX_BODY = 64 * 1024;
/** The most response header bytes the connector reads from a seller. */
const SELLER_RESPONSE_HEADER_BYTES = 16 * 1024;
const CLIENT_OPTIONS = new Set(['publicEndpoint', 'timeoutMs', 'commitOnSignature', 'authentication', 'connector', 'requestRecords', 'clock', 'explicitResume', 'retainedRequest']);
/** The retained routes: a seller that drains still admits them for a purchase it retains, under a continuation capability. */
export const RETAINED_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.context, DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]);
const PUBLIC_CLIENT_OPTIONS = new Set(['admission', 'publicEndpoint', 'timeoutMs', 'commitOnSignature', 'authentication']);

// The third argument is the classifier's {answerClass, code}: the class of the seller's answer and its error code.
export class SellerUnavailableError extends Error {
  constructor(message, causeCode = 'other', { answerClass = SELLER_ANSWER_CLASS.UNKNOWN, code } = {}) {
    super(message);
    this.name = 'SellerUnavailableError';
    this.code = 'seller_unavailable';
    this.causeCode = sellerFailureCause(causeCode) ?? 'other';
    this.answerClass = answerClass;
    this.answerCode = code;
  }
}

// A local certificate guard runs before dispatch. It cannot establish the
// outcome of an earlier seller effect, so it stays unavailable, not refused.
const preDispatchFailures = new WeakSet();
export function sellerFailureAttempt(error) {
  return { causeCode: sellerFailureCause(error?.causeCode), ...(preDispatchFailures.has(error) ? { dispatched: false } : {}) };
}

export class SellerTlsUnusableError extends SellerUnavailableError {
  constructor(message) {
    super(message, 'tls', { answerClass: SELLER_ANSWER_CLASS.NOT_SENT });
    this.code = 'seller_tls_unusable';
    Object.defineProperty(this, 'dispatched', { value: false, enumerable: true });
    preDispatchFailures.add(this);
  }
}

const FAILURE_CAUSES = new Set(['tls', 'network', 'response-auth', 'status-4xx', 'status-5xx', 'client-sign', 'timeout', 'address', 'redirect', 'oversized', 'other']);
export const sellerFailureCause = (value) => FAILURE_CAUSES.has(value) ? value : undefined;
const TLS_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_REVOKED', 'CERT_SIGNATURE_FAILURE', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_CHAIN_TOO_LONG', 'PATH_LENGTH_EXCEEDED', 'INVALID_PURPOSE', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY', 'ERROR_IN_CERT_NOT_BEFORE_FIELD', 'ERROR_IN_CERT_NOT_AFTER_FIELD', 'UNHANDLED_CRITICAL_EXTENSION', 'INVALID_CA']);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
function failureCause(error, phase, signal) {
  if (signal?.aborted || error?.name === 'TimeoutError') return 'timeout';
  if (phase === 'client-sign') return 'client-sign';
  // Node fetch wraps TLS/socket errors in `cause`. Inspect only bounded
  // machine codes, never error messages, peer metadata or certificate bytes.
  for (let depth = 0, current = error; current && depth < 4; depth++, current = current.cause) {
    const code = current.code;
    if (TIMEOUT_CODES.has(code) || ['TimeoutError', 'AbortError'].includes(current.name)) return 'timeout';
    if (TLS_CODES.has(code) || (typeof code === 'string' && /^(?:ERR_TLS_|ERR_SSL_)/.test(code))) return 'tls';
    if (NETWORK_CODES.has(code)) return 'network';
  }
  return phase;
}

export class SellerRefusedError extends Error {
  constructor(code, message, status, answerClass = SELLER_ANSWER_CLASS.DEFINITE) {
    super(message);
    this.name = 'SellerRefusedError';
    this.code = code;
    this.status = status;
    this.answerClass = answerClass;
  }
}

// Closed route policy: durable effects, bootstrap provenance, retained replay and default time budget.
// A session request is stored by its request ID before it is sent; its row also names the route's method and body limit.
const SESSION_REQUEST_ROW = Object.freeze({ durable: true, bootstrap: false, retained: false, timeoutMs: 15000, session: true, method: 'POST', maxRequestBodyBytes: DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes });
/**
 * Policy for the admitted seller routes, keyed by exact path: the ten signed routes, and the four session routes
 * (`POST`, durable, one request body limit). The table has no prototype, so only its own rows are found; unknown
 * routes have no durable identity. The Phase 1 revision also lists the replies route.
 */
export const SELLER_REQUEST_POLICY = Object.freeze(Object.assign(Object.create(null), Object.fromEntries([
  [DACS_SELLER_HTTP_PATHS.context, true, true, false, 240000],
  [DACS_SELLER_HTTP_PATHS.contextChallenge, true, true, false, 15000],
  [DACS_SELLER_HTTP_PATHS.proposals, true, false, false, 15000],
  [DACS_SELLER_HTTP_PATHS.commitments, true, false, true, 15000],
  [DACS_SELLER_HTTP_PATHS.commitmentSignature, true, false, true, 15000],
  [DACS_SELLER_HTTP_PATHS.payments, true, false, true, 15000],
  [DACS_SELLER_HTTP_PATHS.bundleRequest, true, false, true, 15000],
  [DACS_SELLER_HTTP_PATHS.bundleCountersignature, true, false, true, 15000],
  [DACS_SELLER_HTTP_PATHS.state, false, false, false, 15000],
  [DACS_SELLER_HTTP_PATHS.bundleBuyerCopy, false, false, false, 15000],
].map(([path, durable, bootstrap, retained, timeoutMs]) => [path, Object.freeze({ durable, bootstrap, retained, timeoutMs })])),
Object.fromEntries(Object.values(DACS_SELLER_SESSION_PATHS).filter((path) => TP1_PROFILE_REVISION !== 'TP-1' || path !== DACS_SELLER_SESSION_PATHS.replies)
  .map((path) => [path, SESSION_REQUEST_ROW]))));
/** The policy row of a route, or undefined. Only a two-sided purchase asks the replies route, so its row is found here in every build. */
export const sellerRequestPolicy = (path) => SELLER_REQUEST_POLICY[path] ?? (path === DACS_SELLER_SESSION_PATHS.replies ? SESSION_REQUEST_ROW : undefined);
const SELLER_MAX_TIMEOUT_MS = 300000;
const SELLER_CLOCK = Object.freeze({ now: () => performance.now() });
// A refusal raised by the request records (stale row, purchase no longer authorizing): not a seller answer.
const recordRefusals = new WeakSet();
// A re-hold raised before dispatch reaches the caller as an unsent SellerUnavailableError; this keeps the re-hold behind it.
const heldBehind = new WeakMap();
// The client's own refusal raised before dispatch, while signing or wrapped once by the connector: a host stop or a re-hold.
function localRefusalOf(error) {
  const raised = error instanceof SellerHttpsConnectorError ? error.cause : error;
  return isHostStopRefusal(raised) || raised?.code === 'profile_not_admitted' ? raised : undefined;
}
const SELLER_OPERATOR_MESSAGE = 'the seller reports this operation is unresolved and needs the seller operator; it is not retried automatically';
const UNAVAILABLE_ANSWER_MESSAGE = 'seller agent response is unavailable or unauthenticated; the operation outcome may be unknown';
const { RESULT, PROGRESS, DEFINITE, FAILED_BOOTSTRAP, SUSPENDED } = SELLER_ANSWER_CLASS;
export const statusCause = (status) => (status >= 500 && status <= 599 ? 'status-5xx' : status >= 400 && status < 500 ? 'status-4xx' : 'other');
/** The suspension cause of a seller CREATE the seller withheld: only an explicit resume with a scoped proof continues it. */
export const EXPLICIT_RESUME_REQUIRED = 'explicit_resume_required';
/** The error of a delegated payment the seller withheld with its signed 503 `seller_stopped`, classified as `answerOrError` classifies it. */
export const withheldPaymentError = () => new SellerUnavailableError(UNAVAILABLE_ANSWER_MESSAGE, 'status-5xx', { answerClass: SUSPENDED, code: 'seller_stopped' });
/** The suspension cause of an operation the seller holds suspended after it observed a stop: like a withheld CREATE, only an explicit resume with a scoped proof continues it. */
export const OPERATION_SUSPENDED = 'operation_suspended';
// A verified seller stop keeps its recognized cause, including the signed commitment notice.
const KEPT_STOP_CAUSES = new Set([EXPLICIT_RESUME_REQUIRED, OPERATION_SUSPENDED]);
const stopCauses = new WeakMap();

// Result and progress answers are returned; a definite answer is a refusal; every other class leaves the outcome unknown.
function answerOrError(verdict, answer, status, path, partyCheck) {
  const { answerClass } = verdict;
  if (answerClass === RESULT || answerClass === PROGRESS) return answer;
  const code = partyCheck === 'two-sided' && verdict.code !== undefined ? peerCode(verdict.code) : verdict.code;
  if (answerClass === DEFINITE || answerClass === FAILED_BOOTSTRAP) {
    const refusalCode = code ?? (answerClass === FAILED_BOOTSTRAP && status === 429 ? 'seller_rate_limited' : `http_${status}`);
    if (partyCheck === 'two-sided') throw new SellerRefusedError(refusalCode, peerRefusalText(refusalCode), status, answerClass);
    // An ordinary order keeps the seller's own bounded message and cause, as in Phase 0.
    const refusal = new SellerRefusedError(refusalCode, typeof answer.message === 'string' ? answer.message.slice(0, 200) : refusalCode, status, answerClass);
    if (typeof answer.cause === 'string') refusal.cause = answer.cause.slice(0, 240);
    throw refusal;
  }
  const unavailable = new SellerUnavailableError(code === SELLER_EFFECT_UNRESOLVED ? SELLER_OPERATOR_MESSAGE : UNAVAILABLE_ANSWER_MESSAGE, statusCause(status), partyCheck === 'two-sided' ? { answerClass, code } : verdict);
  const commitment = path === DACS_SELLER_HTTP_PATHS.commitments || path === DACS_SELLER_HTTP_PATHS.commitmentSignature;
  const cause = commitment ? verdict.cause : answer.cause;
  if (answerClass === SUSPENDED && code === 'seller_stopped' && KEPT_STOP_CAUSES.has(cause)) stopCauses.set(unavailable, cause);
  throw unavailable;
}

/** Parses an exact rig seller endpoint or an https origin with no credentials, path, query or fragment, and not a private or loopback IP literal. Throws TypeError for any other endpoint; a name is checked by the connector when it resolves. */
function parsePublicEndpoint(publicEndpoint) {
  const refusal = new TypeError(activeRig() ? 'seller agent endpoint must be a seller origin of the selected profile'
    : 'seller agent endpoint must be a public https origin: no credentials, path, query, fragment or private address');
  if (!isPublicEndpoint(publicEndpoint)) throw refusal;
  const url = new URL(publicEndpoint);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!activeRig() && isIP(host) !== 0 && !isDacsPublicAddressV1(host)) throw refusal;
  return url;
}

/** The origin a seller endpoint is reached at, under the same rule as `createSellerHttpsClient`. Throws TypeError for any other endpoint. */
export const sellerEndpointOrigin = (publicEndpoint) => parsePublicEndpoint(publicEndpoint).origin;

/**
 * Creates the bounded seller transport. Every call returns a verified answer or throws a classified seller error.
 * requestRecords is the adapter's durable record store (`start(path, body)` returns
 * `{text, stored, continuation, newPurchase, check(), refused(error), finish(answerClass, answerCode)}`; `stored: true` identifies a durably
 * recorded effect attempt, while reads use false, and `failure(error)` records a refusal). When the authentication has
 * `prepareRoute(path, {signal, checkDeadline})`, a call first takes the records' read-only `preview(path, body)` (`{text, revision,
 * refused(error)}`), then prepares the route under the request's deadline. A route with a discovery session is signed over the
 * preview's text and only then written by `reserve(path, body, preview)`, which returns the attempt or `{conflict: true, winner}`
 * when another call wrote first: the winner's stored text is signed once more and reserved, and a second conflict rejects
 * OperationError(stored_request_mismatch). A route the authentication's `committedRoute(path)` names takes the same preview, then
 * runs inside `withCommittedReadAuthorization(path, work)`: once its hold is released, it prepares the route for the preview's own
 * `committedRequest`, signs the preview's text and reserves it the same way, and a winner's text is prepared and signed for its own
 * request. Any other route calls `start` before signing. Every call sends at most once and
 * never retries: an unknown outcome stays recorded, and the records refuse a later call on that route with
 * seller_request_readback_required until a readback replay settles it. A suspended answer is recorded the same way.
 * A host stop raised before the first byte, while signing or by the transmit guards, rejects as the stop's own OperationError,
 * and a refusal of the attempt's own `check()` rejects as it is; both finish the attempt `not-sent`. When that write fails the
 * attempt stays unknown and the refusal carries the write failure as `details.finishWriteError`. A re-hold there rejects as an
 * unsent SellerUnavailableError. A stop and a re-hold are given to the attempt's `refused(error)` first, which records the
 * purchase's suspension.
 * clock supplies `now()` so a test injects time. connector is `{send(options)}` from createSellerHttpsConnector.
 * `explicitResume(path)` (optional) is the caller's one-shot taker: at most once, for the route a buyer's explicit resume of a
 * withheld CREATE named, it returns that CREATE's `{operationId, lane, hash}` scope, and otherwise null. That call then carries a
 * fresh proof of the resume, signed over that scope (see `authentication.resumeProof`), in the `x-dacs-seller-resume` header.
 * No other call sends one; the proof is never kept. When the authentication has `assertResumeAllowed()`, it runs
 * first, before the attempt is started, and its refusal rejects the call as it is.
 * `retainedRequest(path, body, preview)` (optional) gives a retained route's signing pass its `{decide, authorizeCurrent}`; `propose`
 * given `{retryWhileReady: true}` also asks for a capability when replaying a proposal under a ready proof.
 * `{ordinaryOnly: true}` keeps `authorizeCurrent` and leaves out `decide`, so that pass asks for no continuation capability. A
 * registered attempt writes a dispatch start row right before the first byte (a failed write sends nothing) and one end row.
 * On either direct commitment route the complete verified withheld notice records `explicit_resume_required`.
 * On other routes a verified `503 seller_stopped` records its own `explicit_resume_required` or `operation_suspended`
 * cause. Other suspended answers finish with their error code.
 * The authentication returns each signed request with its `transmitGuards`, the signature's own last checks. The connector runs
 * them right before the first byte, and a request they refuse is not written. `request(path, body, {prepareTransmit, beforeTransmit})`
 * adds the effect boundary's two callbacks after them; neither the construction options nor the named methods accept them.
 * Throws TypeError for an option it does not take, an endpoint that is not a public https origin, a missing authentication or
 * connector, or an authentication that returns a signed request without transmit guards.
 */
export function createSellerHttpsClient(options) {
  const unaccepted = Object.keys(options).find((name) => !CLIENT_OPTIONS.has(name));
  if (unaccepted !== undefined) throw new TypeError(`seller client option is not accepted: ${unaccepted}`);
  const { publicEndpoint, timeoutMs, authentication, commitOnSignature = false, requestRecords, clock = SELLER_CLOCK, connector, explicitResume = null, retainedRequest = null } = options;
  if (typeof authentication?.request !== 'function' || typeof authentication.verifyResponse !== 'function') throw new TypeError('seller client requires a wire authentication');
  if (typeof connector?.send !== 'function') throw new TypeError('seller client requires a connector');
  const origin = parsePublicEndpoint(publicEndpoint).origin;
  let lastFailureCause, lastFailureDispatched, hasDispatched = false;
  // Routes are signed paths: a path that would leave the origin is refused.
  const routeUrl = (path) => {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new TypeError('seller route path leaves the seller origin');
    return url;
  };

  const routeDeadlineMs = (path) => {
    const policy = SELLER_REQUEST_POLICY[path];
    return Math.min(SELLER_MAX_TIMEOUT_MS, Math.max(policy?.timeoutMs === 240000 ? policy.timeoutMs : 0, timeoutMs ?? policy?.timeoutMs ?? 15000));
  };

  // One send per call, under one absolute deadline that includes storage, authority reads, signing and transport.
  async function post(path, body, transmit = {}, continuation = {}) {
    const resumeScope = explicitResume?.(path) ?? null;
    // An authentication that signs no explicit resume refuses it here, before an attempt is written or anything is signed.
    if (resumeScope) authentication.assertResumeAllowed?.();
    const deadline = clock.now() + routeDeadlineMs(path);
    if (clock.now() >= deadline) {
      lastFailureCause = 'timeout'; lastFailureDispatched = false;
      const unsent = new SellerUnavailableError(UNAVAILABLE_ANSWER_MESSAGE, 'timeout', { answerClass: SELLER_ANSWER_CLASS.NOT_SENT });
      preDispatchFailures.add(unsent);
      throw unsent;
    }
    // With a route preparation the records are only previewed here: the attempt is written after the route is chosen, and on a
    // discovery-session route only after signing. Until then the preview's `refused(error)` records a stop or re-hold.
    const staged = requestRecords && authentication.prepareRoute ? { preview: requestRecords.preview(path, body) } : { attempt: requestRecords?.start(path, body) };
    try {
      const answer = await send(path, body, staged, deadline, transmit, resumeScope, continuation);
      staged.attempt?.finish(answer.answerClass);
      return answer.body;
    } catch (error) {
      const { attempt } = staged;
      // A host stop or re-hold raised before dispatch is recorded as the purchase's suspension before the attempt's own outcome.
      const local = isHostStopRefusal(error) ? error : heldBehind.get(error);
      if (local) (attempt ?? staged.preview)?.refused?.(local);
      if (!(error instanceof SellerUnavailableError) && !(error instanceof SellerRefusedError)) {
        // `send` rethrows a stop or a record refusal as it is only before the first byte, so the attempt is known not sent.
        if (isHostStopRefusal(error) || recordRefusals.has(error)) finishUnsent(attempt, error);
        throw error;
      }
      // A suspended answer keeps its own error even when its suspension write fails; the write failure is kept as its cause.
      try { attempt?.finish(error.answerClass, stopCauses.get(error) ?? error.answerCode); } catch (writeFailure) {
        if (error.answerClass !== SELLER_ANSWER_CLASS.SUSPENDED) throw writeFailure;
        error.cause = writeFailure;
      }
      throw error;
    }
  }

  // Records a local refusal before the first byte as not sent, so the route's next request is not held for a readback.
  // A failed write leaves the attempt unknown and held; the refusal is still what the caller sees, with the write failure kept.
  function finishUnsent(attempt, refusal) {
    try { attempt?.finish(SELLER_ANSWER_CLASS.NOT_SENT); } catch (writeFailure) {
      refusal.details = { ...refusal.details, finishWriteError: writeFailure };
    }
  }

  // A request record's refusal is not a seller answer: it reaches the caller as it is.
  function recorded(work) {
    try { return work(); } catch (refusal) { recordRefusals.add(refusal); throw refusal; }
  }

  async function send(path, requestBody, staged, deadline, { prepareTransmit, beforeTransmit }, resumeScope, { ordinaryOnly = false, retryWhileReady = false }) {
    lastFailureCause = undefined;
    lastFailureDispatched = undefined;
    let phase = 'other', signal, dispatched = false, started = false, ended = false;
    const checkDeadline = () => {
      signal?.throwIfAborted();
      if (clock.now() >= deadline) throw new DOMException('seller request deadline elapsed', 'TimeoutError');
    };
    // A registered attempt's dispatch log rows: a start before the first byte, then one end row.
    const recordDispatch = (state) => staged.attempt?.registered && requestRecords.recordDispatch({ path, attemptId: staged.attempt.attemptId, passId: `${staged.attempt.attemptId}#0`, state });
    const endDispatch = (state) => { if (started && !ended) { ended = true; recordDispatch(state); } };
    // One signing pass over `text`, the exact bytes that are sent; `committed` is a committed request's `{operation, request}`.
    const signPass = async (text, route, committed, retained) => {
      phase = 'other';
      if (Buffer.byteLength(text) > MAX_BODY) throw new Error('request exceeds byte limit');
      checkDeadline();
      phase = 'client-sign';
      const signed = await settleOnAbort(authentication.request(path, requestRecords ? JSON.parse(text) : requestBody, text, { signal, checkDeadline, ...(route ? { route } : {}), ...(committed ? { committed } : {}), ...(retained ? { retained } : {}) }), signal);
      const resumeHeader = resumeScope ? await settleOnAbort(authentication.resumeProof(signed, { scope: resumeScope, signal, checkDeadline }), signal) : null;
      return { text, signed, resumeHeader };
    };
    // The attempt is written only after signing. When another call reserved this route first, its stored bytes are signed once, never rebuilt.
    const reserveSigned = async (pass, signWinner) => {
      let reserved = recorded(() => requestRecords.reserve(path, requestBody, staged.preview, { signedWith: pass.signed.continuation ?? null }));
      if (reserved.conflict) {
        const { winner } = reserved;
        pass = await signWinner(winner);
        reserved = recorded(() => requestRecords.reserve(path, requestBody, winner, { signedWith: pass.signed.continuation ?? null }));
      }
      if (reserved.conflict) recorded(() => { throw new OperationError('stored_request_mismatch', 'the stored seller request changed again while this request was signed; nothing was sent'); });
      staged.attempt = reserved;
      return pass;
    };
    // A committed request's pass over `text`: the route's proof is acquired for that text's own request, then signed with the operation.
    const committedPass = async (operation, text) => {
      const request = authentication.committedRequest(path, text);
      const route = await settleOnAbort(authentication.prepareRoute(path, { signal, checkDeadline, request }), signal);
      return signPass(text, route, { operation, request });
    };
    try {
      // One deadline covers the route's proof and signing too: the discovery read, the wire's authority and proof reads and the host's signer.
      checkDeadline();
      signal = AbortSignal.timeout(Math.ceil(deadline - clock.now()));
      phase = 'client-sign';
      let pass;
      if (staged.preview && authentication.committedRoute?.(path)) {
        // A committed request: after the preview, a released hold, then its proof, receipt reads and signature, and the reservation last.
        pass = await settleOnAbort(authentication.withCommittedReadAuthorization(path, async (operation) => reserveSigned(await committedPass(operation, staged.preview.text), (winner) => committedPass(operation, winner.text))), signal);
      } else {
        const route = authentication.prepareRoute ? await settleOnAbort(authentication.prepareRoute(path, { signal, checkDeadline }), signal) : undefined;
        if (staged.preview && !route?.session) staged.attempt = recorded(() => requestRecords.start(path, requestBody));
        // A retained route's context for the preview a pass signs; its last check before the key call is a record refusal.
        const retainedFor = (preview) => {
          if (!retainedRequest || !route?.session || !RETAINED_ROUTES.has(path)) return undefined;
          const { decide, authorizeCurrent } = retainedRequest(path, requestBody, preview);
          return { ...(ordinaryOnly ? {} : { decide, retryWhileReady }), authorizeCurrent: () => recorded(authorizeCurrent) };
        };
        pass = await signPass(staged.attempt?.text ?? staged.preview?.text ?? JSON.stringify(requestBody), route, undefined, staged.attempt ? undefined : staged.preview && retainedFor(staged.preview));
        if (!staged.attempt && staged.preview) pass = await reserveSigned(pass, (winner) => signPass(winner.text, route, undefined, retainedFor(winner)));
      }
      const { text, signed, resumeHeader } = pass, { attempt } = staged;
      checkDeadline();
      recorded(() => attempt?.check());
      checkDeadline();
      phase = 'other';
      const { pathname } = routeUrl(path);
      const guards = signed.transmitGuards;
      if (typeof guards?.prepareTransmit !== 'function' || typeof guards.beforeTransmit !== 'function') throw new TypeError('the wire authentication returned a request without transmit guards');
      let response;
      try {
        // The signature's own last checks come first; the caller's callbacks follow, all before the first byte.
        response = await connector.send({ origin, path: pathname, method: 'POST', body: Buffer.from(text),
          headers: { accept: 'application/json', 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header, ...(resumeHeader ? { [DACS_SELLER_RESUME_HEADER]: resumeHeader } : {}) },
          deadlineMs: Math.max(1, Math.ceil(deadline - clock.now())), maxResponseBytes: DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes,
          maxResponseHeaderBytes: SELLER_RESPONSE_HEADER_BYTES,
          prepareTransmit: async () => { await guards.prepareTransmit(); await prepareTransmit?.(); },
          beforeTransmit: () => { guards.beforeTransmit(); beforeTransmit?.(); recordDispatch(DISPATCH_STATE.STARTED); started = true; } });
        dispatched = true;
      } catch (failure) {
        // Only a rejection that says nothing was written leaves the call unsent.
        dispatched = failure?.dispatched !== false;
        throw failure;
      } finally {
        hasDispatched ||= dispatched;
      }
      phase = response.status >= 300 && response.status < 400 ? 'redirect' : 'response-auth';
      if (phase === 'redirect') throw new Error('seller answered with a redirect');
      const skipAnswerTextCheck = isPaymentOrLaterRoute(path)
        || Boolean(resumeScope)
        || (path === DACS_SELLER_HTTP_PATHS.state && Boolean(requestRecords?.paymentStarted?.()));
      if (!skipAnswerTextCheck) checkSellerAnswer(response.body, undefined, path === DACS_SELLER_HTTP_PATHS.state ? requestRecords?.savedPlan?.() : null,
        path === DACS_SELLER_HTTP_PATHS.context ? requestRecords?.savedListing?.() : null);
      // Unsigned 429/404/415/503 answers cannot authenticate their status.
      // Verify first: these failures stay response-auth, including signer fallback 503.
      const answer = (await settleOnAbort(authentication.verifyResponse(signed.payload, { header: response.headers[DACS_SELLER_HTTP_HEADER], status: response.status, body: response.body }), signal)).body;
      endDispatch(DISPATCH_STATE.ACKNOWLEDGED);
      if (response.status >= 500 && response.status <= 599) phase = 'status-5xx';
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '')) throw new Error('response did not return JSON');
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('response JSON is not an object');
      // The record exists only here, after the wire verified the exact bytes: the HTTP status it checked and the body it admitted.
      phase = 'classified';
      // Provenance and request kind come only from the adapter's own record of this request, never from the answer or a caller.
      const verdict = classifySellerAnswer({ status: response.status, signed: true, body: answer }, { path, dispatched: true, continuation: attempt?.continuation ?? false, newPurchase: attempt?.newPurchase ?? false });
      return { body: answerOrError(verdict, answer, response.status, path, attempt?.partyCheck), answerClass: verdict.answerClass };
    } catch (error) {
      try { endDispatch(dispatched ? DISPATCH_STATE.UNKNOWN : DISPATCH_STATE.WITHHELD); } catch { /* a failed end write leaves the start row: possibly dispatched */ }
      if (recordRefusals.has(error)) throw error;
      const local = dispatched ? undefined : localRefusalOf(error);
      if (isHostStopRefusal(local)) throw local;
      if (phase === 'client-sign' && preDispatchFailures.has(error)) { lastFailureCause = 'tls'; lastFailureDispatched = false; throw error; }
      if (error instanceof SellerRefusedError) throw error;
      if (phase === 'classified' && error instanceof SellerUnavailableError) { lastFailureCause = error.causeCode; throw error; }
      lastFailureCause = error instanceof SellerHttpsConnectorError ? error.causeCode : failureCause(error, phase, signal);
      const unavailable = new SellerUnavailableError(UNAVAILABLE_ANSWER_MESSAGE, lastFailureCause, { answerClass: dispatched ? SELLER_ANSWER_CLASS.UNKNOWN : SELLER_ANSWER_CLASS.NOT_SENT });
      if (!dispatched) { preDispatchFailures.add(unavailable); lastFailureDispatched = false; }
      if (local) heldBehind.set(unavailable, local);
      if (error?.code === 'canonical.combining_mark_limit') unavailable.admissionCode = error.code;
      if (error instanceof RawJsonAdmissionError) { unavailable.admissionCode = error.code; unavailable.admissionStage = error.stage; }
      // A refusal while signing (the wire's own, such as seller_not_ready) happened before dispatch; it stays the cause.
      if (lastFailureCause === 'client-sign') unavailable.cause = error;
      throw unavailable;
    }
  }

  return {
    origin,
    // The route adapter for callers without a named method (the context route belongs to the bootstrap's context step).
    request: post,
    // The seller's challenge for a `{scope}` body: `{sessionNonce, expiresAt}` once the wire verified it; the caller checks its members.
    contextChallenge: (body) => post(DACS_SELLER_HTTP_PATHS.contextChallenge, body),
    // Records the bounded outcome of a failure that the caller otherwise swallows.
    recordFailure: (error) => requestRecords?.failure(error),
    // The durable Agreement coordinator retains only disposition/reason.
    // Its caller records the last failed HTTP call's bounded cause separately.
    get failureCause() { return lastFailureCause; },
    // An Agreement coordinator can make several calls with this client. A
    // refusal of its last call cannot hide an earlier dispatched proposal.
    get failureDispatched() { return lastFailureDispatched === false && !hasDispatched ? false : undefined; },
    propose: (body, { ordinaryOnly = false, retryWhileReady = false } = {}) => post('/dacs/v1/agreements/proposals', body, {}, { ordinaryOnly, retryWhileReady }),
    agreementState: (transportIdentity) => post('/dacs/v1/agreements/state', { transportIdentity }),
    // The existing authentication signs the complete serialized body, including
    // this optional public CREATE. Omission preserves legacy fixture requests.
    commit: (jobId, { signedProjection } = {}) => post('/dacs/v1/commitments', { jobId, ...(signedProjection === undefined ? {} : { signedProjection }) }),
    ...(commitOnSignature ? { commitOnSignature: (jobId, agreement, signedProjection) => post('/dacs/v1/commitments/signature', { jobId, agreement, signedProjection }) } : {}),
    submitPayment: (body) => post('/dacs/v1/payments', body),
    bundleRequest: (jobId) => post('/dacs/v1/bundles/request', { jobId }),
    countersign: (jobId, buyerSignature) => post('/dacs/v1/bundles/countersignature', { jobId, buyerSignature }),
    confirmBuyerCopy: (jobId) => post('/dacs/v1/bundles/buyer-copy', { jobId }),
  };
}

/**
 * Builds the seller client behind the public `createPublicSellerClient`: `{admission, publicEndpoint, authentication, timeoutMs, commitOnSignature}`
 * over the real pinned connector, with no request records. Returns `origin` and the named POST methods only, so a caller cannot reach the
 * route adapter or the effect-boundary callbacks. Throws TypeError for any other option, an invalid endpoint or authentication, a
 * `timeoutMs` that is not an integer from 1000 through 300000, or a `commitOnSignature` that is not a boolean.
 */
export function buildPublicSellerClient(options) {
  const unaccepted = Object.keys(options).find((name) => !PUBLIC_CLIENT_OPTIONS.has(name));
  if (unaccepted !== undefined) throw new TypeError(`seller client option is not accepted: ${unaccepted}`);
  const { publicEndpoint, authentication, timeoutMs } = options;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > SELLER_MAX_TIMEOUT_MS)) throw new TypeError('timeoutMs must be an integer from 1000 through 300000');
  const commitOnSignature = commitOnSignatureConfig(options.commitOnSignature);
  const client = createSellerHttpsClient({ publicEndpoint, authentication, timeoutMs, commitOnSignature, connector: createSellerHttpsConnector() });
  const { origin, propose, agreementState, commit, submitPayment, bundleRequest, countersign, confirmBuyerCopy } = client;
  return { origin, propose, agreementState, commit, ...(client.commitOnSignature ? { commitOnSignature: client.commitOnSignature } : {}), submitPayment, bundleRequest, countersign, confirmBuyerCopy };
}
