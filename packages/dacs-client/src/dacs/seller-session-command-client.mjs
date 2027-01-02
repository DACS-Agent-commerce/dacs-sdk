// The buyer's private client for a delegated seller's four session routes: begin, bootstrap, identity and commands.
// Each call reserves the request's exact bytes in the purchase's request records, sends them once over the pinned
// connector and authenticates the answer before any of it is returned. The caller saves what it needs and only then
// calls `finish()`, which stores the answer snapshot; a later call with the same request ID gets that snapshot back,
// verified again, with nothing sent. The client signs nothing and holds no key or capability of its own.
import { checkSellerAnswer, isPaymentOrLaterRoute } from './seller-answer-text.mjs';
import { assertNewText } from '../util/combining.mjs';
import { admitRawJson, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { capture } from '@kynesyslabs/dacs/ingress/v1';
import { addressForClaim, claimForAddress, verifyDemosSignature } from '../signatures.mjs';
import { commandExpectation, delegatedCommandBody } from './delegated-commands.mjs';
import { sessionRequestKey, storedSessionReplay } from './seller-session-records.mjs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, openWireEnvelope, verifyWireResponse, wireEnvelopeSigningBytes, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { busyBootstrap } from './seller-start-wait.mjs';
import { OperationError } from '../client-errors.mjs';
import { isRecord } from './chain.mjs';
import { EXPLICIT_RESUME_REQUIRED, sellerRequestPolicy, statusCause } from './seller-http.mjs';
import { SELLER_ANSWER_CLASS } from './seller-response-class.mjs';
import { verifySessionAnswer } from './session-answer-proof.mjs';

/** The longest `x-dacs-derived-request` value accepted, in bytes: the seller's own bound for that header. */
const DERIVED_REQUEST_HEADER_MAX_BYTES = 8192;
const DERIVED_REQUEST_HEADER = 'x-dacs-derived-request';
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
// The pointer a payment command carries to name the withheld seller CREATE it resumes; the connector admits it on this path only.
const EXPLICIT_RESUME_SCOPE_HEADER = 'x-dacs-explicit-resume-scope';
// The header that makes a payment command a read-only lookup of the answer the seller stored for its request ID.
const REPLAY_ONLY_HEADER = 'x-dacs-replay-only';
/** The most response header bytes read from the seller, as for the signed routes. */
const RESPONSE_HEADER_MAX_BYTES = 16384;
/** The range of a per-call command deadline, in milliseconds: the buyer's seller timeout range. */
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HASH = /^[0-9a-f]{64}$/;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const SENT_HEADERS = Object.freeze({ accept: 'application/json', 'content-type': 'application/json' });
const REQUEST_MEMBERS = ['requestId', 'method', 'path', 'route', 'bodyHash', 'wireBodyHash', 'jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash',
  'agreementHash', 'nonce', 'expiresAt', 'generation'];
// The members the seller derives: before the first authenticated answer the caller expects null, and the answer must carry a valid value.
const SELLER_DERIVED = Object.freeze({ wireBodyHash: (value) => typeof value === 'string' && HASH.test(value), nonce: (value) => typeof value === 'string' && value.length > 0,
  expiresAt: Number.isSafeInteger });
// The members of the verified internal request that must equal the projection's.
const PAYLOAD_MEMBERS = ['method', 'path', 'jobId', 'buyer', 'seller', 'nonce', 'expiresAt'];

const SCOPE_MEMBERS = ['operationId', 'lane', 'hash'];
// The answer members of the seller's signed suspension of a payment whose CREATE it withheld before any broadcast.
const WITHHELD_ANSWER_MEMBERS = ['error', 'message', 'cause'];
// The one finish mode besides none: the attempt is suspended until the buyer's explicit resume.
const isSuspendedMode = (mode) => sameNames(mode, ['answerClass', 'cause']) && mode.answerClass === SELLER_ANSWER_CLASS.SUSPENDED && mode.cause === EXPLICIT_RESUME_REQUIRED;

function commandRefused(details) {
  const error = new OperationError('seller_command_answer_invalid', 'the seller command answer does not match the saved command', details);
  if (Number.isInteger(details?.unsignedStatus) && statusCause(details.unsignedStatus) === 'status-5xx') error.causeCode = 'status-5xx';
  return error;
}
const sameNames = (value, names) => isRecord(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const same = (a, b) => canonicalize(a) === canonicalize(b);
// The hash a command's `bodyHash` names: the canonical JSON of the whole command without its top-level `bodyHash`.
const outerHash = (body) => sha256Hex(canonicalize(Object.fromEntries(Object.entries(body).filter(([name]) => name !== 'bodyHash'))));

// The `{envelope, request}` of a derived request header. Throws seller_command_answer_invalid when the header is over its
// bound, not canonical unpadded base64url of canonical JSON, or holds other members than the envelope's three and the request's fifteen.
function decodeDerived(header, twoSided) {
  if (typeof header !== 'string' || Buffer.byteLength(header) > DERIVED_REQUEST_HEADER_MAX_BYTES || !BASE64URL.test(header)) throw commandRefused();
  const bytes = Buffer.from(header, 'base64url');
  let value = null;
  try {
    const text = STRICT_UTF8.decode(bytes);
    const parsed = twoSided ? admitRawJson(bytes) : JSON.parse(text);
    assertNewText(parsed);
    if (canonicalize(parsed) === text) value = parsed;
  } catch { /* refused below */ }
  if (bytes.toString('base64url') !== header || !sameNames(value, ['envelope', 'request']) || !sameNames(value.envelope, ['payload', 'signature', 'delegation'])
    || !sameNames(value.request, REQUEST_MEMBERS)) throw commandRefused();
  return value;
}

const canonicalWireSignature = signature => typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature)
  && Buffer.from(signature, 'base64url').toString('base64url') === signature;

// Synchronous recheck of a historical challenge. The live client checked
// freshness at receipt. Rebuild the command with the original session scope,
// capability and delegation, then verify the seller over the saved response.
export function verifiedChallengePeer({ terms, state }) {
  const p = state.protocol, { peer, contextChallenge, challenge } = p;
  const { jobId, wireProfile } = terms.protocol, seller = terms.seller.claim;
  const route = DACS_SELLER_HTTP_PATHS.contextChallenge, path = DACS_SELLER_SESSION_PATHS.commands;
  const { requestId, answer } = contextChallenge, key = sessionRequestKey(requestId);
  const record = p.sellerRequests[key], replay = storedSessionReplay(record, key, path);
  if (!replay || record.path !== path || replay.status < 200 || replay.status >= 300 ||
      peer !== replay.headers[DACS_SELLER_HTTP_HEADER]) return null;

  const bytes = Buffer.from(peer, 'base64url'), taken = capture(bytes);
  if (!taken.ok || bytes.toString('base64url') !== peer) return null;
  const { payload, signature } = taken.value.value;
  if (!bytes.equals(Buffer.from(canonicalize({ payload, signature }))) || payload.kind !== 'response' ||
      payload.jobId !== jobId || payload.seller !== seller || payload.buyer !== claimForAddress(terms.buyer.wallet) ||
      !same(payload.profile, wireProfile) || !canonicalWireSignature(signature) ||
      !verifyDemosSignature({ address: addressForClaim(seller), message: wireEnvelopeSigningBytes(payload), signature })) return null;

  const body = delegatedCommandBody(p, requestId, route, {}, null), text = canonicalize(body);
  const expected = commandExpectation(p, body);
  const { envelope, request } = decodeDerived(replay.headers[DERIVED_REQUEST_HEADER], true);
  const { status, bodyHash, requestHash, ...identity } = payload;
  const original = envelope.payload;
  if (!same(body, contextChallenge.body) || record.bodyHash !== sha256Hex(text) || record.bodyB64 !== Buffer.from(text).toString('base64url') ||
      !same(envelope.delegation, expected.delegation) || !expectedHolds(request, expected.request, route) ||
      !payloadMatches(original, request, expected) || wireRequestHash(original) !== requestHash ||
      !canonicalWireSignature(envelope.signature) || !verifyDemosSignature({ address: `0x${expected.delegation.payload.sessionPublicKey}`,
        message: wireEnvelopeSigningBytes(original), signature: envelope.signature }) ||
      !same(original, { ...identity, kind: 'request', bodyHash: original.bodyHash, expiresAt: original.expiresAt }) ||
      !same(payload.listingPin, { listingId: terms.listing.listingId, version: terms.listing.version, contentHash: terms.listing.contentHash }) ||
      status !== replay.status || bodyHash !== sha256Hex(replay.body) || !outerCarries(replay.body, request) ||
      !same(JSON.parse(STRICT_UTF8.decode(replay.body)).result.answer, answer) || typeof answer.sessionNonce !== 'string' ||
      answer.sessionNonce !== challenge.sessionNonce || answer.sessionNonce !== p.buyerBundle.sessionNonce) return null;
  return taken.value;
}

// The routes on which the seller signs the planned Agreement's hash whether or not it has bound it: the proposal and the state read.
const PLANNED_HASH_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.state]);

