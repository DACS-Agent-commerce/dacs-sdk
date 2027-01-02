// What a signed request on `./wire` is checked against, and what an answer must pass before it is stored.
// The retained Agreement or draft, its parties and the kept TP-1 tuple are the host's own records: nothing here
// takes them from the request, except the one exchange-only record for a job the host holds nothing for.
// The operator's network, store, clock and agent reach the signed routes only through one wire context (createWireContext).
import { types } from 'node:util';
import { contentHash, createFixedPriceAgreementSigningPlan } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, WireError, admitWireArtifact, admitWireResponseBody, authorizeWireRequest, checkWireRequest, inspectWireOperation, isReadRoute, openWireEnvelope, signWireResponse, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { profileGate } from '@kynesyslabs/dacs/ingress/v1';
import { writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { heldJobRefusal, isHex64, savedRequestFor } from './seller-saved-request.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import { createAnswerSigners } from './answer-signers.mjs';
import { boundedCall } from './bounded-call.mjs';
import { effectBoundaryBinding } from './effect-boundary.mjs';
import { isSmallOrderPublicKey } from './demos-claims.mjs';
import { endExitedPaymentAttempt } from './payment-attempts.mjs';
import { PAYMENT_SUSPENSION } from './payment-suspension.mjs';
import { checkStoredSuspension } from './stored-payment-suspension.mjs';
import { paymentTxHash } from './seller-agent.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { endWireAttempt } from './seller-http.mjs';
import { plannedStateRecords } from './seller-planned-agreement.mjs';
import { SELLER_EFFECT_ROUTES } from './seller-effect-routes.mjs';
import { recordPaymentRefusal } from './refused-payment-reports.mjs';
import { sellerRangeScope } from './seller-range-scope.mjs';
import { requestNonceKey } from './seller-reservation-accounting.mjs';
import { SellerTransportError, sellerStoreInternals, validateBody } from './seller-transport-auth.mjs';

// The routes that continue a committed purchase: the wire admits them only on the purchase's commitment, Agreement and Listing.
const CONTINUING_PATHS = Object.freeze([DACS_SELLER_HTTP_PATHS.payments, DACS_SELLER_HTTP_PATHS.bundleRequest, DACS_SELLER_HTTP_PATHS.bundleCountersignature, DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]);
const COMMITMENT_RECEIPT_TIMEOUT_MS = 10000;

/**
 * The routes the wire opens and signs. `commitments/signature` is one only where the handler mounts it (`commitOnSignature`);
 * the context step is served by `handleContext`, and the challenge is opened by `challengeOnWire` (it has no Agreement and no
 * journal), not through this list.
 */
export const WIRE_ROUTE_PATHS = Object.freeze([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.state, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature, ...CONTINUING_PATHS]);
// The routes that start or commit a purchase carry the host's own `allocated` flag (false unless the purchase holds a live allocation).
const STAGE_PATHS = new Set([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]);
// The contexts createWireContext made, each with the agent it was made for: the handler takes no other, and
// only for that agent.
const wireContexts = new WeakMap();

const partyClaim = (artifact, role) => artifact.parties?.find((party) => party?.role === role)?.primaryClaim;
const retainedRecord = (path, { jobId, agreementHash, buyer, seller }) => ({ jobId, agreementHash, buyer, seller, ...(STAGE_PATHS.has(path) ? { allocated: false } : {}) });
const retainedByArtifact = (path, artifact) => ({ retained: retainedRecord(path, { jobId: artifact.jobId, agreementHash: contentHash(artifact), buyer: partyClaim(artifact, 'buyer'), seller: partyClaim(artifact, 'seller') }), artifacts: [artifact] });

const CLAIM_PREFIX = 'did:demos:agent:';
const isSmallOrderClaim = (claim) => isSmallOrderPublicKey(Buffer.from(claim.slice(CLAIM_PREFIX.length), 'hex'));

/**
 * The wire verifies a signature by any key, and a small-order key verifies a constant signature for every message: such a
 * key never authenticates a request or a delegation. Throws `peer_signature_invalid` 401 (or its delegation form) for an
 * opened request whose buyer key signed a delegation, or whose signing key signed the request, is one.
 */
function assertNoSmallOrderSigner({ payload, delegation }) {
  if (delegation !== null && isSmallOrderClaim(payload.buyer)) throw new SellerTransportError('peer_delegation_signature_invalid', 401);
  if (isSmallOrderClaim(delegation === null ? payload.buyer : `${CLAIM_PREFIX}${delegation.payload.sessionPublicKey}`)) throw new SellerTransportError('peer_signature_invalid', 401);
}

/** The draft an initial proposal carries, derived as its signing plan does. Throws `peer_proposal_invalid` 422 for a draft the plan refuses. */
function initialDraft(body) {
  try { return createFixedPriceAgreementSigningPlan(body?.proposal?.plan?.draft).draft; } catch (cause) { throw new SellerTransportError('peer_proposal_invalid', 422, { cause }); }
}

/**
 * What the host retained for the request's job, for `checkWireRequest`: `{ retained, artifacts, held }` from the agent's retained
 * plan or Agreement (`held`), or from the draft an initial proposal itself carries. `null` when the host holds nothing for the job
 * (never for a proposal). With capacity, `allocated` requires a live allocation and a successful settled context.
 * Throws `peer_proposal_invalid` for an initial proposal whose draft cannot be derived.
 */
function retainedFor(agent, { path, request, body }, { store, capacity } = {}) {
  const known = agent.transportAgreementOf(request.jobId);
  const records = known !== null ? { ...retainedByArtifact(path, known), held: true }
    : path === DACS_SELLER_HTTP_PATHS.proposals ? { ...retainedByArtifact(path, initialDraft(body)), held: false } : null;
  if (records !== null && capacity !== undefined && STAGE_PATHS.has(path)) {
    const { buyer, seller } = records.retained;
    records.retained.allocated = capacity.retainedAllocated({ jobId: request.jobId, buyer, seller, listingPin: agent.listingPin,
      route: path, stageAuthorized: contextSettledAsSuccess(store, request.jobId) });
  }
  return records;
}

// The host's accepted context settled with a validated result.
function contextSettledAsSuccess(store, jobId) {
  const found = sellerStoreInternals(store).db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
  const row = found ? JSON.parse(found.record) : null;
  return row?.state === 'settled' && row.contextOutcome === 'success';
}

/**
 * The continuation inputs `checkWireRequest` takes on a continuing route: the job's durable commitment and Agreement texts,
 * each admitted anew by the wire (an admission mark is never saved, so a restart admits again), and `signedListing`, the
 * host's own Listing as its admission returned it. Values are passed on uncloned. Returns a null commitment, which the wire
 * refuses, when the agent retains none. Throws the wire's artifact refusal for a missing or malformed retained text.
 */
function continuationFor(agent, { request }, signedListing) {
  const evidence = agent.continuationEvidenceOf(request.jobId);
  if (evidence === null) return { commitment: null, agreement: null, signedListing };
  return { commitment: admitWireArtifact(Buffer.from(evidence.commitmentText ?? '', 'utf8')), agreement: admitWireArtifact(Buffer.from(evidence.agreementText ?? '', 'utf8')), signedListing };
}

/**
 * `reader` with a deadline: a thrown error or a missed deadline is `commitment_unverified` 503 with its real cause. The wrapper
 * names the reader's own `chainIdentity`, so the wire still refuses a reader whose chain is not an own data property or that is a
 * Proxy: those are returned as given.
 */
function boundedReceiptReader(reader) {
  const chain = typeof reader === 'function' && !types.isProxy(reader) ? Object.getOwnPropertyDescriptor(reader, 'chainIdentity') : undefined;
  if (chain === undefined || !Object.hasOwn(chain, 'value')) return reader;
  const bounded = async (...args) => {
    try { return await boundedCall(() => reader(...args), { timeoutMs: COMMITMENT_RECEIPT_TIMEOUT_MS }); } catch (cause) { throw new WireError('commitment_unverified', 503, undefined, cause); }
  };
  return Object.assign(bounded, { chainIdentity: chain.value });
}

/**
 * Admit the exact text of an answer before it is stored: valid UTF-8, and a JSON object the wire will sign.
 * Returns the same text. Throws `outgoing_body_rejected` 500 with the wire's own error as its cause.
 */
function admitAnswerText(text) {
  try {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.toString('utf8') !== text) throw new TypeError('the answer text is not valid UTF-8');
    admitWireResponseBody(bytes);
  } catch (cause) { throw new WireError('outgoing_body_rejected', 500, undefined, cause); }
  return text;
}

