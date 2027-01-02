// The seller host's delegated session routes, in the order a buyer calls them:
// - `POST /dacs/v1/sessions/begin`: a buyer that proves control of its wallet gets one seller-held session claim
//   (seller-delegated-keys.mjs).
// - `POST /dacs/v1/sessions/bootstrap`: the buyer's wallet delegation to that claim is verified once, and the seller signs one
//   context challenge request with the session key and runs the context challenge for it; the answer carries the challenge nonce.
// - `POST /dacs/v1/sessions/identity`: the same delegation and the buyer's identity bundle for that nonce mint the session's
//   bearer capability (seller-delegated-capabilities.mjs).
// Every answer a buyer may keep, a success or an admitted refusal, is staged in the session store, completed with the seller-signed
// `x-dacs-session-answer` proof (seller-session-answer.mjs), and only then returned for the HTTP handler to write. Every other
// refusal is an unsigned SellerTransportError that leaves the buyer nothing to keep. Nothing here writes HTTP or signs by itself.
import { randomBytes } from 'node:crypto';
import * as sdk from '@kynesyslabs/dacs';
import { admitRawJson, canonicalize, isCanonicalClaimReference, isCanonicalJobId, isIdentityBundle, sameCanonicalClaimIdentity, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, WireError, inspectListingTerms, verifySellerSessionDelegation } from '@kynesyslabs/dacs/wire';
import { readStopPredicate } from '../kill-switch.mjs';
import { assertNewText } from '../util/combining.mjs';
import { addressForClaim } from './demos-claims.mjs';
import { normalizeDemAmount, purchaseSupport, verifyComponent } from './listing.mjs';
import { listingPin } from './purchase-protocol.mjs';
import { twoSidedChallenge } from './seller-challenge-ledger.mjs';
import { bundleAuthentic, scopeTermsProblem } from './seller-context-route.mjs';
import { delegatedCommandRoutes } from './seller-delegated-capabilities.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import { matchesRange, rangeEndAllowed, sellerRangeScope } from './seller-range-scope.mjs';
import { bindSellerReplies, createSellerReplies } from './seller-replies.mjs';
import { createJobLook } from './seller-request-places.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import { createStartShare } from './seller-start-share.mjs';
import { completeSessionAnswer } from './seller-session-answer.mjs';
import { SELLER_CONTEXT_SCOPE_KEYS, SELLER_RFQ_CHALLENGE_SCOPE_KEYS, SellerTransportError, sellerContextScopeHash } from './seller-transport-auth.mjs';