// True when the projection `request` holds what the caller expects: each member equal, except that a seller-derived member
// expected as null must be present in valid form, and only a proposal or a state read may expect its Agreement hash as `[null, hash]`.
function expectedHolds(request, expected, route) {
  return isRecord(expected) && REQUEST_MEMBERS.every((name) => {
    const want = expected[name], got = request[name];
    if (want === null && Object.hasOwn(SELLER_DERIVED, name)) return SELLER_DERIVED[name](got);
    if (name === 'agreementHash' && Array.isArray(want)) {
      return PLANNED_HASH_ROUTES.has(route) && want.length === 2 && want[0] === null && typeof want[1] === 'string' && want.includes(got);
    }
    return want !== undefined && same(want, got);
  });
}

// The Agreement hash the verified internal request must sign, from the caller's `expected`. A proposal or a state read signs the
// planned Agreement's hash `h`, which the caller names as the pair `[null, h]` before the seller bound it or as `h` once it has;
// `expectedHolds` has already checked the projection's hash against that. The context step and a talk's entry sign the hash of the accepted
// context scope with the buyer's identity bundle hash added, which the caller supplies as `contextAgreementHash`. Every other
// command signs the bound hash, or before binding the accepted context scope hash.
function signedAgreementHash(request, expected) {
  if (PLANNED_HASH_ROUTES.has(request.route)) return Array.isArray(expected.request.agreementHash) ? expected.request.agreementHash[1] : expected.request.agreementHash;
  const signsContext = [DACS_SELLER_HTTP_PATHS.context, DACS_SELLER_HTTP_PATHS.entry].includes(request.route);
  return request.agreementHash === null && signsContext ? expected.contextAgreementHash : (request.agreementHash ?? request.contextScopeHash);
}