/**
 * The one wire context of a seller, and the only place operator code becomes callable for the signed routes: `local()` is
 * `tp1Network.connection()` called on `tp1Network`, `tuple(jobId)` the tuple the store keeps for a job, `now()`, `ready()`
 * and `retainedFor` the agent's retained records, `continuationFor` a continuing route's commitment, Agreement and
 * `signedListing`; `binding` (whose authority reader carries its own deadline), `signer`, `journal`, `store` (the raw transport
 * store, which backs accounting and retained purchases), `reservations` (the reservation coordinator every effect route reserves
 * through), `completion` (the completion port that ends the attempts it issued), `readCommitmentReceipt` and `requireDelegation` are
 * values. `admitPresentation(input)` is the agent's first admission of a presentation (its Listing revocation check and profile
 * admission), which the context route's validation calls; it is `null` for an agent without one. `stopped()` is the host's stop
 * check, which every handler requires: the effect routes and the challenge route refuse `seller_stopped` while it answers true. It is
 * `null` when none is given (a handler built over that context refuses construction), and a TypeError for anything but a function. `bindPlannedAgreementReader(reader)` is how
 * the context route gives the context one reader of a job's planned Agreement (once; a TypeError for a second or a non-function; it returns the reader), and
 * `plannedAgreementOf(jobId)` calls it, or answers null while none is bound. `bootstrap` is the
 * host's request-local bootstrap scopes (`createBootstrapScopes`), which the handler enters for each request before the wire opens it;
 * it is `null` when none is given, and then no scope is entered. `signer` is the seller key's roles (`claim`, `sign` and
 * `readOnlyAnswerSigner`) and `effectBoundary` the host's, built over `binding`: discovery, read answers and refusals are signed
 * by the read-only role (`readSigner(purpose, body, live, evidence)`, which passes the caller's `live` check, and a session answer's
 * `evidence`, to the role), and every other answer by the effect role inside a pass of the boundary (createAnswerSigners). Returns the
 * frozen context, the only `wire` option `createSellerHttpHandler` takes. Binds `store` to the signer's seller and the agent's Listing pin. Throws a TypeError
 * for a member of the wrong kind (a signer without the read-only role, or a boundary not built over `binding`, included), and an
 * Error when `store` already belongs to another seller or Listing.
 */