const { refuse: refuseUnsigned, exactKeys, isPlainObject, isRequestId } = delegatedSessionRows;
// The unsigned 503 for a store or session failure the buyer cannot act on; the failure stays on the error as its cause.
const unavailable = (cause) => { throw new SellerTransportError('seller_session_unavailable', 503, cause === undefined ? undefined : { cause }); };
const SESSION_BEGIN_PATH = '/dacs/v1/sessions/begin';
const SESSION_BOOTSTRAP_PATH = '/dacs/v1/sessions/bootstrap';
const SESSION_IDENTITY_PATH = '/dacs/v1/sessions/identity';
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
// The bootstrap and identity bodies' members: each of `strings` a string, each of `records` a record.
const BOOTSTRAP_BODY = Object.freeze({ strings: ['requestId', 'claim'], records: ['scope', 'delegation'] });
const IDENTITY_BODY = Object.freeze({ strings: ['requestId', 'claim', 'sessionNonce'], records: ['scope', 'delegation', 'buyerIdentityBundle'] });
// The internal context challenge request's random nonce, in bytes.
const INTERNAL_NONCE_BYTES = 24;
// The wire refusals that bootstrap and identity answer with their own code and status. Any other WireError, or one of these with
// another status, is left for the HTTP handler to answer as 503 seller_session_unavailable.
const NAMED_WIRE_REFUSALS = Object.freeze({
  peer_delegation_invalid: 401, peer_delegation_signature_invalid: 401, peer_signature_invalid: 401, peer_delegation_expired: 408, peer_expired: 408,
  peer_delegation_mismatch: 409, tp1_profile_missing: 409, tp1_profile_revision_missing: 409, tp1_profile_revision_unknown: 409, tp1_profile_mismatch: 409,
  tp1_participant_profile_mismatch: 500, tp1_authority_required: 500, tp1_connection_unverified: 500, tp1_binding_required: 500, tp1_local_binding_changed: 500,
  wire_input_invalid: 500,
});
// How each route reads the job and buyer of its admitted body; they bind its refusal row and count against that job's refusals.
const REFUSAL_BINDINGS = Object.freeze({
  [SESSION_BEGIN_PATH]: (body) => ({ jobId: body.scope.jobId, buyer: body.scope.buyer }),
  [SESSION_BOOTSTRAP_PATH]: (body) => ({ jobId: body.scope.jobId, buyer: body.scope.buyer }),
  [SESSION_IDENTITY_PATH]: (body) => ({ jobId: body.scope.jobId, buyer: body.scope.buyer }),
});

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
function admitBeginBody(rawBody, body, time, twoSided, range) {
  const invalid = () => refuseUnsigned('seller_session_request_invalid', 400);
  if (!exactKeys(body, BEGIN_KEYS) || !isCanonicalBody(rawBody, body) || !isRequestId(body.requestId) || !exactKeys(body.scope, SCOPE_KEYS)) invalid();
  // The HTTP handler has refused new text over the limit; an ordinary begin saved before the limit is repeated as it was.
  try { if (twoSided) assertNewText(body); } catch { invalid(); }
  const { scope, challengeScope } = body, { expiresAt } = scope;
  if (!isCanonicalClaimReference(scope.buyer) || !isCanonicalJobId(scope.jobId) || scope.agreementHash !== null || typeof scope.route !== 'string'
    || !SCOPE_ROUTE.test(scope.route) || !Number.isSafeInteger(expiresAt) || expiresAt <= time
    || expiresAt > time + DACS_SELLER_HTTP_LIMITS.maxDelegationLifetimeMs) invalid();
  if (range && (!matchesRange(range, scope) || !rangeEndAllowed(range, expiresAt, time))) invalid();
  let challengeHash = null;
  try { challengeHash = exactKeys(challengeScope, range ? SELLER_RFQ_CHALLENGE_SCOPE_KEYS : CHALLENGE_SCOPE_KEYS) ? sellerContextScopeHash(challengeScope) : null; } catch { /* refused below */ }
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

// A bootstrap or identity body with exactly the members of `form`, sent as its own canonical bytes; otherwise 409 peer_body_invalid.
// A request ID that is a string but not a valid ID is refused by the session store's reservation, as it is for begin.
function admitRouteBody(rawBody, body, { strings, records }) {
  if (!exactKeys(body, [...strings, ...records]) || !isCanonicalBody(rawBody, body)
    || strings.some((key) => typeof body[key] !== 'string') || records.some((key) => !isPlainObject(body[key]))) refuseUnsigned('peer_body_invalid', 409);
}

// A named wire refusal with its own status, as the SellerTransportError of that code and status; any other error unchanged.
const asTransportError = (error) => (error instanceof WireError && NAMED_WIRE_REFUSALS[error.code] === error.status
  ? new SellerTransportError(error.code, error.status) : error);
// `handler` with each named wire refusal it throws converted to a SellerTransportError, so the HTTP handler answers its code.
const guarded = (handler) => async (input) => {
  try { return await handler(input); } catch (error) { throw asTransportError(error); }
};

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
 * handle, public `sessions`, host lease, Listing-pinned `publicEndpoint`, seller clock `now`, context challenge route `context`
 * (its `challengeOnWire`) and capability store (`sellerCapabilityStore(internals)`). Returns the frozen
 * `{ counterparty, jobOf, handlers: { [path]: async ({ rawBody, body, signal }) => { status, bodyBytes, proofHeader } } }`: each handler takes the exact
 * admitted body bytes, their parsed value and the connection's abort signal, and resolves with the staged answer and its proof
 * header, or throws an unsigned SellerTransportError refusal. One request at a time holds each request ID. The identity step mints
 * each capability with `delegatedCommandRoutes(commitOnSignature)` (default false: the nine routes); a non-boolean
 * `commitOnSignature` throws a TypeError. A begin whose order time is past `newOrdersUntil` (default none) is refused `context_generated_at`.
 * Once `now()` is past it, a begin with a new request ID is refused `seller_not_ready` (503) with nothing stored, and a stored one goes on.
 * A range has its own routes, and the seller clock takes the place of its order time.
 */
export function createDelegatedSessionRoutes({ twoSided = false, replies, listing, wire, store, internals, sessions, readBalance, maxStartsPerHour, hostLease, publicEndpoint, now, context, capabilityStore, commitOnSignature = false, newOrdersUntil = Infinity }) {
  const seller = listing.seller.identity.presentedBy, pin = listingPin(listing), range = sellerRangeScope(listing, seller, pin);
  if (Boolean(range) !== Boolean(wire.range) || (range && (!matchesRange(range, wire.range)
    || typeof wire.store?.challenges?.acceptedForEntry !== 'function'))) {
    throw new TypeError('a seller range needs its pinned transport and challenge ledger');
  }
  const support = range ? { kind: 'rfq', payee: addressForClaim(seller) } : purchaseSupport(listing);
  const allowedRoutes = delegatedCommandRoutes(commitOnSignature, range ? 'rfq' : 'fixed');
  // Before a price is agreed, the balance must cover the full signed band.
  const price = range ? normalizeDemAmount(inspectListingTerms(listing).range.upper) : support.price;
  const holdsPrice = async (buyer) => {
    const address = addressForClaim(buyer), balance = await readBalance(address);
    if (balance?.address !== address || typeof balance.balanceOs !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(balance.balanceOs)) unavailable();
    return BigInt(balance.balanceOs) >= BigInt(price.amountOs);
  };
  // Only two-sided starts wait for their share, so an ordinary caller may leave the limit out.
  const starts = twoSided || maxStartsPerHour !== undefined ? createStartShare({ db: internals.db, now, holdsPrice, maxStartsPerHour }) : null;
  const ordinaryStarts = twoSided ? createStartShare({ db: internals.db, now, holdsPrice, maxStartsPerHour, paced: false }) : null;
  const inFlight = new Set();
  const complete = (path, requestId, requestBytes) => completeSessionAnswer({ internals, store, lease: hostLease, wire, publicEndpoint, path, requestId, requestBytes, now, twoSided });

  // A completed or answer-pending row is completed (or replayed) and returned; a reserved row held by an unfinished request is refused
  // as in flight; any other reserved row is null, for the calling route to resume.
  const serveStoredRow = async (row, { path, requestId, requestBytes, inFlight: held }) => {
    if (row.state !== 'reserved') return complete(path, requestId, requestBytes);
    if (held.has(requestId)) refuseUnsigned('seller_session_request_in_flight', 503);
    return null;
  };

  const refusalArgs = ({ path, requestId, requestBytes, row, request, status, code, delegationExpiresAt }) => {
    const { jobId, buyer } = refusalBinding(path, requestBytes);
    return { seller, requestId, route: path, bodyHash: sha256Hex(requestBytes), jobId, buyer, request, status, code,
      ...(path === SESSION_BEGIN_PATH ? {} : { delegationExpiresAt }), message: store.REFUSAL_MESSAGES[code], expectedRevision: row.revision, lease: hostLease };
  };
  const stageAdmittedRefusal = async (input) => {
    const { path, requestId, requestBytes } = input;
    try {
      store.stageRefusalAnswer(refusalArgs(input));
    } catch (error) {
      if (error?.code === 'seller_session_refusal_capacity') refuseUnsigned(error.code, 503);
      unavailable(error);
    }
    return complete(path, requestId, requestBytes);
  };

  // Once the host's own time is past the last one for new orders, refuses a request ID with no stored row, a new order. A stored one
  // goes on. The begin route calls it in the same synchronous turn as the reservation.
  const assertTakesOrder = (requestId) => {
    if (!context.orderRefusal && now() <= newOrdersUntil) return;
    let stored;
    try { stored = store.readAnswerRow({ seller, requestId, lease: hostLease }); } catch (error) { unavailable(error); }
    if (stored === null) {
      context.orderRefusal?.();
      refuseUnsigned('seller_not_ready', 503);
    }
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
    const problem = scopeTermsProblem(challengeScope, null, { seller, pin, support, now, newOrdersUntil });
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

  // Nothing is written before the reservation: a stopped host, a malformed body, an unauthenticated proof and a new order past the last
  // time for one are refused unsigned.
  const handleBegin = async ({ rawBody, body, signal }) => {
    if (readStopPredicate(wire.stopped).stopped) refuseUnsigned('seller_stopped', 503);
    admitBeginBody(rawBody, body, now(), twoSided, range);
    if (range && scopeTermsProblem(body.challengeScope, null, { seller, pin, support, now, newOrdersUntil: Infinity })) refuseUnsigned('peer_context_mismatch', 409);
    if (!proofAuthentic(body)) refuseUnsigned('seller_session_proof_invalid', 401);
    assertOpen(signal);
    const { requestId } = body;
    assertTakesOrder(requestId);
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

  // The begin row holding the body's job under its session claim, with a body scope equal to the stored one; a claim or job no begin
  // row holds is 409 peer_context_mismatch, and the store refuses a different scope as a conflict.
  const readFrozen = (body) => store.readFrozenBegin({ seller, jobId: body.scope.jobId, claim: body.claim, scope: body.scope, lease: hostLease })
    ?? refuseUnsigned('peer_context_mismatch', 409);

  // The members a bootstrap or identity answer records from the begin row it builds on.
  const beginIdentity = ({ scope }) => ({ jobId: scope.jobId, buyer: scope.buyer, seller, listingPin: pin, contextScopeHash: scope.contextScopeHash });

  // Reserves the request ID or finds its row, then reads the row in the same synchronous turn: a staged row is completed or replayed,
  // and a reserved row no unfinished request holds is run, from its own revision, by `resume(row)` under this request's claim.
  const reserveRoute = async ({ path, body, rawBody, signal, frozen, delegationHash }, resume) => {
    assertOpen(signal);
    const { requestId } = body, bodyHash = sha256Hex(rawBody);
    let claimed = false;
    try {
      store.reservePreCapability({ seller, jobId: frozen.scope.jobId, buyer: frozen.scope.buyer, requestId, route: path, bodyHash, delegationHash, scope: frozen.scope,
        scopeHash: frozen.scopeHash, challengeScope: frozen.challengeScope, lease: hostLease });
      const row = store.readAnswerRow({ seller, requestId, lease: hostLease });
      if (row?.route !== path || row.bodyHash !== bodyHash) refuseUnsigned('seller_session_row_invalid', 503);
      const stored = await serveStoredRow(row, { path, requestId, requestBytes: rawBody, inFlight });
      if (stored !== null) return stored;
      claimed = claimRequestId(inFlight, requestId);
      if (!claimed) refuseUnsigned('seller_session_request_in_flight', 503);
      return await resume(row);
    } finally {
      if (claimed) inFlight.delete(requestId);
    }
  };

  // Stages `code` as the signed 409 refusal of the reserved `row` this request holds, naming the begin row's job, parties, Listing
  // pin and context hash.
  const routeRefusal = (code, { path, body, rawBody, frozen, row, delegationExpiresAt }) => ({
    path, requestId: body.requestId, requestBytes: rawBody, row, delegationExpiresAt,
    request: sessionRequest(path, body.requestId, sha256Hex(rawBody), beginIdentity(frozen)), status: 409, code,
  });
  const stageRefusal = (code, held) => {
    assertOpen(held.signal);
    return stageAdmittedRefusal(routeRefusal(code, held));
  };
  // Stages `error` when it is a refusal whose code a refusal row may store; rethrows anything else.
  const refuseOrRethrow = (error, held) => {
    if (!(error instanceof SellerTransportError) || !Object.hasOwn(store.REFUSAL_MESSAGES, error.code)) throw error;
    return stageRefusal(error.code, held);
  };

  // The verified payload of the body's wallet delegation, read from its canonical bytes against the host's own binding, parties,
  // Listing pin, job and clock; it must delegate to the body's session claim, or 409 peer_delegation_mismatch.
  const verifyDelegationOnce = async (body, frozen) => {
    const verified = await verifySellerSessionDelegation(Buffer.from(canonicalize(body.delegation), 'utf8'), { binding: wire.binding, local: wire.local(),
      buyer: frozen.scope.buyer, seller, listingPin: pin, jobId: frozen.scope.jobId, time: wire.now() });
    if (verified.sessionPublicKey !== addressForClaim(body.claim).slice(2) || (range && verified.expiresAt !== frozen.expiresAt)) refuseUnsigned('peer_delegation_mismatch', 409);
    return verified;
  };

  // The context challenge request for the begin row's stored challenge scope, signed with the session key under the buyer's
  // delegation, as the encoded envelope header with the exact challenge body bytes. It expires within the signed lifetime and no
  // later than the delegation; a header over the wire's limit is 500 peer_envelope_too_large.
  const internalChallenge = (frozen, verified, delegation) => {
    const rawBody = Buffer.from(canonicalize({ scope: frozen.challengeScope }), 'utf8');
    const request = { version: '1', kind: 'request', method: 'POST', path: DACS_SELLER_HTTP_PATHS.contextChallenge, bodyHash: sha256Hex(rawBody),
      jobId: frozen.scope.jobId, buyer: frozen.scope.buyer, seller, listingPin: pin, agreementHash: sellerContextScopeHash(frozen.challengeScope),
      nonce: randomBytes(INTERNAL_NONCE_BYTES).toString('base64url'), expiresAt: Math.min(wire.now() + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs, verified.expiresAt),
      profile: { ...wire.binding.profile } };
    const { signature } = internals.signDelegatedRequest({ jobId: frozen.scope.jobId, request, generation: 0, lease: hostLease });
    const header = Buffer.from(canonicalize({ payload: request, signature, delegation }), 'utf8').toString('base64url');
    if (header.length > DACS_SELLER_HTTP_LIMITS.maxHeaderLength) refuseUnsigned('peer_envelope_too_large', 500);
    return { header, rawBody, body: { scope: frozen.challengeScope } };
  };

  // A reserved bootstrap row this request holds: the context challenge, whose ledger issue stages the nonce answer in its own
  // transaction, then the completion. A refusal the challenge raises with a storable code is staged and signed.
  const resumeBootstrap = async (route, row, verified) => {
    const { body, rawBody, signal, frozen } = route;
    const request = sessionRequest(SESSION_BOOTSTRAP_PATH, body.requestId, sha256Hex(rawBody), beginIdentity(frozen));
    const requestBase = Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'nonce' && key !== 'expiresAt'));
    try {
      const { jobId, buyer } = frozen.scope;
      const issue = async (assertActive) => {
        assertOpen(signal);
        if (range && readFrozen(body).scopeHash !== frozen.scopeHash) refuseUnsigned('peer_context_mismatch', 409);
        const challenge = internalChallenge(frozen, verified, body.delegation);
        const stageAnswer = store.bootstrapAnswerOnIssue({ seller, requestId: body.requestId, requestBase, delegationExpiresAt: verified.expiresAt,
          expectedRevision: row.revision, lease: hostLease });
        assertOpen(signal);
        await context.challengeOnWire(wire, { ...challenge, method: 'POST', path: DACS_SELLER_HTTP_PATHS.contextChallenge, onOpened: () => {},
          onIssueWithin: (answer, db) => { assertActive(); assertOpen(signal); return stageAnswer(answer, db); } });
      };
      // reservePreCapability bound this exact verified delegation to the saved
      // bootstrap row. A host setting cannot turn a TP-1 start into a paced one;
      // on a two-sided host it still passes funding and hourly checks before issuing a place.
      if (twoSidedProfile(verified.profile)) await starts.run({ jobId, buyer }, issue);
      else if (ordinaryStarts) await ordinaryStarts.run({ jobId, buyer }, issue);
      else await issue(() => {});
    } catch (error) {
      return refuseOrRethrow(error, { ...route, row, delegationExpiresAt: verified.expiresAt });
    }
    assertOpen(signal);
    return complete(SESSION_BOOTSTRAP_PATH, body.requestId, rawBody);
  };

  // Whether the delegation's payload names, in canonical spelling, another buyer, seller or Listing pin than the begin row's. Its
  // signature was checked by the scope entry. The host's authority is asked only inside a scope that names this seller and
  // Listing and the job's buyer, so the verifier would answer such a delegation with its own authority code before the mismatch.
  const delegatesElsewhere = ({ payload }, frozen) => isPlainObject(payload)
    && ([['buyer', frozen.scope.buyer], ['seller', seller]].some(([key, own]) => isCanonicalClaimReference(payload[key]) && !sameCanonicalClaimIdentity(payload[key], own))
      || (isPlainObject(payload.listingPin) && canonicalize(payload.listingPin) !== canonicalize(pin)));

  // Nothing is written before the reservation: a malformed body, a claim or scope no begin row holds and a delegation that does not
  // verify are refused unsigned. The host's authority names a job's buyer only inside a bootstrap scope or once the job is admitted,
  // so the request's scope is entered on the buyer wallet's signed delegation before it is verified, and ends with the request.
  const handleBootstrap = async ({ rawBody, body, signal }) => {
    admitRouteBody(rawBody, body, BOOTSTRAP_BODY);
    const frozen = readFrozen(body);
    const scope = wire.bootstrap.enter(Buffer.from(canonicalize({ delegation: body.delegation }), 'utf8').toString('base64url'), DACS_SELLER_HTTP_PATHS.contextChallenge);
    try {
      if (delegatesElsewhere(body.delegation, frozen)) refuseUnsigned('peer_delegation_mismatch', 409);
      const verified = await verifyDelegationOnce(body, frozen);
      const route = { path: SESSION_BOOTSTRAP_PATH, body, rawBody, signal, frozen, delegationHash: store.delegationDigest(body.delegation) };
      return await reserveRoute(route, (row) => resumeBootstrap(route, row, verified));
    } finally {
      scope.end();
    }
  };

  // The delegation stored by the bootstrap that issued the body's nonce. The body must present that same delegation, compared by
  // digest and expiry without verifying it again, before the stored expiry: 409 peer_delegation_mismatch, 408 peer_delegation_expired.
  const boundDelegation = (body, frozen) => {
    const bound = capabilityStore.readBootstrapDelegation({ jobId: frozen.scope.jobId, nonce: body.sessionNonce, lease: hostLease });
    if (store.delegationDigest(body.delegation) !== bound.delegationHash || body.delegation.payload.expiresAt !== bound.delegationExpiresAt) {
      refuseUnsigned('peer_delegation_mismatch', 409);
    }
    if (bound.delegationExpiresAt <= now()) refuseUnsigned('peer_delegation_expired', 408);
    return bound;
  };

  // The ledger and the session use are consumed together with a refusal. A prior use keeps its own result.
  const resumeIdentity = async (route, row, bound) => {
    const { body, rawBody, signal, frozen } = route, bundle = body.buyerIdentityBundle, held = { ...route, row, delegationExpiresAt: bound.delegationExpiresAt };
    const { sessionNonce: nonce, requestId } = body, ledger = wire.store.challenges;
    // A price range is checked like a two-sided start; an ordinary order keeps its own form.
    const directed = twoSidedChallenge(internals.db, frozen.scope.jobId) || Boolean(range);
    if (!directed) {
      if (!bundleAuthentic(bundle)) refuseUnsigned('buyer_bundle_unauthenticated', 409);
      if (!sameCanonicalClaimIdentity(bundle.presentedBy, frozen.scope.buyer)) return stageRefusal('peer_context_mismatch', held);
    }
    if (directed && bundle.sessionNonce !== nonce) refuseUnsigned('seller_session_presentation_invalid', 400);
    const presentation = canonicalize(bundle), identity = beginIdentity(frozen);
    const useUpAndRefuse = (code, ledgerCode) => {
      assertOpen(signal);
      const input = { nonce, jobId: identity.jobId, buyer: bundle.presentedBy, challengeScopeHash: identity.contextScopeHash,
        presentationHash: sha256Hex(presentation), path: 'context' };
      try {
        const consume = store.consumeUseOnAttempt({ jobId: identity.jobId, nonce, consumedBy: requestId, lease: hostLease, refusal: refusalArgs(routeRefusal(code, held)) });
        ledger.attempt(input, (answer, db) => {
          consume(answer, db);
          if (answer.kind === 'validate' && !ledger.recordFailedWithin(answer.owner, nonce, ledgerCode)) unavailable();
        });
      } catch (error) {
        if (error?.code === 'seller_session_refusal_capacity') refuseUnsigned(error.code, 503);
        if (error?.code !== 'seller_session_request_conflict') unavailable(error);
        return stageRefusal(code, held);
      }
      return complete(SESSION_IDENTITY_PATH, requestId, rawBody);
    };
    if (directed) {
      if (isIdentityBundle(bundle) && !sdk.isSupportedKind(bundle)) return useUpAndRefuse('unsupported', 'unsupported');
      const proved = sdk.checkPresentation(bundle, { nonce, for: { subject: bundle.presentedBy } });
      if (!proved.ok) refuseUnsigned('buyer_bundle_unauthenticated', 409);
      if (!sameCanonicalClaimIdentity(bundle.presentedBy, frozen.scope.buyer)) return useUpAndRefuse('peer_context_mismatch', 'context_challenge_mismatch');
    }
    const matches = (entry) => entry?.state === 'issued' && entry.jobId === identity.jobId
      && entry.buyer === identity.buyer && entry.challengeScopeHash === identity.contextScopeHash;
    const issued = directed ? ledger.retained(nonce) : null;
    if (directed && !matches(issued)) return useUpAndRefuse('seller_session_request_conflict', 'context_challenge_expired');
    const request = sessionRequest(SESSION_IDENTITY_PATH, body.requestId, sha256Hex(rawBody), { ...identity, nonce: body.sessionNonce, expiresAt: bound.delegationExpiresAt });
    assertOpen(signal);
    try {
      const minted = capabilityStore.mintCapability({ store, jobId: identity.jobId, nonce: body.sessionNonce, presentationHash: sha256Hex(presentation),
        presentationBytes: Buffer.from(presentation, 'utf8'), scope: { ...identity, allowedRoutes, expiresAt: frozen.expiresAt },
        verifiedEndpoint: publicEndpoint, requestId: body.requestId, request, expectedRevision: row.revision, lease: hostLease });
      // The staged answer carries the bearer; the completion reads it from the store, so this copy is cleared.
      minted.bodyBytes.fill(0);
    } catch (error) {
      if (directed && error?.code === 'seller_session_request_conflict' && (issued.expiresAt <= now() || !matches(ledger.retained(nonce)))) {
        return useUpAndRefuse(error.code, 'context_challenge_expired');
      }
      return refuseOrRethrow(error, held);
    }
    assertOpen(signal);
    return complete(SESSION_IDENTITY_PATH, body.requestId, rawBody);
  };

  // Nothing is written before the reservation: a malformed body, a claim or scope no begin row holds, and a nonce or delegation
  // that no completed bootstrap of the job stored are refused unsigned.
  const handleIdentity = async ({ rawBody, body, signal }) => {
    admitRouteBody(rawBody, body, IDENTITY_BODY);
    const frozen = readFrozen(body);
    const bound = boundDelegation(body, frozen);
    const route = { path: SESSION_IDENTITY_PATH, body, rawBody, signal, frozen, delegationHash: bound.delegationHash };
    return reserveRoute(route, (row) => resumeIdentity(route, row, bound));
  };

  const replyOptions = { internals, capabilityStore, hostLease, wire, publicEndpoint, now, messageLimit: context?.messageLimit };
  const { handler, counterparty } = replies ? bindSellerReplies(replies, replyOptions) : createSellerReplies(replyOptions);
  const jobOf = createJobLook({ db: internals.db, now }, DACS_SELLER_SESSION_PATHS);
  return Object.freeze({ counterparty, jobOf, nextStartFreeInMs: twoSided ? starts.nextFreeInMs : undefined, handlers: Object.freeze({ [SESSION_BEGIN_PATH]: handleBegin, [SESSION_BOOTSTRAP_PATH]: guarded(handleBootstrap),
    [SESSION_IDENTITY_PATH]: guarded(handleIdentity), [DACS_SELLER_SESSION_PATHS.replies]: handler }) });
}
