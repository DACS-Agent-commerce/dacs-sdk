// The seller host's delegated session routes. The table holds the begin route, `POST /dacs/v1/sessions/begin`: a buyer that proves
// control of its wallet gets one seller-held session claim (seller-delegated-keys.mjs) and a seller-signed answer.
// Every answer a buyer may keep, a success or an admitted refusal, is staged in the session store, completed with the seller-signed
// `x-dacs-session-answer` proof (seller-session-answer.mjs), and only then returned for the HTTP handler to write. Every other
// refusal is an unsigned SellerTransportError that leaves the buyer nothing to keep. Nothing here writes HTTP or signs by itself.
import { admitRawJson, canonicalize, isCanonicalClaimReference, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { readStopPredicate } from '../kill-switch.mjs';
import { purchaseSupport, verifyComponent } from './listing.mjs';
import { listingPin } from './purchase-protocol.mjs';
import { scopeTermsProblem } from './seller-context-route.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import { completeSessionAnswer } from './seller-session-answer.mjs';
import { SELLER_CONTEXT_SCOPE_KEYS, SellerTransportError, sellerContextScopeHash } from './seller-transport-auth.mjs';

const { refuse: refuseUnsigned, exactKeys, isRequestId } = delegatedSessionRows;
// The unsigned 503 for a store or session failure the buyer cannot act on; the failure stays on the error as its cause.
const unavailable = (cause) => { throw new SellerTransportError('seller_session_unavailable', 503, cause === undefined ? undefined : { cause }); };
const SESSION_BEGIN_PATH = '/dacs/v1/sessions/begin';
// The begin proof's signing bytes: this text, then the canonical JSON of the proof payload.
const BEGIN_PROOF_DOMAIN = 'dacs-session-begin:v1:';
const BEGIN_KEYS = ['requestId', 'scope', 'challengeScope', 'buyerProof'];
const SCOPE_KEYS = ['buyer', 'seller', 'jobId', 'listingPin', 'contextScopeHash', 'agreementHash', 'route', 'expiresAt'];
const CHALLENGE_SCOPE_KEYS = SELLER_CONTEXT_SCOPE_KEYS.filter((key) => key !== 'buyerBundleHash');
// The challenge scope members the begin scope must repeat exactly.
const SHARED_SCOPE_KEYS = ['jobId', 'buyer', 'seller', 'listingPin'];
const PROOF_KEYS = ['payload', 'signature'];
const PROOF_PAYLOAD_KEYS = ['requestId', 'jobId', 'buyer', 'seller', 'listingPin', 'scopeHash', 'expiresAt'];
// A begin scope's route: printable ASCII, stored and compared as sent, never used as the session path.
const SCOPE_ROUTE = /^[\x21-\x7e]{1,128}$/;
// The session store's refusals of `sessions.begin` that the route answers with a signed conflict.
const SESSION_SCOPE_REFUSALS = ['seller_session_request_conflict', 'seller_session_expired'];
// How each route reads the job and buyer of its admitted body; they bind its refusal row and count against that job's refusals.
const REFUSAL_BINDINGS = Object.freeze({ [SESSION_BEGIN_PATH]: (body) => ({ jobId: body.scope.jobId, buyer: body.scope.buyer }) });

const sameCanonical = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
const isCanonicalBody = (rawBody, body) => { try { return Buffer.from(canonicalize(body), 'utf8').equals(rawBody); } catch { return false; } };
// Throws `response_closed` (503) once the request's connection has closed, so nothing more is written for it.
const assertOpen = (signal) => { if (signal.aborted) refuseUnsigned('response_closed', 503); };

// Takes `requestId` for this request unless an unfinished request holds it; the caller frees it in a `finally`.
function claimRequestId(inFlight, requestId) {
  if (inFlight.has(requestId)) return false;
  inFlight.add(requestId);
  return true;
}

// The begin body's forms at clock `time`, or 400 seller_session_request_invalid; then its challenge scope, which must name the scope's
// job, buyer, seller and Listing pin and hash to its context hash, or 409 peer_context_mismatch.
function admitBeginBody(rawBody, body, time) {
  const invalid = () => refuseUnsigned('seller_session_request_invalid', 400);
  if (!exactKeys(body, BEGIN_KEYS) || !isCanonicalBody(rawBody, body) || !isRequestId(body.requestId) || !exactKeys(body.scope, SCOPE_KEYS)) invalid();
  const { scope, challengeScope } = body, { expiresAt } = scope;
  if (!isCanonicalClaimReference(scope.buyer) || !isCanonicalJobId(scope.jobId) || scope.agreementHash !== null || typeof scope.route !== 'string'
    || !SCOPE_ROUTE.test(scope.route) || !Number.isSafeInteger(expiresAt) || expiresAt <= time
    || expiresAt > time + DACS_SELLER_HTTP_LIMITS.maxDelegationLifetimeMs) invalid();
  let challengeHash = null;
  try { challengeHash = exactKeys(challengeScope, CHALLENGE_SCOPE_KEYS) ? sellerContextScopeHash(challengeScope) : null; } catch { /* refused below */ }
  if (challengeHash === null || challengeHash !== scope.contextScopeHash || SHARED_SCOPE_KEYS.some((key) => !sameCanonical(challengeScope[key], scope[key]))) {
    refuseUnsigned('peer_context_mismatch', 409);
  }
}

// True when `buyerProof` is the buyer wallet's Ed25519 signature over this request ID, the scope's job, parties, pin and expiry, and
// the scope's hash. A hex signature is refused even when it verifies.
function proofAuthentic({ requestId, scope, buyerProof }) {
  if (!exactKeys(buyerProof, PROOF_KEYS)) return false;
  const expected = { requestId, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
    scopeHash: sha256Hex(canonicalize(scope)), expiresAt: scope.expiresAt };
  if (!exactKeys(buyerProof.payload, PROOF_PAYLOAD_KEYS) || !sameCanonical(buyerProof.payload, expected)) return false;
  return verifyComponent({ signedBytes: Buffer.from(BEGIN_PROOF_DOMAIN + canonicalize(expected), 'utf8'),
    signature: { algorithm: 'ed25519', signer: scope.buyer, value: buyerProof.signature } });
}

// The fifteen request members a session answer records for `path`; `identity` fills the job, parties, pin, context hash and expiry
// of a success. A refusal names none of them.
const sessionRequest = (path, requestId, bodyHash, identity = {}) => ({ requestId, method: 'POST', path, route: path, bodyHash, wireBodyHash: null,
  jobId: null, buyer: null, seller: null, listingPin: null, contextScopeHash: null, agreementHash: null, nonce: null, expiresAt: null, generation: null, ...identity });

// The job and buyer of `path`'s admitted body, both null for a route whose refusals name no job; a body without them is unavailable.
function refusalBinding(path, requestBytes) {
  if (!Object.hasOwn(REFUSAL_BINDINGS, path)) return { jobId: null, buyer: null };
  try {
    const { jobId, buyer } = REFUSAL_BINDINGS[path](admitRawJson(requestBytes));
    if (typeof jobId === 'string' && typeof buyer === 'string') return { jobId, buyer };
  } catch (cause) {
    return unavailable(cause);
  }
  return unavailable();
}

/**
 * The delegated session routes over the host's Listing, wire context, session store (`sellerSessionStore(internals)`), custody
 * handle, public `sessions`, host lease, Listing-pinned `publicEndpoint` and seller clock `now`. Returns the frozen
 * `{ handlers: { [path]: async ({ rawBody, body, signal }) => { status, bodyBytes, proofHeader } } }`: each handler takes the exact
 * admitted body bytes, their parsed value and the connection's abort signal, and resolves with the staged answer and its proof
 * header, or throws an unsigned SellerTransportError refusal. One request at a time holds each request ID.
 */
export function createDelegatedSessionRoutes({ listing, wire, store, internals, sessions, hostLease, publicEndpoint, now }) {
  const seller = listing.seller.identity.presentedBy, pin = listingPin(listing), support = purchaseSupport(listing);
  const inFlight = new Set();
  const complete = (path, requestId, requestBytes) => completeSessionAnswer({ internals, store, lease: hostLease, wire, publicEndpoint, path, requestId, requestBytes, now });

  // A completed or answer-pending row is completed (or replayed) and returned; a reserved row held by an unfinished request is refused
  // as in flight; any other reserved row is null, for the calling route to resume.
  const serveStoredRow = async (row, { path, requestId, requestBytes, inFlight: held }) => {
    if (row.state !== 'reserved') return complete(path, requestId, requestBytes);
    if (held.has(requestId)) refuseUnsigned('seller_session_request_in_flight', 503);
    return null;
  };

  // Stages the admitted refusal `code` on the reserved `row` at its revision, then completes it. A full refusal table leaves the row
  // reserved and is refused unsigned, with no signature.
  const stageAdmittedRefusal = async ({ path, requestId, requestBytes, row, request, status, code }) => {
    const { jobId, buyer } = refusalBinding(path, requestBytes);
    try {
      store.stageRefusalAnswer({ seller, requestId, route: path, bodyHash: sha256Hex(requestBytes), jobId, buyer, request, status, code,
        message: store.REFUSAL_MESSAGES[code], expectedRevision: row.revision, lease: hostLease });
    } catch (error) {
      if (error?.code === 'seller_session_refusal_capacity') refuseUnsigned(error.code, 503);
      unavailable(error);
    }
    return complete(path, requestId, requestBytes);
  };

  // Reserves the request ID, or finds its row, then reads the row in the same synchronous turn: that row alone decides what follows.
  const reservedRow = ({ requestId, scope, challengeScope, buyerProof }, rawBody) => {
    try {
      store.reservePreCapability({ seller, jobId: scope.jobId, buyer: scope.buyer, requestId, route: SESSION_BEGIN_PATH, bodyHash: sha256Hex(rawBody),
        delegationHash: null, scope, scopeHash: buyerProof.payload.scopeHash, challengeScope, lease: hostLease });
      return store.readAnswerRow({ seller, requestId, lease: hostLease }) ?? unavailable();
    } catch (error) {
      return error?.code === 'seller_session_request_conflict' ? refuseUnsigned(error.code, 409) : unavailable(error);
    }
  };

  // A reserved row this request holds: the Listing terms, the session claim, the staged answer, then its completion. A refusal from
  // the terms, the session or the job's unique begin row is staged and signed; any other failure leaves the row reserved.
  const resumeBegin = (row, { requestId, scope, challengeScope }, rawBody, signal) => {
    const bodyHash = sha256Hex(rawBody);
    const refuseAdmitted = (code) => {
      assertOpen(signal);
      return stageAdmittedRefusal({ path: SESSION_BEGIN_PATH, requestId, requestBytes: rawBody, row, request: sessionRequest(SESSION_BEGIN_PATH, requestId, bodyHash),
        status: 409, code });
    };
    const problem = scopeTermsProblem(challengeScope, null, { seller, pin, support, now });
    if (problem !== null) return refuseAdmitted(problem);
    assertOpen(signal);
    let claim;
    try {
      ({ claim } = sessions.begin({ jobId: scope.jobId, buyer: scope.buyer, listingPin: scope.listingPin, expiresAt: scope.expiresAt }));
    } catch (error) {
      if (SESSION_SCOPE_REFUSALS.includes(error?.code)) return refuseAdmitted('seller_session_request_conflict');
      unavailable(error);
    }
    const request = sessionRequest(SESSION_BEGIN_PATH, requestId, bodyHash, { jobId: scope.jobId, buyer: scope.buyer, seller, listingPin: scope.listingPin,
      contextScopeHash: scope.contextScopeHash, expiresAt: scope.expiresAt });
    assertOpen(signal);
    try {
      store.stageBeginAnswer({ seller, requestId, claim, request, expectedRevision: row.revision, lease: hostLease });
    } catch (error) {
      if (error?.code === 'seller_session_request_conflict') return refuseAdmitted(error.code);
      unavailable(error);
    }
    assertOpen(signal);
    return complete(SESSION_BEGIN_PATH, requestId, rawBody);
  };

  // Nothing is written before the reservation: a stopped host, a malformed body and an unauthenticated proof are refused unsigned.
  const handleBegin = async ({ rawBody, body, signal }) => {
    if (readStopPredicate(wire.stopped).stopped) refuseUnsigned('seller_stopped', 503);
    admitBeginBody(rawBody, body, now());
    if (!proofAuthentic(body)) refuseUnsigned('seller_session_proof_invalid', 401);
    assertOpen(signal);
    const { requestId } = body;
    let claimed = false;
    try {
      const row = reservedRow(body, rawBody);
      const stored = await serveStoredRow(row, { path: SESSION_BEGIN_PATH, requestId, requestBytes: rawBody, inFlight });
      if (stored !== null) return stored;
      claimed = claimRequestId(inFlight, requestId);
      if (!claimed) refuseUnsigned('seller_session_request_in_flight', 503);
      return await resumeBegin(row, body, rawBody, signal);
    } finally {
      if (claimed) inFlight.delete(requestId);
    }
  };

  return Object.freeze({ handlers: Object.freeze({ [SESSION_BEGIN_PATH]: handleBegin }) });
}