export function createWireContext({ binding, tp1Network, signer, effectBoundary, store, journal, ready, now, agent, requireDelegation, signedListing, readCommitmentReceipt, capacity, reservations, completion, stopped = null, bootstrap = null, policyDigest = null }) {
  const callables = [tp1Network?.connection, signer?.sign, signer?.readOnlyAnswerSigner, store?.bind, store?.purchaseProfile, store?.sessionTerminal, store?.reservationAccounting?.reserveAccounted, ready, now, agent?.transportAgreementOf, agent?.continuationEvidenceOf, readCommitmentReceipt];
  if (callables.some((member) => typeof member !== 'function') || typeof signer.claim !== 'string' || typeof requireDelegation !== 'boolean' ||
      [binding, journal].some((value) => value === null || typeof value !== 'object')) throw new TypeError('the wire context needs a binding, journal, signer roles, transport store, readiness, clock, retained Agreement scope, continuation evidence, commitment receipt reader and connection() of the right kinds');
  if (effectBoundaryBinding(effectBoundary) !== binding) throw new TypeError('the wire context\'s effectBoundary must be the host\'s, built over its binding');
  if (stopped !== null && typeof stopped !== 'function') throw new TypeError('the wire context\'s stop check must be a function');
  if (bootstrap !== null && typeof bootstrap?.enter !== 'function') throw new TypeError('the wire context\'s bootstrap scopes need enter()');
  if (policyDigest !== null && !isHex64(policyDigest)) throw new TypeError('the policy digest must be 64 lower-case hex characters');
  // The transport store belongs to one seller and Listing from its first bind on: a store made for another one is refused here.
  const range = sellerRangeScope(signedListing, signer.claim, agent.listingPin);
  if (range && typeof store.challenges?.acceptedForEntry !== 'function') throw new TypeError('a seller range needs the challenge ledger');
  store.bind({ seller: signer.claim, listingPin: agent.listingPin, ...(range && { kind: 'rfq', signedListing,
    transportAgreementOf: jobId => agent.transportAgreementOf(jobId), boundAgreementHashOf: jobId => agent.boundAgreementHashOf?.(jobId) }) }, binding.profile);
  const profileHolds = policyDigest === null || (!range && !twoSidedProfile(binding.profile)) ? 0 : sellerStoreInternals(store).countProfileHolds(agent, profileGate, signer.claim, { profile: binding.profile, policyDigest });
  if (profileHolds) writeDiagnosticLine(`PROFILE-JOB-HELD: ${profileHolds} open purchases need operator attention. New purchases are closed.`);
  // Set once by the context route; a state read before any session asks it for the draft the job's completed context plans.
  let readPlannedAgreement = null;
  const readSigner = (purpose, body, live, evidence) => signer.readOnlyAnswerSigner({ purpose, binding, local: tp1Network.connection(), body, live, evidence });
  const answers = createAnswerSigners({ roles: signer, effectBoundary, binding, local: () => tp1Network.connection() });
  const context = Object.freeze({ range, binding, signer, journal, store, reservations, completion, requireDelegation, readCommitmentReceipt, readSigner, answers, bootstrap, policyDigest, profileHolds,
    local: () => tp1Network.connection(), tuple: (jobId) => store.purchaseProfile(jobId), now: () => now(), ready: () => profileHolds === 0 && ready(),
    admitPresentation: typeof agent.admitSessionPresentation === 'function' ? (input) => agent.admitSessionPresentation(input) : null,
    stopped: stopped === null ? null : () => stopped(),
    retainedFor: (input) => retainedFor(agent, input, { store, capacity }), continuationFor: (input) => continuationFor(agent, input, signedListing),
    bindPlannedAgreementReader: (reader) => {
      if (typeof reader !== 'function' || readPlannedAgreement !== null) throw new TypeError('the wire context takes one planned Agreement reader, a function');
      readPlannedAgreement = reader;
      return reader;
    },
    plannedAgreementOf: (jobId) => (readPlannedAgreement === null ? null : readPlannedAgreement({ jobId })) });
  wireContexts.set(context, agent);
  return context;
}