// True when the verified internal request `payload` is the one the projection `request` names.
function payloadMatches(payload, request, expected) {
  const agreementHash = signedAgreementHash(request, expected);
  return PAYLOAD_MEMBERS.every((name) => payload[name] === request[name]) && same(payload.listingPin, request.listingPin) && payload.bodyHash === request.wireBodyHash
    && typeof agreementHash === 'string' && payload.agreementHash === agreementHash;
}

// True when the authenticated outer body is a JSON object carrying the derived request and a result answer.
function outerCarries(bytes, request) {
  let outer;
  try { outer = JSON.parse(STRICT_UTF8.decode(bytes)); } catch { return false; }
  return isRecord(outer) && isRecord(outer.request) && same(outer.request, request) && isRecord(outer.result) && Object.hasOwn(outer.result, 'answer');
}

// The `x-dacs-explicit-resume-scope` value naming `scope` on payment command `body`: the unpadded base64url of the scope's
// canonical UTF-8 JSON. Throws seller_request_invalid for anything but exactly `{operationId, lane, hash}` with nonempty strings and
// a lowercase SHA-256 hex hash, for a command whose inner route is not the payment route, and for a value over the header limit.
function scopeHeader(scope, body) {
  const invalid = () => new OperationError('seller_request_invalid', 'the explicit resume scope is not one canonical payment scope; nothing was sent');
  if (!sameNames(scope, SCOPE_MEMBERS) || body?.body?.route !== DACS_SELLER_HTTP_PATHS.payments) throw invalid();
  const { operationId, lane, hash } = scope;
  if (typeof operationId !== 'string' || !operationId || typeof lane !== 'string' || !lane || typeof hash !== 'string' || !HASH.test(hash)) throw invalid();
  const value = Buffer.from(canonicalize({ operationId, lane, hash }), 'utf8').toString('base64url');
  if (value.length > DACS_SELLER_HTTP_LIMITS.maxHeaderLength) throw invalid();
  return value;
}

