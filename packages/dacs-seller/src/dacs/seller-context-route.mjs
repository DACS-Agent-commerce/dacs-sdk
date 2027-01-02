import { SELLER_REQUIREMENT } from '../devnet-demo/agreement-context.mjs';
import { classifyPurchase, isTp1WireProfile } from '@kynesyslabs/dacs/wire';
import { expectedEvaluations, indeterminateCredentials } from '@kynesyslabs/dacs';
import { MODULE_NAMES, signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
// Seller-owned Vet and Agreement context over the authenticated transport.
// Admission reserves two writes. Pre-payment writes still require exact
// seller approval. This is the kit's only context mode.
import { identityBundleHash, isCanonicalClaimReference, isCanonicalJobId, isIdentityBundle, sameCanonicalClaimIdentity, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, admitPreAgreementRequest, admitWireRequestBody, inspectWireOperation, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { buyerReadOptions } from './buyer-credential-read.mjs';
import { boundedCall } from './bounded-call.mjs';
import { KitOperationGuardError, kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { addressForClaim, isCanonicalEd25519Signature } from './demos-claims.mjs';
import { AGREEMENT_CONTEXT_SOURCE } from './agreement-context-consumer.mjs';
import { DEM_RAIL, canonicalize, purchaseSupport, verifyComponent } from './listing.mjs';
import { inlineDeliverySizeProblem } from './inline-delivery.mjs';
import { listingPin } from './purchase-protocol.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import * as presentations from './seller-presentation.mjs';
import { deepFreeze } from '../util/plain-values.mjs';
import { ownsPurchaseCapacity } from './seller-purchase-capacity.mjs';
import { refusalMessage } from './seller-http.mjs';
import { writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { savedRequestFor } from './seller-saved-request.mjs';
import { openWireRequest } from './seller-wire-requests.mjs';
import { createContextAttempt } from './seller-context-attempt.mjs';
import { createAcceptedContinuation, createContextOutcomeRevalidation, createContinuationCheck } from './seller-context-continuation.mjs';
import { resumeContext } from './seller-context-recovery.mjs';
import { createContextRestart, savedContextDecision } from './seller-context-restart.mjs';
import { createPlannedAgreementReader } from './seller-planned-agreement.mjs';
import { isResumeAnswer, refuseResume, resumeRequired } from './explicit-resume.mjs';
import { SELLER_CONTEXT_SCOPE_KEYS, SELLER_RFQ_CHALLENGE_SCOPE_KEYS, SELLER_RFQ_CONTEXT_SCOPE_KEYS,
  SellerTransportError, sellerContextChallengeScope, sellerContextScopeHash, sellerStoreInternals } from './seller-transport-auth.mjs';
import { GENERATED_AT_SKEW_MS } from './seller-proposal-time.mjs';

// The deadline for each buyer access, known job and talk reservation callback.
const POLICY_READ_TIMEOUT_MS = 10_000;
// The challenge scope is the context scope without the bundle hash, which only the presentation carries.
const CHALLENGE_SCOPE_KEYS = SELLER_CONTEXT_SCOPE_KEYS.filter((key) => key !== 'buyerBundleHash');
const challengeFields = support => support.kind === 'rfq' ? SELLER_RFQ_CHALLENGE_SCOPE_KEYS : CHALLENGE_SCOPE_KEYS;
const contextFields = support => support.kind === 'rfq' ? SELLER_RFQ_CONTEXT_SCOPE_KEYS : SELLER_CONTEXT_SCOPE_KEYS;

export function contextSupport(listing) {
  if (listing?.pricing?.kind !== 'negotiable') return purchaseSupport(listing);
  const selection = classifyPurchase({ disposition: 'verified', listing, pin: listingPin(listing) });
  if (selection.kind !== 'rfq') return { supported: false };
  return { supported: true, kind: selection.kind, payee: addressForClaim(listing.seller.identity.presentedBy) };
}

function evaluationInputs({ jobId, buyer }, challengeScopeHash, { seller, listingPin: pin, profile, buyerRequirement }) {
  return canonicalize({ jobId, buyer, challengeScopeHash, seller, listingPin: pin, profile, buyerRequirement });
}

/**
 * Synchronous evaluation reader for a job, built from the canonical inputs saved at
 * challenge issue (`kit_challenges.evaluationInputs`), with cross-row buyer, accepted-seller,
 * and bound store-config (seller and issued Listing pin) checks. Returns null when no row
 * exists, inputs are missing, tampered, or unreadable, rows disagree on the buyer, or a
 * seller or Listing pin binding is missing, unreadable, or foreign.
 */
export function savedEvaluationFor({ store }) {
  return (jobId) => {
    try {
      if (!isCanonicalJobId(jobId)) return null;
      const { db, challenges } = sellerStoreInternals(store);
      const rows = db.prepare('SELECT jobId, nonce, buyer, accepted, evaluationInputs FROM kit_challenges WHERE jobId = ? ORDER BY rowid').all(jobId);
      if (rows.length === 0) return null;
      const latest = rows.at(-1);
      if (!latest?.evaluationInputs) return null;
      const row = challenges.retained(latest.nonce);
      if (!row || row.jobId !== jobId || (row.state !== 'issued' && row.state !== 'attempted')
          || typeof row.challengeScopeHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.challengeScopeHash)
          || !Number.isSafeInteger(row.issuedAt) || row.issuedAt < 0 || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= row.issuedAt) return null;
      const saved = JSON.parse(latest.evaluationInputs);
      if (!isTp1WireProfile(saved.profile) || !record(saved.buyerRequirement) || !record(saved.listingPin)
          || evaluationInputs(row, row.challengeScopeHash, saved) !== latest.evaluationInputs) return null;
      const { seller, listingPin: pin, profile, buyerRequirement } = saved;
      const meta = db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get();
      if (meta === undefined) return null;
      const bound = JSON.parse(meta.value);
      if (!sameCanonicalClaimIdentity(bound.seller, seller) || !same(bound.listingPin, pin)) return null;
      const buyer = rows[0].buyer;
      for (const entry of rows) {
        if (entry.jobId !== jobId || !isCanonicalClaimReference(entry.buyer) || !sameCanonicalClaimIdentity(entry.buyer, buyer)) return null;
        if (entry.accepted !== null && entry.accepted !== undefined) {
          const participants = JSON.parse(entry.accepted)?.admission?.participants;
          const sellerEntries = Array.isArray(participants) ? participants.filter((item) => item?.role === 'seller') : [];
          if (sellerEntries.length !== 1 || !sameCanonicalClaimIdentity(sellerEntries[0]?.claim, seller)) return null;
        }
      }
      if (!sameCanonicalClaimIdentity(row.buyer, buyer)) return null;
      const session = { job: row.jobId, profile: sha256Hex(canonicalize(profile)), chain: profile.chainIdentity,
        parties: { buyer: row.buyer, seller, orchestrator: seller } };
      const expected = expectedEvaluations(session, { buyerAboutSeller: SELLER_REQUIREMENT, sellerAboutBuyer: buyerRequirement });
      return expected.ok ? expected.evaluations.sellerAboutBuyer : null;
    } catch { return null; }
  };
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, expected) => record(value) && Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
const failureText = (error) => { try { return String(error?.message ?? error); } catch { return 'unreadable error'; } };
const refuse = (code, message = code) => { throw Object.assign(new SellerTransportError(code, 409), { message }); };
function requireJobId(jobId) {
  if (!isCanonicalJobId(jobId)) refuse('peer_job_invalid');
}
function requireContextJob(request, body) {
  requireJobId(request?.jobId);
  requireJobId(body?.scope?.jobId);
}

/**
 * The final check of K1 issue step 16 for a wire request, which the ledger runs inside its transaction after its own guard and
 * stop checks: the admitted request's expiry, then its delegation's (`null` on a direct request), against the seller clock read
 * again, in the wire's order, then `assertAt(at)` with that same reading. Returns the `authorization` the ledger takes; its
 * `assertStillLive()` throws `peer_expired` or `peer_delegation_expired` (408), or what `assertAt` throws.
 */
const expiryRecheck = (now, request, delegationExpiresAt, assertAt = () => {}) => ({
  assertStillLive: () => {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || request.expiresAt <= at) throw new SellerTransportError('peer_expired', 408);
    if (delegationExpiresAt !== null && delegationExpiresAt <= at) throw new SellerTransportError('peer_delegation_expired', 408);
    assertAt(at);
  },
});

/**
 * The host's checks that precede admission (K1 issue step 5): the kit guard, then the stop predicate. A predicate that throws
 * counts as stopped with cause `stop_check_failed`, and one that answers a non-boolean (a promise included, whose rejection is
 * then handled) with cause `stop_check_invalid`. Throws `kit_operation_guard_off` or `seller_stopped` (503).
 */
function assertOpenForChallenges(stopped) {
  if (!kitOperationAdmitted()) throw new SellerTransportError('kit_operation_guard_off', 503);
  assertNotStopped(stopped);
}

// The stop predicate alone (process stop flag or KILL, never an ordinary close): throws `seller_stopped` (503) while it holds.
function assertNotStopped(stopped) {
  const stop = readStopPredicate(stopped);
  if (stop.stopped) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
}

/**
 * Awaits a pre-agreement admission, then reads the stop predicate again, so a stop that appeared during the await refuses
 * `seller_stopped` before the next ledger step, also in place of the `seller_not_ready` the stop made readiness answer. Resolves
 * with the admission; rejects with its refusal or `seller_stopped`.
 */
async function admittedUnlessStopped(admission, stopped) {
  try {
    const admitted = await admission;
    assertNotStopped(stopped);
    return admitted;
  } catch (error) {
    if (error?.code === 'seller_not_ready') assertNotStopped(stopped);
    throw error;
  }
}

/** True when `bundle` is a one-claim identity bundle whose presenter signed its presentation with a canonical Ed25519 signature. */
export function bundleAuthentic(bundle) {
  try {
    const input = signingBytesFor(bundle, 'IdentityBundle', isIdentityBundle);
    if (!input.ok) return false;
    bundle = input.value.record;
    if (bundle.claims.length !== 1 || bundle.claims[0].ref !== bundle.presentedBy) return false;
    const proof = bundle.presentation?.kind === 'per-claim' && bundle.presentation.signatures.find((entry) => entry.ref === bundle.presentedBy);
    return Boolean(proof && isCanonicalEd25519Signature(proof.signature) && verifyComponent({ signedBytes: input.value.bytes,
      signature: { algorithm: 'ed25519', signer: bundle.presentedBy, value: proof.signature } }));
  } catch { return false; }
}

const PARTY_VET_NON_PASS = 'party_vet_non_pass';
const VET_FAILURE_CLASSES = ['counterparty', 'permanent'];

/**
 * A context scope against the host's own values (`seller`, Listing `pin`, purchase `support`, the `now` clock and `newOrdersUntil`, the
 * last time an order may carry, from which its deadline counts). With a `bundleHash`
 * the scope must also carry it: the challenge scope has none. Returns the refusal code, or null when the scope is admissible.
 */
export function scopeTermsProblem(scope, bundleHash, { seller, pin, support, now, newOrdersUntil }) {
  if (!keys(scope, bundleHash === null ? challengeFields(support) : contextFields(support))) return 'context_scope_invalid';
  let wallet = null;
  try { wallet = addressForClaim(scope.buyer); } catch { /* refused below */ }
  if (scope.source !== AGREEMENT_CONTEXT_SOURCE || wallet === null || scope.wallet !== wallet || scope.seller !== seller || !same(scope.listingPin, pin)
      || (bundleHash !== null && scope.buyerBundleHash !== bundleHash) || scope.payee !== support.payee
      || !same(scope.rail, { railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion })) return 'context_scope_invalid';
  if (support.kind === 'rfq') {
    const at = now();
    return Number.isSafeInteger(at) && at >= 0 && at <= newOrdersUntil ? null : 'context_generated_at';
  }
  if (!same(scope.price, support.price)) return 'context_scope_invalid';
  if (!Number.isSafeInteger(scope.generatedAt) || Math.abs(scope.generatedAt - now()) > GENERATED_AT_SKEW_MS || scope.generatedAt > newOrdersUntil) return 'context_generated_at';
  return null;
}

/**
 * The buyer-access and known-job reads of a context request, each bounded at POLICY_READ_TIMEOUT_MS. A late result grants nothing: this
 * call has already thrown. A policy code keeps its code; a timeout or any other failure is 503 `session_admission_unavailable` with the
 * original error as its cause. Returns `check(request)`, which throws the refusal.
 */
function buyerPolicyCheck({ assertBuyerAccess, knownJob }) {
  async function policyRead(work) {
    try { return await boundedCall(work, { timeoutMs: POLICY_READ_TIMEOUT_MS }); }
    catch (cause) {
      if (['buyer_access_closed', 'context_job_unknown'].includes(cause?.code)) throw new SellerTransportError(cause.code, 409, { cause });
      throw new SellerTransportError('session_admission_unavailable', 503, { cause });
    }
  }
  return async (request) => {
    await policyRead(() => assertBuyerAccess(request.buyer));
    if (knownJob !== null && await policyRead(() => knownJob(request.jobId, request.buyer)) !== true) refuse('context_job_unknown');
  };
}

// What the ledger's attempt takes for a context request: the nonce, the job, the buyer and the hashes of the challenge scope and the presentation.
function challengeAttemptInput(request, body) {
  let presentationHash = null, challengeScopeHash = null;
  try { presentationHash = sha256Hex(canonicalize(body.buyerIdentityBundle)); } catch { /* ledger refuses malformed bytes */ }
  try { challengeScopeHash = sellerContextScopeHash(sellerContextChallengeScope(body.scope)); } catch { /* ledger consumes a mismatched scope */ }
  return { path: 'context', nonce: body.buyerIdentityBundle?.sessionNonce, jobId: request.jobId, buyer: request.buyer, challengeScopeHash, presentationHash };
}

// The seller's route for the context challenge on the wire. Its policy ports are operator capabilities: callback deadlines throw a
// SellerTransportError with the original cause, and invalid options throw a TypeError. The context step itself is
// `createWireSellerContextRoute`.
export function createSellerContextRoute({ listing, assertBuyerAccess, knownJob = null, now = () => Date.now(), newOrdersUntil = Infinity, reserveTalk }) {
  const support = contextSupport(listing);
  if (!support.supported || typeof assertBuyerAccess !== 'function' || (knownJob !== null && typeof knownJob !== 'function')) {
    throw new TypeError('the seller context route needs a supported Listing and buyer access');
  }
  const seller = listing.seller.identity.presentedBy, pin = listingPin(listing);
  const buyerRequirement = structuredClone(listing.buyerRequirement ?? null);
  // The challenge scope has no bundle hash; the transport has already bound the job and the buyer, so this checks the rest against the seller's own values.
  const challengeScopeProblem = (scope) => scopeTermsProblem(scope, null, { seller, pin, support, now, newOrdersUntil });
  const checkPolicy = buyerPolicyCheck({ assertBuyerAccess, knownJob });
  // A session under a Listing outside its validity interval would be refused at its proposal, so no challenge is issued for one. Both ends count.
  const { notBefore, notAfter = Infinity } = listing.validity;
  const assertListingCurrent = (at) => { if (at < notBefore || at > notAfter) refuse('context_generated_at', 'the Listing is outside its validity interval'); };
  return Object.freeze({
    path: PATHS.context,
    challengePath: PATHS.contextChallenge,
    /**
     * The challenge route on the wire (K1 issue steps 1-17, K2 for `contextChallenge`). `wire` is a `createWireContext` context
     * with its stop check; `input` is the raw request: `header`, `method`, `path`, the exact `rawBody` and its parsed `body`, and
     * `onOpened(request)`, called once the envelope is verified so that later refusals can be signed. No Agreement is needed and
     * the wire journal is never written: the ledger's insert is the only write. An optional `onIssueWithin(answer, db)` runs inside
     * the ledger's issue transaction, as the ledger's `issue` describes. Returns `{ sessionNonce, expiresAt }`. Throws the
     * refusal, a SellerTransportError or the wire's WireError, with its code, status and cause.
     */
    challengeOnWire: async (wire, { header, method, path, rawBody, body, onOpened, onIssueWithin }) => {
      const opened = await openWireRequest(wire, header, onOpened);
      const request = opened.payload;
      // K2 compares its route with the signed path as a fault of the host (`wire_input_invalid` 500): a request signed for another path is the peer's.
      if (request.path !== path) throw new SellerTransportError('peer_request_mismatch', 401);
      requireContextJob(request, body);
      if (request.jobId !== body.scope.jobId) refuse('peer_job_mismatch');
      if (!keys(body, ['scope']) || !keys(body.scope, challengeFields(support))) refuse('peer_context_mismatch');
      const scopeHash = sellerContextScopeHash(body.scope);
      // Each admission reads the clock, readiness, kept tuple and authority anew.
      const admit = () => admitPreAgreementRequest(opened, { route: 'contextChallenge', binding: wire.binding, local: wire.local(), purchaseProfile: wire.tuple(request.jobId),
        seller, listingPin: pin, method, path, rawBody, now: wire.now(), requireDelegation: wire.requireDelegation, ready: wire.ready(),
        retained: { jobId: body.scope.jobId, agreementHash: scopeHash, buyer: body.scope.buyer, seller } });
      try {
        assertOpenForChallenges(wire.stopped);
        const admitted = await admittedUnlessStopped(admit(), wire.stopped);
        const problem = challengeScopeProblem(admitted.body.scope);
        if (problem) refuse(problem);
        if (support.kind === 'rfq' && typeof reserveTalk !== 'function') throw new SellerTransportError('session_admission_unavailable', 503);
        await checkPolicy(request);
        assertNotStopped(wire.stopped);
        // The two callbacks above may each take their full deadline, and nothing after this admission awaits: authority, the
        // delegation or readiness that closed meanwhile refuses here, before the ledger's insert.
        const current = await admittedUnlessStopped(admit(), wire.stopped);
        if (support.kind === 'rfq') {
          const currentProblem = challengeScopeProblem(current.body.scope);
          if (currentProblem) refuse(currentProblem);
        }
        assertListingCurrent(wire.now());
        checkAdmission(sellerStoreInternals(wire.store).buyerAdmission, request.jobId, request.buyer);
        const authorization = expiryRecheck(wire.now, request, current.delegationExpiresAt, assertListingCurrent);
        if (twoSidedProfile(wire.binding.profile)) authorization.evaluationInputs = evaluationInputs(request, scopeHash, { seller, listingPin: pin, profile: wire.binding.profile, buyerRequirement });
        return wire.store.challenges.issue(request, scopeHash, authorization, onIssueWithin);
      } catch (error) {
        throw error instanceof KitOperationGuardError ? new SellerTransportError(error.code, 503, { cause: error }) : error;
      }
    },
  });
}

// A refusal's code and status for the answer: a refusal keeps its own, the guard maps to 503 and any other error is an uncertain operation.
// `cause` is the code of the error that caused it, when it names one; the answer carries it inside its message.
function refusalOf(error) {
  const causeCode = typeof error?.cause === 'string' ? error.cause : error?.cause?.code;
  const cause = typeof causeCode === 'string' ? causeCode : undefined;
  if (error instanceof KitOperationGuardError) return { code: error.code, status: 503, message: error.message, cause };
  if (typeof error?.code === 'string' && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return { code: error.code, status: error.status, message: failureText(error), cause };
  return { code: 'operation_uncertain', status: 503, message: 'the context operation did not finish and its outcome is not established', cause: typeof error?.code === 'string' ? error.code : cause };
}

// What the provider answered, as the wire outcome it completes with: an exact present answer for the request's scope or an authenticated
// Vet non-pass. Anything else (a held answer included) is no final outcome: operation_uncertain 503 with the answer as its cause.
function closeJobAttempt(running, jobId) {
  for (const [attempt, job] of running) if (job === jobId) attempt.close(new SellerTransportError('context_admission_closed', 409));
}

async function decideBuyerAnswer({ directedVet, seller, jobId, answered, requirement, base, credentials, registry, now, monotonicNow, running }) {
  const bundle = answered.presented.bundle;
  if (await directedVet.saved(seller, jobId) !== null) throw new SellerTransportError('operation_uncertain', 503);
  const controller = new AbortController();
  const attempt = { close: cause => controller.abort(cause) };
  const input = { jobId, checkedBy: seller, bundle, signedBy: addressForClaim(bundle.presentedBy).slice(2),
    ...buyerReadOptions(requirement, credentials.limits), earlier: null, acceptInCode: credentials.acceptInCode === true, evaluatedAt: now() };
  const deadline = monotonicNow() + 20_000;
  let timer, answer;
  running.set(attempt, jobId);
  try {
    const stop = new Promise((_, reject) => {
      timer = setTimeout(reject, 20_000);
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const read = async () => credentials.read(input, { signal: controller.signal });
    answer = await Promise.race([stop, read()]);
    if (monotonicNow() >= deadline) answer = null;
  } catch {
    answer = null;
  } finally {
    clearTimeout(timer);
    running.delete(attempt);
  }
  controller.signal.throwIfAborted();
  controller.abort();
  answer ??= indeterminateCredentials(input, credentials.domainRecipe ?? undefined);
  let saved = false;
  const result = await directedVet.decide({ ...answered, session: answered.presented.for.session, registry,
    requirements: { sellerAboutBuyer: requirement, buyerAboutSeller: base } }, binding => {
    if (saved || binding.jobId !== jobId || answer.read?.jobId !== jobId || answer.read.bundleHash !== binding.bundleHash ||
        answer.read.judgedAt !== input.evaluatedAt || binding.requirementHash !== sha256Hex(canonicalize(requirement))) {
      throw new SellerTransportError('operation_uncertain', 503);
    }
    const value = credentials.save({ checkedBy: seller, requirementHash: binding.requirementHash, answer });
    saved = value === undefined;
    return value;
  });
  if (result?.ok !== true || !saved) throw new SellerTransportError('operation_uncertain', 503);
}

function providerOutcome(answer, scope) {
  const present = answer?.disposition === 'present' && keys(answer, ['disposition', 'value']) && keys(answer.value, ['input', 'scope'])
    && same(answer.value.scope, scope) && answer.value.input?.jobId === scope.jobId
    && (Object.hasOwn(scope, 'generatedAt') || keys(answer.value.input, ['buyer', 'seller', 'jobId', 'verifiedListing', 'selectedRail', 'payoutBindings']));
  const nonPass = answer?.disposition === 'rejected' && keys(answer, ['disposition', 'reason', 'code', 'errorClass']) && typeof answer.reason === 'string'
    && answer.code === PARTY_VET_NON_PASS && VET_FAILURE_CLASSES.includes(answer.errorClass);
  if (!present && !nonPass) throw new SellerTransportError('operation_uncertain', 503, { cause: answer });
  return { status: 200, text: JSON.stringify(answer) };
}

/**
 * The context route on the wire, for a job's first admission. `handleContext({ rawBody, header, method, path })` serves one request and answers
 * `{ status, text, request }` without signing: `request` is the opened envelope payload for the caller to sign the answer under, or null when
 * no envelope was opened (the answer is then sent unsigned). It never throws for a request it can refuse.
 *
 * The order is: the body's admission and the envelope, the job rules and the body's closed structure, the guard and stop predicate, the wire
 * admission, the nonce attempt, presentation validation and buyer policy. For a range, reserveTalk must reserve the talk here and
 * confirm the same reservation on continuation. Then come the admission transaction's intent, hold and acceptance, the wire reservation, the
 * provider's work under the job's effect mutex, and the completion. A refusal before the attempt consumes nothing; a failure after it fails the
 * challenge it owns. A reservation refused after the acceptance, and a provider that fails by itself, end the accepted row (compensation
 * trigger a), which releases its hold and slot unless the effect evidence is undetermined; a provider stopped at the deadline or by `closeAttempts`
 * keeps the attempt open, and so does a failed provider whose job holds a withheld Vet CREATE (`provider.withheldVet`): that request is
 * answered the withheld answer (503 seller_stopped, cause explicit_resume_required). A failed provider whose error carries `vetWriteUnknown: true`,
 * as a Vet CREATE of it may have left and its outcome is not known, keeps the attempt open too: while the attempt's lease lasts, the same signed
 * request goes on with that attempt as a recovery (below), which looks the CREATE up and never signs or sends it, or another in its place, again;
 * the proof that it can never land ends the row as a failed start. With `explicitResume` (createExplicitResume), the
 * request's `resumeHeader` is used only by the recovery of an accepted admission: the provider's `resumeWithheldVet` may then send the
 * withheld Vet once, under the admitted scope hash, and a resume refused before it registered answers 503 seller_stopped with its
 * cause. A first contact, a stored or completed outcome ignore the header. Any other error after the reservation leaves the attempt open and answers `operation_uncertain`, or the 503
 * refusal it carries. The provider's work runs inside `trackContextWork`, which keeps the job's mutex until the work has settled, also
 * after a deadline has answered. A presentation that was already accepted continues: the presented bundle must be the kept one, the kept admission
 * must still bind it (`session_admission_unavailable` 503 otherwise), and buyer access and the known-job check run again; the challenge expiry, the
 * generatedAt window, the profile admission and the start limits are not checked again and no hold or start is made. An `admitted` row is reserved
 * and runs, a settled one answers its stored outcome without a reservation, and a closed one is `context_admission_closed` (409). A running row whose
 * operation completed answers that outcome. One with an unfinished earlier attempt is refused `seller_effect_pending` (503) while that attempt's lease
 * lasts, and afterwards recovered by a new attempt (`resumeContext`): it works from the retained request, reads back the retained Vet records, completes
 * with what they prove or writes only the Vets still missing, and keeps the original hold and start. A recovery that cannot prove what is missing stays
 * open as `operation_uncertain` (503); neither a refused continuation nor a failed recovery ends the row, but for that proof. A row left running is ended by the
 * admission transaction's sweep instead: a direct request's once it is 5 minutes old, a delegated one's once its expiry plus the grace has passed,
 * and any at the host's startup.
 * A stored outcome is answered only after `revalidateContextOutcome({ jobId, outcome })` has read the retained records back through the
 * provider and found the same answer; otherwise it throws `seller_source_unavailable` (503) with its cause and changes nothing. `readPlannedAgreement({ jobId })` (see `createPlannedAgreementReader`) is registered with `wire` for a state read before any session.
 * `closeAttempts(cause)` closes every attempt still running. `store`, `capacity`, `admissionTransaction` and `coordinator` are the host's one
 * instance of each: the tuple is kept inside the acceptance, so the construction registers its hook before the first admission, and throws a
 * TypeError for a missing port, an unsupported Listing, a capacity of another store or a provider pinned to another seller presenter.
 */
export function createWireSellerContextRoute({ listing, wire, store, ledger, admissionTransaction, coordinator, capacity, provider, assertBuyerAccess, knownJob, ready, stopped, now, monotonicNow, trackContextWork, explicitResume = null, newOrdersUntil = Infinity, reserveTalk,
  directedVet: vet = null, savedEvaluation = null, credentials, BASE_REQUIREMENT, registry, checkUnsigned, attemptBuyerAnswer = presentations.attemptBuyerAnswer, checkAnswer = presentations.checkAnswer, challengeOfRow = presentations.challengeOfRow }) {
  const support = contextSupport(listing);
  const ports = [assertBuyerAccess, ready, stopped, now, monotonicNow, trackContextWork, wire?.admitPresentation, wire?.bindPlannedAgreementReader, coordinator?.reserveCoordinated, admissionTransaction?.begin, ledger?.attempt,
    provider?.resolveBuyer, provider?.bindRetainedScope];
  const directedVet = savedEvaluation === null ? null : vet;
  if (!directedVet && savedEvaluation !== null) ports.push(savedEvaluation);
  if (directedVet) ports.push(directedVet.decide, directedVet.saved, savedEvaluation, attemptBuyerAnswer, checkAnswer, challengeOfRow, credentials?.read, credentials?.save);
  if (!support.supported || !ports.every((port) => typeof port === 'function') || (knownJob !== null && typeof knownJob !== 'function') || !ownsPurchaseCapacity(store, capacity)) {
    throw new TypeError('the wire context route needs a supported Listing, the wire, its stores, ports and provider, buyer access and clocks');
  }
  const seller = listing.seller.identity.presentedBy, pin = listingPin(listing), terms = { seller, pin, support, now, newOrdersUntil };
  const twoSided = twoSidedProfile(wire.binding.profile);
  const checkPolicy = buyerPolicyCheck({ assertBuyerAccess, knownJob });
  const running = new Map(), deciding = new Set(), openStarts = new Map();
  // The refusals of a provider that failed by itself, not one that was stopped at the deadline or by `closeAttempts`.
  const failedProviders = new WeakSet();
  const { db, kind, transaction, keepPurchaseProfileWithin, buyerAdmission } = sellerStoreInternals(store);
  const restartContext = directedVet && wire.requireDelegation && checkUnsigned ? createContextRestart({ db, directedVet, checkUnsigned }) : null;
  if (kind !== (support.kind ?? 'fixed')) throw new TypeError('the transport store and Listing must have the same purchase kind');
  const messageLimit = presentations.createRefusedMessageLimit({ db, transaction, now });
  admissionTransaction.addAcceptanceHook(({ jobId, purchaseProfile, savedRequest, accepted }) => {
    const record = buyerAdmission === null ? null : checkAdmission(buyerAdmission, jobId, JSON.parse(accepted.buyerBundleText).presentedBy, accepted.admittedAt);
    keepPurchaseProfileWithin(jobId, purchaseProfile, accepted.admittedAt, savedRequest, record);
  });
  const sizeProblem = inlineDeliverySizeProblem(listing);
  const records = createSellerContextRecords({ listing, admission: admissionTransaction.admissionRecord, contextOutcome: completedContextOutcome(wire.journal, seller), acceptedPresentation: (nonce) => ledger.retained(nonce)?.accepted ?? null });
  const revalidateStored = createContextOutcomeRevalidation({ provider, retainedBody: records.retainedBody });
  const { sellerBundlePresentedBy } = provider.bindRetainedScope(records.completedScope);
  if (!sameCanonicalClaimIdentity(sellerBundlePresentedBy, seller)) throw new TypeError('the provider is pinned to a seller presenter other than the Listing\'s');

  // The tuple is kept when the admission is accepted, so a job without one is either not accepted yet (its hold is pending), closed
  // (aborted, fenced before its acceptance, or retired) or, for an open accepted job, a damaged store. A two-sided job refuses a code never issued as it does without a row.
  function refusalWithoutTuple(row, nonce) {
    if (row.state === 'intent') return twoSided && ledger.retained(nonce) === null ? new SellerTransportError('context_challenge_mismatch', 409) : new SellerTransportError('context_attempt_pending', 503);
    const retired = db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1').get(row.jobId) !== undefined;
    if (row.state === 'aborted' || row.admittedAt === null || retired) return new SellerTransportError('context_job_closed', 409);
    return new SellerTransportError('tp1_purchase_profile_mismatch', 500, { cause: 'missing' });
  }

  const continuesAccepted = createContinuationCheck({ ledger, completedOutcomeOf: completedContextOutcome(wire.journal, seller) });

  // Everything before the attempt: a refusal here consumes nothing. Resolves with the wire's admission of the request, whose body is the one to use.
  async function openRequest({ rawBody, header, method, path }, onOpened) {
    const body = admitWireRequestBody(rawBody);
    const opened = await openWireRequest(wire, header, onOpened);
    const request = opened.payload;
    if (request.path !== path) throw new SellerTransportError('peer_request_mismatch', 401);
    requireContextJob(request, body);
    if (request.jobId !== body.scope.jobId) refuse('peer_job_mismatch');
    if (!keys(body, ['scope', 'buyerIdentityBundle']) || !keys(body.scope, contextFields(support)) || !record(body.buyerIdentityBundle)) refuse('peer_context_mismatch');
    assertOpenForChallenges(stopped);
    // First contact retains the host's seller and the body's job and buyer; a job with an admission row retains that row's, and needs its kept tuple.
    const row = admissionTransaction.admissionRecord(request.jobId);
    if (row !== null && wire.tuple(request.jobId) === null) throw refusalWithoutTuple(row, body.buyerIdentityBundle.sessionNonce);
    if (row === null && !isCanonicalClaimReference(body.scope.buyer)) refuse('peer_agreement_party_mismatch');
    const retained = row === null ? { jobId: request.jobId, agreementHash: sellerContextScopeHash(body.scope), buyer: body.scope.buyer, seller, accepted: false }
      : { jobId: row.jobId, agreementHash: row.contextScopeHash, buyer: row.buyer, seller: row.seller, accepted: continuesAccepted(row) };
    const admitted = await admittedUnlessStopped(admitPreAgreementRequest(opened, { route: 'context', binding: wire.binding, local: wire.local(), purchaseProfile: wire.tuple(request.jobId),
      seller, listingPin: pin, method, path, rawBody, now: now(), requireDelegation: wire.requireDelegation, ready: !wire.profileHolds && ready(), requestJournal: wire.journal, retained }), stopped);
    return { ...admitted, delegation: opened.delegation?.payload ?? null, savedRequest: savedRequestFor(wire.policyDigest, opened, header) };
  }

  // The nonce attempt: this caller owns the challenge until it accepts or fails it, or the presentation was already accepted
  // and the answer carries its retained `accepted` record, to continue from.
  function attemptChallenge(request, body) {
    const input = challengeAttemptInput(request, body);
    if (sizeProblem && !ledger.retained(input.nonce)?.accepted) refuse('unsupported_inline_delivery', sizeProblem);
    const result = twoSided ? attemptBuyerAnswer(ledger, input, body.buyerIdentityBundle, { seller, savedEvaluation }) : { ...ledger.attempt(input), twoSided: false };
    if (result.kind === 'refused') throw new SellerTransportError(result.code, result.status, { cause: result.cause });
    if (typeof result.twoSided !== 'boolean') throw new SellerTransportError('session_admission_unavailable', 503);
    if (result.kind === 'continuation') return { accepted: result.accepted, twoSided: result.twoSided };
    return { owner: result.owner, nonce: input.nonce, evaluation: result.evaluation, twoSided: result.twoSided };
  }

  // The host must free a reservation if its job has no live admission, including after a timeout or restart.
  async function requireTalk({ jobId, buyer }, contextScopeHash, continuation) {
    let reserved;
    try {
      reserved = await boundedCall(() => reserveTalk({ jobId, buyer, seller, listingPin: pin, contextScopeHash, continuation }), { timeoutMs: POLICY_READ_TIMEOUT_MS });
    } catch (cause) { throw new SellerTransportError('session_admission_unavailable', 503, { cause }); }
    if (reserved !== true) throw new SellerTransportError('session_admission_unavailable', 503);
    assertNotStopped(stopped);
  }

  // A stored outcome is read back through the provider before it is answered; an accepted presentation continues without a first admission.
  const revalidateContextOutcome = (input) => {
    requireJobId(input?.jobId);
    if (support.kind !== 'rfq') return revalidateStored(input);
    const row = admissionTransaction.admissionRecord(input.jobId);
    if (row?.jobId !== input.jobId || row.seller !== seller || !same(row.listingPin, pin)) refuse('context_admission_closed');
    return requireTalk(row, row.contextScopeHash, true).then(() => revalidateStored(input));
  };
  const continueAccepted = createAcceptedContinuation({ wire, seller, pin, admissionRecord: admissionTransaction.admissionRecord, revalidate: revalidateStored,
    checkPolicy: async request => {
      await checkPolicy(request);
      if (support.kind === 'rfq') await requireTalk(request, request.agreementHash, true);
    },
    assertLive: (request, delegationExpiresAt) => expiryRecheck(now, request, delegationExpiresAt).assertStillLive() });

  // The owning validation in its order, then the intent, hold and acceptance. Returns once the challenge is accepted.
  async function admitFirstContact(request, { body, delegationExpiresAt, savedRequest }, { owner, nonce, evaluation, twoSided }) {
    const bundle = body.buyerIdentityBundle, { scope } = body;
    if (!twoSided && !bundleAuthentic(bundle)) refuse('buyer_bundle_unauthenticated');
    const answered = twoSided ? checkAnswer(bundle, challengeOfRow(ledger.retained(nonce), evaluation)) : null;
    if (!sameCanonicalClaimIdentity(bundle.presentedBy, request.buyer)) refuse('peer_context_mismatch');
    const problem = scopeTermsProblem(scope, identityBundleHash(twoSided ? answered.presented.bundle : bundle), terms);
    if (problem) refuse(problem);
    const admission = await wire.admitPresentation({ jobId: request.jobId, bundle, nonce });
    await checkPolicy(request);
    if (support.kind === 'rfq') {
      await requireTalk(request, sellerContextScopeHash(scope), false);
      expiryRecheck(now, request, delegationExpiresAt).assertStillLive();
    }
    const challengeExpiresAt = ledger.retained(nonce).expiresAt, checkedAt = now();
    if (support.kind === 'rfq') {
      if (!Number.isSafeInteger(checkedAt) || checkedAt < 0 || checkedAt > newOrdersUntil) refuse('context_generated_at');
      if (!Number.isSafeInteger(challengeExpiresAt) || checkedAt >= challengeExpiresAt) throw new SellerTransportError('peer_expired', 408);
    }
    await admissionTransaction.begin({ jobId: request.jobId, buyer: request.buyer, seller: request.seller, listingPin: pin, contextScopeHash: sellerContextScopeHash(scope), nonce,
      presentationHash: sha256Hex(canonicalize(bundle)), owner, sellerBundlePresentedBy, delegationExpiresAt, savedRequest, purchaseProfile: wire.binding.profile,
      accepted: { buyerBundleText: canonicalize(bundle), buyerBundleHash: identityBundleHash(bundle), admission,
        firstAdmission: { challengeExpiresAt, ...(support.kind === 'rfq' ? {} : { generatedAt: scope.generatedAt }), checkedAt } } });
    if (twoSided && directedVet) await decideBuyerAnswer({ directedVet, seller, jobId: request.jobId, answered, registry, credentials, now, monotonicNow, running,
      requirement: listing.buyerRequirement, base: BASE_REQUIREMENT });
  }

  // Whether the job's row is still the running row at the revision `capability` was issued for.
  function holdsAttempt(jobId, capability) {
    const row = admissionTransaction.admissionRecord(jobId);
    return row?.state === 'running' && row.rev === capability.rev;
  }

  // Keeps the attempt of a start whose Vet write may have left, for the same request to go on with, and forgets those whose row has moved on.
  function keepStart(request, capability) {
    openStarts.set(request.jobId, { capability, requestHash: wireRequestHash(request) });
    for (const [jobId, start] of openStarts) if (!holdsAttempt(jobId, start.capability)) openStarts.delete(jobId);
  }
  // The attempt an accepted `request` goes on with: the one kept for exactly this signed request while its row is still at that attempt, or
  // null. It needs no reservation, as it holds its own, and it signs and sends nothing for the kept write.
  function keptAttempt(request) {
    const start = openStarts.get(request.jobId);
    return start?.requestHash === wireRequestHash(request) && holdsAttempt(request.jobId, start.capability) ? start.capability : null;
  }

  // The provider's work under the job's effect mutex, kept until the work has settled even when its answer was given at the deadline.
  // Resolves with the outcome once it is durable; rejects with what ended the work, an error after the reservation always being uncertain.
  // `recovering` runs the retained `body` as the recovery of an earlier attempt of an accepted admission (see `resumeContext`), with the
  // request's explicit resume `admitResume` (or null) and the admitted scope hash it must name.
  function perform(capability, jobId, body, recovering, admitResume, expectedAgreementHash) {
    let answer, fail;
    const outcome = new Promise((resolve, reject) => { answer = resolve; fail = reject; });
    const uncertain = (error) => (error instanceof SellerTransportError && error.status === 503 ? error : new SellerTransportError('operation_uncertain', 503, { cause: error }));
    const work = () => admissionTransaction.jobEffectMutex(jobId).run(async (jobLease) => {
      let attempt = null, settled = null, failedOnItsOwn = false;
      try {
        // Only a new attempt, or the recovery of an accepted admission, may do the work. Any other recovery the journal hands back is ended null, having done nothing.
        if (capability.effect.state !== 'new' && !recovering) {
          await capability.complete(null, { jobLease });
          throw new SellerTransportError('session_admission_unavailable', 503);
        }
        // The reservation and this work hold the job's lease separately: a recovery reads and writes nothing once the row has moved past its attempt in between.
        if (recovering && !holdsAttempt(jobId, capability)) throw new SellerTransportError('context_admission_closed', 409);
        attempt = createContextAttempt({ jobId, effect: capability.effect, capability, admissionTransaction, now, monotonicNow });
        running.set(attempt, jobId);
        const run = attempt.run(recovering ? (options) => resumeContext(provider, body, { twoSided })({ ...options, admitResume, expectedAgreementHash, keptStart: openStarts.has(jobId) }) : (options) => provider.resolveBuyer(body, options));
        settled = run.settled;
        const result = await run.result.catch((error) => { failedOnItsOwn = !attempt.isClosed(); throw error; });
        const final = providerOutcome(result, body.scope);
        await capability.complete(final, { jobLease });
        answer(final);
      } catch (error) {
        const refusal = uncertain(error);
        if (failedOnItsOwn) failedProviders.add(refusal);
        fail(refusal);
      }
      await settled;
      running.delete(attempt);
    });
    trackContextWork(work).catch(fail);
    return outcome;
  }

  // A start that failed ends its accepted row (trigger a): the hold and the capacity slot are released unless the effect evidence is undetermined,
  // and then the row stays compensating for the sweep. A failure to end it never changes the refusal being answered.
  const endFailedStart = (jobId) => admissionTransaction.compensate(jobId, 'a').catch(() => {});
  // Whether the job holds a withheld Vet CREATE that only an explicit resume can send; a missing member or a failed read is false.
  const keepsWithheldVet = async (jobId) => { try { return (await provider.withheldVet?.({ jobId })) === true; } catch { return false; } };
  // The recovery's resume of the request's `resumeHeader`, used once, with the admitted scope hash, which must be the retained scope's.
  function recoveryResume(input, request, admitted, retained) {
    if (explicitResume === null || typeof input.resumeHeader !== 'string') return { admitResume: null, used: () => false };
    const row = admissionTransaction.admissionRecord(request.jobId);
    if (row?.contextScopeHash !== sellerContextScopeHash(retained.scope)) throw refuseResume(new SellerTransportError('explicit_resume_mismatch', 409));
    const admit = explicitResume.admitterFor({ header: input.resumeHeader, request, delegation: admitted.delegation });
    let called = false;
    return { admitResume: () => { called = true; return admit(); }, expectedAgreementHash: row.contextScopeHash, used: () => called };
  }

  async function handleContext(input) {
    let request = null;
    try {
      const admitted = await openRequest(input, (payload) => { request = payload; });
      const { body } = admitted;
      const challenge = attemptChallenge(request, body);
      const jobVet = challenge.twoSided ? directedVet : null;
      if (challenge.accepted !== undefined) {
        if (deciding.has(request.jobId)) throw new SellerTransportError('context_attempt_pending', 503);
        const settledOutcome = await continueAccepted(request, admitted, challenge);
        if (settledOutcome !== null) return { status: settledOutcome.status, text: settledOutcome.text, request };
        if (jobVet) await savedContextDecision(jobVet, seller, request.jobId);
      }
      // Completed answers may replay; new and unfinished accepted attempts refuse before any Vet write.
      if (sizeProblem) refuse('unsupported_inline_delivery', sizeProblem);
      if (challenge.accepted === undefined) {
        if (jobVet !== null) deciding.add(request.jobId);
        try { await admitFirstContact(request, admitted, challenge); } catch (error) {
          if (challenge.twoSided && error?.code === 'SQLITE_BUSY') throw error;
          const { code, status } = refusalOf(error);
          // A challenge that cannot be failed here is closed by the startup pass.
          try { ledger.recordFailed(challenge.owner, challenge.nonce, code, status); } catch { /* the owner's record is retried at startup */ }
          throw error;
        } finally { deciding.delete(request.jobId); }
      }
      // The same request of a kept start goes on with the attempt it holds, while the request is live; every other one reserves its own.
      const kept = challenge.accepted === undefined ? null : keptAttempt(request);
      if (kept !== null) expiryRecheck(now, request, admitted.delegationExpiresAt).assertStillLive();
      let capability = kept;
      try {
        capability ??= await admissionTransaction.reserveContext(request.jobId, (jobLease) => coordinator.reserveCoordinated({ checked: admitted, payload: request, route: request.path,
          operationId: wireOperationId(request), paymentTx: null, keepProfile: wire.tuple(request.jobId) ?? wire.binding.profile, retainedWork: false },
        { jobLease, restartContext: jobVet && challenge.accepted !== undefined ? restartContext : null }));
      } catch (error) {
        // A resend never ends the job: an attempt of its own may be running it, or have settled it while this one waited, which is answered from its stored outcome.
        const stored = error?.code === 'context_admission_closed' && challenge.accepted !== undefined ? await continueAccepted(request, admitted, challenge) : null;
        if (stored !== null) return { status: stored.status, text: stored.text, request };
        // A reservation that lost to compensation leaves the row to it. A first admission's other refusal ends its accepted row here;
        // a continuation's never does: its row is retained work, and a refusal such as a live earlier attempt changes nothing.
        if (!jobVet && error?.code !== 'context_admission_closed' && challenge.accepted === undefined) await endFailedStart(request.jobId);
        throw error;
      }
      // A running admission whose operation already completed answers that outcome once it is revalidated; it starts nothing.
      if (capability.state === 'completed') {
        await revalidateContextOutcome({ jobId: request.jobId, outcome: capability.outcome });
        return { status: capability.outcome.status, text: capability.outcome.text, request };
      }
      if (typeof capability.complete !== 'function') throw new SellerTransportError('session_admission_unavailable', 503);
      // The recovery of an unfinished earlier attempt of an accepted admission works from the retained request, never from the retry's body.
      const recovering = kept !== null || (challenge.accepted !== undefined && capability.effect.state === 'recover');
      const retained = recovering ? records.retainedBody(request.jobId) : null;
      if (recovering && retained === null) throw new SellerTransportError('operation_uncertain', 503, { cause: 'retained_context_missing' });
      const resume = recovering && kept === null ? recoveryResume(input, request, admitted, retained) : { admitResume: null, used: () => false };
      let final;
      try { final = await perform(capability, request.jobId, retained ?? body, recovering, resume.admitResume, resume.expectedAgreementHash); } catch (error) {
        // A recovery that failed on its own keeps its attempt open: the earlier attempt may have written, so it never ends the row. A
        // failed start whose job holds a withheld Vet keeps it too: only an explicit resume may still send that Vet, until the sweep.
        const withheld = !isResumeAnswer(error) && !resume.used() && await keepsWithheldVet(request.jobId);
        // A start whose Vet write may have left with no known outcome keeps its attempt for the same request, until the proof that the write
        // can never land ends it as a failed start. A start that a failed read stopped before anything was signed keeps it too.
        const open = openStarts.has(request.jobId) || (failedProviders.has(error) && (error.cause?.vetWriteUnknown === true || error.cause?.vetReadFailed === true));
        let ends = !jobVet && failedProviders.has(error) && !withheld && (open ? error.vetWriteRefused === true : !recovering);
        // A two-sided order accepted before a restart keeps its place while its counterparty gives no answer, until its deadline. The sweep ends it after that.
        if (ends && !open && challenge.twoSided && challenge.accepted !== undefined
          && (error.code === 'counterparty_vet_unavailable' || error.cause?.code === 'counterparty_vet_unavailable')) {
          const at = now(), challengeEnd = ledger.retained(body.buyerIdentityBundle.sessionNonce)?.expiresAt;
          ends = Number.isSafeInteger(at) && [challengeEnd, admitted.delegationExpiresAt].some(end => Number.isSafeInteger(end) && end <= at);
        }
        if (ends) await endFailedStart(request.jobId);
        else if (open) keepStart(request, capability);
        throw withheld ? resumeRequired() : error;
      }
      return { status: final.status, text: final.text, request };
    } catch (error) {
      if ((twoSided && error?.code === 'PROFILE-JOB-HELD') || (buyerAdmission !== null && error?.code === 'buyer_access_closed' && error.status === 403)) throw error;
      if (isResumeAnswer(error)) return { status: error.status, text: JSON.stringify({ error: error.code, message: error.message, cause: error.cause }), request };
      const { code, status, message, cause } = refusalOf(error);
      return { status, text: JSON.stringify({ error: code, message: refusalMessage(message, cause) }), request };
    }
  }

  const readPlannedAgreement = wire.bindPlannedAgreementReader(createPlannedAgreementReader({ listing, admissionRecord: admissionTransaction.admissionRecord, completedOutcomeOf: completedContextOutcome(wire.journal, seller), records, revalidate: revalidateContextOutcome }));
  return Object.freeze({ messageLimit, handleContext, revalidateContextOutcome, readPlannedAgreement, closeJobAttempt: jobId => closeJobAttempt(running, jobId), closeAttempts: (cause) => { for (const attempt of running.keys()) attempt.close(cause); } });
}

// Admission states in which the seller accepted a context request and has not aborted it.
const ACCEPTED_ADMISSION_STATES = Object.freeze(['admitted', 'running', 'settled']);

// What a synchronous reader answers for a job. A reader that throws or answers a promise gives null; a rejected promise is observed.
function readOrNull(read, jobId) {
  try {
    const value = read(jobId);
    if (typeof value?.then !== 'function') return value;
    Promise.resolve(value).catch(() => {});
    return null;
  } catch { return null; }
}

// The scope in a context answer's text, when the answer is a present one.
function presentedScope(text) {
  try { const answer = JSON.parse(text); return answer?.disposition === 'present' ? answer.value?.scope : null; } catch { return null; }
}

/** The wire journal's read-only view of a job's context operation: the `inspectContextOutcome` port of the admission transaction. */
export const contextOperationView = (journal, seller) => (jobId) => inspectWireOperation(journal, { seller, jobId, path: PATHS.context });

/** The `contextOutcome` reader of `createSellerContextRecords` over a wire journal: a job's completed context outcome `{ status, text }`, or null while it is not completed. */
export const completedContextOutcome = (journal, seller) => {
  const operationOf = contextOperationView(journal, seller);
  return (jobId) => {
    const view = operationOf(jobId);
    return view.state === 'completed' ? view.outcome : null;
  };
};

// Read-only views of the seller's durable context records for the steps after the route.
// admission(jobId) is the job's admission row ({ jobId, buyer, seller, listingPin, contextScopeHash, state, contextOutcome }) or null.
// contextOutcome(jobId) is the context operation's completed wire outcome ({ status, text }) or null.
// acceptedPresentation(nonce) is the ledger's accepted record ({ buyerBundleText, firstAdmission }) of that nonce, or null; only retainedBody uses it.
// All must answer synchronously. A reader that throws makes exactRequest false, completedScope and retainedBody null; a malformed job id throws peer_job_invalid.
export function createSellerContextRecords({ listing, admission, contextOutcome, acceptedPresentation = () => null }) {
  const support = contextSupport(listing);
  if (!support.supported || typeof admission !== 'function' || typeof contextOutcome !== 'function') throw new TypeError('the seller context records need a supported Listing and the admission and context outcome readers');
  const seller = listing.seller.identity.presentedBy, pin = listingPin(listing);
  // The scope the route admits for this job, buyer and bundle (every other field is the seller's own, see scopeProblem).
  const rfq = support.kind === 'rfq';
  const scopeOf = (jobId, buyer, bundle, generatedAt) => {
    try {
      return { source: AGREEMENT_CONTEXT_SOURCE, wallet: addressForClaim(buyer), jobId, buyer, buyerBundleHash: identityBundleHash(bundle),
        seller, listingPin: pin, rail: { railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion }, payee: support.payee,
        ...(rfq ? {} : { price: support.price, generatedAt }) };
    } catch { return null; }
  };
  // The job's admission row when it is accepted, for this Listing, and its buyer is the same identity as `buyer`.
  const acceptedRow = (jobId, buyer) => {
    const row = readOrNull(admission, jobId);
    return record(row) && ACCEPTED_ADMISSION_STATES.includes(row.state) && row.jobId === jobId && row.seller === seller && same(row.listingPin, pin) && sameCanonicalClaimIdentity(row.buyer, buyer) ? row : null;
  };
  return Object.freeze({
    // True only when the job's admission row is accepted, this buyer's, for this Listing,
    // and its scope hash binds this bundle under the row's own buyer.
    exactRequest(input) {
      const { jobId, buyerBundle, generatedAt } = input;
      requireJobId(jobId);
      if (!keys(input, rfq ? ['jobId', 'buyerBundle'] : ['jobId', 'buyerBundle', 'generatedAt']) || (!rfq && !Number.isSafeInteger(generatedAt))) return false;
      const row = acceptedRow(jobId, buyerBundle?.presentedBy), scope = row ? scopeOf(jobId, row.buyer, buyerBundle, generatedAt) : null;
      return scope !== null && sellerContextScopeHash(scope) === row.contextScopeHash;
    },
    // The context request the job's accepted presentation made, `{ scope, buyerIdentityBundle }`: the bundle the ledger kept and the scope
    // rebuilt from its first admission, which must hash to the admitted scope. Null when any record is missing or differs.
    retainedBody(jobId) {
      requireJobId(jobId);
      const row = readOrNull(admission, jobId);
      if (!record(row) || !ACCEPTED_ADMISSION_STATES.includes(row.state) || row.seller !== seller || !same(row.listingPin, pin)) return null;
      const accepted = readOrNull(acceptedPresentation, row.nonce);
      let bundle;
      try { bundle = JSON.parse(accepted?.buyerBundleText); } catch { return null; }
      if (rfq) {
        const first = accepted.firstAdmission;
        if (!keys(first, ['challengeExpiresAt', 'checkedAt']) || !Number.isSafeInteger(first.checkedAt) || !Number.isSafeInteger(first.challengeExpiresAt)
          || first.checkedAt < 0 || row.jobId !== jobId || !sameCanonicalClaimIdentity(row.buyer, bundle?.presentedBy)) return null;
      }
      if (!rfq && !Number.isSafeInteger(accepted.firstAdmission?.generatedAt)) return null;
      const scope = scopeOf(jobId, row.buyer, bundle, accepted.firstAdmission?.generatedAt);
      return scope !== null && sellerContextScopeHash(scope) === row.contextScopeHash ? deepFreeze({ scope, buyerIdentityBundle: bundle }) : null;
    },
    // The scope of the job's completed context step for this buyer, from the durable records only: its accepted
    // admission row and that operation's completed, present answer, whose scope hashes to the admitted one.
    // It says which scope was admitted and answered, not that anything it names is still valid at its source.
    completedScope({ jobId, buyer }) {
      requireJobId(jobId);
      const row = acceptedRow(jobId, buyer);
      // A settled row carries the class its admission transaction gave the stored answer; only `success` has a scope to return.
      if (row?.state === 'settled' && row.contextOutcome !== 'success') return null;
      const outcome = row ? readOrNull(contextOutcome, jobId) : null;
      const scope = outcome?.status === 200 ? presentedScope(outcome.text) : null;
      if (rfq && (!same(scope?.listingPin, pin) || scope?.payee !== support.payee || scope?.seller !== seller)) return null;
      return keys(scope, contextFields(support)) && scope.jobId === jobId && scope.buyer === row.buyer && sellerContextScopeHash(scope) === row.contextScopeHash ? deepFreeze(scope) : null;
    },
  });
}

const VERSION_PIN_KEYS = ['base', 'revision', 'modules'];
const VERSION_TEXT = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const isVersionPin = (value) => keys(value, VERSION_PIN_KEYS) && typeof value.base === 'string' && /^[0-9a-f]{40}$/.test(value.base) &&
  typeof value.revision === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value.revision) &&
  keys(value.modules, MODULE_NAMES) && MODULE_NAMES.every(name => typeof value.modules[name] === 'string' && VERSION_TEXT.test(value.modules[name]));

// The expectation expires with the challenge check. Only the acceptance uses a proven presenter.
function checkAdmission(port, jobId, buyer, time) {
  if (port === null) return null;
  let code;
  try {
    const result = time === undefined ? port.expected(jobId, buyer) : port.admitted(jobId, buyer, time);
    const value = result?.ok === undefined ? result : result.ok === true ? result.value : null;
    if (value?.jobId === jobId && value.role === 'buyer' && sameCanonicalClaimIdentity(value.party, buyer) && isVersionPin(value.pin) &&
        (time === undefined || value.admittedAt === time)) return value;
    code = result?.error?.code;
  } catch (error) {
    if (error instanceof SellerTransportError && ((error.code === 'buyer_access_closed' && error.status === 403) ||
        (error.code === 'PROFILE-JOB-HELD' && error.status === 503))) throw error;
    code = error?.code;
  }
  const closed = code === 'ADMISSION-NOT-LISTED' || code === 'ADMISSION-OTHER-VERSION';
  writeDiagnosticLine(closed || code === 'ADMISSION-LISTED-TWICE' ? code : 'ADMISSION-LIST-UNREADABLE');
  if (closed) throw new SellerTransportError('buyer_access_closed', 403);
  throw Object.assign(new SellerTransportError('PROFILE-JOB-HELD', 503), { message: 'The seller could not check its participant list.' });
}