/**
 * Open the signed request envelope under the host's binding, carrying no kept tuple, and refuse a small-order signer. A request
 * with an ordinary profile under a two-sided build opens only under the profile saved for its job; the caller's later check
 * compares every request with that saved profile again. Calls
 * `onOpened(request)` as soon as the envelope is verified, so a refusal after it can be signed. Returns the opened envelope.
 * Throws the wire's own refusal for the envelope, or `peer_signature_invalid` / `peer_delegation_signature_invalid` (401).
 */
export async function openWireRequest(wire, header, onOpened) {
  const opened = await openWireEnvelope(header, 'request', { binding: wire.binding, local: wire.local(), purchaseProfile: null, savedProfileOf: wire.tuple, requireDelegation: wire.requireDelegation });
  assertNoSmallOrderSigner(opened);
  onOpened(opened.payload);
  return opened;
}

/**
 * Open and admit one signed request on a wire route, in the wire's order: the envelope, the job's kept tuple, the exchange
 * and the retained parties, then the tuple gate and the seller's body checks. The checked request's deferred reserve
 * rechecks current authority and expiry after accounting commits. Nothing is reserved here and the wire journal is never
 * written. Calls `onOpened(request)` as soon
 * as the envelope is verified, so a refusal after it can be signed. A stopped host (`wire.stopped()`) refuses an effect route
 * `seller_stopped` (503) right after the envelope opens.
 * Returns `{ checked, body, readbackOnly, recheck, retainedWork, delegation }`: the wire's checked request, the admitted body, whether only an
 * expired delegation authenticated the request, `recheck()`, which admits the same request again on a fresh clock for work that
 * follows without a reservation (a cached refresh), whether the host retains a purchase stage of this route for the job, and the delegation payload or null.
 * Records in `limits` the times the admitted request and its delegation expire, for the store calls that follow admission.
 * A state read of a job the agent holds no session for is admitted against the draft the job's completed context plans, when there is one.
 * Throws the wire's own refusal with its code, status and cause, `seller_stopped` 503, `peer_unknown_job` 404 for a job the host holds nothing for
 * (only after the exchange checks pass), `seller_source_unavailable` 503 for such a state read whose context cannot be read back (after the
 * same checks), `tp1_purchase_profile_mismatch` 500 (cause `missing`) for a held job with neither
 * a kept tuple nor a bound completed operation after retirement, PROFILE-JOB-HELD 503 for an open payment of any but an
 * ordinary order, or the seller's body refusal.
 */