// True when `bytes`, a verified payment command answer with status 503, is the seller's signed suspension of a withheld CREATE.
function withheldAnswer(bytes) {
  const { answer } = JSON.parse(STRICT_UTF8.decode(bytes)).result;
  return sameNames(answer, WITHHELD_ANSWER_MEMBERS) && answer.error === 'seller_stopped' && typeof answer.message === 'string' && answer.cause === EXPLICIT_RESUME_REQUIRED;
}

// The seller derives the signed request and keeps its expiry. Only its specific response to that
// same scoped command can indicate expiry. An unsigned response grants no authority to broadcast.
function expiredPeerRequest({ status, body }) {
  if (status !== 408) return false;
  try {
    const value = JSON.parse(STRICT_UTF8.decode(body));
    return value?.error === 'peer_expired' && value.message === 'peer_expired' && Object.keys(value).length === 2;
  } catch { return false; }
}

// An unsigned reply carries just its code and at most a message.
function unsignedForm({ status, body }, expectedStatus, code, field = 'error') {
  if (status !== expectedStatus) return false;
  let value;
  try { value = JSON.parse(STRICT_UTF8.decode(body)); } catch { return false; }
  return isRecord(value) && value[field] === code
    && (sameNames(value, [field]) || (sameNames(value, [field, 'message']) && typeof value.message === 'string'));
}