async function admitWireRoute(wire, agent, limits, { header, method, path, rawBody, body, onOpened }) {
  const opened = await openWireRequest(wire, header, onOpened);
  const request = opened.payload;
  // KILL or the process stop flag refuses an effect route here, before readiness would answer it `seller_not_ready`.
  if (!isReadRoute(path)) {
    const stop = readStopPredicate(wire.stopped);
    if (stop.stopped) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
  }
  // An initial proposal whose draft cannot be derived is refused after the exchange checks, so that a prefix refusal keeps its own code.
  let records = null, invalidDraft = null, unreadablePlan = null;
  try { records = wire.retainedFor({ path, request, body }); } catch (error) {
    if (error?.code !== 'peer_proposal_invalid') throw error;
    invalidDraft = error;
  }
  // A state read of a job the agent holds no session for is admitted against the draft its completed context plans, if there is one.
  if (records === null && path === DACS_SELLER_HTTP_PATHS.state) {
    const planned = await wire.plannedAgreementOf(request.jobId);
    if (planned?.kind === 'present') records = plannedStateRecords(planned);
    else if (planned?.kind === 'unavailable') unreadablePlan = new SellerTransportError('seller_source_unavailable', 503, { cause: planned.cause });
  }
  // A job the host holds nothing for has no record to compare the request with. This one lets the exchange checks run and
  // grants nothing: the answer is the refusal or the 404 below, and it is never passed on to a route.
  const { retained, artifacts, held } = records ?? { retained: retainedRecord(path, request), artifacts: [], held: false };
  const kept = wire.tuple(request.jobId);
  // Each check reads the clock, readiness, kept tuple and continuation texts anew, so a later recheck is never a stale one.
  const check = () => ({ binding: wire.binding, local: wire.local(), purchaseProfile: wire.tuple(request.jobId), seller: wire.signer.claim, listingPin: agent.listingPin,
    method, path, rawBody, now: wire.now(), requireDelegation: wire.requireDelegation, ready: wire.ready(), requestJournal: wire.journal, retained, artifacts,
    ...(CONTINUING_PATHS.includes(path) ? { ...wire.continuationFor({ path, request }), readCommitmentReceipt: boundedReceiptReader(wire.readCommitmentReceipt) } : {}) });
  // Admission never publishes. Effect requests keep the wire's deferred reservation for accounting's step 7.
  const checked = await checkWireRequest(opened, check());
  if (invalidDraft !== null) throw invalidDraft;
  if (unreadablePlan !== null) throw unreadablePlan;
  if (records === null) throw new SellerTransportError('peer_unknown_job', 404);
  // Retirement removes the active purchase tuple. Only a completed operation whose journal
  // binds this request can replay without it; other held jobs still need their kept tuple.
  if (held && kept === null) {
    const internals = sellerStoreInternals(wire.store);
    const replayable = () => {
      const view = internals.slotReleasedForReplay(request.jobId) && !isReadRoute(path) ? inspectWireOperation(wire.journal, request) : null;
      return view?.state === 'completed' && view.binding === wireOperationBinding(request);
    };
    // An ordinary order gave its place back only after it ended. Its own completed answer replays without a second payment proof.
    if (!(internals.orderKind(request.jobId) === 'ordinary' && replayable())) {
      if (internals.heldWithoutProfile(request.jobId)) throw heldJobRefusal(request.jobId, line => {
        if (internals.db.prepare('INSERT OR IGNORE INTO kit_profile_holds VALUES (?, ?)').run(request.jobId, wire.now()).changes === 1) writeDiagnosticLine(line);
      });
      if (!replayable()) throw new SellerTransportError('tp1_purchase_profile_mismatch', 500, { cause: 'missing' });
    }
  }
  // A job whose retained work cannot be read is treated as retaining it: the early refusal below must not hide work the
  // agent has to reconcile, and unknown evidence keeps the attempt open as it does on the route itself.
  const retainsCommitmentWork = (jobId) => {
    try { return agent.retainsCommitmentWork?.(jobId) === true; }
    catch { return true; }
  };
  const retainedCommitmentWork = request.path === DACS_SELLER_HTTP_PATHS.commitmentSignature && retainsCommitmentWork(request.jobId);
  validateBody(request, checked.body, { retainedCommitmentWork, kind: wire.range ? 'rfq' : 'fixed' });
  limits.set(request, { request: request.expiresAt, delegation: opened.delegation?.payload.expiresAt ?? Infinity });
  return { checked, body: structuredClone(checked.body), readbackOnly: checked.readbackOnly, recheck: () => authorizeWireRequest(opened, check()), retainedWork: retained.allocated === true,
    delegation: opened.delegation?.payload ?? null, savedRequest: savedRequestFor(wire.policyDigest, opened, header) };
}