/**
 * Creates the buyer's client for a delegated seller's session routes. `endpoint` is the pinned seller origin, `seller`
 * the pinned seller claim, `connector` the pinned HTTPS connector,
 * `requestRecords` the purchase's request records, `admission` the purchase's `{binding, currentLocal}`, `assertNotStopped`
 * the records' stop check and `now` the buyer clock.
 *
 * Returns frozen `{begin, bootstrap, identity, command}`. `begin({body})`, `bootstrap({body})` and `identity({body})` resolve
 * `{status, bodyBytes, replayed, finish}` once the seller's session-answer proof verifies; `command({body, expected, timeoutMs,
 * explicitResumeScope, replayOnly})` resolves `{status, bodyBytes, request, replayed, finish}` once the derived request's envelope, the outer response and every
 * member of `expected.request` and `expected.delegation` check. On the context route before an Agreement is bound, the signed
 * Agreement hash must equal `expected.contextAgreementHash`: the hash of the accepted context scope with the buyer's identity
 * bundle hash added. On the proposal and state routes the signed Agreement hash must be the planned one, `h`: with
 * `expected.request.agreementHash` as the pair `[null, h]` the answer may name no bound Agreement or `h`, and with it as `h` it must
 * name `h`. `timeoutMs`, when given, replaces the route's deadline for that
 * one call. `explicitResumeScope`, when given, is the `{operationId, lane, hash}` of the withheld seller CREATE a payment command
 * resumes: it is sent once, in the `x-dacs-explicit-resume-scope` header, as the unpadded base64url of its canonical JSON.
 * `replayOnly` makes a payment command a lookup, sent with `x-dacs-replay-only: 1`: it asks only for what the seller stored for that
 * request ID, so it may run after the session ended (`assertNotStopped(path, route, true)` is told so) and its bytes are also sent
 * when the ID has a stored answer. Only a verified replacement can update progress. An unsigned answer rejects with
 * `details.unsignedStatus` and, for HTTP 500–599, `causeCode` of `status-5xx`. One in
 * the seller's undecided form (503 `operation_uncertain`) sets `details.undecided` and marks a report's attempt. A lookup keeps its original attempt.
 * `late` makes a payment command the late report of a payment made before the session ended: its exact stored bytes are sent once more,
 * also when the ID has a stored answer, under the same stop check as a new command. The seller then answers under its session-answer
 * proof, which must verify over those bytes and name this command's request ID, route, job and body hash; the call resolves with these four
 * as `request`. Without `late` that proof is never taken for an answer.
 * `finish()` stores the answer for replay; the caller calls it once, after its own save. A command's `finish` also takes
 * `{answerClass: 'suspended', cause: 'explicit_resume_required'}`, only for a payment answer that was sent now (not replayed) and is
 * the seller's signed 503 `seller_stopped` with exactly the members error, message and cause `explicit_resume_required`: the
 * attempt is then recorded suspended with that cause and no answer snapshot. Nothing is returned, kept or finished from an answer
 * that fails a check.
 *
 * Throws TypeError for a missing argument and, from `command`, for a `timeoutMs` that is not an integer from 1000 through
 * 300000 (before anything is reserved). A command's `finish` throws TypeError for any other mode, or for the suspended mode on any
 * other answer, and records nothing. Calls reject with seller_session_answer_invalid, seller_command_answer_invalid, the
 * wire's envelope and response codes, tp1_local_binding_changed, the stop's refusal, the request records' codes, or the
 * connector's SellerHttpsConnectorError; `command` rejects with seller_request_invalid, before anything is reserved or sent, for
 * a scope that is not exactly that object with nonempty strings and a lowercase SHA-256 hex hash, whose header would pass 4096
 * characters, or on a command whose inner route is not `/dacs/v1/payments`, and for a lookup that names a scope or is not a payment command.
 */