/**
 * The authenticator of the wire routes, in the shape the handler uses: `open` admits a request
 * (`{ body, read, readbackOnly(), recheck(), assertLive(), delegation }`; a read route reserves nowhere, an effect route reserves with the
 * request's tuple; `assertLive()` throws once the request or its delegation has expired), `sign` signs an answer under the tuple
 * kept for the job (`undefined` for a request that names another seller, which cannot be signed for: its refusal goes out
 * unsigned; for an opened payment request that has expired when the key would sign it throws `peer_expired` 408 and signs
 * nothing; a delegated command's final refusal comes with the key's `evidence` for it), `encode` admits the text a stored answer keeps, and `store` is the wire-effect adapter: it reserves through the
 * reservation coordinator and ends each attempt through the completion port. Deferred reserve rechecks expiry; an expired recovery
 * claim grants read-only work and settles no retry or null end, except a payment's: once its request is reserved, neither the
 * request's age nor its delegation's end stops the payment's work. `readbackOnly()` reads the clock each time too. Throws a TypeError
 * for a `wire` that createWireContext did not make, and an Error for one made for another agent than `agent`: its checks would read
 * one agent's records while the other serves the request.
 */
export function wireAuthenticator(wire, agent) {
  const madeFor = wireContexts.get(wire);
  if (madeFor === undefined) throw new TypeError('the wire option must be a createWireContext context');
  if (madeFor !== agent) throw new Error('the wire context must be made for the handler\'s agent');
  // A retained effect is claimed and settled inside the agent's job fence after asynchronous waits. Recovery is
  // read-only once the request or delegation expires, unless it is a payment's (`workLapse`). A request this authenticator did not
  // admit is expired.
  // An expiry once seen is kept, as the old guard's read-back set kept it: a clock that later reads earlier (a correction)
  // never makes the request live again.
  const limits = new WeakMap(), lapsed = new WeakMap(), admitted = new WeakMap();
  // A verified envelope can need a refusal before route admission. Archived lookups open no request here.
  const openedHere = new WeakSet();
  const reservations = new WeakMap(), claimed = new WeakSet();
  const lapse = (request) => {
    if (lapsed.has(request)) return lapsed.get(request);
    const at = wire.now(), admittedLimits = limits.get(request);
    if (admittedLimits === undefined || !Number.isSafeInteger(at) || at < 0) return 'peer_expired';
    const code = admittedLimits.delegation <= at ? 'peer_delegation_expired' : admittedLimits.request <= at ? 'peer_expired' : null;
    if (code !== null) lapsed.set(request, code);
    return code;
  };
  const expired = (request) => lapse(request) !== null;
  // The age and session end that stop work already reserved. A payment has none: the buyer has paid, so its age and its delegation
  // decide only whether `reserve` accepts it, and what stops its work is `owned` (lease, attempt, request hash and binding).
  const workLapse = (request) => (request.path === DACS_SELLER_HTTP_PATHS.payments ? null : lapse(request));
  const refuse = (code = 'peer_reconciliation_conflict', status = 503) => { throw new SellerTransportError(code, status); };
  // As the old store's guards did, proposal work ends with its context session; the session is read at each check, after the
  // agent's own waits, because accounting's start check cannot cover work that follows it. Other routes are not fenced by it.
  const sessionEnded = (request) => request.path === DACS_SELLER_HTTP_PATHS.proposals && wire.store.sessionTerminal(request.jobId);
  // Inspection fences a capability already issued by reserve(); it never grants permission to recover.
  const owned = (reservation) => {
    const kept = reservations.get(reservation);
    if (kept === undefined) return refuse();
    const view = inspectWireOperation(wire.journal, kept.request);
    const at = wire.now();
    if (view.state !== 'pending' || view.attempt !== kept.effect.attempt || view.requestHash !== wireRequestHash(kept.request) ||
        view.binding !== wireOperationBinding(kept.request) || !Number.isSafeInteger(at) || at < 0 || at >= kept.effect.leaseUntil) return refuse();
    return kept;
  };
  const finish = (reservation, status, text, { noEffect = false, retry = false, decision } = {}) => {
    const { receipt, request } = owned(reservation);
    if (!Number.isSafeInteger(status) || status < 200 || status > 599) return refuse('peer_response_invalid');
    if (noEffect && retry) return refuse('peer_store_conflict');
    // A route's row decides its end (`decision`). Otherwise a final 200 answer is the outcome and returns its route slot. A proven
    // no-effect answer and a retained answer that is not final yet (progress) end with no outcome: neither is a crash, so neither
    // spends a crash attempt, and the next request recovers at once and the agent reconciles first. Anything else is uncertain and
    // keeps the attempt open. Lease expiry or a proven payment holder exit spends one of the journal's crash attempts.
    endWireAttempt(wire.completion, receipt, decision ?? (retry || noEffect ? { kind: 'no-effect' }
      : status === 200 ? { kind: 'outcome', outcome: { status, text }, cleanup: 'route' } : { kind: 'open' }));
    if (request.path === DACS_SELLER_HTTP_PATHS.payments && noEffect && decision?.kind === 'no-effect' && status === 200) {
      const txHash = paymentTxHash(admitted.get(request).checked.body.txHash);
      recordPaymentRefusal(sellerStoreInternals(wire.store).db, request, receipt.effect.attempt, txHash, text);
    }
  };
  const store = Object.freeze({
    reserve: async (request) => {
      const { checked, retainedWork, savedRequest, wireBody, retainsCommitment } = admitted.get(request) ?? {};
      if (typeof checked?.reserve !== 'function') return refuse('peer_expired', 408);
      const assertCurrent = () => {
        const code = lapse(request);
        if (code !== null) return refuse(code, 408);
      };
      const current = { body: checked.body, wireBody, retainsCommitment, recoverPending: checked.recoverPending, reserve: () => { assertCurrent(); return checked.reserve(); } };
      if (request.path === DACS_SELLER_HTTP_PATHS.payments && openedHere.has(request)) {
        current.recoverPending = inspection => {
          if (inspection === null) return null;
          assertCurrent();
          const publish = endExitedPaymentAttempt(wire, agent, request, checked.body);
          return publish && (() => { assertCurrent(); return publish(); });
        };
      }
      const effect = await wire.reservations.reserveCoordinated({ checked: current, payload: request, route: request.path,
        operationId: wireOperationId(request), keepProfile: request.profile, savedRequest, retainedWork, answersCompletedAtCapacity: Object.hasOwn(SELLER_EFFECT_ROUTES, request.path),
        paymentTx: request.path === DACS_SELLER_HTTP_PATHS.payments ? paymentTxHash(checked.body.txHash) : null });
      if (effect.state === 'completed') {
        // A completed answer given at capacity skipped the journal's reservation, which is where an expired request is refused.
        const code = lapse(request);
        if (code !== null) return refuse(code, 408);
        return Object.freeze({ disposition: 'cached', ...effect.outcome });
      }
      const receipt = wire.completion.capture({ effect, key: requestNonceKey(request) });
      const reservation = Object.freeze({ disposition: effect.state === 'new' ? 'perform' : 'uncertain', effectKey: effect.operationId, leaseUntil: effect.leaseUntil });
      reservations.set(reservation, { effect, request, receipt });
      return reservation;
    },
    // The wire's reserve issued this recovery capability; claim it once inside the agent's job fence.
    claim: (reservation, request, { live = true } = {}) => {
      const kept = owned(reservation);
      if (kept.request !== request || reservation.disposition !== 'uncertain' || claimed.has(reservation)) return refuse();
      const canAct = live && workLapse(request) === null;
      // Read-only recovery is not fenced: it settles nothing and signs nothing.
      if (canAct && sessionEnded(request)) return refuse('seller_unavailable', 503);
      claimed.add(reservation);
      const check = () => {
        owned(reservation);
        const code = canAct ? workLapse(request) : null;
        if (code !== null) return refuse(code, 408);
        if (canAct && sessionEnded(request)) return refuse('context_session_terminal', 409);
      };
      const claim = Object.freeze({ ...reservation, live: canAct, check });
      reservations.set(claim, kept);
      claimed.add(claim);
      return claim;
    },
    reconcile: (reservation, request, status, text, options = {}) => {
      if (!claimed.has(reservation) || reservations.get(reservation)?.request !== request) return refuse();
      if (reservation.live === false && (options.retry || options.noEffect)) return refuse(lapse(request) ?? 'peer_expired', 408);
      finish(reservation, status, text, options);
    },
    finish,
    // A request's expiry stops its work, except an accepted payment's (`workLapse`).
    assertPending: (reservation) => {
      const { request } = owned(reservation);
      const code = workLapse(request);
      if (code !== null) return refuse(code, 408);
      if (sessionEnded(request)) return refuse('context_session_terminal', 409);
    },
    // The session check alone, for an answer written after its attempt ended: `assertPending` no longer holds then.
    assertSession: (request) => {
      if (sessionEnded(request)) return refuse('context_session_terminal', 409);
    },
  });
  return Object.freeze({
    store,
    encode: admitAnswerText,
    open: async (input) => {
      let opened = null;
      const { checked, body, readbackOnly, recheck, retainedWork, delegation, savedRequest } = await admitWireRoute(wire, agent, limits, { ...input, onOpened: (request) => { opened = request; openedHere.add(request); input.onOpened(request); } });
      const wireBody = input.path === DACS_SELLER_HTTP_PATHS.payments && delegation === null ? Buffer.from(input.rawBody).toString('utf8') : undefined;
      // The wire verified the Agreement and commitment. Check that the order still has both under the operation mutex.
      const retainsCommitment = opened.path === DACS_SELLER_HTTP_PATHS.payments
        ? () => agent.continuationEvidenceOf(opened.jobId) !== null : undefined;
      admitted.set(opened, { checked, retainedWork, savedRequest, wireBody, retainsCommitment });
      const assertLive = () => { const code = lapse(opened); if (code !== null) throw new SellerTransportError(code, 408); };
      return { body, read: isReadRoute(input.path), readbackOnly: () => readbackOnly || expired(opened), recheck, assertLive, delegation };
    },
    // Opens the seller's own attempt for a request it accepted before (`resumeAcceptedRequest`'s answer) with that request's body, in the
    // shape `open` answers. The request's age and its session decided its acceptance then and are not asked again; `reserve` goes through
    // the same accounting as a buyer's next request.
    reopen: ({ request, reserve, recoverPending }, body) => {
      limits.set(request, { request: Infinity, delegation: Infinity });
      admitted.set(request, { checked: { body, recoverPending, reserve: async () => reserve() }, retainedWork: false });
      return { body: structuredClone(body), read: false, readbackOnly: () => false, recheck: async () => {}, delegation: null };
    },
    sign: async (request, status, text, evidence) => {
      if (request.seller !== wire.signer.claim) return undefined;
      const signWith = (signer) => signWireResponse(request, status, text, { signer, binding: wire.binding, local: wire.local(), purchaseProfile: wire.tuple(request.jobId), now: wire.now() });
      // Both are asked again right before the key signs. Only a freshly opened request has admission deadlines: a replay-only lookup
      // signs against an archived envelope. Of a payment request that has expired, only the 408 that says so is signed.
      const assertUnexpired = () => {
        if (request.path !== DACS_SELLER_HTTP_PATHS.payments) return;
        if ((openedHere.has(request) || admitted.has(request)) && status !== 408 && request.expiresAt <= wire.now()) refuse('peer_expired', 408);
        // Both admitted and archived payment refusals need current evidence after the authority check.
        if (status === 503 && JSON.parse(text)?.result?.answer?.cause === PAYMENT_SUSPENSION.cause) {
          if (!checkStoredSuspension(request) && agent.paymentWithheldNeverInvoked?.(request.jobId) !== true) refuse('operation_uncertain', 503);
          if (admitted.has(request) && agent.retainsPaymentClaim?.(request.jobId, admitted.get(request).checked.body) !== true) refuse('operation_uncertain', 503);
        }
        if (!admitted.has(request)) return;
        // A running claim alone cannot settle a conflict. The seller must still retain a different payment.
        if (status === 409 && JSON.parse(text)?.result?.answer?.error === 'payment_already_recorded') {
          const claim = admitted.get(request).checked.body;
          if (agent.retainsPaymentWork(request.jobId) !== true || agent.retainsPaymentClaim(request.jobId, claim) !== false) refuse('operation_uncertain', 503);
        }
      };
      // Whether the progress answer is still wanted; a lost settlement credit throws.
      const live = () => {
        agent.assertSettlementCredit(request.jobId);
        if (wire.stopped() !== false) return false;
        assertUnexpired();
        return !admitted.has(request) || !expired(request);
      };
      // The read-only role refuses with what the check threw as its cause.
      try { return await wire.answers.signAnswer({ request, status, text, live, assertUnexpired, evidence }, signWith); } catch (error) { throw error?.cause?.code === 'peer_expired' ? error.cause : error; }
    },
  });
}