export function createSellerSessionCommandClient({ endpoint, seller, connector, requestRecords, admission, assertNotStopped, now, partyCheck, waitOnBusy = partyCheck === 'two-sided' }) {
  if (typeof endpoint !== 'string' || !endpoint || typeof seller !== 'string' || typeof connector?.send !== 'function' || typeof requestRecords?.start !== 'function'
    || !admission?.binding || typeof admission.currentLocal !== 'function' || typeof assertNotStopped !== 'function' || typeof now !== 'function') {
    throw new TypeError('the session client needs an endpoint, a seller claim, a connector, request records, an admission, a stop check and a clock');
  }
  const localDigest = canonicalize(admission.currentLocal());
  const assertLocalUnchanged = () => {
    if (canonicalize(admission.currentLocal()) !== localDigest) throw new OperationError('tp1_local_binding_changed', 'the buyer connection changed since the session client was made');
  };

  const checkStop = (path, route, readback) => route === undefined ? assertNotStopped(path) : readback ? assertNotStopped(path, route, true) : assertNotStopped(path, route);

  // Reserves `body` under its request ID and sends the stored bytes once, or takes the stored answer of a finished ID.
  // A refusal before the first byte leaves the ID reusable; any later failure leaves it unanswered for a same-bytes retry.
  // `readback` sends the stored bytes of a payment again for a lookup, and `late` for a late report, also when its ID has a stored
  // answer. Only finish may store a verified lookup after its handoff changes.
  async function exchange(path, body, timeoutMs, headers = SENT_HEADERS, readback = false, late = false, poll) {
    const attempt = requestRecords.start(path, body, late, readback);
    const command = path === DACS_SELLER_SESSION_PATHS.commands;
    const route = command ? JSON.parse(attempt.text)?.body?.route : undefined;
    if (command && (typeof route !== 'string' || !route)) {
      if (!attempt.replay) attempt.finish(SELLER_ANSWER_CLASS.NOT_SENT);
      throw commandRefused();
    }

    if (attempt.replay && !readback && !late) return { answer: attempt.replay, attempt, route, replayed: true };
    const policy = sellerRequestPolicy(path);
    if (Buffer.byteLength(attempt.text) > policy.maxRequestBodyBytes) {
      attempt.finish(SELLER_ANSWER_CLASS.NOT_SENT);
      throw new OperationError('seller_request_invalid', 'the stored seller session request exceeds the route request byte limit');
    }
    let guardRefusal = null;
    const beforeTransmit = () => {
      try { checkStop(path, route, readback); attempt.check(); assertLocalUnchanged(); poll?.check(); } catch (error) { guardRefusal = error; throw error; }
    };
    try {
      const answer = await connector.send({ origin: endpoint, path, method: policy.method, headers, body: Buffer.from(attempt.text),
        deadlineMs: timeoutMs ?? policy.timeoutMs, maxResponseBytes: poll ? policy.maxRequestBodyBytes : DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes,
        maxResponseHeaderBytes: RESPONSE_HEADER_MAX_BYTES, beforeTransmit, ...(poll && { signal: poll.signal }) });
      // Stored replies return above. Lookups, late reports and explicit
      // resumes use the payment route, which also admits retained text.
      const skipAnswerTextCheck = isPaymentOrLaterRoute(route)
        || (route === DACS_SELLER_HTTP_PATHS.state && Boolean(requestRecords.paymentStarted?.()));
      if (!skipAnswerTextCheck) checkSellerAnswer(answer.body, undefined, route === DACS_SELLER_HTTP_PATHS.state ? requestRecords.savedPlan?.() : null,
        route === DACS_SELLER_HTTP_PATHS.context ? requestRecords?.savedListing?.() : null);
      return { answer, attempt, route, replayed: false, readback };
    } catch (error) {
      if (error?.dispatched === false) {
        if (guardRefusal) guardRefusal.dispatched = false;
        try { attempt.finish(SELLER_ANSWER_CLASS.NOT_SENT); }
        catch (cause) { throw guardRefusal ?? cause; }
      }
      throw guardRefusal ?? error;
    }
  }

  // The checked result: the stop and the local binding are read again after the last await, and `finish` stores this exact answer.
  function verified(path, { answer, attempt, route, replayed, readback }, members) {
    checkStop(path, route, readback);
    assertLocalUnchanged();
    const finish = () => { if (!replayed) attempt.finish(SELLER_ANSWER_CLASS.RESULT, { status: answer.status, headers: answer.headers, body: answer.body }); };
    return Object.freeze({ status: answer.status, ...members, replayed, finish });
  }

  // Only a new, unscoped report may follow this unsigned lookup. It grants no resume or change of outcome.
  function withheldLookup({ status, body }) {
    if (status !== 503) return false;
    let value;
    try { value = JSON.parse(STRICT_UTF8.decode(body)); } catch { return false; }
    return isRecord(value) && sameNames(value, ['error', 'message']) && value.error === 'seller_stopped'
      && typeof value.message === 'string' && value.message.startsWith(`${EXPLICIT_RESUME_REQUIRED}:`);
  }

  // The mark only delays another send. No unsigned answer finishes the attempt.
  function markUndecided({ answer, attempt }) {
    if (!unsignedForm(answer, 503, 'operation_uncertain')) return;
    try { attempt.undecided?.(); } catch { /* the answer still needs its proof */ }
  }

  const checksBoth = (attempt) => partyCheck === 'two-sided' || attempt.partyCheck === 'two-sided';

  const admissionStep = (path) => async ({ body }) => {
    const sent = await exchange(path, body);
    const { answer, attempt } = sent;
    if (answer.headers[SESSION_ANSWER_HEADER] === undefined) {
      if (waitOnBusy && path === bootstrap && answer.status === 429) throw busyBootstrap(answer, now);
      markUndecided(sent);
    }
    const { bodyBytes } = verifySessionAnswer({ header: answer.headers[SESSION_ANSWER_HEADER], status: answer.status, bodyBytes: answer.body,
      requestBytes: Buffer.from(attempt.text), requestId: body.requestId, path, endpoint, seller, now, twoSided: checksBoth(attempt) });
    return verified(path, sent, { bodyBytes });
  };

  // The suspended finish of a command answer: only a fresh, verified payment 503 that is the seller's signed suspension of a withheld
  // CREATE records the attempt suspended, with no snapshot; any other answer or mode is a caller error and records nothing.
  function suspendedFinish(route, { answer, attempt, replayed }) {
    const withheld = !replayed && route === DACS_SELLER_HTTP_PATHS.payments && answer.status === 503 && withheldAnswer(answer.body);
    return (mode) => {
      if (!withheld || !isSuspendedMode(mode)) {
        throw new TypeError('the suspended finish needs the signed explicit_resume_required payment answer');
      }
      attempt.finish(SELLER_ANSWER_CLASS.SUSPENDED, EXPLICIT_RESUME_REQUIRED);
    };
  }

  // The answer of a late report. No session key signed a request for it, so the seller key's proof and the four named members stand for it.
  function lateAnswer(path, sent, body, route) {
    const { answer, attempt } = sent, { requestId, bodyHash, body: { jobId } } = body;
    const { bodyBytes } = verifySessionAnswer({ header: answer.headers[SESSION_ANSWER_HEADER], status: answer.status, bodyBytes: answer.body,
      requestBytes: Buffer.from(attempt.text), requestId, path, endpoint, seller, now, twoSided: checksBoth(attempt) });
    const request = { requestId, route, jobId, bodyHash };
    if (answer.status !== 200 || bodyHash !== outerHash(body) || !outerCarries(bodyBytes, request)) throw commandRefused();
    return verified(path, sent, { bodyBytes, request });
  }

  async function command({ body, expected, timeoutMs, explicitResumeScope, replayOnly = false, late = false }) {
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS)) {
      throw new TypeError('timeoutMs must be an integer from 1000 through 300000');
    }
    if ((replayOnly || late) && (explicitResumeScope !== undefined || body?.body?.route !== DACS_SELLER_HTTP_PATHS.payments)) throw new OperationError('seller_request_invalid', 'only a payment command that resumes nothing can be looked up or reported late; nothing was sent');
    const headers = { ...SENT_HEADERS, ...(explicitResumeScope === undefined ? {} : { [EXPLICIT_RESUME_SCOPE_HEADER]: scopeHeader(explicitResumeScope, body) }), ...(replayOnly ? { [REPLAY_ONLY_HEADER]: '1' } : {}) };
    const path = DACS_SELLER_SESSION_PATHS.commands;
    const sent = await exchange(path, body, timeoutMs, headers, replayOnly, late);
    const { answer } = sent, peerHeader = answer.headers[DACS_SELLER_HTTP_HEADER];
    if (late && typeof peerHeader !== 'string' && typeof answer.headers[SESSION_ANSWER_HEADER] === 'string') return lateAnswer(path, sent, body, body.body.route);
    if (typeof peerHeader !== 'string') {
      const unsigned = peerHeader === undefined && answer.headers[DERIVED_REQUEST_HEADER] === undefined && answer.headers[SESSION_ANSWER_HEADER] === undefined;
      if (sent.route === DACS_SELLER_HTTP_PATHS.proposals && body.scope.agreementHash !== null && unsigned && unsignedForm(answer, 403, 'session_scope_refused')) {
        try { sent.attempt.undecided?.(true); } catch { /* An unsigned reply cannot decide the proposal. */ }
      } else if (!replayOnly) markUndecided(sent);
      const error = commandRefused({ unsignedStatus: answer.status, ...(unsignedForm(answer, 503, 'operation_uncertain') ? { undecided: true } : {}),
        ...(!replayOnly && !late && sent.route === DACS_SELLER_HTTP_PATHS.payments && expiredPeerRequest(answer) ? { peerExpired: true } : {}),
        ...(replayOnly && withheldLookup(answer) ? { withheldLookup: true } : {}) });
      if (late && !replayOnly && unsigned && sent.route === DACS_SELLER_HTTP_PATHS.payments
        && unsignedForm(answer, 202, 'payment_reported_after_release', 'status')) error.retryLateReport = 'seller-review';
      throw error;
    }
    const twoSided = checksBoth(sent.attempt);
    const { envelope, request } = decodeDerived(answer.headers[DERIVED_REQUEST_HEADER], twoSided);
    const { binding } = admission;
    const opened = await openWireEnvelope(Buffer.from(canonicalize(envelope)).toString('base64url'), 'request',
      { binding, local: admission.currentLocal(), purchaseProfile: twoSided ? expected?.delegation?.payload?.profile : binding.profile, principal: expected?.request?.buyer, requireDelegation: true });
    await verifyWireResponse(opened.payload, { binding, local: admission.currentLocal(), header: peerHeader, status: answer.status, body: answer.body, now: now() });
    const route = body.body.route;
    if (request.bodyHash !== outerHash(body) || request.bodyHash !== body.bodyHash || request.requestId !== body.requestId || request.path !== route || request.route !== route
      || request.seller !== seller || !expectedHolds(request, expected?.request, route) || !payloadMatches(opened.payload, request, expected)
      || !isRecord(expected.delegation) || !same(opened.delegation, expected.delegation) || !outerCarries(answer.body, request)) throw commandRefused();
    const result = verified(path, sent, { bodyBytes: Uint8Array.from(answer.body), request: Object.freeze({ ...request, listingPin: Object.freeze({ ...request.listingPin }) }) });
    if (late && answer.status === 429) sent.attempt.undecided?.();
    const finishSuspended = suspendedFinish(route, sent);
    return Object.freeze({ ...result, finish: (mode) => (mode === undefined ? result.finish() : finishSuspended(mode)) });
  }

  async function replies({ body, signal, current }) {
    const path = DACS_SELLER_SESSION_PATHS.replies, { requestId } = body;
    const check = () => {
      signal.throwIfAborted();
      if (!current()) throw new OperationError('purchase_not_open', 'The seller question is no longer current.');
    };
    check();
    const { answer, attempt } = await exchange(path, body, undefined, SENT_HEADERS, false, false, { signal, check });
    checkStop(path);
    assertLocalUnchanged();
    const bytes = Buffer.from(answer.body);
    const sender = () => {
      try {
        verifySessionAnswer({ header: answer.headers[SESSION_ANSWER_HEADER], status: answer.status, bodyBytes: bytes,
          requestBytes: Buffer.from(attempt.text), requestId, path, endpoint, seller, now, twoSided: checksBoth(attempt) });
      } catch { return null; }
      if (answer.status !== 200) return null;
      attempt.finish(SELLER_ANSWER_CLASS.RESULT, answer);
      return seller;
    };
    return { connection: new URL(endpoint).origin, bytes, sender, retryable: answer.status >= 500 };
  }

  const { begin, bootstrap, identity } = DACS_SELLER_SESSION_PATHS;
  return Object.freeze({ begin: admissionStep(begin), bootstrap: admissionStep(bootstrap), identity: admissionStep(identity), command, replies });
}
