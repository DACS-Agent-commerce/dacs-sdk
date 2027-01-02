import { paymentPhase, retainedPaymentStore, deliverThenRecord, deliverySaved, pendingDelivery, owesPaymentEvidence } from './payment-phase.mjs';
import { watchPaymentRecord } from './payment-record-wait.mjs';
import { checkPreCommitmentGate, readSellerPaymentRecords, readSellerProfileFacts, refuseHeldJob, PROFILE_JOB_HELD, heldJobRefusal } from './seller-saved-request.mjs';
import { hasEveryPaymentRecord, missingDeliveryRecords } from './payment-phase.mjs';
import { getDeliveryFinalisationStatus } from '@kynesyslabs/dacs';
import { BASE_REQUIREMENT, isSettlementEvidence } from '@kynesyslabs/dacs';
import { PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor, capture, profileGate, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { decidePair as decideDirectedPair, possibleRequirements, requirementHash } from '@kynesyslabs/dacs';
import { identityPresentationValid, vetRecordBinding } from './session-admission.mjs';
import { sellerPairReader, sellerPolicyDigest } from './two-sided-host.mjs';
import { checkSellerStart, hasCommitmentWork, matchesProfileMark } from './seller-start.mjs';
import { isNfc } from './nfc.mjs';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { createFixtureSettlement } from './fixture-settlement.mjs';
import { keepPaidJobs, operatorBuyerAccessConfig } from '../devnet-demo/buyer-access.mjs';
import { currentAuthorizationFor } from '../devnet-demo/create-pass.mjs';
import { hasDevnetPurchasedReportReader } from '../devnet-demo/native-delivery.mjs';
import { addressForClaim, isCanonicalEd25519Signature } from './demos-claims.mjs';
// Seller agent for one verified fixed-price DEM Listing, acting as phase
// orchestrator (seller-as-phase-orchestrator-v1). Transport-neutral: every
// method takes and returns plain JSON; seller-http.mjs is a narrow adapter.
//
// The seller identity is supplied by the operator as a signing callback over
// raw bytes (never the plugin buyer's key; the agent never sees a buyer key).
// Protocol steps use the pinned SDK seller surface:
//  - respondToFixedPriceAgreementProposalDurable re-derives the Agreement from
//    seller-local authenticated context before signing its contribution;
//  - commitFixedPriceAgreement signs and anchors the FinalityCommitmentRecord
//    after Agreement readback by default, or on exact signatures when enabled;
//  - verifySellerPaymentIntake verifies the pay-dem claim (payer, payee,
//    amount, inclusion after the finalized commitment, deadline, SB-1 identity,
//    SB-2 one-transaction-one-session receipt store) and derives the exact
//    unsigned payment SettlementEvidence.
// The explicit DEM delivery profile additionally consumes that same permit in
// runDurableFulfilmentToDeliveryReady using a seller-retained V2 SessionRecord,
// genuine partyVetCore provenance and independent delivery receipt readback.
// The delivery SettlementEvidence is published only when the operator enables
// deliveryEvidenceEnabled (finishDeliveryEvidence); otherwise its publication,
// and the final bundle closure, stay behind an explicit later SDK finaliser
// call. Not deployed anywhere; tests run it on owned loopback only.
import { heldNativeEvidence } from './payment-evidence-refusal.mjs';
import { isEvidenceMissing, readUnsignedStep } from './seller-unsigned-step.mjs';
import { commitOnSignatureConfig, verifySignatureAgreement, verifyAgreementCreateAuthorization } from './commit-on-signature.mjs';
import { BARE_HASH_DOMAIN, createSignatureDomainLatch } from './signature-domain.mjs';
import { signComponentArtifact, ARTIFACT_SEPARATORS, canonicalize, paymentEvidenceAddress, verifySellerPaymentIntake, commitFixedPriceAgreement, contentHash, isListing, createInMemoryFencedSessionStore, createInMemorySellerReceiptStore, fixedPriceAgreementLogicalAddress, finalizeFixedPriceAgreementContributions, finalityCommitmentAddress, identityBundleHash, isCanonicalJobId, isVerifiedListingAdmission, sameCanonicalClaimIdentity, isIdentityBundle, respondToFixedPriceAgreementProposalDurable, sellerFulfilmentVetModeOf, sellerFulfilmentVetRequirementsViolation, sha256Hex, canonicalSellerSettlementId, compositeVerificationAddress, createFsFencedSessionStore, runDurableFulfilmentToDeliveryReady, verifySettlementEvidence, deriveFixedPriceAgreement, createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { isNativeDeliveryEvidence } from './delivery-evidence.mjs';
import { inlineDeliverySizeProblem } from './inline-delivery.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MAX_STORAGE_ARTIFACT_BYTES, assertStorageJsonDepth } from './wallet-transactions.mjs';
import { dirname, join } from 'node:path';
import { bindWhenNoSigningGate } from './signing-gate-bind.mjs';
import { verifyComponent, DEM_RAIL } from './listing.mjs';
import { railAuthorityConfig, intakeRailDefinition, validateSellerListing } from './rail-authority.mjs';
import { deliverySweep } from '../devnet-demo/delivery-sweep.mjs';
import { unsignedDeliveryEvidence } from './delivery-evidence-retry.mjs';
import { readRetainedBounded, readFailureCode } from './bounded-reads.mjs';
import { isOrchestratorVetMode, listingRevocationProblem, sessionAdmissionConfig, sessionAdmissionProblem, readAdmissionCapability, sellerBundleProblem, sellerRecordVerifier, vetAnchorReceiptProblem, vetRecordProblem, SELLER_PROFILE, twoSidedProfile } from './session-admission.mjs';
import { anchorWriteMessage, fixtureRef, signAnchorWrite, verifyFixtureRecord, writeFixtureAnchor, fixtureTxRef, canonicalSignature } from './fixture-anchors.mjs';
import { createSellerDurableState } from './seller-durable-state.mjs';
import { createRangeRecord } from './seller-range-record.mjs';
import { agentEffectOperation, createAgentEffectSigner } from './agent-effect-signer.mjs';
import { COSIGNATURE_ANSWER, createCosignatureAnswer } from './cosignature-answer.mjs';
import { effectBoundaryBinding } from './effect-boundary.mjs';
import { isResumeAnswer, refuseResume, resumeRequired, resumeRouteKinds, resumeRouteOf, runExplicitResume } from './explicit-resume.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from './seller-capacity-defaults.mjs';
import { NATIVE_PAYMENT_EVIDENCE, NATIVE_READ_MISSES, nativePaymentEvidenceConfig, checkNativePaymentEvidence } from './native-payment-evidence-consumer.mjs';
import { isPaymentEvidenceWalletJournalPair, paymentEvidenceWalletJournalOf } from './payment-evidence-wallet-journal.mjs';
import { demDeliveryContextConfig, demDeliveryContextVetMode, resolveDemDeliverySellerContext } from './dem-delivery-context-consumer.mjs';
import { nativeDemDeliveryConfig, hasGuardedNativeDemDelivery, submitNativeDemDelivery, reconcileNativeDemDelivery, readNativeDemDelivery, verifyNativeDemDeliveryReceipt, isDeadRefusedCreate, isProvenUnsignedAbsence, mayPublishAgain, PASSIVE_RETAINED_READ } from './native-dem-delivery-consumer.mjs';
import { preparedDelivery } from './prepared-delivery.mjs';
import { paidReport, rejectDraft } from './paid-report.mjs';
import { deliverableJournalFor } from './deliverable-wallet-journal.mjs';
import { withDeliveryCheck, deliveryCheck, deliveryCheckRefused, readDelegatedPaymentCreate, readPaymentCreateAdmission, withDelegatedPaymentCreate, withDirectPaymentCreate } from './seller-payment-resume.mjs';
import { runWithAskLimit } from '../devnet-demo/create-operation.mjs';
import { OPERATOR_CLOSING } from '../devnet-demo/operator-approval.mjs';
import { WALLET_NUMBER_HELD } from '../devnet-demo/kept-unsent-number.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { agreementInput, agreementTerms, commitmentReader, commitmentSession, commitmentVerifier, contributionVerifier, deliverableAddress, deliveryEvidenceAddress, ed25519Deps, listingPin, protocolSupport } from './purchase-protocol.mjs';
import { receiptFeeCeilingsConfig } from './receipt-fee-ceilings.mjs';
import { canContinueCreate, continueJobCreate, continuingPayment } from '../devnet-demo/job-create-continuation.mjs';
import { DELIVERY_READS_DIFFER, PAYMENT_REVIEW_CODES, PAYMENTS_TO_CHECK_DIRECTORY, recordPaymentToCheck, removePaymentsToCheck } from './payments-to-check.mjs';
import paymentReviewCodes from './payment-evidence-review-codes.mjs';
import { paymentEvidenceProblem, saveAnchorError } from './payment-evidence-retry.mjs';
import { publicDeliveryProblem } from './negotiation/private-delivery.mjs';
import { createRangePaymentCheck, isRangeOrder } from './negotiation/range-payment.mjs';
import { sellerDiagnostic, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { assertNewText } from '../util/combining.mjs';
import { printable } from '../util/printable.mjs';
import { cutText } from '../util/text.mjs';
import { assertUnsavedText, savedAgreementOf } from '../util/saved-text.mjs';
/** A seller refusal with its stable code and HTTP status (422 by default). */
export class SellerAgentError extends Error {
  constructor(code, message, status = 422, options = {}) {
    super(message,options);
    this.code = code;
    this.status = status;
  }
}

class OpenCommitmentError extends SellerAgentError {}
export class LatePaymentRefusal extends SellerAgentError {}
export function paymentInfoFromSession(session) {
  session ??= {};
  const intake = (session.nativeEvidenceWork ?? session.paymentWork)?.intake;
  const settlementId = intake?.settlementId ?? session.payment?.settlementId;
  const permitId = intake?.permitId ?? session.payment?.permitId;
  const txHash = intake?.settlementIdentity?.txHash ?? session.payment?.txHash;
  return Object.freeze({ settlementId, permitId, txHash });
}

// Only a proven unsigned attempt with no payment can give up its reservation.
export function clearUnsignedCommitmentMark({
  session, commitmentProvenUnsigned, retainsPaymentWork, holdsRecordedPayment,
  refusalCode, releaseSignatureCommitment = () => {}, persist,
}) {
  if (!session || session.commitment || session.signatureCommitmentHeld) return false;
  if (commitmentProvenUnsigned !== true) return false;
  if (refusalCode === 'PROFILE-JOB-HELD') return false;
  let hasPayment;
  try { hasPayment = retainsPaymentWork() !== false || holdsRecordedPayment() !== false; }
  catch { return false; }
  if (hasPayment) return false;
  if (session.commitCreatedAt === undefined && !session.commitmentPublishAsked && !session.signatureCommitmentAttempt) return false;
  delete session.commitCreatedAt;
  delete session.commitmentPublishAsked;
  if (session.signatureCommitmentAttempt) {
    delete session.signatureCommitmentAttempt;
    releaseSignatureCommitment();
  }
  persist(session);
  return true;
}

export function verifyAgreementAgainstMutual({
  agreement, vetRequirements, listingBuyerRequirement, sellerRequirement,
  mutual, buyerBundle, sellerBundle, buyerClaim, sellerClaim,
}) {
  if (mutual === null || mutual === undefined) {
    return Object.freeze({ ok: false, reason: 'both Vet checks have not passed' });
  }
  if (canonicalize(agreement.buyer.vetRecordRef) !== canonicalize(mutual.sellerAboutBuyer.receipt)) {
    return Object.freeze({ ok: false, reason: 'Agreement buyer Vet reference differs from mutual' });
  }
  if (canonicalize(agreement.seller.vetRecordRef) !== canonicalize(mutual.buyerAboutSeller.receipt)) {
    return Object.freeze({ ok: false, reason: 'Agreement seller Vet reference differs from mutual' });
  }
  const pairs = [
    ['buyer', agreement.buyer.vetRecordRef, listingBuyerRequirement, buyerClaim, identityBundleHash(buyerBundle), mutual.sellerAboutBuyer.record],
    ['seller', agreement.seller.vetRecordRef, sellerRequirement, sellerClaim, identityBundleHash(sellerBundle), mutual.buyerAboutSeller.record],
  ];
  for (const [role, ref, expectedReq, primaryClaim, bundleHash, record] of pairs) {
    const entry = vetRequirements.find((item) => canonicalize(item.vetRecordRef) === canonicalize(ref));
    if (!entry || entry.freshness.length !== 0 || entry.dealSpecific.length !== 0) {
      return Object.freeze({ ok: false, reason: `${role} Vet requirement entry is missing or carries results` });
    }
    if (canonicalize(entry.requirement) !== canonicalize(expectedReq)) {
      return Object.freeze({ ok: false, reason: `${role} Vet requirement differs from decided requirement` });
    }
    if (record.evaluatedParty !== primaryClaim || record.bundleHash !== bundleHash) {
      return Object.freeze({ ok: false, reason: `${role} Vet record party or bundle hash differs from Agreement` });
    }
  }
  return Object.freeze({ ok: true });
}

// What the native profile reads and writes instead of a fixture substrate.
const fixtureDisabled = async () => { throw new SellerAgentError('fixture_substrate_disabled', 'the native seller profile has no fixture substrate', 503); };
const NATIVE_PROFILE_FIXTURE = Object.freeze({ read: fixtureDisabled, write: fixtureDisabled });
const COMMITMENT_RECORD_MARGIN_MS = 60_000;
const DELIVERY_SCHEMA_DEADLINE_MS = 10_000;
// The operator's check of an open order's report: how long after the request it starts, so that a slow module does not delay the
// answer, and how long one check of a job stands for its later requests.
const OPEN_REPORT_CHECK_DELAY_MS = 2_000, OPEN_REPORT_CHECK_EVERY_MS = 5 * 60_000;
const PLACEHOLDER_SETTLEMENT_ID = canonicalSellerSettlementId({ kind: 'demos', txHash: '0'.repeat(64) });
const PLACEHOLDER_AGREEMENT_SIGNATURE = Buffer.alloc(64, 0).toString('base64url');
// The seller agent's profile gates, each thrown only before any read, write,
// signature or send of its operation. They are definite refusals that keep no
// effect in the journal, so a request refused while the operator's
// configuration was incomplete runs once it is complete. A new gate goes here.
export const SELLER_PRE_EFFECT_REFUSALS = Object.freeze(['vet_context_required', 'session_admission_required', 'settlement_profile_unavailable', 'rail_unavailable', 'native_evidence_required', 'bundle_finalization_unavailable']);
// These refusals precede an effect. An OpenCommitmentError carries the same
// deadline code for the caller while publication still needs readback.
// A commitment_failed result can also follow a write and stays uncertain.
const purchaseRefusals = ['PROFILE-JOB-MISSING', 'PROFILE-JOB-POLICY-CHANGED', 'VET_RECORD_REFUSED'];
export const NO_EFFECT_ERRORS = Object.freeze([...purchaseRefusals, 'peer_job_capacity', 'session_not_admitted', 'context_admission_closed','session_admission_unavailable', 'buyer_access_closed', 'signature_commitment_disabled', 'signature_buyer_not_admitted', 'signature_agreement_invalid', 'signature_connection_unavailable', 'seller_signature_buyer_unresolved', 'unknown_job', 'not_agreed', 'agreement_not_anchored', 'agreement_anchor_invalid', 'agreement_substituted', 'agreement_deadline_passed', 'not_committed', 'payment_already_recorded', 'buyer_bundle_invalid', 'buyer_bundle_unauthenticated', 'self_dealing', 'job_invalid', 'buyer_mismatch', 'seller_mismatch', 'job_taken', 'not_delivered', 'no_bundle_request', 'bundle_invalid', 'no_seller_copy', 'seller_native_evidence_conflict', 'payment_tx_hash_invalid', 'deliverable_unavailable', ...SELLER_PRE_EFFECT_REFUSALS]);
/** Synchronous signing-time guard requiring that the deliverable check passed for the exact target hash in this call. */
export function assertDeliverableChecked(checkedHash, expectedHash) {
  if (typeof expectedHash !== 'string' || expectedHash.length === 0 || checkedHash !== expectedHash) {
    throw new SellerAgentError('deliverable_unavailable', 'the seller cannot produce a valid deliverable for this Agreement', 503);
  }
}
const NO_EFFECT_CODES = new Set(NO_EFFECT_ERRORS);
// The two bundle routes that run an attempt; the buyer-copy route is a read.
const BUNDLE_PATHS = new Set(['/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature']);
// The cause a failed read of a retained source gives a withheld replay; any other failure of the read is `unavailable`.
const SOURCE_CAUSE_BY_READ_FAILURE = Object.freeze({ timeout: 'timeout', 'reply-limit': 'too_large' });
const sourceCauseOf = (readError) => SOURCE_CAUSE_BY_READ_FAILURE[readFailureCode(readError)] ?? 'unavailable';
const sourceUnavailable = (cause) => new SellerTransportError('seller_source_unavailable', 503, { cause });
// The Deliverable receipt check answers `invalid` for a receipt that differs and for a block that does not confirm it yet, so a reason names both.
const receiptVerdictText = (verdict) => verdict === 'invalid' ? 'unconfirmed or different' : verdict;
// The store shows no permit to compare with the payment work: it has no row for it, its row holds another permit, or the status is unknown.
const PERMIT_UNREAD = 'seller_native_evidence_permit_unread';
// What a completed commitment answer says, by route.
const COMMITMENT_ANSWER_STATUS = Object.freeze({ '/dacs/v1/commitments': 'committed', '/dacs/v1/commitments/signature': 'commitment-held' });
export const UNCERTAIN = Object.freeze({ error: 'operation_uncertain', message: 'The seller operation outcome is unavailable; no completion or finality is established.' });
/** Whether a payment answer says the payment is still in progress: held, or evidenced with its delivery not done. */
export const isPendingPaymentAnswer = (answer) => answer?.status === 'held' || (answer?.status === 'payment-evidenced' &&
  (!['delivered', 'delivery-ready'].includes(answer.delivery?.status) || answer.delivery?.evidencePublication === 'held-readback-only'));
/** Whether a payment answer is final: delivered, delivery-ready, or payment-evidenced with its delivery done. */
export const isFinalPaymentAnswer = (answer) => ['delivered', 'delivery-ready'].includes(answer?.status) || (answer?.status === 'payment-evidenced' && !isPendingPaymentAnswer(answer));
// The payment authorization inside a saved intake, without the members the intake adds to it.
const intakeAuthorization = (intake) => {
  const { permitId, ...authorization } = intake;
  for (const name of ['disposition', 'fulfilment', 'reason']) delete authorization[name];
  return { permitId, authorization };
};
// A held answer can describe a signed delivery. Keep its lease without changing the buyer's answer bytes.
const openDeliveryAnswers = new WeakSet();
const pendingRecheck = answer => openDeliveryAnswers.has(answer) && answer.reason === 'payment_readback_required';
/** The one classification of an authenticated seller command's result
 * ({answer}, {error} or {held}), for its first run (HTTP finish) and for its
 * recovery (reconcileTransport). Only a refusal from the no-effect list keeps
 * its status; any other failure is uncertain. A release needs `retained:
 * false`, proof that no work of exactly this command is kept. A recovery
 * settles only what the store accepts (completion, or a proposal/payment retry
 * or release), and under an expired delegation only completion. A resume answer
 * (isResumeAnswer), checked first, is sent as itself and keeps its attempt open. */
export function transportOutcome(path, result = {}, { retained = true, recovering = false, readOnly = false, resumed = false, scopedResume = false } = {}) {
  const { answer, error, held, cause = error } = result;
  if (isResumeAnswer(error)) return { disposition: 'refused', status: 503, value: { error: error.code, message: error.message, cause: error.cause }, settle: true, retry: false, noEffect: false };
  // A delegated payment resume whose CREATE send was invoked but whose answer was lost is an unknown outcome, not progress: only a
  // readback can settle it, so the attempt stays open and the next request reaches the wire again (which answers its replay). The
  // ordinary payment answer keeps its progress classification.
  if (scopedResume && path === '/dacs/v1/payments' && answer?.delivery?.sendUnresolved === true) {
    return { disposition: 'indeterminate', reason: 'the payment resume\'s send outcome is unknown', status: 503, value: UNCERTAIN, settle: !recovering, retry: false, noEffect: false };
  }
  const failed = Object.hasOwn(result, 'error');
  const payment = path === '/dacs/v1/payments', proposal = path === '/dacs/v1/agreements/proposals', bundle = BUNDLE_PATHS.has(path);
  const openCommitment = error instanceof OpenCommitmentError;
  const refusal = !openCommitment && error instanceof SellerAgentError && NO_EFFECT_CODES.has(error.code)
    && (!purchaseRefusals.includes(error.code) || error.status === 409);
  const rejected = refusal || ((proposal || answer?.code !== 'party_vet_non_pass') && (answer?.status === 'rejected' || answer?.disposition === 'rejected' || (payment && answer?.status === 'indeterminate')));
  if (held !== undefined || (failed && !refusal) || (proposal && rejected && retained)) return { disposition: 'indeterminate', reason: String(held ?? error?.code ?? answer?.reason ?? 'operation_uncertain').slice(0, 240), status: 503,
    value: openCommitment ? { ...UNCERTAIN, message: error.message } : UNCERTAIN, settle: !recovering, retry: false, noEffect: false,
    ...(failed || cause !== undefined ? { cause, causeCode: readFailureCode(cause) } : {}) };
  const noEffect = rejected && !resumed && !retained;
  const final = isFinalPaymentAnswer(answer);
  const retry = !noEffect && !openDeliveryAnswers.has(answer) && ((proposal && ['waiting', 'indeterminate'].includes(answer?.disposition)) || (payment && (refusal ? retained : isPendingPaymentAnswer(answer) || (retained && !final))));
  if (recovering && !(readOnly ? !retry && !noEffect && !rejected : retry || noEffect ? proposal || payment || bundle : !rejected)) {
    return { disposition: 'indeterminate', reason: String(refusal ? error.code : answer?.reason ?? 'seller_transport_work_retained').slice(0, 240), status: 503, value: UNCERTAIN, settle: false, retry: false, noEffect: false };
  }
  return { disposition: noEffect ? 'no-effect' : retry ? 'retry' : 'present', status: refusal ? error.status : 200,
    value: refusal ? { error: error.code, message: error.message } : answer, settle: true, retry, noEffect };
}
import { proposalTimeProblem } from './seller-proposal-time.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
// Readback failures of retained native evidence work (the commitment and
// Agreement readback): a retry answers them as held, with the cause.
const RETAINED_READBACK_FAILURES = new Set(['commitment_failed', 'commitment_readback_required', 'substrate_unavailable', 'agreement_not_anchored', 'agreement_anchor_invalid', 'agreement_substituted', 'seller_agreement_readback_required']);
// A claimed pay-dem transaction hash as core payment intake reads it
// (lower case, without `0x`): the transport admits either form.
export const paymentTxHash = (txHash) => String(txHash).toLowerCase().replace(/^0x/, '');

const sessionFingerprint = session => sha256Hex(canonicalize(session));

// A new report draft can be checked under the job lock. A different purchase
// snapshot must wait for another pass, before the report check can log anything.
async function sweepReportProblem(session, current, check) {
  if (!current?.nativeEvidenceWork || sessionFingerprint({ ...current,
    nativeEvidenceWork: { ...current.nativeEvidenceWork, reportDraft: session.nativeEvidenceWork.reportDraft } }) !== sessionFingerprint(session)) {
    return 'the seller session changed during the delivery check';
  }
  return await check(current) ? null : 'the report is not ready for delivery';
}
// What is kept of a wallet answer: its status, transaction hash and reason, bounded.
const walletAnswer = (answer) => ({ status: typeof answer?.status === 'string' ? answer.status.slice(0, 32) : 'missing',
  ...(typeof answer?.txHash === 'string' ? { txHash: answer.txHash.slice(0, 128) } : {}), ...(typeof answer?.reason === 'string' ? { reason: answer.reason.slice(0, 240) } : {}) });

// PROFILE.json sellerRequirement: the fixed requirement the buyer vets this
// seller against (the devnet-demo profile's SELLER_REQUIREMENT is the same
// empty requirement); the buyer's own bundle is vetted against the Listing's
// exact buyerRequirement.
const SELLER_REQUIREMENT = Object.freeze({ requirementVersion: '1', required: Object.freeze([]), preferredPresentation: 'any' });
const vetUnverified = (reason, cause) => new SellerAgentError('seller_state_unverified', reason, 503, { cause });

/** The host's check of the seller's receipt fee ceilings; see `receipt-fee-ceilings.mjs`. */
export { receiptFeeCeilingsConfig };
// The seller receipt of an ordinary committed answer: the exact Agreement's hash, and the most the buyer reserves for it (its price plus
// the Pay and anchor fee ceilings) as canonical decimal OS text. The wire response signature covers it; the Agreement, the commitment
// record and every transaction stay as they are.
const sellerReceiptOf = (agreement, ceilings) => ({ agreementHash: contentHash(agreement),
  reservedMaximumOs: (BigInt(agreementTerms(agreement).price.amountOs) + BigInt(ceilings.payFeeCeilingOs) + BigInt(ceilings.anchorFeeCeilingOs)).toString(10) });

// The longest settlement ID the seller's durable store binds, in UTF-16 units.
const MAX_SETTLEMENT_ID_LENGTH = 512;
// The longest reason a delivery recovery is held with, in UTF-16 units: room for a wallet journal's prefix and its 240-unit cause.
const MAX_HELD_REASON_LENGTH = 360;
/** Build a deterministic report from the Agreement, its exact Listing and settlement ID.
 * Throws SellerAgentError for a malformed job, a mismatched Listing, or a settlement ID that is
 * not a string of 1 to 512 characters. */
export function buildReport({ agreement, listing, settlementId }) {
  if (!isCanonicalJobId(agreement?.jobId)) throw new SellerAgentError('job_invalid', 'jobId is not canonical');
  const terms = readAgreement(agreementTerms, agreement);
  // The Agreement's pin names the Listing three ways; the report prints its ID and version, so all must match.
  const pinned = agreement.listingRef;
  if (!isListing(listing) || contentHash(listing) !== pinned?.contentHash
    || listing.listingId !== pinned.listingId || listing.listingVersion !== pinned.version) {
    throw new SellerAgentError('listing_invalid', 'Listing does not match the Agreement');
  }
  if (typeof settlementId !== 'string' || settlementId.length < 1 || settlementId.length > MAX_SETTLEMENT_ID_LENGTH) {
    throw new SellerAgentError('settlement_invalid', `settlementId must be a string of 1 to ${MAX_SETTLEMENT_ID_LENGTH} characters`);
  }
  return {
    reportVersion: '1',
    kind: 'dacs-chatgpt-plugin/fixture-test-report',
    jobId: agreement.jobId,
    agreementHash: readAgreement(contentHash, agreement),
    listing: terms.listing,
    title: listing.offering.title,
    settlementId,
    body: [
      `Deterministic fixture report for job ${agreement.jobId}.`,
      `Listing ${terms.listing.listingId}@v${terms.listing.version}, price ${terms.price.amount} ${terms.price.currency}.`,
      'SIMULATED offline fixture content; not a real market report.',
    ],
  };
}

// `read(agreement)`, refusing an Agreement it cannot read (a missing term, no content hash) as `agreement_invalid` with the cause.
function readAgreement(read, agreement) {
  try { return read(agreement); }
  catch (cause) { throw new SellerAgentError('agreement_invalid', 'the Agreement is malformed', 422, { cause }); }
}

// The substrate is chosen once, never by fallback. `agreementAnchor` and
// `nativeArtifactAnchor` (programmatic operator capabilities) together select
// the native profile: commit reads the buyer's Agreement as its native Demos
// SR-2 storage CREATE and publishes the FinalityCommitmentRecord natively. Any
// other native capability needs both, and that profile takes no `anchors`: a
// remaining fixture read or write refuses (fixture_substrate_disabled). The
// simulated fixture substrate is used only when it is passed as `anchors` with
// no native capability and `simulatedFixture: true`: that profile signs over
// the not-performed Vet references and the unsigned in-code rail, so it is
// never chosen by default.
// The native profile signs an Agreement only with the operator's authenticated
// Vet context (`demDeliveryContext`), never the synthetic not-performed Vet
// references, and only over a rail its steward-signed `railAuthority` makes
// selectable, pinned into the session first (rail-authority.mjs). It commits
// or takes payment only with the whole chain to delivery
// (`nativePaymentEvidence`, `demDeliveryContext`, `nativeDemDelivery`) and the
// pinned rail: a commitment it could not settle would make the buyer pay for
// nothing. No profile signs a completed DACS-5 bundle (the ST-11 finalizer is
// not wired; bundle_finalization_unavailable).
// The native profile opens a new session only for the presentation the job's
// context admission accepted into the challenge ledger (the context route
// consumed a challenge this seller issued for its job and buyer, durably), on a
// Listing its own revocation check (core checkListingRevocation over the
// operator's readings) finds not revoked, and under the operator's
// `sessionAdmission` (session-admission.mjs): the exact profile of both parties
// and the Vet records the references name, checked strictly against the
// requirement invocations the delivery runner checks, for a retained context
// too. A proposal never makes a session on its own.
// `closedBootstrapGate({ route, jobId })` (closed-bootstrap-gate.mjs) answers null
// or a refusal `{ code, status }`; every direct effect entry of the native
// profile asks it first, and an agent built without it refuses them all.
// `contextRequest({jobId, buyerBundle, generatedAt})` (seller context route,
// seller-context-route.mjs createSellerContextRecords exactRequest) is true only
// when the seller durably admitted exactly that context request for the job.
// What the agent needs of the kit's one challenge ledger (the transport store's `challenges`). `challengeLedger` is required
// with `sessionAdmission`; without it, or without one of these methods, createSellerAgent throws a TypeError.
const CHALLENGE_LEDGER_METHODS = Object.freeze(['retained', 'jobBinding']);
export async function createSellerAgent(options) {
  // Before the options are read, so a call without any is refused by the guard too.
  assertKitOperationAdmitted('createSellerAgent');
  let { effectSigner, integritySigner, readOnlyAnswerSigner, effectBoundary, listing, anchors, observeDemosTransfer, afterPaymentObservation = null, now = () => Date.now(), durableDirectory, agreementAnchor = null, nativePaymentEvidence = null, demDeliveryContext = null, nativeDemDelivery = null, nativeArtifactAnchor = null, deliverableProducer = null, deliverySchemaVerifier = null, maxJobs = DEFAULT_SELLER_MAX_JOBS, jobSlotReleased, deliveryEvidenceEnabled = false, buyerAccess = null, readIssued = null, vetMode: vetModeOption, commitOnSignature = false, signatureBuyer = null, signatureCommitmentReady = null, contextRequest = null, closedBootstrapGate = null, railAuthority = null, sessionAdmission = null, challengeLedger = null, reconcilePaymentEvidence = null, resumeDeliverableCreate = null, simulatedFixture = false, receiptFeeCeilings = null, twoSided: hostChecks = null, purchaseProfile = null, recordWait = null, negotiationMode, rangePayment = null, privateDeal = null } = options;
  const network = rememberNetwork();
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 1) throw new TypeError('maxJobs must be a positive safe integer');
  commitOnSignature = commitOnSignatureConfig(commitOnSignature);
  if (typeof simulatedFixture !== 'boolean') throw new TypeError('simulatedFixture must be true or false');
  if (signatureBuyer !== null && !/^did:demos:agent:[0-9a-f]{64}$/.test(signatureBuyer)) throw new TypeError('signatureBuyer must be an admitted buyer claim or null');
  if (signatureCommitmentReady !== null && typeof signatureCommitmentReady !== 'function') throw new TypeError('signatureCommitmentReady must be a function or null');
  if (commitOnSignature && !durableDirectory) throw new TypeError('commitment on signature requires durable seller state');
  // Every effect signature is made inside a pass of the host's effect boundary; the durable state gets only the integrity role.
  if (!effectSigner?.claim || typeof effectSigner.sign !== 'function') throw new TypeError('effectSigner must be the seller key\'s effect role (claim + sign)');
  if (integritySigner?.claim !== effectSigner.claim || typeof integritySigner.sign !== 'function') throw new TypeError('integritySigner must be the same seller key\'s integrity role');
  // Each direct composition names all three of the key's roles, so none can fall back on another.
  if (typeof readOnlyAnswerSigner !== 'function') throw new TypeError('readOnlyAnswerSigner must be the same seller key\'s read-only answer role');
  const boundaryBinding = effectBoundaryBinding(effectBoundary);
  if (boundaryBinding === undefined) throw new TypeError('effectBoundary must be the host\'s effect boundary (createEffectBoundary)');
  if (agreementAnchor !== null && (typeof agreementAnchor?.readAgreement !== 'function' || typeof agreementAnchor.source !== 'string')) throw new Error('agreementAnchor must expose source and readAgreement');
  if (!sameCanonicalClaimIdentity(listing?.seller?.identity?.presentedBy,effectSigner.claim)) throw new Error('the seller signer does not control this Listing');
  if ((listing?.offering?.deliverable?.accessModel ?? 'public') !== 'public') throw new Error('unsupported Listing: seller delivery requires public access');
  // DACS-4 §9.6.1: larger payloads require an extended pointer. This
  // profile prepares inline storage only, so refuse before any Agreement.
  if (listing?.offering?.deliverable?.expectedSizeBytes > 128 * 1024) throw new Error('unsupported Listing: inline storage delivery supports at most 131072 bytes; larger payloads require an extended pointer');
  if (contextRequest !== null && typeof contextRequest !== 'function') throw new Error('contextRequest must be a function');
  if (closedBootstrapGate !== null && typeof closedBootstrapGate !== 'function') throw new TypeError('closedBootstrapGate must be a function or null');
  const admittedContextRequest = (input) => { try { return contextRequest?.(input) === true; } catch { return false; } };
  const resolvePrivateDeal = () => (typeof privateDeal === 'function' ? privateDeal() : privateDeal);
  const support = protocolSupport(listing, negotiationMode);
  if (!support.supported) throw new Error(`unsupported Listing: ${support.reasons.join('; ')}`);
  const access=operatorBuyerAccessConfig(buyerAccess);
  const assertBuyer=(buyer,jobId,{proposal=false}={})=>{
    if(!access){
      if(nativeArtifactAnchor?.source==='dacs-devnet-demo-native-artifacts/v1')throw new SellerAgentError('buyer_access_closed','operator buyerAccess capability is missing',409);
      return;
    }
    try{if(proposal)access.assertWallet(addressForClaim(buyer));else access.assertSellerWallet(addressForClaim(buyer),jobId);}
    catch(error){if(error.code==='buyer_access_closed')throw new SellerAgentError(error.code,error.message,409);throw error;}
  };
  // Recovery uses the same job-scoped paid-order authority as ordinary work.
  // Only unpaid outsiders fall back to inspecting issued unknown writes.
  const buyerAccessClosed=(session,jobId)=>{
    try{assertBuyer(session.buyerBundle.presentedBy,jobId);return false;}
    catch(error){if(error.code==='buyer_access_closed')return true;throw error;}
  };
  const closedAccessMessage=`this operator accepts only its configured custody buyer while openBuyerAccess is off; ${readIssued?'no unknown issued write remains to read back':'no reader of issued writes is configured, so none was read back'}`;
  const claim = effectSigner.claim;
  const signatureDomainLatch = createSignatureDomainLatch();
  const readSignatureNetworkInfo = typeof nativeArtifactAnchor?.readNetworkInfo === 'function'
    ? () => nativeArtifactAnchor.readNetworkInfo()
    : typeof agreementAnchor?.readNetworkInfo === 'function'
      ? () => agreementAnchor.readNetworkInfo()
      : typeof anchors?.readNetworkInfo === 'function'
        ? () => anchors.readNetworkInfo()
        : null;
  const nativeEvidence = nativePaymentEvidenceConfig(nativePaymentEvidence);
  const deliveryContext = demDeliveryContextConfig(demDeliveryContext);
  // Capture the provider before the host transfers its inputs to the stores.
  // Only the purchase's saved profile may select this reader.
  const directedReader = sellerPairReader(deliveryContext);
  // The agent's one Vet mode (default counterparty): the host composes it, and it
  // must be the mode its DEM context capability was built in (none: the default).
  const vetMode = sellerFulfilmentVetModeOf(vetModeOption);
  if (vetMode === null) throw new TypeError('vetMode is not a supported fulfilment Vet mode');
  if (vetMode !== (deliveryContext ? demDeliveryContextVetMode(deliveryContext) : sellerFulfilmentVetModeOf(undefined))) {
    throw Object.assign(new TypeError('the seller agent and its DEM delivery context are composed in different Vet modes'), { code: 'vet_mode_mismatch' });
  }
  const nativeDelivery = nativeDemDeliveryConfig(nativeDemDelivery);
  if ((nativeArtifactAnchor === null) !== (deliverableProducer === null)) throw new TypeError('native demo artifacts and the genuine deliverable producer must be configured together');
  if (nativeArtifactAnchor && (nativeArtifactAnchor.writer !== claim || typeof nativeArtifactAnchor.publish !== 'function' || typeof nativeArtifactAnchor.readRetained !== 'function' || typeof nativeArtifactAnchor.verifyReceipt !== 'function' || typeof deliverableProducer !== 'function')) throw new TypeError('native demo artifact capability is incomplete or belongs to another seller');
  if (nativeEvidence && (!durableDirectory || !agreementAnchor || typeof nativeEvidence.anchorEvidence !== 'function')) throw new TypeError('native evidence requires durable seller state, native Agreement readback and an explicit seller wallet anchor capability');
  if (reconcilePaymentEvidence !== null && (typeof reconcilePaymentEvidence !== 'function' || !nativeEvidence)) throw new TypeError('reconcilePaymentEvidence must be the seller wallet\'s journal question for the native evidence anchor, or null');
  if (deliveryContext && (!nativeEvidence || !durableDirectory)) throw new TypeError('DEM delivery context requires the durable native evidence profile');
  if (nativeDelivery && !deliveryContext) throw new TypeError('native DEM delivery requires the authenticated DEM delivery context');
  if (nativeDelivery && !hasGuardedNativeDemDelivery(nativeDelivery)) throw new TypeError('native DEM delivery requires guarded submission (submitAuthorized); it is refused before any Agreement is signed');
  // CORE §5.1: the resume that lets a plain absence of a submitted
  // Deliverable send its kept CREATE again (and answers `unsigned` for a new
  // signature) comes only from the createDeliverableWalletJournal whose guarded
  // submit is the capability's, so that every signed Deliverable CREATE is kept.
  const deliverableJournal = deliverableJournalFor(nativeDelivery, resumeDeliverableCreate);
  if(typeof deliveryEvidenceEnabled!=='boolean'||(deliveryEvidenceEnabled&&(!nativeArtifactAnchor||!nativeDelivery)))throw new TypeError('delivery evidence publication requires the explicit native demo delivery profile');
  function heldProfile(jobId) { return new SellerAgentError(PROFILE_JOB_HELD, heldJobRefusal(jobId).message, 503); }
  const sessions = new Map(), restoredMarks = new Map(); // A refused restore leaves the session cache empty.
  const stepVetReads = new AsyncLocalStorage();
  const runVetStep = (fn) => stepVetReads.run(new Map(), fn);
  function twoSidedOrder(jobId) {
    try { const profile = (purchaseProfile ?? challengeLedger?.purchaseProfile)?.(jobId), mark = sessions.get(jobId)?.twoSidedProfile ?? restoredMarks.get(jobId);
      if (mark !== undefined && !matchesProfileMark(profile, mark)) throw heldProfile(jobId);
      return twoSidedProfile(profile);
    }
    catch { throw heldProfile(jobId); }
  }
  // True only for an order whose saved profile says that it is ordinary; an unsaved or unreadable one is no such answer.
  function savedAsOrdinary(jobId) {
    try { return (purchaseProfile ?? challengeLedger?.purchaseProfile)?.(jobId) !== undefined && !twoSidedOrder(jobId); } catch { return false; }
  }
  // False only for a saved profile that is damaged or of neither kind. A store that cannot be read at all is not this order's fault.
  function readableKind(jobId) {
    let profile;
    try { profile = (purchaseProfile ?? challengeLedger?.purchaseProfile)?.(jobId); } catch (error) {
      if (error instanceof SyntaxError || error?.code === 'tp1_purchase_profile_mismatch') return false;
      throw error;
    }
    try { twoSidedProfile(profile); return true; } catch { return false; }
  }
  // Called only after this job selected the two-sided path. Direct agents may supply the ports on admission.
  // The host wires its stores after agent construction. Resolve them on each question, including the last
  // synchronous check before signing. Never mix a partial host pair with readers from another source.
  function savedPorts(jobId) {
    try {
      const host = hostChecks?.();
      return host && ['readSavedRequest', 'ownList', 'readVetPair'].some(name => name in host) ? host : admission;
    } catch { throw heldProfile(jobId); }
  }
  // Without the host's own ports, a saved two-sided job reads its pair through the context provider.
  function providerPair(jobId) {
    return Boolean(directedReader) && twoSidedOrder(jobId) && savedPorts(jobId) === admission;
  }
  const savedLocal = jobId => savedPorts(jobId)?.local ?? admissionLocal();
  function sellerRequirement(context) {
    const ref = canonicalize(context.input.seller.vetRecordRef);
    return context.vetRequirements.find(item => canonicalize(item.vetRecordRef) === ref)?.requirement;
  }
  function acceptsPresenceOnlyForSession(session) {
    if (!twoSidedOrder(session.jobId) || savedPorts(session.jobId) === admission) return false;
    const context = session.demDeliveryContext;
    if (!context?.input?.seller?.vetRecordRef || !Array.isArray(context.vetRequirements)) return false;
    const req = sellerRequirement(context);
    return req !== undefined && canonicalize(req) === canonicalize(BASE_REQUIREMENT);
  }
  const nativeProfile = agreementAnchor !== null || nativeArtifactAnchor !== null || nativeEvidence !== null || deliveryContext !== null || nativeDelivery !== null;
  if (nativeProfile && (agreementAnchor === null || nativeArtifactAnchor === null)) throw new TypeError('the native seller profile needs both agreementAnchor and nativeArtifactAnchor; it never falls back to the fixture substrate');
  if (nativeProfile && anchors != null) throw new TypeError('the native seller profile takes no fixture substrate (anchors)');
  if (!nativeProfile && (typeof anchors?.read !== 'function' || typeof anchors.write !== 'function')) throw new TypeError('a seller agent needs agreementAnchor and nativeArtifactAnchor, or an explicit fixture substrate (anchors)');
  if (nativeProfile && simulatedFixture) throw new TypeError('the native seller profile is not the simulated fixture profile');
  if (!nativeProfile && !simulatedFixture) throw new TypeError('the fixture substrate (anchors) is the simulated fixture profile: it signs over not-performed Vet references and an unsigned rail, and needs simulatedFixture: true');
  // The native profile declares a seller receipt on every ordinary committed answer, so it needs both ceilings; the fixture profile
  // declares one only when it is given them.
  const receiptCeilings = receiptFeeCeilingsConfig(receiptFeeCeilings);
  if (nativeProfile && receiptCeilings === null) throw new TypeError('the native seller profile needs receiptFeeCeilings: { payFeeCeilingOs, anchorFeeCeilingOs } as canonical decimal OS text');
  const committedReceipt = (agreement) => (receiptCeilings ? { sellerReceipt: sellerReceiptOf(agreement, receiptCeilings) } : {});
  // This native profile has no extended-pointer publisher. A signed exact
  // size is its pre-payment capacity bound, including for default Listings.
  // General DACS Listings may omit it; this inline-only profile cannot.
  const inlineSizeProblem = nativeProfile ? inlineDeliverySizeProblem(listing) : null;
  const rail = railAuthorityConfig(railAuthority);
  if (rail && !nativeProfile) throw new TypeError('the simulated fixture profile takes no railAuthority; it uses only the simulated fixture rail');
  if (nativeProfile && !rail) throw new TypeError(`the native seller profile needs railAuthority: it selects ${DEM_RAIL.railId} only from its steward-signed definition`);
  const admission = sessionAdmissionConfig(sessionAdmission);
  // The wallet supplies no local policy. Use the same binding and digest as
  // the wire, never the profile or policy digest from the saved request.
  const admissionLocal = () => {
    if (!hostChecks || admission?.local !== undefined) return admission?.local;
    const profile = boundaryBinding.profile, policyDigest = sellerPolicyDigest(demDeliveryContext);
    return profile.modules && policyDigest ? { profile, policyDigest } : undefined;
  };
  if (admission && !nativeProfile) throw new TypeError('the simulated fixture profile takes no sessionAdmission');
  if (challengeLedger !== null && !CHALLENGE_LEDGER_METHODS.every(name => typeof challengeLedger[name] === 'function')) throw new TypeError(`challengeLedger must provide ${CHALLENGE_LEDGER_METHODS.join(', ')}`);
  if (admission && challengeLedger === null) throw new TypeError('sessionAdmission needs the challengeLedger that issues and admits its nonces');
  if (nativeProfile) anchors = NATIVE_PROFILE_FIXTURE;
  const settlementChain = nativeEvidence !== null && deliveryContext !== null && nativeDelivery !== null;
  // DACS-4 PC-7(b) catch-up: a profile that takes payment needs the wallet's
  // journal question, so an anchor whose outcome is unknown (a throw, a crash
  // during the wallet call, a dropped submission) always has a way to land;
  // without it a paid order would be held for good. Its answer ('unsigned') is
  // the only one that lets the agent sign the same evidence again, so the
  // anchor and the question come from one createPaymentEvidenceWalletJournal,
  // which keeps every signed CREATE and reads its fate from the chain: any
  // other pair, a wrapper or two journals included, is refused, for an agent
  // composed directly as for the host.
  if (settlementChain && reconcilePaymentEvidence === null) throw new TypeError('the native settlement profile needs reconcilePaymentEvidence, the seller wallet\'s journal question for the evidence anchor (createPaymentEvidenceWalletJournal)');
  if (settlementChain && !isPaymentEvidenceWalletJournalPair(nativeEvidence.anchorEvidence, reconcilePaymentEvidence)) {
    throw new TypeError('the native settlement profile takes the payment-evidence anchor and reconcilePaymentEvidence only from one createPaymentEvidenceWalletJournal: nativePaymentEvidence must anchor with its anchorEvidence');
  }
  // That journal also keeps the exact signed CREATE, whose public projection
  // the evidence readback needs (the name index alone cannot authenticate
  // it): the agent reads it from the journal, read only, so a consumer
  // composed without a reader of its own still reads its evidence back.
  const walletJournal = settlementChain ? paymentEvidenceWalletJournalOf(nativeEvidence.anchorEvidence) : null;
  // Checked before any session, signature, read or write. These profile gates
  // (and native_evidence_required, bundle_finalization_unavailable) are
  // seller-http.mjs SELLER_PRE_EFFECT_REFUSALS: definite no-effect refusals.
  const assertVetContext = () => {
    if (nativeProfile && !deliveryContext) throw new SellerAgentError('vet_context_required', 'the native seller profile signs an Agreement only with the authenticated Vet context (demDeliveryContext)', 503);
  };
  const assertSessionAdmission = () => {
    if (nativeProfile && !admission) throw new SellerAgentError('session_admission_required', 'the native seller profile opens a session only under the seller\'s session admission (profile, challenge, revocation and Vet records)', 503);
  };
  const nativeUnavailable=()=>{throw new SellerAgentError('settlement_profile_unavailable','native payment handling is not assembled',503);};
  const assertPaymentChain = () => {
    if (nativeProfile && !settlementChain) throw new SellerAgentError('settlement_profile_unavailable', 'the native seller profile takes payment only with native payment evidence, the DEM delivery context and native DEM delivery', 503);
  };
  // RAV-R1..R3, R5 against the session's own pin (a new session's pin before it
  // is retained). Fixture sessions carry none and use the simulated rail.
  const assertRailPin = (railPin, sessionState) => {
    if (!nativeProfile) return;
    const verdict = rail.evaluate(railPin, sessionState);
    if (verdict.decision !== 'pass') throw new SellerAgentError('rail_unavailable', `the ${sessionState === 'new' ? 'selected' : 'pinned'} ${DEM_RAIL.railId} rail is not usable: ${verdict.decision} (${verdict.reason})`, 503);
  };
  const schemaUrl = listing.offering.deliverable.schemaUrl;
  const verifySchema = deliverySchemaVerifier?.verify?.bind(deliverySchemaVerifier);
  if (nativeProfile && schemaUrl !== undefined &&
      (deliverySchemaVerifier?.schemaUrl !== schemaUrl || typeof verifySchema !== 'function')) {
    throw new TypeError('unsupported delivery schema: supply deliverySchemaVerifier { schemaUrl, verify } for the Listing before accepting agreements');
  }
  // The verifier is the application's: its answer is awaited only until a deadline, before the permit is spent.
  // A late, thrown or missing answer is indeterminate (held, permit unspent), and the abandoned call is aborted.
  const schemaDeadlineMs = deliverySchemaVerifier?.timeoutMs ?? DELIVERY_SCHEMA_DEADLINE_MS;
  if (!Number.isSafeInteger(schemaDeadlineMs) || schemaDeadlineMs < 1 || schemaDeadlineMs > DELIVERY_SCHEMA_DEADLINE_MS) throw new TypeError(`deliverySchemaVerifier.timeoutMs must be an integer from 1 to ${DELIVERY_SCHEMA_DEADLINE_MS}`);
  const boundedSchemaVerdict = async (input, { unrefTimer = false } = {}) => {
    const controller = new AbortController(); let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve({ disposition: 'indeterminate', reason: `schema verifier gave no answer within ${schemaDeadlineMs} ms` }); }, schemaDeadlineMs);
      if (unrefTimer) timer.unref?.();
    });
    try { return await Promise.race([Promise.resolve().then(() => verifySchema(input, { signal: controller.signal })), late]); }
    catch (error) {
      const verdict = { disposition: 'indeterminate', reason: `schema verifier failed: ${String(error?.message ?? error).slice(0, 160)}` };
      Object.defineProperty(verdict, 'cause', { value: error });
      return verdict;
    }
    finally { clearTimeout(timer); }
  };
  const isExplicitSchemaInvalid = (verdict) => verdict !== null && typeof verdict === 'object' && !Array.isArray(verdict)
    && verdict.disposition === 'invalid'
    && Object.keys(verdict).every((key) => key === 'disposition' || key === 'reason')
    && (verdict.reason === undefined || typeof verdict.reason === 'string');
  const verifyReportSchema = async (cleartextPayload, { unrefTimer = false } = {}) => {
    const verdict = verifySchema ? await boundedSchemaVerdict({ schemaUrl, cleartextPayload: structuredClone(cleartextPayload) }, { unrefTimer }) : { disposition: 'invalid' };
    if (verdict?.disposition === 'valid' && canonicalize(Object.keys(verdict).sort()) !== canonicalize(['disposition'])) {
      return { disposition: 'indeterminate', reason: 'schema verifier returned a malformed disposition' };
    }
    return verdict;
  };
  const pin = listingPin(listing);
  let durable = durableDirectory ? await createSellerDurableState({ dir: durableDirectory, twoSided: nativeProfile && hostChecks !== null, signaturesNameJob: hostChecks !== null, integritySigner, listingPin: pin, maxJobs, jobSlotReleased }) : null;
  let closed=false;
  // A settlement is bound to a job only after this seller verified its transfer, so that job is a paid order.
  keepPaidJobs(access,jobId=>!closed&&Boolean(durable?.settlementBoundTo(jobId)));
  const requireOpen=()=>{if(closed)throw new SellerAgentError('seller_closed','the seller agent is closed',503);};
  try {
  const pinVersion = boundaryBinding.profile.pinVersion;
  const sign = createAgentEffectSigner({ effectBoundary, effectSigner, durable, pinVersion, namesJob: twoSidedOrder });
  const cosignatureAnswer = createCosignatureAnswer({ effectBoundary });
  const rawReceiptStore = durable?.receiptStore ?? createInMemorySellerReceiptStore();
  const retainedAdmission = durable?.context();
  if(retainedAdmission&&!isVerifiedListingAdmission(listing,retainedAdmission.validation))throw new Error('retained Listing admission differs from the current signed Listing');
  // Historical admission captured once, atomically with the Listing bytes it
  // validated; payment intake replays exactly this result (never live state).
  // It checks the Listing's own bytes, signature and rail only: the catalog row
  // below is this seller's own, not a revocation reading. Whether the Listing
  // is revoked is checked for each new session (listingRevocationProblem).
  const admittedAt = retainedAdmission?.admittedAt ?? now();
  const validation = retainedAdmission?.validation ?? await validateSellerListing(listing, {
    now: () => admittedAt,
    revocationSurfaces: [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: admittedAt }],
    readMarker: async () => null,
    railAuthority: rail,
    simulatedFixture,
  });
  if (validation.disposition !== 'verified') throw new Error(`own Listing does not verify: ${validation.reason}`);
  if (!retainedAdmission) {
    const retained = { ...validation };
    delete retained.revocation;
    durable?.retainContext({ admittedAt, validation: retained });
  }
  const sellerBundle = listing.seller.identity;
  const store = durable?.fencedStore ?? createInMemoryFencedSessionStore();
  const fulfilmentStore = deliveryContext ? await createFsFencedSessionStore({ dir: join(durableDirectory, 'sdk-fulfilment') }) : null;
  const signatures = new Map(); // planHash -> seller signature
  const contributions = new Map(); // proposalHash -> contribution
  const settlementJobs = new Map(); // canonical settlement id -> the receipt claim of the one job that keeps the payment
  const keptByAnother = (id, jobId) => {
    const kept = (durable ? durable.keptSettlementClaim(id) : settlementJobs.get(id)) ?? null;
    return kept !== null && kept.jobId !== jobId ? kept : null;
  };
  // The job whose verified claim binds a payment first keeps it: another job's claim changes neither the durable row nor this map.
  const bindSettlement = (id, jobId, candidate = null) => {
    const retained = durable ? durable.bindSettlement(id, jobId, candidate) : true;
    if (keptByAnother(id, jobId)) return false;
    if (candidate !== null && !settlementJobs.has(id)) settlementJobs.set(id, candidate);
    return retained;
  };
  const hasSettlementCredit = (id, jobId) => (!settlementJobs.has(id) || settlementJobs.get(id).jobId === jobId) && (!durable || durable.settlementJob(id) === jobId);
  // What a refused payment claim answers. The intake claims the receipt only after the payer is this job's buyer,
  // so the job that keeps the payment is named to its own buyer only.
  const refusedPayment = (intake, txHash, jobId) => {
    const kept = intake.reason === 'settlement-identity-replay' ? keptByAnother(canonicalSellerSettlementId({ kind: 'demos', txHash }), jobId) : null;
    if (kept === null) return { status: 'rejected', reason: intake.reason };
    return { status: 'rejected', reason: 'payment_belongs_to_another_order', otherJobId: kept.jobId,
      message: `This payment already belongs to your order ${kept.jobId}. It cannot pay for this order too.` };
  };
  const assertSettlementCredit = (jobId) => {
    // A read snapshot can predate intake, and another holder can discover a
    // collision. Neither an absent cached payment nor a cached success grants
    // credit: check all known identities against the durable binding (SB-2).
    const ids = new Set();
    for (const session of [durable?.loadSession(jobId), sessions.get(jobId)]) {
      for (const id of [session?.payment?.settlementId, session?.paymentWork?.intake?.settlementId, session?.nativeEvidenceWork?.intake?.settlementId]) {
        if (id) ids.add(id);
      }
    }
    for (const id of ids) if (!hasSettlementCredit(id, jobId)) throw new SellerAgentError('settlement_collision', 'competing admissible settlement claims require binding authority', 503);
  };
  // A Deliverable past its final signing check holds its settlement until its submission returns: a claim of
  // that settlement is bound or refused only afterwards, so credit cannot be contested between check and broadcast.
  const signingGates = new Map(); // settlement id -> promise settled when that submission returns
  // The SDK calls claim only after authenticating the complete payment tuple.
  // Keep that tuple before the primitive's provisional election. A payment another job keeps never reaches the primitive.
  // The delivery runner inspects the permit, prepares the Deliverable, then consumes the permit, and only then sends.
  // Each call re-checks the settlement credit: a permit whose settlement is contested is invalid,
  // never a thrown store failure (which the runner would hold as an ambiguous, retryable read).
  const permitCredit = (permit) => !['available', 'already-consumed'].includes(permit?.status) || !permit.claim || hasSettlementCredit(permit.claim.settlementId, permit.claim.jobId);
  const receiptStore = {
    claim: async candidate => {
      if (twoSidedOrder(candidate.jobId)) await allowWork(sessions.get(candidate.jobId), 'claim-receipt');
      await bindWhenNoSigningGate(signingGates, candidate.settlementId, () => bindSettlement(candidate.settlementId, candidate.jobId, structuredClone(candidate)));
      const existing = keptByAnother(candidate.settlementId, candidate.jobId);
      return existing ? { status: 'conflict', reason: 'lower-priority', existing } : rawReceiptStore.claim(candidate);
    },
    inspectPermit: async permitId => { const permit = await rawReceiptStore.inspectPermit(permitId); return permitCredit(permit) ? permit : { status: 'invalid' }; },
    consumePermit: async (permitId, handoff) => permitCredit(await rawReceiptStore.inspectPermit(permitId)) ? rawReceiptStore.consumePermit(permitId, handoff) : { status: 'invalid' },
  };
  const verifiedSessions = new Map(), pendingPairs = new Map(); // jobId -> verified bytes hash
  function retainedSnapshotProblem(session) {
    if (!durable) return null;
    const expected = verifiedSessions.get(session.jobId) ?? pendingPairs.get(session.jobId);
    return expected === undefined ? 'the retained session was not verified by this seller instance'
      : sessionFingerprint(session) !== expected ? 'the retained session changed after this seller instance verified it' : null;
  }
  // A retained session may be exposed only once the exact attempt that admitted
  // it is proven from this seller's own authenticated ledger (CORE SN-3/SN-4: a
  // nonce is bound to one job and buyer and consumed on attempt), and, since a
  // retained session claims Vet, both exact job and bundle Vet references, their
  // counterparty-signed records and their verified SR-2 receipts (DACS-2
  // VPC-3). Anything else is held: never restored and never returned.
  function retainedChallengeProblem(session) {
    if (!nativeProfile || !durable) return null;
    const bundle = session.buyerBundle, nonce = bundle?.sessionNonce;
    const challenge = challengeLedger?.retainedForSession?.(nonce) ?? challengeLedger?.retained(nonce) ?? null;
    if (!challenge) return 'the retained session names no challenge this seller issued';
    if (challenge.jobId !== session.jobId || !sameCanonicalClaimIdentity(challenge.buyer, bundle.presentedBy) || challenge.nonce !== nonce) return 'the retained session challenge was issued for another job or buyer';
    if (challenge.state !== 'accepted') return 'the retained session challenge was not consumed and admitted for this attempt';
    if (challenge.presentationHash !== sha256Hex(canonicalize(bundle))) return 'the retained session challenge was admitted for another presentation';
    // A pre-Vet proposal session has no Vet evidence to authenticate it: only
    // the exact accepted presentation and its validated admission answer,
    // written with that admission, prove this seller admitted it. Legacy
    // sessions past proposal keep their own Vet evidence check instead.
    if (!claimsVet(session)) {
      const accepted = challenge.accepted;
      if (!accepted || accepted.buyerBundleHash !== session.buyerBundleHash || accepted.buyerBundleText !== canonicalize(bundle)) return 'the retained proposal session has no exact accepted presentation';
      const admissionProblem = sessionAdmissionProblem(accepted.admission, { jobId: session.jobId, buyer: bundle.presentedBy, buyerBundleHash: session.buyerBundleHash, seller: claim, listingPin: pin, purchaseProfile: purchaseProfile?.(session.jobId) });
      if (admissionProblem) return `the retained proposal session ${admissionProblem}`;
    }
    return null;
  }
  function retainedVetRefProblem(ref, jobId, party, verifier) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).sort().join(',') !== 'anchor,contentHash,signer' || !/^[0-9a-f]{64}$/.test(ref.contentHash)) return 'the retained Vet reference is not an exact signed record reference';
    if (ref.anchor?.kind !== 'storage-program' || Object.keys(ref.anchor).sort().join(',') !== 'kind,locator' || ref.anchor.locator !== compositeVerificationAddress(jobId, party)) return 'the retained Vet reference is not at the job\'s canonical composite address';
    if (!sameCanonicalClaimIdentity(ref.signer, verifier)) return 'the retained Vet reference is not signed by its counterparty verifier';
    return null;
  }
  const retainedVetRefs=session=>session.vetCheckpoint??(session.demDeliveryContext?.input?{buyer:session.demDeliveryContext.input.buyer.vetRecordRef,seller:session.demDeliveryContext.input.seller.vetRecordRef}:null);
  function retainedVetCheckpointProblem(session) {
    if(!nativeProfile)return null;
    const checkpoint = retainedVetRefs(session);
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint) || Object.keys(checkpoint).sort().join(',') !== 'buyer,seller') return 'the retained session has no exact buyer and seller Vet checkpoint';
    const buyer = session.buyerBundle?.presentedBy;
    if (typeof buyer !== 'string' || buyer.length === 0 || (twoSidedOrder(session.jobId) ? !isNfc(buyer) : buyer.normalize('NFC') !== buyer)) return 'the retained session names no canonical buyer';
    const buyerProblem = retainedVetRefProblem(checkpoint.buyer, session.jobId, buyer, claim);
    if (buyerProblem) return `buyer ${buyerProblem}`;
    const seller = retainedVetRefProblem(checkpoint.seller, session.jobId, claim, sellerRecordVerifier(vetMode, claim, buyer));
    if (seller) return `seller ${seller}`;
    return null;
  }
  async function retainedVetEvidenceProblem(session) {
    if (!nativeProfile) return null;
    const twoSided = twoSidedOrder(session.jobId);
    if (twoSided && (session.commitCreatedAt !== undefined || session.commitment || session.signatureCommitmentHeld || session.nativeEvidenceWork || session.paymentWork || session.payment)) return null;
    const checkpoint=retainedVetRefs(session);
    if (!admission) return 'the seller has no session admission to authenticate retained Vet records';
    const sellerBundle = session.sellerBundle ?? session.demDeliveryContext?.input?.seller?.identityBundle ?? listing.seller.identity, sellerProblem = sellerBundleProblem(sellerBundle, listing.seller.identity, vetMode);
    if (sellerProblem) return `seller ${sellerProblem}`;
    if (twoSidedOrder(session.jobId) && savedPorts(session.jobId) !== admission) {
      const context = session.demDeliveryContext;
      if (!context?.input || canonicalize(context.input.seller.identityBundle) !== canonicalize(sellerBundle) ||
          ['buyer', 'seller'].some(role => canonicalize(context.input[role].vetRecordRef) !== canonicalize(checkpoint[role]))) throw heldProfile(session.jobId);
      await checkPair(session, context, context.input, context.input.generatedAt + listing.terms.deadlineSecAfterCommit * 1000);
      return null;
    }
    if (providerPair(session.jobId)) {
      const context = session.demDeliveryContext;
      if (!context?.input || canonicalize(context.input.seller.identityBundle) !== canonicalize(sellerBundle) ||
          ['buyer', 'seller'].some(role => canonicalize(context.input[role].vetRecordRef) !== canonicalize(checkpoint[role])))
        return 'the retained Vet pair differs from its checkpoint';
      try {
        await readAdmissionCapability({ read: async (_, { signal }) => {
          await readDirectedPair(session, context, signal);
          return true;
        } }, 'read', null);
      } catch (error) { throw vetUnverified('the retained Vet pair cannot be verified', error); }
      return null;
    }
    const parties = [
      ['buyer', session.buyerBundle.presentedBy, checkpoint.buyer, identityBundleHash(session.buyerBundle), claim, listing.buyerRequirement],
      ['seller', claim, checkpoint.seller, identityBundleHash(sellerBundle), sellerRecordVerifier(vetMode, claim, session.buyerBundle.presentedBy), SELLER_REQUIREMENT],
    ];
    const sessionRegistryPins = [];
    // The session's saved steps are later than its Vet records, so a clock set back since then does not put those records in the future.
    const notBeforeSession = () => Math.max(now(), session.lastUpdatedAt ?? 0);
    for (const [role, party, ref, bundleHash, verifier, requirement] of parties) {
      let record, receipt, verdict;
      try { record = await readAdmissionCapability(admission, 'resolveVetRecord', { jobId: session.jobId, role, party, ref }); } catch (error) { throw vetUnverified(`the ${role} Vet record cannot be resolved (${error?.code ?? 'error'})`, error); }
      // DACS-2 §7.7.1/§7.7.2: the strict verifier replays the record's decision
      // against the exact requirement this profile invoked, binding its signed
      // requirementHash and result references; shape and signer alone would
      // accept a record the counterparty signed for another requirement.
      const recordProblem = await vetRecordProblem(record, { ref, jobId: session.jobId, role, party, bundleHash, verifier, vetMode, invocation: { requirement, freshness: [], dealSpecific: [] }, now: notBeforeSession, sessionRegistryPins, presence: { bundle: role === 'buyer' ? session.buyerBundle : sellerBundle } });
      if (recordProblem) return `the ${role} ${recordProblem}`;
      try { receipt = await readAdmissionCapability(admission, 'readVetAnchorReceipt', { jobId: session.jobId, role, party, ref }); } catch (error) { throw vetUnverified(error?.code === 'ENOENT' ? `the ${role} Vet record has no SR-2 receipt` : `the ${role} Vet record SR-2 receipt cannot be read (${error?.code ?? 'error'})`, error); }
      // DACS-2 VPC-3: a record is relied on only at `accepted` or later.
      const receiptProblem = vetAnchorReceiptProblem(receipt, { ref, jobId: session.jobId, party, vetMode });
      if (receiptProblem) return `the ${role} ${receiptProblem}`;
      try { verdict = await readAdmissionCapability(admission, 'verifyVetAnchorReceipt', { jobId: session.jobId, role, party, ref, record, receipt }); } catch (error) { throw vetUnverified(`the ${role} Vet receipt cannot be verified (${error?.code ?? 'error'})`, error); }
      if (verdict !== 'valid') return `the ${role} Vet receipt does not verify`;
    }
    return null;
  }
  // Only the exact pre-Vet proposal stage this part retains claims no Vet: it
  // precedes the checkpoint, so the challenge binding alone applies. Every
  // other stage - `vetted`, any later stage, or one this code does not know -
  // requires both exact checkpoints and their evidence (fail closed).
  function claimsVet(session) {
    return session.stage !== 'proposed' || session.vetCheckpoint !== undefined;
  }
  // The one retained-context mode rule (K3: a retained context under the other
  // mode is refused, never continued). Reads and writes nothing. A session with
  // neither a retained context nor Agreement signature work retains nothing to
  // continue. Only absence reads as counterparty (a session saved before the
  // stamp existed); an unsupported stamp or another mode is a mismatch.
  function retainedVetModeProblem(session) {
    if (session.demDeliveryContext === undefined && session.agreementSignatureKey === undefined && session.sellerContribution === undefined) return null;
    return sellerFulfilmentVetModeOf(session.demDeliveryContext?.vetMode) === vetMode ? null : `vet_mode_mismatch: the retained session was made under another Vet mode than this seller's (${vetMode})`;
  }
  const assertRetainedVetMode = (session) => {
    const problem = retainedVetModeProblem(session);
    if (problem) throw new SellerAgentError('vet_mode_mismatch', problem, 409);
  };
  // A session held under another mode is not verified here (its records follow
  // the other mode's rule); every entry that could continue it refuses first.
  const verifiesRetainedVet = (session) => claimsVet(session) && retainedVetModeProblem(session) === null;
  function retainedSessionProblem(session) {
    // Fixture sessions use not-performed Vet markers; a retained native Vet
    // checkpoint still needs native admission and cannot cross this profile.
    if (!nativeProfile && (session.vetCheckpoint !== undefined || session.demDeliveryContext !== undefined)) return 'the fixture profile cannot authenticate retained native Vet records';
    return nativeProfile || durable ? retainedChallengeProblem(session) ?? (verifiesRetainedVet(session) ? retainedVetCheckpointProblem(session) : null) : null;
  }
  function sessionView (session) {
    if(!session)return null;
    const problem = retainedSnapshotProblem(session) ?? retainedSessionProblem(session);
    if (problem) throw new SellerAgentError('seller_state_unverified', problem, 503);
    const copy=structuredClone(session);
    try { assertSettlementCredit(session.jobId); }
    catch(error) { if(error.code!=='settlement_collision')throw error;copy.settlementCredit='indeterminate';copy.stage='settlement-indeterminate'; }
    return copy;
  };
  // A proposal check has no payment work. A paid report is kept even before the
  // first reconciliation, then moves to the submission record with its binding.
  const deliveryReport = (session, settlementId) => {
    if (session.deliverySentReport?.settlementId === settlementId) return JSON.parse(session.deliverySentReport.canonical);
    return paidReport(session, settlementId, () => produceReport(session, settlementId), reportProblem, persist);
  };
  const produceReport = (session, settlementId) => {
    const report=deliverableProducer ? deliverableProducer({agreement:structuredClone(session.agreement),listing:structuredClone(listing),settlementId}) : buildReport({agreement:session.agreement,listing,settlementId});
    if (report && typeof report.then === 'function') {
      Promise.resolve(report).catch(() => {});
      throw new SellerAgentError('deliverable_producer_async', 'deliverableProducer must synchronously return deterministic JSON for this Agreement and settlement', 503);
    }
    if(report?.jobId!==session.jobId || report.agreementHash!==contentHash(session.agreement) || report.settlementId!==settlementId) throw new SellerAgentError('deliverable_producer_invalid','the application deliverable is not bound to this Agreement and settlement',503);
    return report;
  };
  const localDiagnostics = new Set();
  function firstDiagnostic(jobId, reason, save = true) {
    const key = JSON.stringify([jobId, reason]);
    if (localDiagnostics.has(key)) return false;
    try {
      if (durable) return durable.firstDiagnostic(jobId, reason, save);
    } catch { /* An unavailable log store leaves the payment decision unchanged. */ }
    if (save) localDiagnostics.add(key);
    return true;
  }
  const linesBeingWritten = new Set();
  // Gives the operator `line` once. Its receipt is saved from the write's own answer, so a stop in between gives a second line, never a missing one.
  function tellOnce(jobId, reason, line) {
    // Only fixed SDK codes get separate review receipts. The line keeps the wallet's detail.
    const review = /^([a-zA-Z0-9_-]+): review the payment evidence before retrying$/.exec(reason);
    if (review && !paymentReviewCodes.includes(review[1]) && sellerDiagnostic(review[1]).code === 'seller_diagnostic_unknown') reason = 'payment-evidence-review';
    const key = JSON.stringify([jobId, reason]);
    if (linesBeingWritten.has(key) || !firstDiagnostic(jobId, reason, false)) return;
    linesBeingWritten.add(key);
    writeDiagnosticLine(line, (written) => { linesBeingWritten.delete(key); if (written) firstDiagnostic(jobId, reason); });
  }
  const REPORT_VARIES = 'report-varies'; // The module answers other text when it is asked again for the same purchase.
  const deliverableCheckedAt = new Map(); // jobId -> when its report was last checked, or that check planned; oldest first
  const noteDeliverableChecked = (jobId) => {
    const at = now();
    deliverableCheckedAt.delete(jobId);
    for (const [job, checkedAt] of deliverableCheckedAt) { if (at - checkedAt < OPEN_REPORT_CHECK_EVERY_MS) break; deliverableCheckedAt.delete(job); }
    deliverableCheckedAt.set(jobId, at);
  };
  const deliverableContext = (jobId, detail, measuredBytes) => ({
    jobId, detail,
    ...(listing.offering.deliverable.expectedSizeBytes === undefined ? {} : { declaredBytes: listing.offering.deliverable.expectedSizeBytes }),
    ...(measuredBytes === undefined ? {} : { measuredBytes }),
  });
  // A measurement belongs to the line. Reuse the paid order's key even while commitment is uncertain.
  const tellOpenReportProblem = (jobId, detail, measuredBytes) => {
    const unavailable = detail === 'schema-unavailable';
    const guidance = unavailable
      ? 'open order deliverable check unavailable; restore the schema verifier so open orders can be delivered'
      : 'open order deliverable check failed; correct the service module so the open order can be delivered';
    const context = { ...deliverableContext(jobId, detail, measuredBytes), ...(unavailable ? {} : { hint: 'restore-published-service' }) };
    tellOnce(jobId, `report:${detail}:`, `seller-deliverable: ${guidance}: ${JSON.stringify(sellerDiagnostic('deliverable_unavailable', context))}`);
  };
  const producerProblem = (cause) => (cause?.code === 'deliverable_producer_async' ? 'producer-async'
    : ['deliverable_producer_invalid', 'deliverable_report_invalid'].includes(cause?.code) || (typeof cause?.code === 'string' && cause.code.startsWith('canonical.')) ? 'report-invalid' : 'producer-failed');
  const reportProblemDetail = (problem) => (problem.includes('nests deeper') ? 'report-invalid' : 'size-mismatch');
  const schemaProblem = (verdict) => (isExplicitSchemaInvalid(verdict) ? 'schema-invalid' : 'schema-unavailable');
  // Runs the native deliverable producer once for the exact Agreement, reusing
  // deliveryReport, reportProblem and verifyReportSchema. Only a paid session saves a draft.
  // Before a first signature or commitment (`committed: false`), logs bounded owner
  // diagnostics and throws deliverable_unavailable with no module text for the buyer.
  // For a committed order, log each problem once. Only the paid sweep
  // supplies a locked session and can keep or reject a draft here.
  // `checkText` enforces the combining-mark limit only at proposal time.
  async function verifyDeliverableBeforeSigning({ jobId, agreement, committed = false, checkText = !committed, settlementId = PLACEHOLDER_SETTLEMENT_ID, paidSession, consumed = false }) {
    noteDeliverableChecked(jobId);
    const declaredBytes = listing.offering.deliverable.expectedSizeBytes;
    const fail = (detail, { measuredBytes, cause } = {}) => {
      if (committed) { tellOpenReportProblem(jobId, detail, measuredBytes); return false; }
      writeDiagnosticLine(`seller-deliverable: ${JSON.stringify(sellerDiagnostic('deliverable_unavailable', deliverableContext(jobId, detail, measuredBytes)))}`);
      const error = new SellerAgentError('deliverable_unavailable', 'the seller cannot produce a valid deliverable for this Agreement', 503, cause === undefined ? {} : { cause });
      error.detail = detail;
      if (declaredBytes !== undefined || measuredBytes !== undefined) {
        error.details = { ...(declaredBytes === undefined ? {} : { declaredBytes }), ...(measuredBytes === undefined ? {} : { measuredBytes }) };
      }
      throw error;
    };
    let report;
    try {
      report = deliveryReport(paidSession ?? { jobId, agreement }, settlementId);
      if (checkText) assertNewText(report);
    } catch (cause) { return fail(producerProblem(cause), { cause }); }
    let measuredBytes, problem;
    try {
      measuredBytes = Buffer.byteLength(canonicalize(report), 'utf8');
      problem = reportProblem(report);
    } catch (cause) {
      return fail('report-invalid', { cause });
    }
    if (problem !== null) return fail(reportProblemDetail(problem), { measuredBytes });
    if (schemaUrl !== undefined) {
      const verdict = await verifyReportSchema(report, { unrefTimer: committed });
      if (!consumed && isExplicitSchemaInvalid(verdict)) rejectDraft(paidSession, persist);
      if (verdict?.disposition !== 'valid') return fail(schemaProblem(verdict), { measuredBytes, cause: verdict?.cause });
    }
    return true;
  }
  const scheduleCommittedDeliverableDiagnostic = (jobId, agreement) => {
    if (!nativeProfile || !deliverableProducer || !agreement || now() - (deliverableCheckedAt.get(jobId) ?? -Infinity) < OPEN_REPORT_CHECK_EVERY_MS) return;
    // A retained report is delivered as it is; what the module answers now no longer matters for this job.
    const hasReport = () => Boolean(sessions.get(jobId)?.deliverySentReport || sessions.get(jobId)?.nativeEvidenceWork?.reportDraft);
    if (hasReport()) return;
    const snapshot = structuredClone(agreement);
    noteDeliverableChecked(jobId);
    setTimeout(() => {
      if (!closed && !hasReport()) verifyDeliverableBeforeSigning({ jobId, agreement: snapshot, committed: true }).catch(() => {});
    }, OPEN_REPORT_CHECK_DELAY_MS).unref();
  };
  const nativeDeliverySubstrate=nativeArtifactAnchor
    ? 'source-native-one-node-delivery; signed native Listing/Vet/commitment and genuine producer'
    : 'source-native-one-node-delivery; fixture Vet/Listing/commitment remain';
  const savedScopes = new WeakMap();
  const persist = (session, releaseSignaturePlace = false, publicationProof) => {
    const scope = savedScopes.get(session);
    if (scope) {
      allow(scope, 'save-result');
      allow(scope, 'sign-saved-state');
    }
    network.assertWrite();
    let directed = true; // An order whose kind cannot be read keeps the two-sided checks.
    try { directed = twoSidedOrder(session.jobId); } catch { /* held */ }
    durable?.saveSession(session, publicationProof, releaseSignaturePlace, directed);
    verifiedSessions.set(session.jobId, sessionFingerprint(session));
  };
  // Saves a changed copy under the same permission as the session it was made from.
  const persistChanged = (session, changes) => {
    const copy = { ...session, ...changes };
    savedScopes.set(copy, savedScopes.get(session));
    persist(copy);
  };
  // The seller-state lock, checked last before an effect that leaves through
  // another journal: as the native publisher's authorize hook (called under its
  // address lock with nothing awaited before the CREATE intent), as its
  // authorizeSigning hook (run by the wallet after its approval wait, right
  // before it signs), or just before a wallet or delivery call. A holder that
  // lost its job's row before the wallet signs signs and sends nothing. In a
  // job's CREATE pass (jobCreatePass below) the check is asked last before the
  // signature and again before each transmission, so a row lost after signing
  // stops any later send of that CREATE. The request's expiry is asked with it,
  // except for an accepted payment, which its age never stops.
  const transportAuthority = new AsyncLocalStorage();
  // What a talked price needs besides the checks of a fixed price. It has no Agreement anchor of its own, so this stands in the place of that readback.
  const rangeCheck = createRangePaymentCheck({ seller: claim, listingPin: pin, ports: rangePayment, error: detail => new SellerAgentError('payment_readback_required', detail, 503) });
  const assertRangeHeld = (jobId) => { const session = sessions.get(jobId); if (session?.nativeEvidenceWork && isRangeOrder(session)) rangeCheck.current(session); };
  const heldFor = (jobId) => {
    const transport = transportAuthority.getStore();
    return () => { network.assertWrite(); transport?.check(); assertSettlementCredit(jobId); assertRangeHeld(jobId); return durable ? durable.assertHeld(jobId) : true; };
  };
  // The pass of a job's native CREATE: heldFor's predicates and the lane's retained revision (`revisionOf` the job's current
  // session must still give `expected`), asked last before the CREATE is signed and before each transmission.
  const jobCreatePass = (jobId, expected, revisionOf) => ({ operationClass: 'job-create', currentAuthorization: currentAuthorizationFor({ held: heldFor(jobId),
    revision: { expected, current: () => { const session = durable?.loadSession(jobId) ?? sessions.get(jobId); return session ? revisionOf(session) : null; } } }) });
  // The commitment CREATE's pass: bound to the job's Agreement hash.
  const commitmentCreatePass = (jobId, session) => jobCreatePass(jobId, session.agreementHash, (current) => current.agreementHash);
  // A request's explicit resume (`admitResume`) handed to the execution running now, `{ path, admit, check, used, refused }`, or null.
  // `refused` keeps a resume's refusal or failure raised where only an SDK outcome can be returned, for the route to answer it.
  const resumeAdmission = new AsyncLocalStorage();
  const admissionFor = (path, admitResume, check) => (admitResume ? { path, admit: admitResume, check, used: false } : null);
  // Whether the execution running now holds an unused resume for one of `paths`.
  const unusedResumeFor = (paths) => { const admission = resumeAdmission.getStore(); return Boolean(admission && !admission.used && paths.has(admission.path)); };
  // With an unused resume for one of `paths`, sends the withheld CREATE once (runExplicitResume); else resolves null.
  // `expectedAgreementHash` is the lane's Agreement for a Deliverable, SettlementEvidence or Vet, and `expectedDeliveryBinding` a
  // Deliverable's current binding; the anchor compares both with the retained CREATE.
  async function resumeWithheldCreate({ paths, logicalAddress, artifactKind, currentAuthorization, expectedAgreementHash, expectedDeliveryBinding }) {
    if (!unusedResumeFor(paths)) return null;
    const admission = resumeAdmission.getStore();
    admission.used = true;
    const authorized = () => { admission.check(); return currentAuthorization(); };
    return runExplicitResume({ currentAuthorization: authorized, admit: admission.admit,
      resume: (action) => nativeArtifactAnchor.resumeRetained({ logicalAddress, artifactKind, explicit: action, currentAuthorization: authorized, expectedAgreementHash, expectedDeliveryBinding }) });
  }
  // Whether the job holds a withheld CREATE of `artifactKind`: true, false, or null when the read failed.
  const readWithheldKind = async (jobId, artifactKind) => {
    try { return (await nativeArtifactAnchor.withheldCreates({ jobId })).some((candidate) => candidate.artifactKind === artifactKind); } catch { return null; }
  };
  // As readWithheldKind, for the callers that use a resume only on a withheld CREATE they read: a failed read is false.
  const withheldKind = async (jobId, artifactKind) => (await readWithheldKind(jobId, artifactKind)) === true;
  // The deliverable check before an unused commitment resume. While the report is wrong, the resume of a CREATE read as withheld, or of
  // one whose read failed, is refused before it is taken, so its proof stays unused. After a read that lists nothing withheld the CREATE
  // may have been sent: only the operator is told. While the report is right a failed read refuses nothing here: the anchor's resume
  // reads the CREATE itself and sends nothing it cannot prove withheld.
  async function checkDeliverableBeforeResume(jobId, agreement) {
    if (!nativeProfile || !deliverableProducer || !unusedResumeFor(COMMITMENT_PATHS)) return;
    const notWithheld = (await readWithheldKind(jobId, 'FinalityCommitmentRecord')) === false;
    try { await verifyDeliverableBeforeSigning({ jobId, agreement, committed: notWithheld, checkText: false }); } catch (error) { if (!notWithheld) throw refuseResume(error); }
  }
  // The withheld answer for an unfinished result of a resume route that used no resume while the job holds such a withheld CREATE.
  // A job whose settlement credit is contested keeps its own failure: no resume can send for it.
  async function withheldAnswer(path, jobId, result, admission) {
    if (pendingRecheck(result.answer)) return result;
    const kinds = resumeRouteKinds(path), finished = Object.hasOwn(result, 'answer') && !isPendingPaymentAnswer(result.answer);
    if (kinds.length === 0 || admission?.used || finished || isResumeAnswer(result.error) || result.error?.code === 'settlement_collision') return result;
    try { return (await nativeArtifactAnchor.withheldCreates({ jobId })).some((candidate) => kinds.includes(candidate.artifactKind)) ? { error: resumeRequired() } : result; }
    catch { return result; }
  }
  // The restart read of a Deliverable this seller submitted: a CREATE it kept that
  // is still pending is sent again (the original bytes, once) only while heldFor's
  // check, asked right before the send, still holds. Any other read is passive.
  const deliverableResendFor = (jobId) => (ownFinish.getStore() ? PASSIVE_RETAINED_READ : { resend: true, authorizeResend: heldFor(jobId) });
  // The accepted payment's sweep checks the payment evidence separately from its delivery writes.
  // Reads of earlier writes stay passive. A first delivery evidence signature has its own checkpoint.
  const ownFinish = new AsyncLocalStorage();
  const finishingEvidenceOnly = () => ownFinish.getStore() !== undefined && !ownFinish.getStore().payment;
  const ownFinishRefused = (reason) => new SellerAgentError('seller_own_finish_refused', reason, 503);
  // A sweep may reuse only a completed signature for the exact bytes recorded before the key call.
  const deliverySignature = ({ bytesHash }) => {
    const read = durable.signature(`signature:${bytesHash}`);
    return read.disposition === 'present' ? read.value : null;
  };
  const signDeliveryEvidence = (session, bytes) => {
    const own = ownFinish.getStore(), bytesHash = sha256Hex(bytes), kept = session.deliveryEvidenceSigning;
    if (own && (!own.first || (kept && kept.bytesHash !== bytesHash))) throw ownFinishRefused('this delivery evidence may have been signed before');
    return sign(bytes, { jobId: session.jobId, resumesAfterStop: true, ...(own ? { recheck: () => { heldFor(session.jobId)(); } } : {}), beforeSignature: () => {
      if (own && kept) {
        // The session checkpoint precedes signOnce's intent. Recheck absence at the key boundary.
        const record = durable.signature(`signature:${bytesHash}`);
        if (!(record.disposition === 'present' && record.value) &&
            !(own.unsignedEvidenceHash === bytesHash && record.disposition === 'absent')) {
          throw ownFinishRefused('the delivery evidence signature is uncertain');
        }
      }
      if (!session.deliveryEvidenceSigning) { session.deliveryEvidenceSigning = { bytesHash }; persist(session); }
    } });
  };
  function recordPhase(session, index, invokedAt, result, write = true) {
    const contextDelta = structuredClone(result.contextDelta ?? {});
    const entry = { index, step: structuredClone(listing.pipeline[index]), invokedAt, result: { ...structuredClone(result), contextDelta }, contextDelta };
    session.phaseResults ??= [];
    const existing = session.phaseResults[index];
    if (existing) {
      const work = session.nativeEvidenceWork;
      const kept = work?.deliveryFirst && index === agreementTerms(session.agreement).paymentPhaseIndex
        ? paymentPhase(existing, entry, work, signedFixtureRef(work.address, work.intake.evidenceHash))
        : canonicalize(existing) === canonicalize(entry) ? existing : null;
      if (!kept) throw new SellerAgentError('seller_phase_conflict', `retained phase ${index} differs from the completed operation`, 503);
      session.phaseResults[index] = kept;
      return kept;
    }
    if (session.phaseResults.length !== index || !Number.isSafeInteger(invokedAt) || invokedAt < 0) throw new SellerAgentError('seller_phase_order', `phase ${index} cannot be recorded out of order`, 503);
    session.startedAt ??= invokedAt;
    session.phaseResults.push(entry);
    session.lastUpdatedAt = Math.max(session.lastUpdatedAt ?? session.startedAt, invokedAt);
    if (write) persist(session);
    return entry;
  }
  async function restore(session) {
    if (!session) return;
    if (Object.hasOwn(session, 'twoSidedProfile') || Object.hasOwn(session, 'proofStart')) restoredMarks.set(session.jobId, Object.hasOwn(session, 'twoSidedProfile') ? session.twoSidedProfile : true);
    authenticateBuyerBundle(session.buyerBundle, twoSidedOrder(session.jobId));
    if (identityBundleHash(session.buyerBundle) !== session.buyerBundleHash) throw new SellerAgentError('seller_state_corrupt', 'retained buyer binding is invalid', 503);
    const problem = retainedSessionProblem(session) ?? (verifiesRetainedVet(session) ? await retainedVetEvidenceProblem(session) : null);
    if (problem) throw new SellerAgentError('seller_state_unverified', problem, 503);
    sessions.set(session.jobId, session);verifiedSessions.set(session.jobId, sessionFingerprint(session));pendingPairs.delete(session.jobId);
    if (session.sellerContribution) {
      signatures.set(session.sellerContribution.planHash, session.sellerContribution.signature.value);
      contributions.set(session.sellerContributionProposalHash, session.sellerContribution);
    }
  }
  if (nativeProfile && durable) {
    for (const challenge of durable.legacyAcceptedChallenges()) {
      if (typeof challengeLedger?.importAccepted !== 'function') throw new SellerAgentError('seller_state_unverified', 'the challenge ledger cannot migrate retained admissions', 503);
      challengeLedger.importAccepted(challenge);
    }
  }
  const initial = durable?.sessions() ?? [];
  // A two-sided session saved before its mark is known by its order's saved profile.
  const savedTwoSided = job => { try { return Boolean(twoSidedProfile((purchaseProfile ?? challengeLedger?.purchaseProfile)?.(job))); } catch { return false; } };
  const marks = new Map(initial.map(s => [s.jobId, Object.hasOwn(s, 'twoSidedProfile') || Object.hasOwn(s, 'proofStart') || savedTwoSided(s.jobId)]));
  // The check also names each live order without a saved profile. A session known as ordinary starts again.
  const held = new Set([...marks.values()].includes(true)
    ? [...checkSellerStart(dirname(durableDirectory), undefined, { statePath: join(durableDirectory, 'seller-state.sqlite') })]
      .filter(job => marks.get(job) ?? hostChecks !== null) : []);
  // An order whose saved kind cannot be read is held by itself and named in the log; the others are restored and served.
  for (const { jobId } of initial) if (!held.has(jobId) && !readableKind(jobId)) { heldJobRefusal(jobId); held.add(jobId); }
  if (held.size) {
    // Keep the durable row and all its capacity. Refuse even a direct retry
    // before it can take a fence, restore the session or start work.
    const store = durable;
    const check = job => { if (held.has(job)) throw Object.assign(heldJobRefusal(job), { jobId: job }); };
    durable = { ...store,
      loadSession(job) { check(job); return store.loadSession(job); },
      async withJob(job, work) { check(job); return store.withJob(job, work); },
      sessions: () => store.sessions().filter(s => !held.has(s.jobId)),
    };
  }
  // In the host the provider's readers are bound after construction. Do
  // not import the session or cache a signature before that replay succeeds.
  const awaitingReaders = [];
  // The host binds the proof readers after agent construction. Verify the signed unpaid row synchronously
  // and defer only its remote Vet pair read until its first fenced restore.
  for (const session of initial) if (!held.has(session.jobId)) {
    let provided = false;
    try { provided = providerPair(session.jobId) && verifiesRetainedVet(session); }
    catch { /* The host has not wired its ports yet: its own path below holds this job. */ }
    if (provided && !directedReader.ready()) awaitingReaders.push(session);
    else if (!provided && hostChecks && session.twoSidedProfile !== undefined && session.demDeliveryContext && !hasCommitmentWork(session)
        && !session.signatureCommitmentHeld && !session.payment && !session.paymentWork && !session.nativeEvidenceWork) {
      restoredMarks.set(session.jobId, session.twoSidedProfile);
      authenticateBuyerBundle(session.buyerBundle, twoSidedOrder(session.jobId));
      if (identityBundleHash(session.buyerBundle) !== session.buyerBundleHash) throw new SellerAgentError('seller_state_corrupt', 'retained buyer binding is invalid', 503);
      const problem = retainedSessionProblem(session);
      if (problem) throw new SellerAgentError('seller_state_unverified', problem, 503);
      pendingPairs.set(session.jobId, sessionFingerprint(session));
    } else await restore(session);
  }
  // An authenticated transport command hands in its reservation's checks: it
  // is checked inside the job fence before restore or work. A pending
  // reservation is settled there; a cached refresh only checks authority.
  const recoveryCall = (fn, before) => durable ? (input, { transport, admitResume } = {}) => durable.withJob(input?.transportIdentity?.jobId ?? input?.jobId, async (session) => runVetStep(async () => {
    transport?.check();
    const jobId = input?.transportIdentity?.jobId ?? input?.jobId;
    const early = before ? await before(session, jobId, input) : undefined;
    if (early !== undefined) return early;
    sessions.delete(jobId);
    await restore(session);
    if (!transport) return fn(input);
    const admission = admissionFor(transport.path, admitResume, () => transport.check());
    let result;
    try { transport.check();const answer=await resumeAdmission.run(admission,()=>transportAuthority.run(transport,()=>fn(input,{transport})));transport.check();result={answer}; } catch (error) { result = { error }; }
    result = await withheldAnswer(transport.path, jobId, result, admission);
    // A fresh delegated payment whose Deliverable CREATE was withheld before its broadcast settles the resume answer, which ends its
    // attempt with no outcome (seller-effect-routes.mjs), so the buyer's resume recovers the operation at once.
    if (transport.path === '/dacs/v1/payments') result = delegatedWithheldAnswer(jobId, result);
    await transport.settle?.(transportOutcome(transport.path, result, { retained: retainedWork(transport.path, jobId) }));
    if (Object.hasOwn(result, 'error')) throw result.error;
    return result.answer;
  })).catch((error) => {
    if (error?.code === 'seller_state_capacity') throw new SellerAgentError('peer_job_capacity', 'the seller has reached maxJobs; no new session was admitted', 503);
    // The store's fence rejects a non-canonical job before the operation's own
    // validation runs. It is the same definite no-effect refusal the operation
    // would have raised, not an uncertain outcome.
    if (error?.code === 'seller_state_job_invalid') throw new SellerAgentError('job_invalid', 'jobId is not canonical');
    throw error;
  // Without durable job ownership there is no owned execution to use a resume proof in.
  }) : async(input,{transport,admitResume}={})=>{if(admitResume)throw refuseResume(new SellerTransportError('explicit_resume_unavailable',409));transport?.check();const answer=await fn(input,{transport});transport?.check();return answer;};

  // A direct effect entry of the native profile asks the closed-bootstrap gate before any work, so that bypassing the HTTP routes cannot start
  // a purchase. With no gate given every entry is refused; a gate that throws or answers anything but null refuses with its own answer.
  const bootstrapRefusal = (entry, jobId) => {
    if (closedBootstrapGate === null) return new SellerAgentError('session_admission_unavailable', 'the seller has no closed-bootstrap gate, so no purchase step runs', 503);
    let refusal;
    try { refusal = closedBootstrapGate({ route: entry, jobId }); } catch (cause) {
      return new SellerAgentError('session_admission_unavailable', 'the closed-bootstrap gate could not be read', 503, { cause });
    }
    return refusal === null ? null : new SellerAgentError(refusal.code, `the job has no successful context admission (${refusal.code})`, refusal.status);
  };
  const gated = (entry, operation) => (input, options) => {
    requireOpen();
    const refusal = nativeProfile ? bootstrapRefusal(entry, input?.transportIdentity?.jobId ?? input?.jobId) : null;
    return refusal === null ? operation(input, options) : Promise.reject(refusal);
  };

  const sessionFor = (jobId) => {
    const session = sessions.get(jobId);
    if (!session) throw new SellerAgentError('unknown_job', 'no session for this job', 404);
    assertSettlementCredit(jobId);
    assertRetainedVetMode(session);
    return session;
  };

  function authenticateBuyerBundle(bundle, twoSided) {
    const input = twoSided ? signingBytesFor(bundle, 'IdentityBundle', isIdentityBundle)
      : isIdentityBundle(bundle) ? { ok: true, value: { record: bundle, bytes: Buffer.from(`dacs-bundle-presentation:v1:${identityBundleHash(bundle)}`, 'utf8') } } : { ok: false };
    if (!input.ok) throw new SellerAgentError('buyer_bundle_invalid', 'buyer IdentityBundle is not normative');
    bundle = input.value.record;
    const proof = bundle.presentation?.kind === 'per-claim' && bundle.presentation.signatures.find((entry) => entry.ref === bundle.presentedBy);
    // CORE SIG-6: exactly the canonical unpadded Base64URL of 64 bytes.
    const ok = proof && isCanonicalEd25519Signature(proof.signature) && verifyComponent({
      signedBytes: input.value.bytes,
      signature: { algorithm: 'ed25519', signer: bundle.presentedBy, value: proof.signature },
    });
    if (!ok) throw new SellerAgentError('buyer_bundle_unauthenticated', 'buyer IdentityBundle presentation does not verify');
    if (sameCanonicalClaimIdentity(bundle.presentedBy,claim)) throw new SellerAgentError('self_dealing', 'the buyer is the seller');
  }

  async function assertListingNotRevoked(jobId) {
    const revocation = await listingRevocationProblem(admission, { listing, listingPin: pin, jobId, now });
    requireOpen();
    if (revocation) throw new SellerAgentError(revocation.code, revocation.message, revocation.status);
  }
  const admissionQuery = ({ jobId, bundle, nonce }) => ({ jobId, buyer: bundle.presentedBy, buyerBundleHash: identityBundleHash(bundle), sessionNonce: nonce,
    seller: claim, listingPin: structuredClone(pin), profile: structuredClone(SELLER_PROFILE) });
  // The seller's first admission of a presentation for a job (DACS-1 RB-4..RB-6, LR-3): its own revocation check
  // over the operator's readings, then the operator's admission read checked against the exact query.
  // Returns the admission answer; throws a SellerAgentError, `session_admission_unavailable` when the read fails.
  async function admitSessionPresentation({ jobId, bundle, nonce }) {
    requireOpen();
    assertSessionAdmission();
    if (!isIdentityBundle(bundle)) throw new SellerAgentError('buyer_bundle_invalid', 'buyer IdentityBundle is not normative');
    await assertListingNotRevoked(jobId);
    const query = admissionQuery({ jobId, bundle, nonce });
    let answer;
    try { answer = await readAdmissionCapability(admission, 'admit', query); }
    catch (cause) { throw new SellerAgentError('session_admission_unavailable', 'the seller session admission is unavailable', 503, { cause }); }
    // A close while the read was pending is a lifecycle refusal, not an unavailable admission, and keeps nothing.
    requireOpen();
    const problem = sessionAdmissionProblem(answer, query);
    if (problem) throw new SellerAgentError('session_not_admitted', problem, 409);
    return answer;
  }
  // A proposal never makes a session on its own: a new one continues the presentation the job's context admission accepted into
  // the ledger, which binds the job to one buyer and one bundle in the acceptance's own transaction.
  // The accepted record is read again: it must be this exact bundle, and its admission answer must still answer this job's query.
  async function assertAcceptedPresentation(jobId, bundle, bundleHash) {
    const bound = challengeLedger.jobBinding(jobId), retained = bound === null ? null : challengeLedger.retained(bound.nonce)?.accepted ?? null;
    if (retained === null) throw new SellerAgentError('context_admission_closed', 'the job has no accepted context presentation', 409);
    const bundleText = canonicalize(bundle);
    if (!sameCanonicalClaimIdentity(bound.buyer, bundle.presentedBy) || bound.presentationHash !== sha256Hex(bundleText) || bound.buyerBundleHash !== bundleHash) {
      throw new SellerAgentError('job_taken', 'this job is bound to another buyer or bundle', 409);
    }
    if (retained.buyerBundleHash !== bundleHash || retained.buyerBundleText !== bundleText) throw new SellerAgentError('session_admission_unavailable', 'the retained accepted presentation is incomplete or differs', 503);
    await assertListingNotRevoked(jobId);
    const profile = purchaseProfile?.(jobId);
    const problem = sessionAdmissionProblem(retained.admission, { ...admissionQuery({ jobId, bundle, nonce: bound.nonce }), purchaseProfile: profile });
    if (problem) throw new SellerAgentError('session_admission_unavailable', problem, 503);
    return profile;
  }

  // The first session of a talk's deal, after the same checks a proposal passes. It holds no Agreement of its own yet. As with a
  // fixed price it keeps the approved profile and the block from which its payment is proven. That block is before the commitment.
  async function startRangeSession({ jobId, buyerBundle, buyerBundleHash }) {
    assertVetContext();
    assertSessionAdmission();
    const railPin = nativeProfile ? rail.pin() : undefined;
    assertRailPin(railPin, 'new');
    if (!isIdentityBundle(buyerBundle) || identityBundleHash(buyerBundle) !== buyerBundleHash) throw new SellerAgentError('buyer_bundle_invalid', 'buyer IdentityBundle is not normative');
    assertBuyer(buyerBundle.presentedBy, jobId, { proposal: true });
    authenticateBuyerBundle(buyerBundle, twoSidedOrder(jobId));
    const profile = nativeProfile ? await assertAcceptedPresentation(jobId, buyerBundle, buyerBundleHash) : undefined;
    const marks = twoSidedOrder(jobId) && hostChecks ? { twoSidedProfile: profile === undefined ? true : sha256Hex(canonicalize(profile)),
      proofStart: hostChecks().commitmentStart(jobId, buyerBundleHash) } : {};
    return { jobId, buyerBundle: structuredClone(buyerBundle), buyerBundleHash, proposal: null, stage: 'proposed', ...(railPin ? { railPin } : {}), ...marks };
  }
  // Only a range seller has this record. The paths of a fixed price refuse a session that holds it.
  const rangeRecord = negotiationMode === 'rfq' && durable ? createRangeRecord({ seller: claim, listingPin: pin, vetted: nativeProfile, start: startRangeSession,
    load: (jobId) => sessionView(durable.loadSession(jobId)),
    withJob: (jobId, work) => durable.withJob(jobId, async (saved) => { requireOpen(); sessions.delete(jobId); await restore(saved); return work(sessions.get(jobId) ?? null); }),
    save: (session) => { requireOpen(); persist(session); sessions.set(session.jobId, session); } }) : {};
  const assertNotRange = (session) => { if (session?.rangeDeal) throw new SellerAgentError('not_agreed', 'the Agreement of a talk is not handled on this path', 409); };

  // ---- DACS-3: proposal -> seller contribution ----
  async function receiveProposal({ proposal, transportIdentity, buyerIdentityBundle },{transport}={}) {
    requireOpen();
    const jobId = transportIdentity?.jobId;
    if (!isCanonicalJobId(jobId)) throw new SellerAgentError('job_invalid', 'jobId is not canonical');
    // The transport identity is buyer-supplied: a request naming another seller
    // is refused before any capability is asked or anything is retained.
    if (!sameCanonicalClaimIdentity(transportIdentity?.seller, claim)) throw new SellerAgentError('seller_mismatch', 'proposal seller is not this agent', 409);
    assertVetContext();
    assertSessionAdmission();
    const existing = sessions.get(jobId);
    assertNotRange(existing);
    // A retained context of another mode is never continued, replay of a signed proposal included; the session is kept.
    const modeProblem = existing && retainedVetModeProblem(existing);
    if (modeProblem) return { disposition: 'rejected', stage: 'context', reason: `VET_RECORD_UNVERIFIED: ${modeProblem}` };
    const completedProposalHash=existing?.proposal?.proposalHash??existing?.sellerContributionProposalHash;
    if(completedProposalHash&&completedProposalHash!==proposal?.proposalHash)return{disposition:'rejected',stage:'context',reason:'another proposal has already completed for this job'};
    // Session start (LRR-6, RAV-R1/R2): the rail is selected and its exact
    // signed definition pinned before the Agreement is signed. The pin is in
    // flight only from a successful retained seller signature: until then
    // every attempt, a retry after a rejection or a crash
    // included, selects again under the current authority as a new session.
    // The Agreement names only the rail id and version, so a new pin never
    // changes what is signed. The rail is the seller's own state, read before
    // the presentation is looked at: a `rail_unavailable` refusal consumes no
    // challenge.
    const inFlight = Boolean(existing?.sellerContribution || (existing?.agreementSignatureKey &&
      durable?.signature(existing.agreementSignatureKey).disposition === 'present'));
    // DACS-1 §6.3.4 step 3 is a current read-time gate, independent of the
    // historical admission retained for payment intake. Both endpoints count.
    const assertListingCurrent = () => {
      const at = now();
      if (at < listing.validity?.notBefore || (listing.validity?.notAfter !== undefined && at > listing.validity.notAfter)) {
        throw new SellerAgentError('session_not_admitted', 'the Listing is outside its validity interval', 409);
      }
    };
    if (!inFlight) assertListingCurrent();
    const railPin = nativeProfile ? (inFlight ? existing.railPin : rail.pin()) : undefined;
    assertRailPin(railPin, inFlight ? 'in-flight' : 'new');
    if (!isIdentityBundle(buyerIdentityBundle)) throw new SellerAgentError('buyer_bundle_invalid', 'buyer IdentityBundle is not normative');
    assertBuyer(buyerIdentityBundle.presentedBy,jobId,{proposal:true});
    const bundleHash = identityBundleHash(buyerIdentityBundle);
    if (nativeProfile && existing && canonicalize(existing.buyerBundle) !== canonicalize(buyerIdentityBundle)) throw new SellerAgentError('session_not_admitted', 'the presentation differs from the retained accepted presentation', 409);
    const twoSided = twoSidedOrder(jobId);
    authenticateBuyerBundle(buyerIdentityBundle, twoSided);
    if (!sameCanonicalClaimIdentity(transportIdentity.buyer,buyerIdentityBundle.presentedBy)) throw new SellerAgentError('buyer_mismatch', 'proposal buyer is not the presented identity');
    if (existing && existing.buyerBundleHash !== bundleHash) throw new SellerAgentError('job_taken', 'this job is bound to another buyer', 409);
    // A native session not yet signed under its pin continues only the presentation the job's context admission accepted, before anything of it is kept, read, signed or sent.
    const profile = nativeProfile && !inFlight ? await assertAcceptedPresentation(jobId, buyerIdentityBundle, bundleHash) : undefined;
    let signingFacts;
    if (twoSided && !inFlight) {
      signingFacts = await readFacts(jobId);
      enablePurchase({ jobId, buyerBundle: buyerIdentityBundle }, signingFacts);
    }
    if (!existing) sessions.set(jobId, { jobId, buyerBundle: structuredClone(buyerIdentityBundle), buyerBundleHash: identityBundleHash(buyerIdentityBundle), proposal: null, stage: 'proposed', ...(railPin ? { railPin } : {}),
      ...(signingFacts ? { twoSidedProfile: profile === undefined ? true : sha256Hex(canonicalize(profile)) } : {}) });
    else if (railPin && !inFlight) existing.railPin = railPin;
    const session = sessions.get(jobId);
    verifiedSessions.set(jobId, sessionFingerprint(session));
    let checkedAgreementBytesHash = null;
    let deliverableRefusal = null, checkedPair = false;
    const signUnderPin = async (bytes) => {
      const bytesHash = sha256Hex(bytes);
      // Run before the pass and again directly before the signer, with nothing awaited in between.
      const recheck = () => {
        transport?.check();
        if (inlineSizeProblem) throw new SellerAgentError('unsupported_inline_delivery', inlineSizeProblem, 503);
        if (!inFlight) assertListingCurrent();
        const alreadyComplete = durable?.signature(`signature:${bytesHash}`).disposition === 'present';
        if (twoSided && hostChecks && !alreadyComplete && !recordedPayment(jobId)) hostChecks().beforeSigning(jobId, bundleHash);
        if (twoSided && !alreadyComplete) {
          try {
            if (!checkedPair) throw heldProfile(jobId);
            checkAdmission(session, currentOpening(jobId, signingFacts));
          } catch (error) { deliverableRefusal = error; throw error; }
        }
        if (nativeProfile && deliverableProducer && !alreadyComplete) {
          try { assertDeliverableChecked(checkedAgreementBytesHash, bytesHash); }
          catch (error) { deliverableRefusal = error; throw error; }
        }
        // The first completed signature is made now, not when the context was
        // resolved: the responder's own checkpoints can outlast the plain clock
        // window or the admitted route's absolute deadline. Recheck the retained
        // decision on the current clock here; signOnce's completed record alone
        // replays a signature already made. A session retained by an earlier
        // build carries no generatedAt and keeps the context-time decision.
        const retainedDecision = session.proposalAdmission?.proposalHash === proposal.proposalHash ? session.proposalAdmission : null;
        if (retainedDecision && Number.isSafeInteger(retainedDecision.generatedAt) && !alreadyComplete) {
          const lateProblem = proposalTimeProblem({ generatedAt: retainedDecision.generatedAt, observedAt: now(),
            deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit, admitted: retainedDecision.admitted });
          if (lateProblem) throw new SellerAgentError('proposal_expired', lateProblem, 409);
        }
      };
      const signature = await sign(bytes, { jobId, recheck });
      // The key is only a pointer, written once the pass returned the
      // signature; signOnce's completed record is the authority.
      session.agreementSignatureKey = `signature:${bytesHash}`;
      session.agreementSignatureProposalHash = proposal.proposalHash;
      if (session.railPin) session.railPinSigned = true;
      persist(session);
      return signature;
    };
    let contextFailure=null;
    const unavailable=(cause,reason)=>{contextFailure=cause;return{disposition:'indeterminate',reason:`VET_RECORD_UNVERIFIED: ${reason}`};};
    const progress = await respondToFixedPriceAgreementProposalDurable(
      { proposal, transportIdentity, seller: { party: claim, algorithm: 'ed25519', sign: signUnderPin } },
      {
        store,
        workerId: 'seller-agent',
        leaseTtlMs: 60_000,
        resolveAuthenticatedAgreementContext: async (query) => {
          const draft = query.candidateDraft;
          // Existing signed sessions remain readable/recoverable after upgrade.
          if (inlineSizeProblem && !inFlight) return { disposition: 'rejected', reason: inlineSizeProblem };
          if (query.seller !== claim || canonicalize(query.listingPin) !== canonicalize(pin)) return { disposition: 'rejected', reason: 'proposal names another Listing or seller' };
          if (query.buyer !== session.buyerBundle.presentedBy || query.jobId !== jobId) return { disposition: 'rejected', reason: 'proposal names another buyer or job' };
          const generatedAt = draft?.generatedAt;
          // The admission decision belongs to the exact proposal the seller
          // first saw: an exact retry after a crash replays the retained
          // contribution, so it must not re-ask a callback that has since been
          // lost or changed. A completed signature was made under that
          // decision and replays with the observation time it was decided at.
          const priorAdmission = session.proposalAdmission?.proposalHash === proposal.proposalHash ? session.proposalAdmission : null;
          // A retained signing intent is not a signature: the first completed
          // signature for this proposal is made now, so the clock is read now.
          // Only replaying an already completed signature reuses the old
          // observation, which is why it carries the proposal it was made for.
          const signed = Boolean(session.sellerContribution ||
            (session.agreementSignatureKey && session.agreementSignatureProposalHash === proposal.proposalHash &&
              durable?.signature(session.agreementSignatureKey).disposition === 'present'));
          const admitted = typeof priorAdmission?.admitted === 'boolean' ? priorAdmission.admitted
            : admittedContextRequest({ jobId, buyerBundle: session.buyerBundle, generatedAt });
          const timeProblemAt = (observedAt) => proposalTimeProblem({ generatedAt, observedAt,
            deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit, admitted });
          const observedAt = signed && priorAdmission ? priorAdmission.observedAt : now();
          const timeProblem = timeProblemAt(observedAt);
          if (timeProblem) return { disposition: 'rejected', reason: timeProblem };
          if (!priorAdmission) session.proposalAdmission = { proposalHash: proposal.proposalHash, observedAt, admitted, generatedAt };
          if (deliveryContext) {
            const retained = session.demDeliveryContext;
            const resolved = retained ?? await resolveDemDeliverySellerContext(deliveryContext, { jobId, listing, buyerBundle: session.buyerBundle, generatedAt, privateDeal: resolvePrivateDeal() });
            if (resolved.disposition !== 'present') return { disposition: resolved.disposition, reason: resolved.reason };
            if (retained && (retained.input.generatedAt !== generatedAt || retained.input.jobId !== jobId)) return { disposition: 'rejected', reason: 'retained DEM delivery Agreement context differs' };
            // A context reference over the not-performed marker names no Vet record.
            const notPerformed = agreementInput({ jobId, listing, buyerBundle: session.buyerBundle, generatedAt });
            if (['buyer', 'seller'].some((role) => resolved.input[role].vetRecordRef.contentHash === notPerformed[role].vetRecordRef.contentHash)) {
              return { disposition: 'rejected', reason: 'the Vet context names the not-performed Vet references' };
            }
            // A directed pair supplies the saved presentation and its job-bound registry pin.
            // Only a saved directed job has an authenticated registry replay.
            const wired = twoSided && savedPorts(jobId) !== admission, directed = wired || providerPair(jobId);
            const invocationProblem = sellerFulfilmentVetRequirementsViolation(resolved.vetRequirements, { jobId, buyerRequirement: listing.buyerRequirement,
              buyer: { primaryClaim: session.buyerBundle.presentedBy, vetRecordRef: resolved.input.buyer.vetRecordRef },
              seller: { primaryClaim: claim, vetRecordRef: resolved.input.seller.vetRecordRef }, vetMode, ...(directed && { acceptsPresenceOnly: true }) });
            if (invocationProblem) return { disposition: 'rejected', reason: `VET_RECORD_UNVERIFIED: ${invocationProblem}` };
            // DACS-2 §7.7.1: a reference is relied on only through the record it names.
            // §7.7.2: each party's record is verified by its counterparty, the
            // buyer's by the seller and the seller's by the buyer; under W the
            // seller verifies both. The seller's record is of the bundle the
            // Agreement carries: the Listing's, or (counterparty mode only) this
            // session's presentation of exactly it, which must verify.
            const sessionSeller = resolved.input.seller.identityBundle;
            const presentationProblem = sellerBundleProblem(sessionSeller, sellerBundle, vetMode);
            if (presentationProblem) return { disposition: 'rejected', reason: `seller identity differs: ${presentationProblem}` };
            const parties = [['buyer', session.buyerBundle.presentedBy, session.buyerBundle, claim], ['seller', claim, sessionSeller, sellerRecordVerifier(vetMode, claim, session.buyerBundle.presentedBy)]];
            for (const [role] of parties) {
              // Restore replays each record against this profile's fixed
              // requirement and no freshness/deal-specific results. Sign only
              // the declaration restore can reproduce, so no persisted session
              // is refused by the next start of this seller.
              const invocation = resolved.vetRequirements.find((entry) => canonicalize(entry.vetRecordRef) === canonicalize(resolved.input[role].vetRecordRef));
              const expectedRequirement = role === 'buyer' ? listing.buyerRequirement : wired ? sellerRequirement(resolved)
                : directed && invocation ? possibleRequirements(BASE_REQUIREMENT).get(requirementHash(invocation.requirement)) : SELLER_REQUIREMENT;
              if (!invocation || !expectedRequirement || invocation.freshness.length !== 0 || invocation.dealSpecific.length !== 0 ||
                  canonicalize(invocation.requirement) !== canonicalize(expectedRequirement)) {
                return { disposition: 'rejected', reason: `VET_RECORD_UNVERIFIED: ${role}: the Vet requirement invocation differs from the requirement this profile restores` };
              }
            }
            if (twoSided && !signed) {
              try {
                await checkPair(session, resolved, resolved.input, generatedAt + listing.terms.deadlineSecAfterCommit * 1000);
                checkedPair = true;
              } catch (error) {
                if (error.code === PROFILE_JOB_HELD) deliverableRefusal = error;
                if (error.status !== 409) return unavailable(error, 'both Vet checks have not passed');
                return { disposition: 'rejected', reason: `VET_RECORD_UNVERIFIED: ${error.message}` };
              }
            }
            const sessionRegistryPins = [];
            // A directed pair was read and authenticated together above.
            // The one-writer journal cannot authenticate a buyer CREATE. The directed check above
            // replays both signed records and verifies each finalized receipt with its own writer.
            if (!twoSided || (!signed && !directed)) for (const [role, party, bundle, verifier] of parties) {
              const ref = resolved.input[role].vetRecordRef;
              const invocation = resolved.vetRequirements.find((entry) => canonicalize(entry.vetRecordRef) === canonicalize(ref));
              let record;
              try { record = await readAdmissionCapability(admission,'resolveVetRecord',{ jobId, role, party, ref }); }
              catch (cause) { return unavailable(cause,`the ${role} Vet record is unavailable`); }
              if (record === null) return unavailable(new Error('Vet record is absent'),`the ${role} Vet record is absent`);
              let problem;
              try { problem = await vetRecordProblem(record, { ref, jobId, role, party, bundleHash: identityBundleHash(bundle), verifier, vetMode, invocation, now, sessionRegistryPins, presence: { bundle } }); }
              catch (cause) { return unavailable(cause,`the ${role} Vet evidence is unavailable`); }
              if (problem) return { disposition: 'rejected', reason: `VET_RECORD_UNVERIFIED: ${role}: ${problem}` };
              // DACS-2 VPC-3: a signed record is no admitted one. It is relied on
              // only with its SR-2 receipt at `accepted` or later, before any signature.
              let receipt;
              try { receipt = await readAdmissionCapability(admission,'readVetAnchorReceipt',{ jobId, role, party, ref }); }
              catch (cause) { return unavailable(cause,`the ${role} Vet record read or authentication is unavailable`); }
              if (receipt === null) return unavailable(new Error('Vet receipt is absent'),`the ${role} Vet record has no SR-2 receipt`);
              const receiptProblem = vetAnchorReceiptProblem(receipt, { ref, jobId, party, vetMode });
              if (receiptProblem) return { disposition: 'rejected', reason: `VET_RECORD_UNVERIFIED: ${role}: ${receiptProblem}` };
              // CORE SR2-4: the receipt's fields alone are assertions, not proof.
              // Only the operator's authentication of this record's receipt passes.
              let verdict;
              try { verdict = await readAdmissionCapability(admission,'verifyVetAnchorReceipt',{ jobId, role, party, ref, record, receipt }); }
              catch (cause) { return unavailable(cause,`the ${role} Vet record read or authentication is unavailable`); }
              if (verdict !== 'valid') return verdict==='invalid'?{disposition:'rejected',reason:`VET_RECORD_UNVERIFIED: ${role}: invalid Vet receipt`}:unavailable(new Error('Vet receipt verification is indeterminate'),`the ${role} Vet receipt verification is indeterminate`);
            }
            let derivedPlan = null;
            try { derivedPlan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(structuredClone(resolved.input))); } catch { /* handled below as agreement-mismatch */ }
            const derivedBytesHash = derivedPlan !== null ? sha256Hex(fixedPriceAgreementSignedBytes(derivedPlan)) : null;
            const exactBytesAlreadySigned = derivedBytesHash !== null && durable?.signature(`signature:${derivedBytesHash}`).disposition === 'present';
            const alreadySigned = Boolean(session.sellerContribution && derivedPlan !== null && session.sellerContribution.planHash === derivedPlan.planHash) || exactBytesAlreadySigned;
            if (nativeProfile && deliverableProducer && !alreadySigned) {
              const rejectMismatch = (reason) => {
                if (!priorAdmission) delete session.proposalAdmission;
                writeDiagnosticLine(`seller-deliverable: ${JSON.stringify(sellerDiagnostic('deliverable_unavailable', { jobId, detail: 'agreement-mismatch' }))}`);
                return { disposition: 'rejected', reason };
              };
              if (derivedPlan === null) return rejectMismatch('Agreement signing plan could not be derived from authenticated context');
              if (derivedPlan.agreementHash !== query.agreementHash) return rejectMismatch('derived Agreement differs from the proposal');
              const buyerSig = proposal?.buyerContribution?.signature;
              const buyerSigValid = buyerSig && buyerSig.party === session.buyerBundle.presentedBy && typeof buyerSig.algorithm === 'string' && typeof buyerSig.value === 'string'
                && contributionVerifier({ role: 'buyer', party: buyerSig.party, algorithm: buyerSig.algorithm, value: buyerSig.value, signedBytes: fixedPriceAgreementSignedBytes(derivedPlan) }) === 'valid';
              if (!buyerSigValid) return rejectMismatch('buyer Agreement signature does not verify');
              const candidateAgreement = JSON.parse(canonicalize({
                ...derivedPlan.draft,
                signatures: [
                  { party: buyerSig.party, algorithm: buyerSig.algorithm, value: buyerSig.value },
                  { party: claim, algorithm: 'ed25519', value: PLACEHOLDER_AGREEMENT_SIGNATURE },
                ],
              }));
              try { await verifyDeliverableBeforeSigning({ jobId, agreement: candidateAgreement }); } catch (error) {
                if (!priorAdmission) delete session.proposalAdmission;
                deliverableRefusal = error;
                return { disposition: 'rejected', reason: error.code };
              }
              checkedAgreementBytesHash = derivedBytesHash;
            }
            // The clock is read again after every authenticated read: the
            // admitted route's deadline is absolute, so the first completed
            // signature must not be made once it has passed.
            if (!signed) {
              const lateProblem = timeProblemAt(now());
              if (lateProblem) return { disposition: 'rejected', reason: lateProblem };
            }
            session.demDeliveryContext = structuredClone(resolved);
            session.sellerBundle = structuredClone(sessionSeller);
            session.vetCheckpoint = { buyer: structuredClone(resolved.input.buyer.vetRecordRef), seller: structuredClone(resolved.input.seller.vetRecordRef) };
            return { disposition: 'present', value: structuredClone(resolved.input) };
          }
          if (!signed) {
            const lateProblem = timeProblemAt(now());
            if (lateProblem) return { disposition: 'rejected', reason: lateProblem };
          }
          return { disposition: 'present', value: agreementInput({ jobId, listing, buyerBundle: session.buyerBundle, generatedAt }) };
        },
        verifyContribution: contributionVerifier,
        reconcileSellerSignature: (input) => (signatures.has(input.planHash) ? { disposition: 'present', value: signatures.get(input.planHash) } : { disposition: 'absent', reason: 'not signed yet' }),
        transport: {
          publishSellerContribution: (contribution, identity) => {
            transport?.check();
            // The durable session is the authority, not these caches. Retain
            // the exact proposal and transport identity with the contribution
            // and save them together first: a crash after publication must
            // not leave a contribution the buyer's readback cannot name, and a
            // failed save must not leave a later reconciliation believing an
            // unpublished contribution is present.
            session.sellerContribution = structuredClone(contribution);
            session.sellerContributionProposalHash = identity.proposalHash;
            session.proposal = structuredClone(proposal);
            session.transportIdentity = structuredClone(transportIdentity);
            session.agreementHash = transportIdentity.agreementHash;
            persist(session);
            contributions.set(identity.proposalHash, structuredClone(contribution));
            signatures.set(contribution.planHash, contribution.signature.value);
            return { disposition: 'submitted' };
          },
          reconcileSellerContributionPublication: (identity) =>
            contributions.has(identity.proposalHash) ? { disposition: 'present', value: contributions.get(identity.proposalHash) } : { disposition: 'absent', reason: 'not published' },
        },
      },
    );
    if (deliverableRefusal) {
      if (!existing && !session.agreementSignatureKey && !session.sellerContribution) sessions.delete(jobId);
      throw deliverableRefusal;
    }
    if (progress.disposition !== 'complete') {
      if(!existing&&!session.agreementSignatureKey&&!session.sellerContribution){sessions.delete(jobId);}
      const answer={disposition:progress.disposition,stage:progress.stage,reason:progress.reason};
      if(contextFailure){answer.causeCode=readFailureCode(contextFailure);Object.defineProperty(answer,'cause',{value:contextFailure});}
      return answer;
    }
    // The verified responder result is authoritative for the contribution: a
    // terminal recovery completes the negotiation after an earlier publication
    // save failed, and this final snapshot must still carry that contribution.
    session.sellerContribution = structuredClone(progress.result.sellerContribution);
    session.sellerContributionProposalHash = transportIdentity.proposalHash;
    session.proposal = structuredClone(proposal);
    session.transportIdentity = structuredClone(transportIdentity);
    session.agreementHash = transportIdentity.agreementHash;
    persist(session);
    contributions.set(transportIdentity.proposalHash, structuredClone(session.sellerContribution));
    signatures.set(session.sellerContribution.planHash, session.sellerContribution.signature.value);
    return withCosignatureAnswer({ disposition: 'complete', contribution: progress.result.sellerContribution }, session);
  }

  // Every answer that carries the job's Agreement co-signature (the call that made it, a later attempt that replays it,
  // or a read) names the answer pass the HTTP handler writes it in: the transmission's checks run each time it is sent.
  function withCosignatureAnswer(answer, session) {
    const key = session?.agreementSignatureKey;
    if (!answer.contribution || typeof key !== 'string') return answer;
    const op = agentEffectOperation({ jobId: session.jobId, operationId: `signature-${key.slice('signature:'.length)}`, pinVersion });
    const send = ({ recheck, write }) => cosignatureAnswer.send({ op, recheck, write });
    return Object.defineProperty(answer, COSIGNATURE_ANSWER, { value: Object.freeze({ jobId: session.jobId, operationId: op.operationId, send }) });
  }

  // A signed state answer's read-only hint, `{ path, operationId, lane, hash }` of the job's one resumable withheld CREATE, or null: one
  // the artifact anchor withheld, or a delegated payment's Deliverable CREATE that the Deliverable journal kept. The anchor never
  // names a Deliverable: a payment's Deliverable CREATE is kept by the Deliverable journal, never by the anchor. Two give no hint.
  async function resumeHint(identity) {
    try {
      const anchored = (await nativeArtifactAnchor.withheldCreates({ jobId: identity?.jobId }))
        .filter((candidate) => candidate.artifactKind !== 'Deliverable' && resumeRouteOf(candidate.artifactKind) !== null);
      const payment = await retainedPaymentCreate(identity?.jobId);
      const [one, ...more] = payment === null ? anchored : [...anchored, { artifactKind: 'Deliverable', ...payment }];
      return one && more.length === 0 ? { path: resumeRouteOf(one.artifactKind), operationId: one.operationId, lane: one.lane, hash: one.hash } : null;
    } catch { return null; }
  }
  function agreementState(identity) {
    assertSettlementCredit(identity?.jobId);
    // Read without replacing the object owned by a concurrent job operation.
    const session = sessionView(durable ? durable.loadSession(identity?.jobId) : sessions.get(identity?.jobId));
    if (!session?.proposal || session.transportIdentity?.proposalHash !== identity.proposalHash) return { proposal: null, contribution: null };
    assertRetainedVetMode(session);
    return withCosignatureAnswer(structuredClone({ proposal: session.proposal, contribution: session.sellerContribution ?? null }), session);
  }

  // The buyer-anchored Agreement and the reference that names it: the
  // fixture-substrate write by default, or the buyer's authenticated native
  // SR-2 CREATE with the opt-in capability (its receipt kept as `native`).
  async function readBuyerAgreement(agreementAddress,buyer,agreementHash,signedProjection,savedAgreement,pending) {
    const reader = agreementAnchor ?? anchors;
    const method = !agreementAnchor ? 'read'
      : pending && typeof reader.readPendingAgreement === 'function' ? 'readPendingAgreement' : 'readAgreement';
    let read, returnedAgreementCause;
    const input=agreementAnchor?{logicalAddress:agreementAddress,writer:buyer,agreementHash,...(signedProjection===undefined?{}:{signedProjection}),...(savedAgreement===undefined?{}:{savedAgreement})}:agreementAddress;
    try {read=await readAdmissionCapability({read:async(query,limits)=>{
      const value=await reader[method](query,limits);returnedAgreementCause=value?.cause;
      // A reader's diagnostic Error is kept separately from its bounded JSON
      // answer. Preserve every other descriptor and the prototype for validation.
      if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,'cause'))return value;
      const properties=Object.getOwnPropertyDescriptors(value);delete properties.cause;
      return Object.create(Object.getPrototypeOf(value),properties);
    }},'read',input);}
    catch(cause){throw new SellerAgentError('substrate_unavailable','SR-2 Agreement read failed',503,{cause});}
    const status=agreementAnchor?read?.disposition:read?.status;
    if(status==='absent')throw new SellerAgentError('agreement_not_anchored','the buyer has not anchored the Agreement');
    if(status==='rejected'||status==='invalid')throw new SellerAgentError('agreement_anchor_invalid','Agreement anchor does not authenticate the buyer write',422,{cause:returnedAgreementCause??read});
    if(status!=='present')throw new SellerAgentError('substrate_unavailable','SR-2 Agreement readback is unavailable',503,{cause:returnedAgreementCause??read});
    if(agreementAnchor){
      // The capability's present answer is caller data: check combining marks and
      // hash it before any commitment effect so malformed bytes are a definite
      // refusal, not an uncertain transport outcome after a write.
      try{assertUnsavedText(read.artifact,savedAgreement);contentHash(read.artifact);}catch(cause){throw new SellerAgentError('agreement_anchor_invalid','Agreement anchor artifact is malformed',422,{cause});}
      return{agreement:read.artifact,ref:read.ref,native:read.native};
    }
    let verdict;
    try{assertUnsavedText(read.artifact,savedAgreement);verdict=verifyFixtureRecord(read,{logicalAddress:agreementAddress,expectedWriter:buyer});}
    catch(cause){throw new SellerAgentError('agreement_anchor_invalid','Agreement anchor is malformed',422,{cause});}
    if(verdict!=='valid')throw new SellerAgentError('agreement_anchor_invalid','Agreement anchor is not the buyer write');
    return{agreement:read.artifact,ref:fixtureRef(agreementAddress,contentHash(read.artifact)),native:null};
  }

  const nativeAgreementView = (native) => ({ source: native.source, evidenceMode: native.evidenceMode, nativeAddress: native.nativeAddress, txRef: native.txRef });

  // DACS-3 §8.4.1: negotiation succeeds only with both signatures anchored
  // (SR-2). The seller's own contribution is not that, so `commit` records this
  // phase, after the buyer's Agreement readback has authenticated.
  function retainNegotiatePhase(session, jobId, write = true) {
    const agreementRef = { anchor: { kind: 'storage-program', locator: fixedPriceAgreementLogicalAddress(jobId) }, contentHash: session.agreementHash };
    return recordPhase(session, 0, session.proposalAdmission.observedAt, { ok: true,
      contextDelta: { 'negotiate-fixed-price': { agreementHash: session.agreementHash, agreementRef } } }, write);
  }

  function retainCommitmentPhase(session, finalized, write = true) {
    // Ordinary commit has now authenticated the anchored Agreement and both signatures.
    retainNegotiatePhase(session, session.jobId, write);
    const commitmentRef = { anchor:{kind:'storage-program',locator:finalized.logicalAddress}, contentHash:contentHash(finalized.record), signer: claim };
    const commitmentTxRef = finalized.anchorTxRef;
    const commitmentDelta = { 'commit-payee-bound-agreement': {
      agreementHash: finalized.agreementHash,
      anchorTxRef: commitmentTxRef,
      anchorReceipt: structuredClone(finalized.anchorReceipt),
      committedAt: finalized.committedAt,
    } };
    return recordPhase(session, 1, nativeArtifactAnchor ? finalized.committedAt : session.commitCreatedAt, {
      ok: true,
      txRefs: [commitmentTxRef],
      attestationRef: commitmentRef,
      anchorReceipt: structuredClone(finalized.anchorReceipt),
      contextDelta: commitmentDelta,
    }, write);
  }

  function releaseFinalizedSignatureCommitment(session, jobId) {
    // Finalization releases this job's slot even if the reservation preceded its first session save.
    // An unsigned margin refusal releases it inside the session transaction.
    if (commitOnSignature || session.signatureCommitmentAttempt) durable.releaseSignatureCommitment(session.buyerBundle.presentedBy, jobId);
  }

  const gate = admission?.profileGate ?? profileGate;
  const paymentInfo = jobId => paymentInfoFromSession(verifiedRetainedSession(jobId));
  const readPayment = (jobId, intake, checkingChain) => readSellerPaymentRecords({
    jobId, retainsCommitmentWork: api.retainsCommitmentWork, retainsPaymentWork: api.retainsPaymentWork,
    // A proposal alone cannot answer whether a commitment already stands on chain.
    hasFinalizedCommitment: checkingChain ? null : id => {
      const session = verifiedRetainedSession(id);
      return Boolean(session?.commitment || session?.signatureCommitmentHeld);
    },
    commitmentProvenUnsigned: async id => (await provenUnsignedCommitment(id, false)).proven,
    settlementBoundTo: id => durable.settlementBoundTo(id), settlementJob: id => durable.settlementJob(id),
    paymentInfo: intake ? () => paymentInfoFromSession({ nativeEvidenceWork: { intake } }) : paymentInfo,
    inspectPermit: receiptStore.inspectPermit,
  });
  const readFacts = (jobId, intake, checkingChain) => readSellerProfileFacts({
    jobId, readPayment: id => readPayment(id, intake, checkingChain), readSavedRequest: id => savedPorts(id).readSavedRequest(id),
  });
  const profileInput = ({ jobId, buyerBundle }) => ({ jobId, role: 'seller', buyer: buyerBundle.presentedBy, seller: claim, local: savedLocal(jobId) });
  const allow = (scope, act) => {
    const answer = gate.allow(scope, act);
    if (!answer.ok) throw new SellerAgentError(answer.error.code, 'the saved profile does not permit this operation', 503);
  };
  async function allowWork(session, act, intake) {
    const facts = await readFacts(session.jobId, intake, act === 'read-back' && !hasCommitmentWork(session));
    const verified = gate.verify({ ...profileInput(session), ...facts });
    if (!verified.ok) throw heldProfile(session.jobId);
    allow(verified.value, act);
    savedScopes.set(session, verified.value);
  }
  const unpaid = payment => payment?.started === null && payment.proof === null;
  function enablePurchase(session, facts) {
    const { jobId } = session;
    if (!unpaid(facts.payment) || facts.jobSaved === undefined || facts.saved === undefined) throw heldProfile(jobId);
    if (savedPorts(jobId) !== admission && (!facts.jobSaved || !facts.saved || !facts.admission)) throw heldProfile(jobId);
    if (facts.jobSaved === false || facts.saved === null) throw new SellerAgentError('PROFILE-JOB-MISSING', 'the saved opening request is missing', 409);
    const input = checkAdmission(session, facts);
    input.peer = capture(facts.saved.bytes, { expectedHash: facts.saved.hash }).value;
    const enabled = checkPreCommitmentGate({ facts, profileGate: gate, input });
    if (!enabled.ok) {
      if (enabled.code === PROFILE_JOB_HELD || enabled.code === 'PROFILE-NO-NEW-PURCHASE') throw heldProfile(jobId);
      throw new SellerAgentError(enabled.code, 'the saved opening request does not match this purchase', 409);
    }
  }
  function currentOpening(jobId, facts) {
    let current;
    try { current = savedPorts(jobId).readSavedRequest(jobId); }
    catch { throw heldProfile(jobId); }
    if (current?.saved?.hash !== facts.saved.hash || current.saved.policyDigest !== facts.saved.policyDigest ||
        current.jobSaved !== true || current.admission === undefined || canonicalize(current.admission) !== canonicalize(facts.admission)) throw heldProfile(jobId);
    return { ...current, payment: facts.payment };
  }
  function checkAdmission(session, facts) {
    const input = profileInput(session), { jobId } = input;
    if (facts.admission === undefined) throw heldProfile(jobId);
    let admitted;
    try {
      const { base, revision, modules } = input.local.profile;
      admitted = stillAdmitted(facts.admission, savedPorts(jobId).ownList.read(), { base, revision, modules }, { jobId, role: 'buyer', party: input.buyer });
    } catch { throw heldProfile(jobId); }
    if (!admitted.ok) {
      const code = admitted.error.code;
      if (!['ADMISSION-NOT-LISTED', 'ADMISSION-OTHER-VERSION', 'ADMISSION-MISSING', 'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY'].includes(code)) throw heldProfile(jobId);
      writeDiagnosticLine(`seller-admission: ${jobId} ${code}`);
      throw new SellerAgentError('buyer_access_closed', 'the buyer is not admitted', 403);
    }
    return input;
  }

  // The provider strictly verifies each record with control of the exact
  // presentation and a shared recovered job pin. Independently check the
  // signed bytes and references against the agent's admitted parties.
  async function readDirectedPair(session, context, signal) {
    const { jobId, buyerBundle } = session;
    if (context.input.jobId !== jobId || isOrchestratorVetMode(vetMode) ||
        canonicalize(context.input.buyer.identityBundle) !== canonicalize(buyerBundle)) throw heldProfile(jobId);
    const pair = await directedReader.readPair(context, signal);
    signal.throwIfAborted();
    if (canonicalize(pair.requirements.sellerAboutBuyer) !== canonicalize(listing.buyerRequirement)) throw heldProfile(jobId);
    for (const [role, direction, party, verifier] of [
      ['buyer', 'sellerAboutBuyer', buyerBundle.presentedBy, claim],
      ['seller', 'buyerAboutSeller', claim, buyerBundle.presentedBy],
    ]) {
      const { identityBundle: bundle, vetRecordRef: ref } = context.input[role];
      const { verification, receipt } = pair.sides[direction].copies[0];
      const bundleHash = identityBundleHash(bundle);
      const record = vetRecordBinding(verification.record, { ref, jobId, role, party, bundleHash, verifier, vetMode });
      if (typeof record === 'string' || record.requirementHash !== requirementHash(pair.requirements[direction]) ||
          !identityPresentationValid(bundle, bundleHash) || bundle.claims.some(c => c.expiresAt !== undefined) ||
          receipt.state !== 'finalized' || vetAnchorReceiptProblem(receipt, { ref, jobId, party, vetMode })) throw heldProfile(jobId);
    }
    return pair;
  }

  // Both directions use the same registry snapshot. The receipt reader supplies authenticated write proofs.
  // Within one step, a finalized passing pair may be reused for the same refs and hashes; fresh callers always read again.
  async function checkPair(session, context, agreement, deadline, { fresh = false } = {}) {
    const { jobId, buyerBundle } = session, buyer = buyerBundle.presentedBy;
    const parties = { buyer, seller: claim }, purchase = { job: jobId, parties };
    const ports = savedPorts(jobId), directed = ports !== admission;
    let requirements = { sellerAboutBuyer: listing.buyerRequirement,
      buyerAboutSeller: directed ? sellerRequirement(context) : SELLER_REQUIREMENT };
    const { expectedEvaluations, otherSide, ownSide, decidePair } = ports;
    let decision, invariantRefusal;
    const readDirectedChallenge = () => {
      const bound = challengeLedger.jobBinding(jobId);
      if (bound?.nonce !== buyerBundle.sessionNonce || canonicalize(requirements.buyerAboutSeller) !== canonicalize(BASE_REQUIREMENT) ||
          [buyerBundle, context.input.seller.identityBundle].some(bundle => bundle.claims.some(c => c.expiresAt !== undefined))) {
        invariantRefusal = heldProfile(jobId);
        throw invariantRefusal;
      }
      return { nonce: bound.nonce, until: challengeLedger.retained(bound.nonce).expiresAt };
    };
    const stepCache = !fresh ? stepVetReads.getStore() : undefined;
    let cacheKey = null;
    if (stepCache && agreement?.buyer?.vetRecordRef && agreement?.seller?.vetRecordRef && context?.input?.seller?.identityBundle) {
      let buyerChallenge = null;
      if (directed) {
        try { buyerChallenge = readDirectedChallenge(); }
        catch (cause) {
          if (invariantRefusal && cause === invariantRefusal) throw cause;
          throw new SellerAgentError('VET_RECORD_UNVERIFIED', 'Vet records are unavailable', 503, { cause });
        }
      }
      cacheKey = canonicalize({
        jobId,
        directed,
        buyerRef: agreement.buyer.vetRecordRef,
        sellerRef: agreement.seller.vetRecordRef,
        buyerBundleHash: identityBundleHash(buyerBundle),
        sellerBundleHash: identityBundleHash(context.input.seller.identityBundle),
        requirements,
        vetRequirements: context.vetRequirements,
        deadline,
        buyerChallenge,
        // The provider's pair is checked against the whole input, so another input is read again.
        ...(providerPair(jobId) && { input: context.input }),
      });
      if (stepCache.get(cacheKey) === ports) return;
    }
    try {
      // The pair includes local reader functions. Keep them inside one bounded call.
      await readAdmissionCapability({ read: async (_, limits) => {
        if (providerPair(jobId)) {
          const pair = await readDirectedPair(session, context, limits.signal);
          requirements = pair.requirements;
          decision = decideDirectedPair({ session: purchase, requirements, sides: pair.sides, time: { now: now(), uncertainty: 0 }, deadline });
          return true;
        }
        const buyerChallenge = directed ? readDirectedChallenge() : undefined;
        const { evaluations } = expectedEvaluations(purchase, requirements);
        const { vetRows, arrived, presented, row, deps, receiptOf, sessionRecipeRegistrySnapshotHash = null } = await ports.readVetPair({
          jobId, evaluations, agreement, buyerBundle, sellerBundle: context.input.seller.identityBundle, ...(directed && { context, buyerChallenge }),
        }, limits);
        const question = direction => ({ evaluation: evaluations[direction], requirement: requirements[direction], presented: presented[direction], sessionRecipeRegistrySnapshotHash });
        limits.signal.throwIfAborted();
        const [otherResult, ownResult] = await Promise.allSettled([
          Promise.resolve().then(() => otherSide(vetRows, arrived, question('buyerAboutSeller'), deps, receiptOf)),
          Promise.resolve().then(() => ownSide(row, question('sellerAboutBuyer'), deps)),
        ]);
        limits.signal.throwIfAborted();
        if (ownResult.status === 'rejected') throw ownResult.reason;
        if (otherResult.status === 'rejected') throw otherResult.reason;
        const buyerAboutSeller = otherResult.value;
        const sellerAboutBuyer = ownResult.value;
        for (const side of [sellerAboutBuyer, buyerAboutSeller]) {
          if (side.state === 'fetched' && side.copies.some(copy => copy.receipt !== null && copy.receipt.state !== 'finalized')) throw new Error('Vet write is not final');
        }
        if (directed) for (const [role, party, side] of [['buyer', buyer, sellerAboutBuyer], ['seller', claim, buyerAboutSeller]]) {
          const copy = side.copies?.[0], ref = agreement[role].vetRecordRef, record = copy?.verification?.record;
          if (side.copies?.length !== 1 || copy.verification?.status !== 'valid' || !record ||
              record.jobId !== jobId || !sameCanonicalClaimIdentity(record.evaluatedParty, party) ||
              vetAnchorReceiptProblem(copy.receipt, { ref, jobId, party, vetMode })) {
            throw new SellerAgentError('VET_RECORD_UNVERIFIED', 'Vet records are unavailable', 503);
          }
        }
        decision = decidePair({ session: purchase, requirements, sides: { buyerAboutSeller, sellerAboutBuyer }, time: { now: now(), uncertainty: 0 }, deadline });
        return true;
      } }, 'read', null);
    } catch (cause) {
      // The Vet reader can also throw PROFILE-JOB-HELD. Preserve only this check's refusal.
      if (invariantRefusal && cause === invariantRefusal) throw cause;
      throw new SellerAgentError('VET_RECORD_UNVERIFIED', 'Vet records are unavailable', 503, { cause });
    }
    const result = verifyAgreementAgainstMutual({ agreement, vetRequirements: context.vetRequirements, mutual: decision.mutual,
      listingBuyerRequirement: requirements.sellerAboutBuyer, sellerRequirement: requirements.buyerAboutSeller,
      buyerBundle, sellerBundle: context.input.seller.identityBundle, buyerClaim: buyer, sellerClaim: claim });
    // Decides proven failed vs not proven for a directed order: only a valid, finalized record for this job/party with overallDecision !== 'pass' may end an unpaid order.
    const provenFailed = [decision.pair?.sellerAboutBuyer, decision.pair?.buyerAboutSeller]
      .some(side => side?.state === 'recorded' && side.receipt !== null && side.record?.overallDecision !== 'pass');
    if (directed && !provenFailed && (!result.ok || decision.job !== 'goes-on')) {
      throw new SellerAgentError('VET_RECORD_UNVERIFIED', result.reason ?? 'both Vet checks have not passed', 503);
    }
    if (decision.job === 'ends-if-unpaid' && !session.payment && !session.paymentWork && !session.nativeEvidenceWork) {
      const refusal = [['buyer', decision.pair?.sellerAboutBuyer], ['seller', decision.pair?.buyerAboutSeller]].find(([, side]) => side?.state === 'refused');
      const code = decision.refusal || refusal?.[1]?.why || result.reason;
      const PAIR_REFUSAL_TEXT = {
        'receipt-wrong': 'the Vet record SR-2 receipt is for another address or hash (receipt-wrong)',
        'record-other-job': 'the Vet record evaluates another job, party or bundle (record-other-job)',
        'record-wrong-signer': 'the Vet record is not signed by its counterparty verifier (record-wrong-signer)',
        'record-wrong-subject': 'the Vet record evaluates another job, party or bundle (record-wrong-subject)',
        'record-other-presentation': 'the Vet record evaluates another job, party or bundle (record-other-presentation)',
        'record-other-requirement': 'the Vet record does not verify against its requirement (invalid: requirement-hash-mismatch) (record-other-requirement)',
      };
      const text = Object.hasOwn(PAIR_REFUSAL_TEXT, code) ? (refusal && !decision.refusal ? `${refusal[0]}: ` : '') + PAIR_REFUSAL_TEXT[code] : code;
      throw Object.assign(new SellerAgentError('VET_RECORD_REFUSED', text, 409), code ? { pairedCode: code } : {});
    }
    if (!result.ok || decision.job !== 'goes-on') throw new SellerAgentError('VET_RECORD_UNVERIFIED', result.reason ?? 'both Vet checks have not passed', 503);
    if (stepCache && cacheKey) stepCache.set(cacheKey, ports);
  }

  // ---- DACS-3: finalized commitment (orchestrator) ----
  // Check only the previous holder. Reserving the buyer for the new job still needs its own fenced write.
  async function checkSignaturePlace(buyer, jobId) {
    const holder = durable.pendingSignatureCommitment(buyer);
    if (!holder || holder === jobId) return;
    // An ordinary holder is released only by its own recovery.
    if (!twoSidedOrder(holder)) throw unresolvedBuyer();
    try {
      await durable.withJob(holder, async old => runVetStep(async () => {
        if (old?.buyerBundle.presentedBy !== buyer || durable.pendingSignatureCommitment(buyer) !== holder) return;
        await restore(old);
        try {
          await commit({ jobId: holder }, { readbackOnly: true, adopt: true, pending: true, checkReport: false });
        } catch (error) {
          if (error.code !== 'agreement_not_anchored' || !old.signatureCommitmentAttempt || old.commitment) throw error;
          const proof = await nativeArtifactAnchor?.agreementExclusion?.(structuredClone(old.agreementSignedProjection));
          const signed = old.agreementSignedProjection;
          const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
          if (!Number.isSafeInteger(proof?.blockNumber) || proof.blockNumber < 0 || !hash(proof.hash)) return;
          if (!hash(signed?.hash)) return;
          if (proof.kind !== 'room-10' || proof.hash !== signed.hash || !hash(proof.blockHash)
            || !Number.isSafeInteger(signed.content?.reference_block) || signed.content.reference_block < 0
            || !Number.isSafeInteger(signed.content.reference_block + 16)
            || proof.blockNumber < signed.content.reference_block + 16
            || !Number.isSafeInteger(proof.checkedThroughBlock) || proof.checkedThroughBlock < proof.blockNumber) return;
          const closed = { ...old, signatureCommitmentClosed: proof };
          persist(closed);
          sessions.set(holder, closed);
        }
      }));
    } catch { /* A busy job or incomplete proof leaves the place with its holder. */ }
    if (durable.pendingSignatureCommitment(buyer)) throw unresolvedBuyer();
  }

  const unresolvedBuyer = () => new SellerAgentError('seller_signature_buyer_unresolved', 'this buyer already has an unresolved early commitment', 409);

  // `readbackOnly` is internal (never an HTTP body field): a retained
  // commitment is authenticated again, but an absent one is never published.
  // `adopt` is internal to transport reconciliation: a publisher readback may
  // adopt a commitment that was anchored before its session save, still with
  // no signing or submission. `noLocalWrites` is the read-only replay of an
  // expired delegation: it signs nothing and saves nothing (no session save, no
  // anchor row update, no slot release), so it answers only for a commitment
  // that is already retained and holds (readback required) before adopting one.
  // It implies `readbackOnly`. `checkReport: false` is a payment's own readback: its delivery checks the report itself and tells the buyer and the operator why.
  async function commit({ jobId, signedProjection }, { readbackOnly = false, signatureAgreement, adopt = false, noLocalWrites = false, checkReport = true, pending = false, saveCommit = persist } = {}) {
    if (readbackOnly && !checkReport && isRangeOrder(sessionFor(jobId))) return readbackRange(sessionFor(jobId));
    const session = sessionFor(jobId);
    assertNotRange(session);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    assertRailPin(session.railPin, 'in-flight');
    if(nativeProfile)settlementOperations.commit();
    if (session.signatureCommitmentClosed) throw new SellerAgentError('signature_commitment_closed', 'the signed Agreement cannot be included', 409);
    const early = signatureAgreement !== undefined;
    if (early && !commitOnSignature) throw new SellerAgentError('signature_commitment_disabled', 'commitment on signature is disabled');
    if (early && signatureBuyer !== null && session.buyerBundle.presentedBy !== signatureBuyer) throw new SellerAgentError('signature_buyer_not_admitted', 'buyer is not admitted to early commitment');
    // An early request for an already committed job only reads back.
    const attempt = early && !session.commitment;
    // Repeated early requests stay readback-only once an early commitment is
    // held, and the ordinary path keeps main's fence, the publisher's durable
    // intent before any send, until the early commitment has been seen present;
    // after that it only reads back. A persisted early attempt is not a held
    // commitment: when nothing was signed the retry signs its one record, and
    // the publisher's own proof gate refuses a second CREATE otherwise.
    readbackOnly ||= noLocalWrites;
    readbackOnly ||= early ? !attempt || Boolean(session.signatureCommitmentHeld) : Boolean(session.signatureCommitmentHeld);
    const readbackRequired = () => { throw new SellerAgentError('commitment_readback_required', 'only the retained commitment may be read back here', 503); };
    if(readbackOnly&&!session.commitment&&!session.signatureCommitmentAttempt&&!adopt)readbackRequired();
    // Once a native commitment has been finalized, every later entry through
    // the public commit path is reconciliation. An absent fresh observation is
    // not authority to publish another CREATE for the same logical address.
    const retainedNativeCommitment = Boolean(nativeArtifactAnchor && session.commitment);
    readbackOnly ||= Boolean(session.commitment);
    if (!session.agreementHash) throw new SellerAgentError('not_agreed', 'no Agreement contribution was made for this job');
    const agreementAddress = fixedPriceAgreementLogicalAddress(jobId);
    const projection = signedProjection ?? session.agreementSignedProjection;
    let candidate;
    if (early) {
      let domain = BARE_HASH_DOMAIN;
      if (readSignatureNetworkInfo !== null) {
        try { domain = signatureDomainLatch.observe(await readSignatureNetworkInfo()); }
        catch (error) { throw new SellerAgentError('substrate_unavailable', 'SR-2 signature domain is unavailable', 503, { cause: error }); }
      }
      try {
        candidate = await verifySignatureAgreement(signatureAgreement, session, contributionVerifier);
        verifyAgreementCreateAuthorization(signedProjection, candidate, agreementAddress, session.buyerBundle.presentedBy, { domain, ordinary: savedAsOrdinary(jobId) });
        if (session.signatureCommitmentAttempt && session.agreementSignedProjection?.hash !== signedProjection.hash) throw new Error('the retained Agreement CREATE differs');
      }
      catch (error) { throw new SellerAgentError('signature_agreement_invalid', String(error.message).slice(0, 240),422,{cause:error}); }
    }
    const { agreement, ref: agreementRef, native } = early
      ? { agreement: candidate, ref: fixtureRef(agreementAddress, session.agreementHash), native: null }
      : await readBuyerAgreement(agreementAddress, session.buyerBundle.presentedBy, session.agreementHash, projection, savedAgreementOf(session), pending);
    const twoSided = twoSidedOrder(jobId);
    const clearUnsignedAttempt = async refusalCode => {
      // Only at the signing margin can proof that this signed CREATE never ran end the attempt.
      const { publicationProof } = await provenUnsignedCommitment(jobId, false);
      const cleared = structuredClone(session);
      if (!clearUnsignedCommitmentMark({
        session: cleared, refusalCode, commitmentProvenUnsigned: refusalCode === 'agreement_deadline_passed'
          ? mayPublishAgain(publicationProof, finalityCommitmentAddress(jobId))
          : isProvenUnsignedAbsence(publicationProof),
        retainsPaymentWork: () => api.retainsPaymentWork(jobId), holdsRecordedPayment: () => api.holdsRecordedPayment(jobId),
        // saveSession checks the proof's address and releases the buyer place in the same transaction.
        persist: value => persist(value, false, publicationProof),
      })) return false;
      sessions.set(jobId, cleared);
      return true;
    };
    if (contentHash(agreement) !== session.agreementHash) {
      const error = new SellerAgentError('agreement_substituted', 'anchored Agreement differs from the one the seller contributed to');
      if (twoSided && !readbackOnly && hasCommitmentWork(session) && unpaid(await readPayment(jobId))) {
        await clearUnsignedAttempt(error.code);
      }
      throw error;
    }
    // A fresh publication needs time for signing and inclusion. The wallet checks retained sends. Passive reads remain available.
    const checkOpening = async facts => {
      enablePurchase(session, facts);
      let refusal;
      try { await checkPair(session, session.demDeliveryContext, commitmentSession(agreement), agreement.terms.deadline, { fresh: true }); }
      catch (error) { refusal = error; }
      const payment = await readPayment(jobId);
      if (!unpaid(payment)) throw heldProfile(jobId);
      if (refusal) throw refusal;
      enablePurchase(session, currentOpening(jobId, { ...facts, payment }));
    };
    let commitmentRefusal = null;
    const openAtDeadline = () => new OpenCommitmentError(commitmentRefusal.code, 'The commitment outcome is unknown. Request authenticated readback for the same job before paying.', commitmentRefusal.status);
    const assertSigningWindow = () => {
      if (agreement.terms.deadline - now() <= COMMITMENT_RECORD_MARGIN_MS) {
        commitmentRefusal = new SellerAgentError('agreement_deadline_passed', 'too little time remains to record the commitment before the Agreement deadline', 409);
        throw commitmentRefusal;
      }
    };
    let resend = false;
    const unmarkedRead = twoSided && adopt && readbackOnly && !hasCommitmentWork(session);
    if (twoSided) {
      const facts = await readFacts(jobId);
      if (facts.saved === undefined || facts.jobSaved === undefined || !facts.payment) throw heldProfile(jobId);
      if (!readbackOnly && unpaid(facts.payment)) {
        try {
          // A retained unsigned attempt can run out of time while Vet is unavailable.
          if (hasCommitmentWork(session)) assertSigningWindow();
          await checkOpening(facts);
        }
        catch (error) {
          const refused = error instanceof SellerAgentError && ((error.status === 409 && purchaseRefusals.includes(error.code))
            || (error.status === 403 && error.code === 'buyer_access_closed'));
          if ((!refused && error !== commitmentRefusal) || !hasCommitmentWork(session)) throw error;
          if (!await clearUnsignedAttempt(error.code)) throw error === commitmentRefusal ? openAtDeadline() : heldProfile(jobId);
          throw error;
        }
      } else {
        if (!api.retainsCommitmentWork(jobId) && !adopt) throw heldProfile(jobId);
        resend = !readbackOnly && session.commitmentPublishAsked === true
          && facts.payment.started?.jobId === jobId && facts.payment.proof === null;
        readbackOnly = true;
        await allowWork(session, resend ? 'send-saved-bytes-again' : 'read-back');
      }
    }
    const assertBeforeDeadline = () => {
      if (!session.commitment && session.commitCreatedAt === undefined && !session.signatureCommitmentAttempt && !session.commitmentPublishAsked) assertSigningWindow();
    };
    if (!unmarkedRead) assertBeforeDeadline();
    const firstCommitmentAttempt = !readbackOnly && !session.commitment && session.commitCreatedAt === undefined
      && !session.signatureCommitmentAttempt && !session.commitmentPublishAsked && !session.signatureCommitmentHeld;
    let checkedCommitAgreementHash = null;
    if (nativeProfile && deliverableProducer && firstCommitmentAttempt) {
      await verifyDeliverableBeforeSigning({ jobId, agreement, checkText: false });
      // The schema verifier may take its whole time limit, so the clock is read again.
      assertBeforeDeadline();
      checkedCommitAgreementHash = session.agreementHash;
    }
    // Retain public proof only after ordinary native authentication, before any
    // commitment effect. Restart can reauthenticate it without buyer authority.
    const mark = !twoSided || (!readbackOnly && !pending);
    if (mark && native && projection !== undefined) session.agreementSignedProjection = structuredClone(projection);
    if (twoSided && attempt && !readbackOnly && !session.signatureCommitmentAttempt) {
      await checkSignaturePlace(session.buyerBundle.presentedBy, jobId);
      assertBeforeDeadline();
    }
    if (early && mark && !session.signatureCommitmentAttempt && signatureCommitmentReady) {
      try { await signatureCommitmentReady(); }
      catch(cause) { throw new SellerAgentError('signature_connection_unavailable', 'early commitment connection reservation is unavailable', 503,{cause}); }
    }
    if (!nativeArtifactAnchor && durable?.hasAnchor(finalityCommitmentAddress(jobId))) await durable.reconcileAnchor(`anchor:${finalityCommitmentAddress(jobId)}`, anchors, { record: !noLocalWrites });
    if (twoSided && hostChecks && firstCommitmentAttempt) session.proofStart = hostChecks().commitmentStart(jobId, session.buyerBundleHash);
    // Older retained attempts have no publication marker. Their CREATE may
    // already have been asked for, so require the same proof as a new send.
    if (mark && nativeArtifactAnchor) session.commitmentPublishAsked ??= session.commitCreatedAt !== undefined;
    // The durable signature key covers this time. Keep it across attempts, including a replacement CREATE.
    const attemptedAt = session.commitment ? session.commitCreatedAt : now();
    if (!session.commitment && !readbackOnly && Number.isSafeInteger(session.commitCreatedAt) &&
        (session.commitCreatedAt < agreement.generatedAt || session.commitCreatedAt < listing.validity.notBefore)) {
      // commitFixedPriceAgreement calls validateProvisionalTime before signComponentArtifact.
      // Such a draft cannot have reached the key. Even with a marker, the journal must prove no CREATE was signed.
      const address = finalityCommitmentAddress(jobId);
      if (nativeArtifactAnchor
        ? !await unsignedCreate(address, 'FinalityCommitmentRecord')
        : durable?.hasAnchor(address)) readbackRequired();
      if (attemptedAt >= agreement.generatedAt && attemptedAt >= listing.validity.notBefore) session.commitCreatedAt = attemptedAt;
    }
    if (mark && !session.commitment) session.commitCreatedAt ??= attemptedAt;
    if (attempt && !readbackOnly) {
      // saveSession reserves only for the counterparty mode. Every other order reserves its place explicitly.
      if ((!twoSided || isOrchestratorVetMode(session.demDeliveryContext?.vetMode)) && !session.signatureCommitmentAttempt) {
        try { durable.reserveSignatureCommitment(session.buyerBundle.presentedBy, jobId); }
        catch (error) {
          if (error?.code === 'seller_signature_buyer_unresolved') throw unresolvedBuyer();
          throw error;
        }
      }
      session.agreementSignedProjection = structuredClone(signedProjection);
      session.signatureCommitmentAttempt = true;
    }
    // For a two-sided order saveSession reserves the buyer in the same transaction as the first attempt.
    if (mark && !noLocalWrites && !pending) {
      try { saveCommit(session); }
      catch (error) {
        if (error?.code === 'seller_signature_buyer_unresolved') throw unresolvedBuyer();
        throw error;
      }
    }
    // An explicit resume this execution holds sends a withheld commitment CREATE, which the readback below reads; a refusal leaves here.
    if (!noLocalWrites && nativeArtifactAnchor && session.commitmentPublishAsked && !session.commitment && !session.signatureCommitmentHeld
      && (!twoSided || !readbackOnly || resend || isOrchestratorVetMode(session.demDeliveryContext?.vetMode))) {
      await checkDeliverableBeforeResume(jobId, agreement);
      try {
        await resumeWithheldCreate({ paths: COMMITMENT_PATHS, logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord',
          currentAuthorization: commitmentCreatePass(jobId, session).currentAuthorization });
      } catch (error) {
        scheduleCommittedDeliverableDiagnostic(jobId, agreement);
        throw error;
      }
    }
    let finalized;
    let nativeCommitmentProjection;
    let readFailure;
    let commitmentMayPublishAgain = false;
    try {
      finalized = await commitFixedPriceAgreement(
        {
          agreement,
          verifiedListing: { disposition: 'verified', listing, pin },
          session: commitmentSession(agreement),
          createdAt: unmarkedRead ? attemptedAt : session.commitCreatedAt,
          commitmentSigner: {
            algorithm: 'ed25519',
            signer: claim,
            sign: (bytes) => sign(bytes, {
              jobId,
              recheck: () => {
                if (readbackOnly) readbackRequired();
                // The SDK validates the saved draft time. A new publication must also fit the current Listing window.
                const { notBefore, notAfter } = listing.validity;
                const limit = attemptedAt + listing.terms.deadlineSecAfterCommit * 1000;
                if (!Number.isSafeInteger(attemptedAt) || attemptedAt < agreement.generatedAt || attemptedAt < notBefore ||
                    attemptedAt > notAfter || !Number.isSafeInteger(limit) || agreement.terms.deadline > limit) {
                  commitmentRefusal = new SellerAgentError('commitment_failed', 'commitment_failed', 503,
                    { cause: new Error('agreement commitment fails its provisional time checks') });
                  throw commitmentRefusal;
                }
                assertSigningWindow();
                if (nativeProfile && deliverableProducer) {
                  try { assertDeliverableChecked(checkedCommitAgreementHash, session.agreementHash); }
                  catch (error) { commitmentRefusal = error; throw error; }
                }
              },
            }),
          },
        },
        nativeArtifactAnchor ? {
          resolve: async (logicalAddress) => {
            let read=await readRetainedBounded(nativeArtifactAnchor,{logicalAddress,artifactKind:'FinalityCommitmentRecord',proofOfNoIntent:true,fresh:true},{resend:!readbackOnly || resend,authorizeResend:heldFor(jobId)}).catch((cause)=>{readFailure=cause;if(!firstCommitmentAttempt)scheduleCommittedDeliverableDiagnostic(jobId,agreement);throw cause;});
            // A consumed nonce is no authority to sign again. Re-run every new-purchase check first.
            if (resend && isDeadRefusedCreate(read)) {
              await checkOpening(await readFacts(jobId));
              readbackOnly = false;
            }
            if(!readbackOnly&&canContinueCreate(read)){
              if(nativeProfile&&deliverableProducer)await verifyDeliverableBeforeSigning({jobId,agreement});
              read=await continueJobCreate(read,commitmentCreatePass(jobId,session).currentAuthorization,{expectedAgreementHash:session.agreementHash});
            }
            if(read.status==='absent'||isDeadRefusedCreate(read)) {
              commitmentMayPublishAgain = mayPublishAgain(read);
              if (session.commitmentPublishAsked && !commitmentMayPublishAgain) {
                scheduleCommittedDeliverableDiagnostic(jobId, agreement);
                return { disposition: 'indeterminate', reason: 'a requested commitment CREATE has no authenticated readback or proof that nothing was signed' };
              }
              if (!readbackOnly && nativeProfile && deliverableProducer && checkedCommitAgreementHash !== session.agreementHash) {
                try {
                  await verifyDeliverableBeforeSigning({ jobId, agreement, checkText: false });
                  checkedCommitAgreementHash = session.agreementHash;
                } catch (error) {
                  commitmentRefusal = error;
                  throw error;
                }
              }
              return {disposition:'absent'};
            }
            if(read.status!=='present') {
              if (!firstCommitmentAttempt) scheduleCommittedDeliverableDiagnostic(jobId, agreement);
              return {disposition:read.status==='rejected'?'rejected':'indeterminate',reason:read.reason};
            }
            if (checkReport) scheduleCommittedDeliverableDiagnostic(jobId, agreement);
            nativeCommitmentProjection=read.signedProjection;
            return {disposition:'present',anchored:{record:read.artifact,nativeAddress:read.receipt.nativeAddress,anchorTxRef:read.txRef,anchorReceipt:read.receipt}};
          },
          verifyAnchorReceipt: async (anchored) => readAdmissionCapability(nativeArtifactAnchor,'verifyReceipt',{logicalAddress:anchored.anchorReceipt.logicalAddress,artifact:anchored.record,artifactKind:'FinalityCommitmentRecord',receipt:anchored.anchorReceipt,signedProjection:nativeCommitmentProjection,fresh:true}),
          submit: async (logicalAddress, commitmentRecord) => {
            if(readbackOnly || retainedNativeCommitment) readbackRequired();
            if (session.commitmentPublishAsked && !commitmentMayPublishAgain) readbackRequired();
            if (nativeProfile && deliverableProducer) {
              try { assertDeliverableChecked(checkedCommitAgreementHash, session.agreementHash); }
              catch (error) { commitmentRefusal = error; throw error; }
            }
            const authorizeSigning = () => {
              const held = heldFor(jobId)();
              assertSigningWindow();
              return held;
            };
            authorizeSigning();
            session.commitmentPublishAsked = true;
            persist(session);
            const out=await nativeArtifactAnchor.publish({logicalAddress,artifact:commitmentRecord,artifactKind:'FinalityCommitmentRecord',authorize:heldFor(jobId),authorizeSigning,
              ...commitmentCreatePass(jobId,session)});
            if(out.status!=='present') throw new Error(out.reason ?? 'native commitment publication is indeterminate');
            nativeCommitmentProjection=out.signedProjection;
            return {record:commitmentRecord,nativeAddress:out.receipt.nativeAddress,anchorTxRef:out.txRef,anchorReceipt:out.receipt};
          },
        } : {
          ...commitmentReader(anchors, claim, (cause) => { readFailure = cause; }),
          submit: async (logicalAddress, commitmentRecord) => {
            if (readbackOnly) readbackRequired();
            assertSigningWindow();
            const receipt = (await anchorOnce(logicalAddress, commitmentRecord)).receipt;
            return { record: commitmentRecord, nativeAddress: receipt.nativeAddress, anchorTxRef: fixtureTxRef(receipt), anchorReceipt: receipt };
          },
        },
        commitmentVerifier,
      );
    } catch (error) {
      if (nativeArtifactAnchor && commitmentRefusal?.code === 'agreement_deadline_passed' && !readbackOnly && !session.commitment && !session.signatureCommitmentHeld) {
        if (twoSided && unpaid(await readPayment(jobId)) && await clearUnsignedAttempt(commitmentRefusal.code)) throw commitmentRefusal;
        // The two-sided path already checked its publication proof and payment above.
        const logicalAddress = finalityCommitmentAddress(jobId);
        const publicationProof = twoSided ? null : await readRetainedBounded(nativeArtifactAnchor, { logicalAddress,
          artifactKind: 'FinalityCommitmentRecord', proofOfNoIntent: true, fresh: true }, PASSIVE_RETAINED_READ).catch(() => null);
        if (mayPublishAgain(publicationProof, logicalAddress)) {
          const cleared = structuredClone(session);
          delete cleared.commitCreatedAt;
          delete cleared.signatureCommitmentAttempt;
          delete cleared.commitmentPublishAsked;
          persist(cleared, false, publicationProof);
          sessions.set(jobId, cleared);
        } else {
          throw openAtDeadline();
        }
      }
      if (commitmentRefusal) throw commitmentRefusal;
      throw new SellerAgentError('commitment_failed', 'commitment_failed',503,{cause:readFailure ?? error});
    }
    if (early) {
      if (attempt && !session.signatureCommitmentHeld && !noLocalWrites) { session.signatureCommitmentHeld = true; persist(session); }
      return { status: 'commitment-held', address: finalized.logicalAddress, resumed: finalized.resumed };
    }
    // A fresh read creates a new observation timestamp, not a new commitment
    // or phase result. Authenticate it above, then retain the exact original
    // SDK commitment/phase bytes when the immutable record, tx and receipt
    // binding are unchanged. This holds for the native readback and for the
    // fixture substrate, whose receipt also carries a read observation time.
    if (session.commitment) {
      const retained=session.commitment;
      if(contentHash(retained.record)!==contentHash(finalized.record) || retained.logicalAddress!==finalized.logicalAddress || retained.committedAt!==finalized.committedAt ||
          canonicalize(retained.anchorTxRef)!==canonicalize(finalized.anchorTxRef) || !sameNativeCommitmentReceipt(retained.anchorReceipt,finalized.anchorReceipt)) {
        throw new SellerAgentError('commitment_changed','fresh commitment readback differs from the retained finalized commitment',503);
      }
      const verdict=nativeArtifactAnchor
        ? await readAdmissionCapability(nativeArtifactAnchor,'verifyReceipt',{logicalAddress:retained.logicalAddress,artifact:retained.record,artifactKind:'FinalityCommitmentRecord',receipt:retained.anchorReceipt,signedProjection:nativeCommitmentProjection,fresh:true})
        : commitmentReader(anchors, claim).verifyAnchorReceipt({record:retained.record,anchorReceipt:retained.anchorReceipt});
      if(verdict!=='valid')throw new SellerAgentError('commitment_changed','retained commitment proof no longer authenticates',503);
      const adopted=structuredClone(session);
      adopted.agreement=agreement;adopted.agreementRef=agreementRef;
      if(native)adopted.agreementAnchor=nativeAgreementView(native);
      if(adopted.stage==='proposed')adopted.stage='committed';
      retainCommitmentPhase(adopted,retained,false);
      if (!noLocalWrites) {
        if (saveCommit === persist) {
          releaseFinalizedSignatureCommitment(adopted, jobId);
          persist(adopted);
        } else saveCommit(adopted, true);
      }
      Object.assign(session,adopted);
      return {status:'committed',address:retained.logicalAddress,resumed:true,...(native?{agreementAnchor:nativeAgreementView(native)}:{}),...committedReceipt(agreement)};
    }
    // Adopting an anchored commitment is a save, which a read-only replay never makes.
    if (noLocalWrites) readbackRequired();
    // A conflicting or out-of-order phase must not change the live session:
    // validate and keep the complete adoption on a copy, then save it once.
    const adopted = structuredClone(session);
    adopted.agreement = agreement;
    adopted.agreementRef = agreementRef;
    if (native) adopted.agreementAnchor = nativeAgreementView(native);
    adopted.commitment = structuredClone(finalized);
    if (unmarkedRead) {
      adopted.commitCreatedAt = finalized.record.createdAt;
      savedScopes.set(adopted, savedScopes.get(session));
    }
    if(adopted.stage==='proposed')adopted.stage='committed';
    // The native receipt is the authoritative commitment time. Local wall
    // time may be later within the same millisecond/second and cannot replace
    // that finalized fact in the SDK SessionRecord.
    retainCommitmentPhase(adopted, finalized, false);
    releaseFinalizedSignatureCommitment(adopted, jobId);
    persist(adopted);
    Object.assign(session, adopted);
    return { status: 'committed', address: finalized.logicalAddress, resumed: finalized.resumed, ...(native ? { agreementAnchor: nativeAgreementView(native) } : {}), ...committedReceipt(agreement) };
  }

  // ---- DACS-4: payment claim -> SDK intake -> payment evidence ----
  // The native rail is the job's own pinned signed definition (RAV-R5), never
  // the current configuration; the fixture profile uses its simulated rail.
  // The write authorization is signed in its own pass before the synchronous anchor transaction, whose closure
  // rechecks the settlement credit and returns those retained bytes.
  async function anchorOnce(logicalAddress, artifact) {
    const creditHeld = () => { if(artifact.jobId)assertSettlementCredit(artifact.jobId); };
    const writeSignature = await sign(Buffer.from(anchorWriteMessage(logicalAddress, contentHash(artifact)), 'utf8'), { jobId: artifact.jobId, recheck: creditHeld });
    const authorize = () => { creditHeld(); return signAnchorWrite(() => writeSignature, logicalAddress, contentHash(artifact)); };
    const receipt = durable ? await durable.anchor({ jobId: artifact.jobId, logicalAddress, artifact, anchors, authorize }) : await writeFixtureAnchor(anchors, { logicalAddress, artifact, writer: claim, writerSignature: authorize() });
    return { ref: fixtureRef(logicalAddress, contentHash(artifact)), receipt };
  }

  // The payment's own readback of a talked price's commitment.
  async function readbackRange(session) {
    assertBuyer(session.buyerBundle.presentedBy, session.jobId);
    assertRailPin(session.railPin, 'in-flight');
    await rangeCheck.verified(session);
  }
  const signEvidence = async (jobId, unsigned) => {
    // Asked before the pass and again directly before the signer.
    const asked = { jobId, resumesAfterStop: true, ...(isRangeOrder(sessions.get(jobId)) ? { recheck: () => rangeCheck.current(sessions.get(jobId)) } : {}) };
    if (!twoSidedOrder(jobId)) return signComponentArtifact(unsigned, ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: claim, sign: bytes => sign(bytes, asked) });
    const signature = { algorithm: 'ed25519', signer: claim, value: PLACEHOLDER_SIGNATURE_VALUE };
    const input = signingBytesFor(unsigned, 'SettlementEvidence', draft => isSettlementEvidence({ ...draft, signature }));
    if (!input.ok) throw new SellerAgentError('evidence_invalid', `the settlement evidence cannot be signed (${input.error.code})`, 500);
    const value = Buffer.from(await sign(input.value.bytes, asked)).toString('base64url');
    return { ...input.value.record, signature: { ...signature, value } };
  };

  function sameNativeDeliveryReceipt(left, right) {
    if (!left || !right) return false;
    const stable = ['receiptVersion','substrate','finalityProfile','logicalAddress','nativeAddress','contentHash','writer','nonce','state','observationDisposition'];
    return stable.every((key)=>canonicalize(left[key]??null)===canonicalize(right[key]??null)) &&
      canonicalize(left.transactionRef)===canonicalize(right.transactionRef) && canonicalize(left.blockRef)===canonicalize(right.blockRef);
  }

  // Commitment replay requires the exact authenticated block identity and
  // timestamp. Keep the original receipt after the fresh comparison succeeds.
  function sameNativeCommitmentReceipt(left, right) {
    if (!left || !right || !Number.isSafeInteger(left.blockRef?.timestamp) || !Number.isSafeInteger(right.blockRef?.timestamp)) return false;
    const stable = ['receiptVersion','substrate','finalityProfile','logicalAddress','nativeAddress','contentHash','writer','nonce','state','observationDisposition'];
    return stable.every((key)=>canonicalize(left[key]??null)===canonicalize(right[key]??null)) &&
      canonicalize(left.transactionRef)===canonicalize(right.transactionRef) &&
      canonicalize(left.blockRef)===canonicalize(right.blockRef);
  }

  const pinnedRail = (jobId) => {
    const railPin = sessions.get(jobId)?.railPin;
    const verdict = rail.evaluate(railPin, 'in-flight');
    if (verdict.decision !== 'pass') return { disposition: verdict.decision === 'fail' ? 'rejected' : 'indeterminate', reason: `pinned rail ${verdict.decision} (${verdict.reason})` };
    return { disposition: 'verified', rail: intakeRailDefinition(railPin), railRegistryVersion: railPin.railRegistryVersion };
  };
  const intakeDepsFor = (paymentJobId) => ({
    resolveCommittedAgreement: async (jobId) => {
      const session = sessions.get(jobId);
      if (jobId !== paymentJobId || !session?.commitment) return { disposition: 'rejected', reason: 'no finalized commitment for this job' };
      const railed = pinnedRail(jobId);
      if (railed.disposition !== 'verified') return { disposition: railed.disposition, reason: railed.reason };
      // Each proof of a talked price, the last one before the send included, reads the Agreement both signed.
      if (isRangeOrder(session)) {
        try { await rangeCheck.verified(session); } catch { return { disposition: 'indeterminate', reason: 'talk-readback-required' }; }
        if (deliveryContext && !await keepRangeContext(session)) return { disposition: 'indeterminate', reason: 'talk-context-required' };
      }
      const c = session.commitment;
      return {
        disposition: 'verified',
        agreement: structuredClone(session.agreement),
        agreementHash: c.agreementHash,
        commitment: { finality: 'finalized', ref: c.logicalAddress, contentHash: contentHash(c.record), jobId, agreementHash: c.agreementHash, listingRef: { ...session.agreement.listingRef }, committedAt: c.committedAt, signer: c.record.signature.signer },
        railRegistryVersion: railed.railRegistryVersion,
      };
    },
    resolveListingAtCommit: async (listingRef) => (canonicalize(listingRef) === canonicalize(pin) ? { rawListing: structuredClone(listing), validation: structuredClone(validation) } : { rawListing: {}, validation: { disposition: 'rejected', reason: 'unknown-listing' } }),
    resolveRail: async ({ ref, railRegistryVersion }) => {
      const railed = pinnedRail(paymentJobId);
      if (railed.disposition !== 'verified') return railed;
      return ref?.railId === railed.rail.railId && railRegistryVersion === railed.railRegistryVersion ? railed : { disposition: 'rejected', reason: 'unknown rail' };
    },
    resolveIdentityBundle:async hash=>{
      const current=sessions.get(paymentJobId);
      for(const bundle of [sellerBundle,current?.demDeliveryContext?.input?.seller?.identityBundle,current?.buyerBundle].filter(Boolean))if(identityBundleHash(bundle)===hash)return {disposition:'verified',bundle:structuredClone(bundle)};
      return {disposition:'rejected',reason:'unknown identity bundle'};
    },
    resolvePayerAddress: async () => ({ disposition: 'rejected', reason: 'x402 is not supported by this agent' }),
    resolvePayeeDestination: async () => ({ disposition: 'error', reason: 'x402 is not supported by this agent', tier: 2 }),
    observeDemosTransfer: nativeEvidence?.observeDemosTransfer,
    observeX402Transfer: async () => ({ status: 'unavailable', reason: 'x402 is not supported by this agent' }),
    verifyX402ReceiptExtensions: () => ({ disposition: 'fail', reason: 'x402 is not supported by this agent' }),
    classifyX402SettlementChain: () => ({ disposition: 'unsupported', reason: 'x402 is not supported by this agent' }),
    receiptStore,
  });
  // ---- DACS-3: authenticated commitment transport reconciliation ----
  // Reduces an already reserved, authenticated /commitments[/signature]
  // command from this seller's retained state plus a fresh native readback. It
  // never signs or publishes to complete an uncertain effect: a finalized (or
  // early held) commitment answers what the same request would answer now.
  // Only a read that proves nothing was ever signed (a native proof of no intent
  // in both signed journals, or for an early commitment on a fixture anchor, no
  // anchor row), or that a refused CREATE can no longer be included, may hand
  // the request back to its original start once, under the same job lock.
  const COMMITMENT_PATHS = new Set(['/dacs/v1/commitments', '/dacs/v1/commitments/signature']);
  const PAYMENT_PATHS = new Set(['/dacs/v1/payments']);
  // The commitment CREATE as its source holds it now, read in passive mode: `{ anchored, projection }`. Throws SellerTransportError
  // `seller_source_unavailable` unless the source answers with the one present commitment.
  async function readCommitmentSource(logicalAddress) {
    let readFailure, resolved;
    try {
      if (nativeArtifactAnchor) {
        const read = await readRetainedBounded(nativeArtifactAnchor, { logicalAddress, artifactKind: 'FinalityCommitmentRecord', fresh: true }, PASSIVE_RETAINED_READ);
        resolved = read.status === 'present'
          ? { disposition: 'present', projection: read.signedProjection, anchored: { record: read.artifact, anchorTxRef: read.txRef, anchorReceipt: read.receipt } }
          : { disposition: read.status };
      } else resolved = await commitmentReader(anchors, claim, (cause) => { readFailure = cause; }).resolve(logicalAddress);
    } catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
    if (resolved.disposition === 'present') return resolved;
    throw sourceUnavailable(readFailure ? sourceCauseOf(readFailure) : { absent: 'absent', rejected: 'changed' }[resolved.disposition] ?? 'unavailable');
  }
  // Reads a completed commitment answer's sources again, read only: no `commit`, durable anchor read, phase change or slot release.
  async function revalidateCommitmentAnswer({ path, jobId, outcome }) {
    let session;
    try { session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId)); }
    catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
    const retained = session?.commitment, logicalAddress = finalityCommitmentAddress(jobId);
    // An early commitment holds no ordinary commitment yet: its retained evidence is the CREATE at its address and the Agreement hash.
    if (session?.signatureCommitmentClosed || !session?.agreementHash || !(retained || (path === '/dacs/v1/commitments/signature' && session.signatureCommitmentHeld))) throw sourceUnavailable('absent');
    try { assertBuyer(session.buyerBundle.presentedBy, jobId); }
    catch (error) { throw error?.code === 'buyer_access_closed' ? new SellerTransportError(error.code, error.status) : error; }
    let stored; try { stored = JSON.parse(outcome.text); } catch { /* not the retained answer */ }
    // An ordinary answer is replayed only with the receipt this seller declares for the retained Agreement now; an early one has none.
    const receipt = COMMITMENT_ANSWER_STATUS[path] === 'committed' ? committedReceipt(session.agreement) : {};
    if (session.rangeDeal) {
      // The answer of a talk names no status or address: it is the commitment, that commitment's receipt and the seller's receipt.
      const { commitment, receipt: anchored, sellerReceipt } = stored ?? {};
      if (canonicalize({ commitment, receipt: anchored, agreementHash: sellerReceipt?.agreementHash }) !==
          canonicalize({ commitment: retained, receipt: retained?.anchorReceipt, agreementHash: session.agreementHash })) throw sourceUnavailable('changed');
    } else if (stored?.status !== COMMITMENT_ANSWER_STATUS[path] || stored.address !== logicalAddress ||
        (retained && (retained.logicalAddress !== logicalAddress || retained.agreementHash !== session.agreementHash)) ||
        canonicalize(Object.hasOwn(stored, 'sellerReceipt') ? { sellerReceipt: stored.sellerReceipt } : {}) !== canonicalize(receipt)) throw sourceUnavailable('changed');
    await authenticateCommitmentSource(session, retained);
    if (nativeProfile && deliverableProducer && session.agreement) scheduleCommittedDeliverableDiagnostic(jobId, session.agreement);
  }
  // Reads the job's commitment from its source and checks it against the retained one (`retained`, when the job has an ordinary commitment) and
  // the Agreement hash, then verifies its receipt. Throws SellerTransportError seller_source_unavailable.
  async function authenticateCommitmentSource(session, retained) {
    const logicalAddress = finalityCommitmentAddress(session.jobId);
    const { anchored, projection } = await readCommitmentSource(logicalAddress);
    if (anchored.record?.agreementHash !== session.agreementHash || anchored.anchorReceipt?.logicalAddress !== logicalAddress ||
        (retained && (contentHash(retained.record) !== contentHash(anchored.record) || canonicalize(retained.anchorTxRef) !== canonicalize(anchored.anchorTxRef) ||
          !sameNativeCommitmentReceipt(retained.anchorReceipt, anchored.anchorReceipt)))) throw sourceUnavailable('changed');
    let verdict;
    try {
      verdict = nativeArtifactAnchor
        ? await readAdmissionCapability(nativeArtifactAnchor, 'verifyReceipt', { logicalAddress, artifact: anchored.record, artifactKind: 'FinalityCommitmentRecord', receipt: anchored.anchorReceipt, signedProjection: projection, fresh: true })
        : commitmentReader(anchors, claim).verifyAnchorReceipt(anchored);
    } catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
    if (verdict !== 'valid') throw sourceUnavailable(verdict === 'invalid' ? 'changed' : 'unavailable');
  }
  // Reads a completed payment answer's sources again, read only: the retained commitment, buyer access, then the profile's transfer, permit,
  // evidence and delivery. It never runs the payment, intake, a claim, a release, a signature or a save.
  async function revalidatePaymentAnswer({ jobId, outcome }) {
    let session;
    try { session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId)); }
    catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
    if (!session?.commitment || !(session.payment || session.nativeEvidenceWork)) throw sourceUnavailable('absent');
    try { assertBuyer(session.buyerBundle.presentedBy, jobId); }
    catch (error) { throw error?.code === 'buyer_access_closed' ? new SellerTransportError(error.code, error.status) : error; }
    let stored; try { stored = JSON.parse(outcome.text); } catch { throw sourceUnavailable('changed'); }
    await authenticateCommitmentSource(session, session.commitment);
    if (!nativeProfile) return fixtureSettlement.verifyRetainedPayment(session, stored);
    const work = session.nativeEvidenceWork, { intake } = work;
    if (work.deliveryFirst && twoSidedOrder(session.jobId) && !hasEveryPaymentRecord(session, deliveryEvidenceEnabled)) throw sourceUnavailable('absent');
    if (!work.nativeReceipt || stored?.status !== 'payment-evidenced' || stored.settlementId !== intake.settlementId || stored.evidenceAddress !== work.address || stored.evidenceHash !== intake.evidenceHash ||
        !['delivery-ready', 'delivered'].includes(stored.delivery?.status) || !session.deliveryReady || !nativeDelivery) throw sourceUnavailable(nativeDelivery ? 'changed' : 'unavailable');
    let problem;
    try {
      const read = await readNativeEvidenceWork(session, work, { jobId, txHash: work.txHash, payerPayingKey: work.payerPayingKey });
      // A completed answer rests on a permit this seller held, so a missing row is a changed source here. The stored outcome stays.
      if (read.disposition !== 'present') throw sourceUnavailable(read.reason === PERMIT_UNREAD ? 'changed' : { absent: 'absent', rejected: 'changed' }[read.disposition] ?? 'unavailable');
      const checked = await checkPersistedNativeDelivery(session, work, PASSIVE_RETAINED_READ);
      problem = checked.problem ?? (stored.delivery.status === 'delivered' && drivesDeliveryEvidence(session)
        ? await nativeDeliveryEvidenceProblem(session, checked.report) : null);
    } catch (error) { throw error instanceof SellerTransportError ? error : sourceUnavailable(sourceCauseOf(error)); }
    if (problem) throw sourceUnavailable('changed');
  }
  // Reads the retained delivery evidence of a native job from its source and checks it and its receipts; null when they authenticate, else the reason.
  async function nativeDeliveryEvidenceProblem(session, report) {
    const { jobId } = session, ready = session.deliveryReady, address = deliveryEvidenceAddress(jobId), evidence = ready.evidence, retained = session.deliveryEvidenceWork?.receipt;
    if (!retained || !isNativeDeliveryEvidence(evidence, claim, address) || contentHash(evidence) !== ready.evidenceHash || session.deliveryEvidenceWork.address !== address
        || evidence.deliverableContentHash !== sha256Hex(canonicalize(report))) return 'retained delivery evidence differs from the verified Deliverable';
    const check = await verifySettlementEvidence(evidence, { orchestrator: claim, agreement: { amount: agreementTerms(session.agreement).price.amount, currency: 'DEM' }, attestationRef: signedFixtureRef(address, ready.evidenceHash), result: { ok: true }, expectedAnchorLocator: deliverableAddress(jobId) }, ed25519Deps);
    if (check.decision !== 'pass') return 'delivery evidence verifier refused the retained evidence';
    const read = await readRetainedBounded(nativeArtifactAnchor, { logicalAddress: address, artifactKind: 'SettlementEvidence', proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
    if (read?.status !== 'present' || canonicalize(read.artifact) !== canonicalize(evidence) || !sameNativeDeliveryReceipt(retained, read.receipt)) return 'delivery evidence readback differs';
    for (const receipt of [read.receipt, retained]) {
      const verdict = await readAdmissionCapability(nativeArtifactAnchor, 'verifyReceipt', { logicalAddress: address, artifact: evidence, artifactKind: 'SettlementEvidence', receipt, signedProjection: read.signedProjection });
      if (verdict !== 'valid') return 'delivery evidence receipt is not valid';
    }
    return null;
  }
  // Answers `{ proven }`; a read that fails is never a proof, and its error is passed out as `failure`. The fixture anchors keep an
  // anchor row before they write, so an early commitment with no row never started its CREATE.
  const provenUnsignedCommitment = async (jobId, early) => {
    if (!nativeArtifactAnchor) return { proven: early && Boolean(durable) && !durable.hasAnchor(finalityCommitmentAddress(jobId)) };
    try {
      const read = await readRetainedBounded(nativeArtifactAnchor, { logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord', proofOfNoIntent: true, fresh: true }, PASSIVE_RETAINED_READ);
      return { proven: mayPublishAgain(read), publicationProof: read };
    } catch (failure) { return { proven: false, failure }; }
  };
  async function reconcileCommitmentTransport({ request, body, readOnly = false } = {}) {
    if (!COMMITMENT_PATHS.has(request?.path)) return undefined;
    const held = (reason, cause) => {
      const out = { disposition: 'indeterminate', reason: String(reason).slice(0, 240) };
      if (cause) { out.causeCode = readFailureCode(cause); Object.defineProperty(out, 'cause', { value: cause }); }
      return out;
    };
    const failed = (error, cause = error) => held(typeof error?.code === 'string' ? error.code : 'seller_commitment_readback_indeterminate', cause);
    const bound = () => {
      try {
        return request.method === 'POST' && isCanonicalJobId(request.jobId) && Boolean(body) && typeof body === 'object' && !Array.isArray(body) &&
          body.jobId === request.jobId && request.seller === claim && typeof request.buyer === 'string' && canonicalize(request.listingPin) === canonicalize(pin);
      } catch { return false; }
    };
    if (!bound()) return held('commitment transport context differs');
    const session = sessions.get(request.jobId);
    if (!session || request.buyer !== session.buyerBundle.presentedBy || request.agreementHash !== session.agreementHash) return held('no retained session for this authenticated commitment request');
    const early = request.path === '/dacs/v1/commitments/signature';
    if (early && !commitOnSignature) return held('early commitment is disabled');
    // The signature route's required Agreement is checked before recovery can
    // fall through to the ordinary commitment path: a body without one was
    // never a signature commitment request.
    if (early && (!body.agreement || typeof body.agreement !== 'object' || Array.isArray(body.agreement))) return held('the signature commitment request has no Agreement');
    const input = { jobId: request.jobId, signedProjection: body.signedProjection };
    const options = { readbackOnly: true, adopt: !early, noLocalWrites: readOnly, ...(early ? { signatureAgreement: body.agreement } : {}) };
    let answer;
    try { answer = await commit(input, options); }
    catch (error) {
      if (isResumeAnswer(error)) throw error;
      if (readOnly || session.commitment || session.signatureCommitmentHeld || session.signatureCommitmentClosed) return failed(error);
      // An early attempt marker alone is no proof that its CREATE was sent: the proof of no intent decides.
      const unsigned = await provenUnsignedCommitment(request.jobId, early);
      if (!unsigned.proven) return failed(error, unsigned.failure ?? error);
      try { answer = await commit(input, early ? { signatureAgreement: body.agreement } : {}); }
      catch (retryError) { return failed(retryError); }
    }
    return answer?.status === 'committed' || answer?.status === 'commitment-held' ? { disposition: 'present', value: answer } : held('commitment readback did not establish a retained outcome');
  }

  function signedFixtureRef(logicalAddress, hash) {
    return { ...fixtureRef(logicalAddress, hash), signer: claim };
  }

  function fulfilmentAgreement(session) {
    const party = (role) => session.agreement.parties.find((candidate) => candidate.role === role);
    const buyer = party('buyer'), seller = party('seller');
    return {
      artifactKind: 'payee-bound', ref: fixedPriceAgreementLogicalAddress(session.jobId), contentHash: contentHash(session.agreement), jobId: session.jobId,
      listingPin: structuredClone(pin),
      buyer: { primaryClaim: buyer.primaryClaim, bundleHash: buyer.bundleHash, vetRecordRef: structuredClone(buyer.vetRecordRef) },
      seller: { primaryClaim: seller.primaryClaim, bundleHash: seller.bundleHash, vetRecordRef: structuredClone(seller.vetRecordRef) },
      // The committed Agreement already binds the complete canonical spec, including additive fields named `signature` (not an artifact signature).
      deliverableRef: structuredClone(session.agreement.terms.deliverable),
      commitment: { status: 'finalized', ref: session.commitment.logicalAddress, agreementHash: session.commitment.agreementHash,
        recordContentHash: contentHash(session.commitment.record), finalizedAt: session.commitment.committedAt, signer: claim },
    };
  }

  function fulfilmentListing() {
    return { pin: structuredClone(pin), sellerPrimaryClaim: claim, buyerRequirement: structuredClone(listing.buyerRequirement),
      pipeline: structuredClone(listing.pipeline), deliverable: structuredClone(listing.offering.deliverable) };
  }

  function recordPaymentPhase(session, work, receipt) {
    const { evidenceInput, evidenceHash } = work.intake;
    recordPhase(session, agreementTerms(session.agreement).paymentPhaseIndex, evidenceInput.observedAt, {
      ok: true, txRefs: evidenceInput.paymentTxRefs, contextDelta: {},
      ...(receipt ? { attestationRef: signedFixtureRef(work.address, evidenceHash), anchorReceipt: receipt } : {}),
    }, !work.deliveryFirst);
  }

  function fulfilmentAuditSource(session, paymentRef) {
    const party = (role) => session.agreement.parties.find((candidate) => candidate.role === role);
    const buyer = party('buyer'), seller = party('seller');
    const commitmentRef = { anchor:{kind:'storage-program',locator:session.commitment.logicalAddress}, contentHash:contentHash(session.commitment.record), signer:claim };
    return {
      sourceVersion: '1',
      session: {
        recordVersion: '1', jobId: session.jobId, state: 'settle-pending', listingRef: structuredClone(pin),
        parties: [
          { role: 'buyer', bundleHash: buyer.bundleHash, primaryClaim: buyer.primaryClaim, vetRecordRef: structuredClone(buyer.vetRecordRef) },
          { role: 'seller', bundleHash: seller.bundleHash, primaryClaim: seller.primaryClaim, vetRecordRef: structuredClone(seller.vetRecordRef) },
          { role: 'orchestrator', bundleHash: seller.bundleHash, primaryClaim: seller.primaryClaim },
        ],
        pipeline: structuredClone(listing.pipeline), phaseResults: structuredClone(session.phaseResults),
        startedAt: session.startedAt, lastUpdatedAt: session.lastUpdatedAt,
        recipeRegistryVersion: 1, railRegistryVersion: session.railPin.railRegistryVersion,
      },
      artifacts: {
        agreementCommitment: commitmentRef, vetRecords: [structuredClone(buyer.vetRecordRef), structuredClone(seller.vetRecordRef)],
        vetRequirements: structuredClone(session.demDeliveryContext.vetRequirements), settlementEvidence: [structuredClone(paymentRef)],
      },
      provenanceProfile: 'dacs-sdk-operational-v1',
    };
  }

  // Why one storage CREATE cannot carry this report, or null; checked before the permit is spent.
  function reportProblem(report) {
    const size = Buffer.byteLength(canonicalize(report));
    const expected = listing.offering.deliverable.expectedSizeBytes;
    if (size > MAX_STORAGE_ARTIFACT_BYTES || (expected !== undefined && size !== expected)) {
      return `inline delivery size ${size} differs from supported expectedSizeBytes ${expected ?? 'undeclared'} (maximum ${MAX_STORAGE_ARTIFACT_BYTES})`;
    }
    try { assertStorageJsonDepth(report); } catch { return 'the report nests deeper than one storage CREATE can carry'; }
    return null;
  }

  // After a restart the SDK hands back a consumed permit's retained candidate without preparing again;
  // the producer may no longer answer it, so it must be bound to this job, Agreement and settlement and
  // fit one CREATE. A report prepared in this run or already retained as sent must be exactly those bytes:
  // the producer is never asked again here.
  function candidateMatches(value, session, settlementId, preparedCanonical) {
    const draft = session.nativeEvidenceWork?.reportDraft;
    if (typeof draft === 'string' && canonicalize(value) !== draft) return false;
    if (preparedCanonical !== null) return canonicalize(value) === preparedCanonical;
    if (session.deliverySentReport?.settlementId === settlementId) return canonicalize(value) === session.deliverySentReport.canonical;
    return value?.jobId === session.jobId && value.agreementHash === contentHash(session.agreement) && value.settlementId === settlementId && reportProblem(value) === null;
  }

  // The expiry of the job's current fulfilment lease when it has not ended and is `fence`'s, else null.
  async function fulfilmentFenceUntil(fence, jobId) {
    const loaded = await fulfilmentStore.load(jobId), lease = loaded.status === 'ok' ? loaded.record.lease : null;
    return lease?.owner === fence.owner && lease.generation === fence.generation && lease.expiresAt > now() ? lease.expiresAt : null;
  }
  async function validCurrentFulfilmentFence(fence, jobId) {
    return (await fulfilmentFenceUntil(fence, jobId)) !== null;
  }

  function nativeDeliveryBinding(session, report, fulfilmentId) {
    const terms = agreementTerms(session.agreement);
    return { version:'1',profile:'dacs-native-delivery-publication/v1',jobId:session.jobId,
      phase:'deliver-storage-program',phaseIndex:protocolSupport(listing, negotiationMode).phases.delivery,listing:structuredClone(pin),
      agreementHash:contentHash(session.agreement),fulfilmentId,purchaseAmount:{amount:terms.price.amount,currency:terms.price.currency},
      payloadHash:sha256Hex(canonicalize(report)) };
  }

  // Every binding checks the retained text. On older work without that text the
  // original comparison still holds a delivery whose producer answers differently.
  function deliveryReports(session, work) {
    const tellOperator = (...found) => { if (nativeProfile && deliverableProducer) tellOpenReportProblem(session.jobId, ...found); };
    const asked = (make) => { try { return make(); } catch (cause) { tellOperator(producerProblem(cause)); throw cause; } };
    const currentReport = () => {
      const report = asked(() => deliveryReport(session, work.intake.settlementId));
      try { canonicalize(report); } catch (cause) { tellOperator('report-invalid'); throw cause; }
      return report;
    };
    const deliveryBinding = (fulfilmentId, report) => {
      const binding = nativeDeliveryBinding(session, report, fulfilmentId);
      if (!session.deliverySentReport && deliverableProducer && binding.payloadHash !== sha256Hex(canonicalize(currentReport()))) {
        tellOperator(REPORT_VARIES);
        throw new SellerAgentError('deliverable_producer_invalid', 'the report must agree with its delivery binding', 503);
      }
      return binding;
    };
    return { tellOperator, currentReport, deliveryBinding };
  }




  // A plain absence of a submitted Deliverable may hide a CREATE the wallet
  // signed and kept (a lost answer, a dropped broadcast): only the wallet
  // journal that kept this submission can tell. Its guarded resume never signs:
  // it sends the kept bytes again, unchanged, only while this job's fence and
  // settlement credit still hold (checked by the journal right before the
  // broadcast), and answers `unsigned` only when nothing it signed can still
  // land, so that alone lets a new submission be asked. Returns { status:
  // 'unsigned' }, or { status: 'held', reason } with the journal's cause (a
  // withdrawn authorization included). A fulfilment never submitted is `unsigned`; a
  // journal that is not the one recorded for the order (lost, replaced, none) is not asked.
  async function resumeDeliverableJournal(session, work, fulfilmentId) {
    const own = ownFinish.getStore();
    if (own && !own.prepared && session.deliverySubmitted !== undefined) return { status: 'held', reason: 'the seller\'s own finish sends no kept Deliverable' };
    if (!(session.deliverySubmitted ?? []).includes(fulfilmentId)) return { status: 'unsigned' };
    if (session.deliveryWalletJournal !== deliverableJournal.journalId) {
      return { status: 'held', reason: 'wallet_journal_changed: the wallet journal that kept this Deliverable submission is not the configured one; restore its file to resolve it' };
    }
    const report = deliveryReport(session, work.intake.settlementId);
    let answer;
    try {
      // The admission is the seller's own, of the payment call running now, never taken from the retained input.
      const resumeKept = () => resumeDeliverableCreate({ logicalAddress: deliverableAddress(session.jobId), report, writer: claim, jobId: session.jobId, expectedJournalId: session.deliveryWalletJournal,
        receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: nativeDeliveryBinding(session, report, fulfilmentId), paymentCreateAdmission: readPaymentCreateAdmission()?.mode }, heldFor(session.jobId), deliveryCheck());
      answer = await (own?.prepared ? preparedDelivery.resume(session.jobId, own.prepared, resumeKept) : resumeKept());
    } catch (error) { return { status: 'held', reason: `${error?.code ?? 'wallet_journal_error'}: ${String(error?.message ?? error).slice(0, 180)}` }; }
    // The journal's bounded cause is kept with the held outcome: a refused or
    // timed-out broadcast, or a supersession, is told apart from a lost answer.
    const cause = typeof answer?.reason === 'string' && answer.reason ? `: ${answer.reason.slice(0, 240)}` : '';
    // `pending` after a broadcast was invoked means its answer was lost: the send's outcome is unknown, and only a readback can settle it.
    const sendUnresolved = answer?.status === 'pending';
    if (answer?.status === 'unsigned') {
      // A supersession reason is a fact of the chain read that proved the row
      // cannot land; once the row is superseded every later question about it
      // answers only that nothing is live. Keep the first cause with the
      // submission record, for the one CREATE it names, so the held outcome
      // keeps saying why (it authorizes nothing).
      const retained = session.deliveryJournalUnsigned, reason = typeof answer.reason === 'string' ? answer.reason.slice(0, 240) : undefined;
      if (typeof answer.txHash === 'string' && reason) {
        if (retained?.txHash === answer.txHash && typeof retained.reason === 'string') return { status: 'unsigned', reason: retained.reason };
        session.deliveryJournalUnsigned = { txHash: answer.txHash, reason };
        persist(session);
      }
      return { status: 'unsigned', reason };
    }
    if (['rebroadcast', 'pending', 'applied'].includes(answer?.status)) return { status: 'held', reason: `the kept signed Deliverable CREATE was answered ${answer.status}; its readback is awaited${cause}`,
      ...(sendUnresolved ? { sendUnresolved: true } : {}) };
    return { status: 'held', reason: 'the wallet journal answered no known status for the Deliverable CREATE' };
  }

  // With the journal, the read of a submitted Deliverable that throws the
  // adapter's miss is a plain absence too: it is asked only to send the same bytes.
  const isDeliverableMiss = (error) => deliverableJournal !== null && NATIVE_READ_MISSES.includes(error?.observation);

  // Authenticate an applied Deliverable before recovering the fulfilment binding. The runner may also
  // revisit a proven absence, a proven non-execution or the retained signed CREATE with an unsent
  // history. A read that cannot establish one of these leaves the delivery held.
  // Every reason it holds with is a bounded string: it is saved in the session and answered to the buyer.
  async function recoverNativeDeliveryBinding(session, work) {
    if (!nativeDelivery || session.deliveryReady) return { status: 'not-needed' };
    const result = session.deliveryHold?.result;
    if (result?.decision !== 'indeterminate' || !['delivery-submission-ambiguous', 'delivery-resolution-pending'].includes(result.code) ||
        result.safeToRetryDelivery !== false || result.recovery?.action !== 'reconcile-delivery' ||
        typeof result.fulfilmentId !== 'string' || !result.fulfilmentId) return { status: 'not-needed' };
    const { authorization } = intakeAuthorization(work.intake);
    if (!result.consumedPaymentAuthorization || canonicalize(result.consumedPaymentAuthorization) !== canonicalize(authorization)) {
      return { status: 'held', reason: 'retained SDK delivery recovery authority differs from the native payment intake' };
    }
    const { currentReport, deliveryBinding } = deliveryReports(session, work);
    const report = currentReport(), binding = deliveryBinding(result.fulfilmentId, report);
    if (session.deliveryAdapter && (session.deliveryAdapter.fulfilmentId !== result.fulfilmentId ||
        !session.deliveryAdapter.deliveryBinding ||
        canonicalize(session.deliveryAdapter.deliveryBinding) !== canonicalize(binding))) {
      if (!session.deliverySentReport && deliverableProducer && session.deliveryAdapter.deliveryBinding?.payloadHash !== binding.payloadHash) {
        tellOpenReportProblem(session.jobId, 'report-invalid', Buffer.byteLength(canonicalize(report)));
      }
      return { status: 'held', reason: 'retained native delivery recovery binding differs from the SDK fulfilment intent' };
    }
    // An explicit resume of a withheld Deliverable goes on to the runner, whose submission reconciliation sends it under a fresh fence.
    if (unusedResumeFor(PAYMENT_PATHS) && await withheldKind(session.jobId, 'Deliverable')) return { status: 'resume' };
    let read;
    try {
      read = await readNativeDemDelivery(nativeDelivery, { jobId: session.jobId, logicalAddress: deliverableAddress(session.jobId), report,
        receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: binding }, deliverableResendFor(session.jobId));
    } catch (error) {
      if (!isDeliverableMiss(error)) return { status: 'held', reason: `native delivery reconciliation readback is unavailable: ${cutText(printable(error?.code ?? 'unknown'), 64)}: ${cutText(printable(error?.message ?? error), 180)}` };
      read = { status: 'absent' };
    }
    if (mayPublishAgain(read) || canContinueCreate(read)) return { status: 'askable' };
    if (read?.status === 'absent' && deliverableJournal) {
      const asked = await resumeDeliverableJournal(session, work, result.fulfilmentId);
      return asked.status === 'unsigned' ? { status: 'askable' } : { status: 'held', reason: cutText(asked.reason, MAX_HELD_REASON_LENGTH), ...(asked.sendUnresolved ? { sendUnresolved: true } : {}) };
    }
    if (read?.status !== 'present') return { status: 'held', reason: cutText(read?.reason ?? 'original native Deliverable CREATE is not authenticated on fresh readback', MAX_HELD_REASON_LENGTH) };
    const reconciliationId = read.receipt?.transactionRef?.value;
    if (typeof reconciliationId !== 'string' || !reconciliationId) {
      return { status: 'held', reason: 'a present native Deliverable readback has no authenticated transaction reference' };
    }
    session.deliveryAdapter = { fulfilmentId: result.fulfilmentId, deliveryBinding: binding,
      reconciliationId, substrate: 'source-native-delivery-recovered-readonly' };
    persist(session);
    return { status: 'present' };
  }

  // Reconcile the retained fulfilment under a current lease. The runner reads back possible sends,
  // continues eligible unsent bytes and asks for a new CREATE only on proof of absence or non-execution.
  async function runSdkDeliveryReady(session, work, paymentRead) {
    if (!deliveryContext || !session.demDeliveryContext || !fulfilmentStore) {
      return { status: 'not-ready', reason: 'authenticated DEM delivery context is unavailable' };
    }
    if (twoSidedOrder(session.jobId)) await allowWork(session, 'claim-receipt', work.deliveryFirst && paidReadbacks.has(session) ? work.intake : undefined);
    const { tellOperator, currentReport, deliveryBinding } = deliveryReports(session, work);
    const paymentRef = signedFixtureRef(work.address, work.intake.evidenceHash);
    recordPaymentPhase(session, work, work.deliveryFirst ? null : paymentRead.receipt);
    const agreement = fulfilmentAgreement(session), signedListing = fulfilmentListing();
    const auditSource = work.auditSource ?? fulfilmentAuditSource(session, paymentRef);
    if (work.deliveryFirst && !work.auditSource) {
      // Delivery retries sign the same source even after the payment receipt arrives.
      work.auditSource = structuredClone(auditSource);
      persist(session);
    }
    const request = { agreementRef: agreement.ref, agreementHash: agreement.contentHash, commitmentRef: agreement.commitment.ref,
      deliveryPhaseIndex: protocolSupport(listing, negotiationMode).phases.delivery, paymentPermitId: work.intake.permitId };
    // A continuation holds the same fulfilment revision and the lease as read here. A later heartbeat never extends it.
    const resumeWithheldDeliverable = async (fulfilmentId, fence, read) => {
      if (!read && (!unusedResumeFor(PAYMENT_PATHS) || !(await withheldKind(session.jobId, 'Deliverable')))) return null;
      const until = await fulfilmentFenceUntil(fence, session.jobId), report = currentReport(), binding = deliveryBinding(fulfilmentId, report);
      const pass = jobCreatePass(session.jobId, canonicalize(binding), (current) => current.deliveryAdapter && canonicalize(current.deliveryAdapter.deliveryBinding)).currentAuthorization;
      const confirmationHash = ownFinish.getStore()?.confirmationHash;
      const currentAuthorization = () => { if (!(now() < until)) throw new SellerAgentError('fulfilment_fence_expired', 'the fulfilment lease this resume was admitted under has ended', 503); return pass(); };
      if (confirmationHash) return preparedDelivery.confirm(confirmationHash, read, {
        jobId: session.jobId, logicalAddress: deliverableAddress(session.jobId), report,
        receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: binding,
      }, currentAuthorization);
      if (read) return continueJobCreate(read, currentAuthorization, { expectedAgreementHash: binding.agreementHash });
      try {
        await resumeWithheldCreate({ paths: PAYMENT_PATHS, logicalAddress: deliverableAddress(session.jobId), artifactKind: 'Deliverable', currentAuthorization,
          expectedAgreementHash: binding.agreementHash, expectedDeliveryBinding: binding });
        return null;
      } catch (error) {
        resumeAdmission.getStore().refused = error;
        return { status: 'indeterminate', reason: isResumeAnswer(error) ? 'explicit resume refused' : `explicit resume failed: ${String(error?.code ?? 'unknown').slice(0, 64)}` };
      }
    };
    const verifySellerComponent = ({ signedBytes, signature, expectedSigner }) => {
      const valid = expectedSigner === claim && signature?.signer === claim && verifyComponent({ signedBytes, signature });
      return { disposition: valid ? 'valid' : 'invalid', ...(valid ? {} : { reason: 'signature is not the seller/orchestrator component' }) };
    };
    const readDelivery = async (logicalAddress, fulfilmentId, report) => {
      const result=await readNativeDemDelivery(nativeDelivery,{jobId:session.jobId,logicalAddress,report,receiptContentHash:sha256Hex(canonicalize(report)),deliveryBinding:deliveryBinding(fulfilmentId, report)});
      if(result.status==='present')return{status:'present',artifact:result.artifact,receipt:result.receipt,signedProjection:result.signedProjection,demosEvidence:result.demosEvidence};
      if(result.status==='rejected')throw new SellerAgentError('delivery_readback_invalid',result.reason,503);
      // An absent read is an answer; any other non-present read is an outage whose bounded cause is not proof the Deliverable is gone.
      if(result.status==='absent')return null;
      return {status:'indeterminate',reason:String(result.reason ?? `native delivery read is ${result.status ?? 'unclassified'}`).slice(0,180)};
    };
    // The one report this attempt prepared (canonical); submission compares the SDK's candidate with it, never with a new producer answer.
    let verifiedSchemaPayload, preparedCanonical = null;
    const deps = {
      auditSourceProfile: 'v2',
      ...(acceptsPresenceOnlyForSession(session) && { acceptsPresenceOnlyVetRequirements: true }),
      vetMode,
      receiptStore,
      resolveAuditSource: async (jobId) => jobId === session.jobId ? { status: 'verified', value: structuredClone(auditSource) } : { status: 'rejected', reason: 'another job was requested' },
      resolveAgreement: async (ref) => ref === agreement.ref ? { status: 'verified', value: structuredClone(agreement) } : { status: 'rejected', reason: 'another Agreement was requested' },
      resolveListing: async (requestedPin) => canonicalize(requestedPin) === canonicalize(pin) ? { status: 'verified', value: structuredClone(signedListing) } : { status: 'rejected', reason: 'another Listing was requested' },
      prepareDelivery: async ({ jobId, phaseIndex, phase, logicalAddress }) => {
        if (jobId !== session.jobId || phaseIndex !== protocolSupport(listing, negotiationMode).phases.delivery || phase !== 'deliver-storage-program' || logicalAddress !== deliverableAddress(session.jobId)) {
          return { status: 'rejected', reason: 'delivery preparation scope differs' };
        }
        const report = currentReport();
        preparedCanonical = canonicalize(report);
        const measuredBytes = Buffer.byteLength(preparedCanonical, 'utf8');
        // A producer can be corrected after payment; a size disagreement must not become the core's permanent preparation-failed handoff.
        const problem = reportProblem(report);
        if (problem) {
          tellOperator(reportProblemDetail(problem), measuredBytes);
          return { status: 'indeterminate', reason: problem };
        }
        if (schemaUrl !== undefined) {
          const verdict = await deps.verifyDeliverySchema({ schemaUrl, cleartextPayload: report });
          if (verdict?.disposition !== 'valid') {
            if (isExplicitSchemaInvalid(verdict)) rejectDraft(session, persist);
            tellOperator(schemaProblem(verdict), measuredBytes);
            return { status: 'indeterminate', reason: verdict?.reason || 'report schema validation is not valid' };
          }
        }
        return { status: 'prepared', delivery: { artifact: { kind: phase, cleartextPayload: report, anchoredValue: report, access: { model: 'public' } } } };
      },
      submitDelivery: async (input) => {
        if (finishingEvidenceOnly()) return { status: 'indeterminate', reason: 'the seller\'s own finish submits no Deliverable' };
        // Past the permit nothing answers 'rejected': the SDK would keep it as a final outcome. An
        // indeterminate answer keeps the intent, and the next holder reconciles it from the retained candidate.
        if (!await validCurrentFulfilmentFence(input.fence, session.jobId)) return { status: 'indeterminate', reason: 'delivery effect fence is not current' };
        if (input.logicalAddress !== deliverableAddress(session.jobId) || !candidateMatches(input.artifact.anchoredValue, session, work.intake.settlementId, preparedCanonical) ||
            canonicalize(input.artifact.cleartextPayload) !== canonicalize(input.artifact.anchoredValue)) return { status: 'indeterminate', reason: 'delivery candidate differs from the exact report' };
        const report=structuredClone(input.artifact.anchoredValue);
        // Check now and through the capability's guarded submission right before signing. A throw keeps the SDK
        // intent pending for reconciliation with the retained write.
        heldFor(session.jobId)?.();
        if (session.deliveryWalletJournal !== deliverableJournal?.journalId) return { status: 'indeterminate', reason: 'wallet_journal_changed: this order\'s Deliverable is signed only through the wallet journal recorded for it; restore it to resolve' };
        // Retain before submission: reconcile this intent with the original journal.
        // A candidate this run did not prepare was retained when the permit was consumed; it is bound as it is, without asking the producer.
        const binding=preparedCanonical===null?nativeDeliveryBinding(session, report, input.fulfilmentId):deliveryBinding(input.fulfilmentId, report);
        if (twoSidedOrder(session.jobId)) {
          await allowWork(session, 'write-deliverable');
          // Only a new submission needs this check. Reconcile a possible send by reading it back.
          try { await assertPaymentStillVerifies(session, work); }
          catch { return { status: 'indeterminate', reason: 'payment_readback_required' }; }
        }
        session.deliverySentReport={settlementId:work.intake.settlementId,canonical:canonicalize(report)};
        delete work.reportDraft;
        session.deliverySubmitted=[...new Set([...(session.deliverySubmitted??[]),input.fulfilmentId])];
        session.deliveryAdapter={fulfilmentId:input.fulfilmentId,artifactHash:input.artifactHash,deliveryBinding:binding,substrate:'source-native-delivery'};
        persist(session);
        // authorize('signing') is the capability's last check before it signs; passing it holds the settlement gate until the submission returns.
        let release=null,answer;
        // The capability also asks authorize('signing') as its CREATE pass's current-authorization check, bound to this fulfilment.
        const {currentAuthorization}=jobCreatePass(session.jobId,canonicalize(binding),(current)=>current.deliveryAdapter&&canonicalize(current.deliveryAdapter.deliveryBinding));
        const authorize=(stage)=>{
          const allowed=currentAuthorization();
          if(allowed===true&&stage==='signing'&&!release){let open;signingGates.set(work.intake.settlementId,new Promise((resolve)=>{open=resolve;}));release=()=>{signingGates.delete(work.intake.settlementId);open();};}
          return allowed;
        };
        // Only the journal recorded for this order (runSdkDeliveryReady) signs it, and the journal refuses any other id too; the admission is the seller's own, of the call running now.
        try{answer=await submitNativeDemDelivery(nativeDelivery,{...input,report,receiptContentHash:sha256Hex(canonicalize(report)),deliveryBinding:binding,writer:claim,
          ...(deliverableJournal?{expectedJournalId:session.deliveryWalletJournal,paymentCreateAdmission:readPaymentCreateAdmission()?.mode}:{})},authorize,deliveryCheck());}
        catch (error) {
          if (deliveryCheckRefused(error)) return { status: 'indeterminate', reason: 'payment_readback_required' };
          // A pending commitment blocks the source lane before the Deliverable has an intent.
          if (error?.code !== 'indeterminate' || typeof error.pendingCommitment !== 'string' || !/^[0-9a-f]{64}$/.test(error.pendingCommitment)) throw error;
          return { status: 'indeterminate', reason: `${WALLET_NUMBER_HELD}: pending commitment ${error.pendingCommitment}` };
        } finally { release?.(); }
        if(answer.status==='rejected')return {status:'indeterminate',reason:`native delivery refused: ${String(answer.reason ?? 'no reason').slice(0,160)}`};
        if(answer.status!=='accepted')return answer;
        session.deliveryAdapter={fulfilmentId:input.fulfilmentId,artifactHash:input.artifactHash,deliveryBinding:binding,reconciliationId:answer.reconciliationId,substrate:'source-native-delivery'};
        persist(session);return answer;
      },
      reconcileDelivery: async (input) => {
        // A withheld Deliverable was never transmitted. With an explicit resume this read sends nothing and answers that absence, so
        // the runner goes on to its submission, whose fenced reconciliation (reconcileDeliverySubmission) alone sends it.
        if(unusedResumeFor(PAYMENT_PATHS)&&await withheldKind(session.jobId,'Deliverable'))return{status:'absent',reason:'the withheld Deliverable CREATE was never transmitted'};
        const report=currentReport();
        const binding=deliveryBinding(input.fulfilmentId, report);
        let answer;
        try{answer=await reconcileNativeDemDelivery(nativeDelivery,{...input,jobId:session.jobId,logicalAddress:deliverableAddress(session.jobId),report,
          receiptContentHash:sha256Hex(canonicalize(report)),deliveryBinding:binding});}
        catch(error){if(!isDeliverableMiss(error))throw error;answer={status:'absent',reason:String(error?.message??error).slice(0,180)};}
        // A submitted CREATE is not on the chain: the wallet journal sends the kept bytes again,
        // and only its `unsigned` leaves the absence to the SDK (which then submits, through the same journal).
        if(answer.status==='absent'&&deliverableJournal&&!ownFinish.getStore()?.replacing){
          const asked=await resumeDeliverableJournal(session,work,input.fulfilmentId);
          if(asked.status!=='unsigned')return{status:'pending',reason:asked.reason};
          // The journal proved why nothing it signed can still land (superseded
          // on the chain's proof): keep that cause in the held outcome, while
          // the absence itself is unchanged and authorizes nothing by itself.
          if(asked.reason)answer={...answer,reason:asked.reason};
        }
        if(answer.status==='complete'){
          // A consumed permit can reconcile before the submission WAL is visited. Restore its binding here too;
          // resolution and receipt verification below must still authenticate the actual CREATE.
          session.deliveryAdapter={fulfilmentId:input.fulfilmentId,deliveryBinding:binding,reconciliationId:answer.reconciliationId,substrate:'source-native-delivery-recovered-readonly'};
          persist(session);
        }
        return answer;
      },
      resolveDelivery: async ({ logicalAddress, jobId, phaseIndex, phase }) => {
        if (logicalAddress !== deliverableAddress(session.jobId) || jobId !== session.jobId || phaseIndex !== protocolSupport(listing, negotiationMode).phases.delivery || phase !== 'deliver-storage-program') {
          return { status: 'rejected', reason: 'delivery read scope differs' };
        }
        const fulfilmentId = session.deliveryAdapter?.fulfilmentId;
        if (!fulfilmentId) return { status: 'indeterminate', reason: 'canonical delivery is absent' };
        const report = currentReport();
        const record = await readDelivery(logicalAddress, fulfilmentId, report);
        if (!record) return { status: 'indeterminate', reason: 'canonical delivery is absent' };
        if (record.status === 'indeterminate') return { status: 'indeterminate', reason: `canonical delivery readback is unavailable: ${record.reason}` };
        if (canonicalize(record.artifact) !== canonicalize(report)) return { status: 'rejected', reason: 'canonical delivery bytes differ' };
        // The read is authenticated whole: its signed projection must prove the receipt it arrived with, not only the bytes.
        const verdict = await verifyNativeDemDeliveryReceipt(nativeDelivery, { jobId: session.jobId, logicalAddress, report, receipt: record.receipt,
          receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: deliveryBinding(session.deliveryAdapter?.fulfilmentId, report),
          ...(record.signedProjection ? { signedProjection: record.signedProjection } : {}) });
        if (verdict !== 'valid') return { status: 'indeterminate', reason: `native delivery receipt is ${receiptVerdictText(verdict)} against the bytes read back` };
        return { status: 'verified', value: { artifact: { kind: phase, cleartextPayload: structuredClone(record.artifact), anchoredValue: structuredClone(record.artifact), access: { model: 'public' } }, anchorReceipt: structuredClone(record.receipt) } };
      },
      verifyAnchorReceipt: async ({ purpose, expectedWriter, ref, receipt }) => {
        if(purpose!=='delivery' || expectedWriter.primaryClaim!==claim)return{disposition:'invalid',reason:'only the seller Deliverable receipt is authenticated here'};
        const fulfilmentId=session.deliveryAdapter?.fulfilmentId;
        if(!fulfilmentId)return{disposition:'indeterminate',reason:'native delivery fulfilment binding is unavailable'};
        const report=currentReport();
        const verdict=await verifyNativeDemDeliveryReceipt(nativeDelivery,{jobId:session.jobId,logicalAddress:ref.anchor.locator,report,receipt,receiptContentHash:ref.contentHash,deliveryBinding:deliveryBinding(fulfilmentId, report)});
        // Any other verdict can also mean a block that is not readable yet, which says nothing about the delivery.
        return verdict==='valid'?{disposition:'valid'}:{disposition:'indeterminate',reason:`native delivery receipt is ${receiptVerdictText(verdict)} at its last check`};
      },
      verifyDeliverySchema: async ({ schemaUrl, cleartextPayload }) => {
        if (schemaUrl !== listing.offering.deliverable.schemaUrl || !candidateMatches(cleartextPayload, session, work.intake.settlementId, preparedCanonical)) {
          return { disposition: 'invalid', reason: 'report schema/bindings differ' };
        }
        if (verifiedSchemaPayload === canonicalize(cleartextPayload)) return { disposition: 'valid' };
        const verdict = await verifyReportSchema(cleartextPayload);
        if (verdict?.disposition === 'valid') verifiedSchemaPayload = canonicalize(cleartextPayload);
        // Preserve unavailable/malformed verifier answers for the core's
        // retryable classification; only an explicit invalid verdict fails.
        return verdict;
      },
      evidenceSigner: { algorithm: 'ed25519', signer: claim, sign: (bytes) => {
        if (twoSidedOrder(session.jobId)) allow(savedScopes.get(session), 'sign-delivery-evidence');
        return signDeliveryEvidence(session, bytes);
      } },
      auditSourceCommitmentSigner: { algorithm: 'ed25519', signer: claim, sign: (bytes) => {
        if (finishingEvidenceOnly()) throw ownFinishRefused('the delivery was never prepared');
        if (twoSidedOrder(session.jobId)) allow(savedScopes.get(session), 'sign-delivery-source');
        return sign(bytes, { jobId: session.jobId, resumesAfterStop: true });
      } },
      verifyEvidenceSignature: verifySellerComponent,
      verifyAuditSourceCommitmentSignature: verifySellerComponent,
      // DeliveryEvidence publication is deferred (delivery-ready stops before it); these SDK callbacks hold.
      anchorEvidence: async () => ({ status: 'indeterminate', reason: 'delivery evidence publication is deferred' }),
      resolveEvidence: async () => ({ status: 'indeterminate', reason: 'delivery evidence publication is deferred' }),
      // The session's last time can be a block's. A clock of this computer that is behind it holds no paid delivery back.
      nowMs: () => Math.max(now(), session.lastUpdatedAt),
    };
    const durability = {
      store: fulfilmentStore,
      workerId: 'source-demo-seller-fulfilment',
      leaseTtlMs: 60_000,
      leaseNowMs: now,
      reconcilePayloadAttestation: async () => ({ status: 'absent', reason: 'storage-program delivery has no payload attestation' }),
      reconcileDeliverySubmission: async (input) => {
        if (!await validCurrentFulfilmentFence(input.fence, session.jobId)) return { status: 'indeterminate', reason: 'delivery reconciliation fence is not current' };
        // The runner waits for proof that no earlier submission of this fulfilment can land.
        if (!(session.deliverySubmitted ?? []).includes(input.fulfilmentId)) return { status: 'absent', reason: 'this seller never submitted the Deliverable for this fulfilment' };
        const resumeRefused = await resumeWithheldDeliverable(input.fulfilmentId, input.fence);
        if (resumeRefused) return resumeRefused;
        const report = currentReport();
        let read;
        try { read = await readNativeDemDelivery(nativeDelivery, { jobId: session.jobId, logicalAddress: input.logicalAddress, report, receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: deliveryBinding(input.fulfilmentId, report) }, deliverableResendFor(session.jobId)); }
        catch (error) {
          if (!isDeliverableMiss(error)) return { status: 'indeterminate', reason: `native delivery readback is unavailable: ${String(error?.code ?? 'unknown').slice(0, 64)}: ${String(error?.message ?? error).slice(0, 180)}` };
          read = { status: 'absent' };
        }
        const own = ownFinish.getStore();
        if ((!own || own.confirmationHash) && canContinueCreate(read)) read = await resumeWithheldDeliverable(input.fulfilmentId, input.fence, read);
        if (mayPublishAgain(read)) return { status: 'absent', reason: read.reason || 'the reader proved nothing signed for the Deliverable can still land' };
        if (read?.status === 'absent' && deliverableJournal) {
          const asked = await resumeDeliverableJournal(session, work, input.fulfilmentId);
          return asked.status === 'unsigned' ? { status: 'absent', reason: asked.reason || 'the wallet journal keeps no signed Deliverable CREATE that can still land' } : { status: 'indeterminate', reason: asked.reason, ...(asked.sendUnresolved ? { sendUnresolved: true } : {}) };
        }
        if (read?.status !== 'present') return { status: 'indeterminate', reason: `a submitted Deliverable CREATE did not read back: ${read?.reason ?? read?.status ?? 'missing'}` };
        if (canonicalize(read.artifact) !== canonicalize(report)) return { status: 'indeterminate', reason: 'canonical delivery bytes differ' };
        // Older intents may lack the adapter checkpoint. Restore it from the authenticated read before the runner resolves delivery in this call.
        session.deliveryAdapter = { fulfilmentId: input.fulfilmentId, deliveryBinding: deliveryBinding(input.fulfilmentId, report), reconciliationId: read.receipt.transactionRef.value, substrate: 'source-native-delivery-recovered-readonly' };
        persist(session);
        return { status: 'accepted', reconciliationId: read.receipt.transactionRef.value };
      },
      reconcileEvidencePublication: async () => ({ status: 'indeterminate', reason: 'delivery evidence publication is deferred' }),
      publishFinalSessionReceipt: async () => ({ status: 'indeterminate', reason: 'explicit SDK finaliser is not invoked by the delivery-ready endpoint' }),
      reconcileFinalSessionReceipt: async () => ({ status: 'absent', reason: 'current fence registered final-receipt absence' }),
    };
    // The order's Deliverable journal, recorded once before the runner can submit and never overwritten;
    // an order already submitted with none recorded is not this journal's (held).
    if (deliverableJournal && session.deliveryWalletJournal === undefined && !session.deliverySubmitted?.length) {
      session.deliveryWalletJournal = deliverableJournal.journalId;
      persist(session);
    }
    if (work.deliveryFirst && paidReadbacks.has(session) && twoSidedOrder(session.jobId)) {
      const refuse = () => { throw new Error('paid delivery recovery is read-only'); };
      deps.submitDelivery = deps.reconcileDelivery = durability.reconcileDeliverySubmission = refuse;
      deps.evidenceSigner.sign = deps.auditSourceCommitmentSigner.sign = refuse;
      deps.receiptStore = { ...receiptStore, claim: refuse, consumePermit: refuse };
    }
    const ready = await runDurableFulfilmentToDeliveryReady(request, deps, durability);
    if (ready.status !== 'delivery-ready') return { status: 'not-ready', reason: `${ready.result.decision}:${ready.result.code ?? 'unknown'}:${ready.result.reasons?.join('; ') ?? 'SDK delivery is not ready'}`, result: ready.result };
    return { status: 'delivery-ready', ready, auditSource, request };
  }

  const fixtureSettlement=nativeProfile?null:createFixtureSettlement({listing,validation,sellerBundle,claim,anchors,observer:observeDemosTransfer,receiptStore,
    sessionFor,commit,sign,signEvidence,reportFor:deliveryReport,persist,durable,bindSettlement,refusedPayment,assertCredit:assertSettlementCredit,heldFor,now,
    error:(code,message,status=503)=>{throw new SellerAgentError(code,message,status);},
    unavailable:(cause)=>sourceUnavailable(typeof cause==='string'?cause:sourceCauseOf(cause))});
  const settlementOperations=Object.freeze(nativeProfile?{commit:()=>{},payment:submitNativePaymentEvidence}:{commit:()=>{},payment:fixtureSettlement.submitPayment});
  // `late` is given only by latePayment: the check that a payment reported after its approval ended must pass before anything is claimed.
  async function submitPayment({jobId,txHash,payerPayingKey,nativePaymentEvidence:requestedEvidence},{late}={}) {
    assertPaymentChain();
    const session=sessionFor(jobId);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    assertRailPin(session.railPin,'in-flight');
    if(requestedEvidence!=null&&requestedEvidence!==NATIVE_PAYMENT_EVIDENCE)throw new SellerAgentError('native_evidence_selector_invalid','unknown native payment selector',409);
    if(requestedEvidence===NATIVE_PAYMENT_EVIDENCE||session.nativeEvidenceWork)return nativeProfile?settlementOperations.payment({session,jobId,txHash,payerPayingKey,requestedEvidence,late}):nativeUnavailable();
    if(nativeProfile)throw new SellerAgentError('native_evidence_required','the native seller profile takes payment only as native payment evidence',409);
    return settlementOperations.payment({jobId,txHash,payerPayingKey});
  }

  const sameNativeEvidenceProjection=(left,right)=>JSON.stringify(left?.content)===JSON.stringify(right?.content)&&canonicalize(left)===canonicalize(right);
  function retainedNativeEvidenceProjection(work) {
    if (typeof work.publicSignedProjectionJson === 'string') {
      try {
        const parsed = JSON.parse(work.publicSignedProjectionJson);
        if (JSON.stringify(parsed) === work.publicSignedProjectionJson) return parsed;
      } catch { /* malformed retained projection stays unavailable */ }
      return null;
    }
    return work.publicSignedProjection ?? null;
  }

  function nativeEvidenceResponse(work, delivery) {
    network.assertWrite();
    assertSettlementCredit(work.intake.jobId);
    if (work.deliveryFirst && !work.nativeReceipt) {
      return heldNativeEvidence(work, { disposition: 'indeterminate', reason: delivery?.reason ?? 'delivery_pending' });
    }
    return { status: 'payment-evidenced', settlementId: work.intake.settlementId, evidenceAddress: work.address,
      evidenceHash: work.intake.evidenceHash, anchorReceipt: work.nativeReceipt, signedProjection: retainedNativeEvidenceProjection(work),
      anchorAttempts: work.anchorAttempts, finality: 'one-node-included-view-not-independent', delivery };
  }

  // Reduce a retained native-evidence checkpoint only from independently
  // authenticated, read-only authorities. This reduction never dispatches a
  // CREATE; the owning journal alone prepares or reuses its exact bytes.
  // An old HTTP response or seller snapshot is no receipt/public projection.
  async function reduceNativeEvidenceWork(session, work, request, payment) {
    if (payment?.status === 'rejected') throw payment.reason;
    const read = payment ? payment.value : await readNativeEvidenceWork(session, work, request);
    if (read.disposition !== 'present') return read;
    const { retainedProjection, ...authenticated } = read;
    // A fresh native observation may carry new observer timestamps/proofs even
    // though it authenticated the same immutable CREATE. Preserve the exact
    // receipt/projection bytes already recorded in the SDK phase result; after
    // stable identity and signed-projection checks, those are the only
    // bytes that can resume the existing phase without rewriting its history.
    const authenticatedReceipt = work.nativeReceipt ? structuredClone(work.nativeReceipt) : structuredClone(authenticated.receipt);
    const authenticatedProjection = retainedProjection ? structuredClone(retainedProjection) : structuredClone(authenticated.signedProjection);
    work.nativeReceipt ??= structuredClone(authenticatedReceipt);
    if (work.deliveryFirst) {
      recordPaymentPhase(session, work, work.nativeReceipt);
      delete work.evidenceDiffers;
    }
    delete work.anchorError;
    delete work.anchorRetryError;
    work.publicSignedProjectionJson ??= JSON.stringify(authenticatedProjection);
    delete work.publicSignedProjection;
    session.stage = session.deliveryReady ? session.stage : 'native-payment-evidenced';
    persist(session);
    return { ...authenticated, receipt: authenticatedReceipt, signedProjection: authenticatedProjection };
  }

  // The read-only part of the reduction: every check of a retained native-evidence checkpoint, with nothing adopted or saved. Resolves
  // with the authenticated read and the retained projection it used (`retainedProjection`), or with a refusal that is not `present`.
  async function checkNativePaymentWork(session, work, { jobId, txHash, payerPayingKey }) {
    const terms = agreementTerms(session.agreement), hash = paymentTxHash(txHash), intake = work?.intake;
    const held = (reason, disposition = 'indeterminate') => ({ disposition, reason });
    if (!work || session.jobId !== jobId || hash !== work.txHash || payerPayingKey !== work.payerPayingKey ||
        payerPayingKey !== session.buyerBundle.presentedBy || payerPayingKey !== terms.buyer ||
        work.agreementHash !== contentHash(session.agreement) || work.commitmentHash !== contentHash(session.commitment?.record) ||
        canonicalize(work.listingPin) !== canonicalize(pin) ||
        work.address !== paymentEvidenceAddress(jobId, terms.rail, terms.paymentPhaseIndex) ||
        intake?.settlementIdentity?.txHash?.toLowerCase() !== hash || intake?.evidenceHash !== contentHash(work.evidence) ||
        durable.settlementJob(intake?.settlementId) !== jobId) return held('seller_native_evidence_checkpoint_mismatch');
    const check = await checkNativePaymentEvidence({ artifact: work.evidence, agreement: session.agreement, writer: claim,
      txHash: hash, blockNumber: intake.settlementIdentity.blockNumber });
    if (check.decision !== 'pass') return held('seller_native_evidence_artifact_mismatch', 'rejected');
    const { permitId, authorization } = intakeAuthorization(intake);
    let permit;
    try { permit = await rawReceiptStore.inspectPermit(permitId); }
    catch(error) { return {disposition:'indeterminate',reason:`seller_native_evidence_permit_unavailable: ${String(error.message).slice(0,160)}`,code:String(error.code??'unknown').slice(0,64)}; }
    if (!['available', 'already-consumed'].includes(permit.status)) return held(PERMIT_UNREAD);
    if (permit.claim?.jobId !== jobId || canonicalize(permit.claim?.authorization) !== canonicalize(authorization)) return held('seller_native_evidence_permit_mismatch', 'rejected');
    return null;
  }

  async function readNativeEvidenceWork(session, work, request) {
    const problem = await checkNativePaymentWork(session, work, request);
    if (problem) return problem;
    const { intake, txHash: hash } = work;
    const held = (reason, disposition = 'indeterminate') => ({ disposition, reason });
    // demosEvidence.signedTransaction is canonical proof text, not a lossless
    // reconstruction of the JSON.stringify-ordered wallet signing bytes. Only
    // the exact retained public projection may be supplied as a fallback; an
    // earlier checkpoint recovers it from the wallet journal that kept the
    // signed CREATE (or readEvidence's own reader, when the given one lost its
    // bytes). Either way the readback authenticates them against the chain.
    const retainedProjection = retainedNativeEvidenceProjection(work);
    let projection = retainedProjection;
    if (!projection && typeof work.publicSignedProjectionJson !== 'string' && walletJournal) {
      try { projection = await walletJournal.readSignedProjection({ logicalAddress: work.address }); }
      catch(error) { return {disposition:'indeterminate',reason:`seller_native_evidence_projection_unavailable: ${String(error.message).slice(0,160)}`,code:String(error.code??'unknown').slice(0,64)}; }
    }
    const read = await nativeEvidence.readEvidence({ agreement: session.agreement, writer: claim, txHash: hash,
      blockNumber: intake.settlementIdentity.blockNumber, committedAt: session.commitment.committedAt, retainedReceipt:work.nativeReceipt,
      ...(projection ? { signedProjection: projection } : {}) });
    if (read.disposition !== 'present') {
      if (projection && isEvidenceMissing(read) && ownFinish.getStore()) {
        return held('the wallet journal keeps signed payment evidence');
      }
      return read;
    }
    if (contentHash(read.artifact) !== intake.evidenceHash || canonicalize(read.artifact) !== canonicalize(work.evidence)) return held('seller_native_evidence_artifact_readback_mismatch', 'rejected');
    if (work.nativeReceipt && !sameNativeDeliveryReceipt(work.nativeReceipt, read.receipt)) return held('seller_native_evidence_receipt_readback_mismatch', 'rejected');
    if (work.publicSignedProjection && !sameNativeEvidenceProjection(work.publicSignedProjection,read.signedProjection)) return held('seller_native_evidence_projection_readback_mismatch', 'rejected');
    if (work.publicSignedProjectionJson && !retainedProjection) return held('seller_native_evidence_projection_unreadable');
    if (work.publicSignedProjectionJson && !sameNativeEvidenceProjection(retainedProjection,read.signedProjection)) return held('seller_native_evidence_projection_bytes_mismatch', 'rejected');
    return { ...read, retainedProjection };
  }

  // An unanswered ask or an earlier write holding the wallet number can wait for the next claim
  // only when the reader proves that this Deliverable was never signed.
  async function deliverableAskUnanswered(session, work, { fulfilmentId, reasons }) {
    if (![OPERATOR_CLOSING, 'sign-authorization-open', WALLET_NUMBER_HELD].some((waiting) => reasons?.[0]?.startsWith(`${waiting}:`))) return false;
    const report = deliveryReport(session, work.intake.settlementId);
    try {
      return isProvenUnsignedAbsence(await readNativeDemDelivery(nativeDelivery, { jobId: session.jobId, logicalAddress: deliverableAddress(session.jobId), report,
        receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: nativeDeliveryBinding(session, report, fulfilmentId) }, PASSIVE_RETAINED_READ));
    } catch { return false; }
  }

  // A two-sided order reads the transfer again right before a Deliverable is signed or its kept bytes are sent.
  // `refused` says that this check stopped the work. An ordinary order has no check.
  function paymentRecheck(session, work) {
    const state = { refused: false, check: undefined };
    if (twoSidedOrder(session.jobId)) state.check = async () => {
      try { await assertPaymentStillVerifies(session, work); }
      catch (error) { state.refused = true; throw error; }
    };
    return state;
  }

  // The Vet context of a talked price's job, which no fixed-price proposal saved. The payment check and the delivery both need the
  // two identity bundles of the Agreement in it. Answers whether the session holds it.
  async function keepRangeContext(session) {
    if (session.demDeliveryContext) return true;
    const context = await resolveDemDeliverySellerContext(deliveryContext, { jobId: session.jobId, listing, buyerBundle: session.buyerBundle, privateDeal: resolvePrivateDeal() });
    if (context.disposition !== 'present') return false;
    const { buyer, seller } = context.input;
    Object.assign(session, structuredClone({ demDeliveryContext: context, sellerBundle: seller.identityBundle,
      vetCheckpoint: { buyer: buyer.vetRecordRef, seller: seller.vetRecordRef } }));
    persist(session);
    return true;
  }

  // What the delivery of a talked price needs beyond an ordinary one: the Agreement both signed as the saved talk gives it, its Vet
  // context, and a report with nothing of the talk or its price. Answers null or why it waits.
  async function rangeDeliveryHold(session, work) {
    const { jobId, agreementHash, agreement } = session, deal = resolvePrivateDeal();
    const found = await Promise.resolve(deal?.resolve?.(jobId, agreementHash)).catch(() => null);
    if (found?.ok !== true || canonicalize(found.value.agreement) !== canonicalize(agreement)) return 'range_agreement_unavailable';
    if (!await keepRangeContext(session)) return 'range_context_unavailable';
    let report;
    try { report = deliveryReports(session, work).currentReport(); } catch { return 'range_report_unavailable'; }
    return publicDeliveryProblem(report, { rfqSession: found.value.rfqSession, agreement }) ? 'range_report_shows_the_talk' : null;
  }

  async function advanceAuthenticatedNativeDelivery(session, work, read, deliveryRead) {
    if (twoSidedOrder(session.jobId)) await allowWork(session, 'send-saved-bytes-again');
    if (!deliveryContext) return nativeEvidenceResponse(work, 'held-missing-consumed-v2-fulfilment-and-Vet-audit');
    if (nativeDelivery && await unresolvedDelivery(session, work, session.deliveryHold?.result)) paymentWarning(session, work, 'delivery_unresolved');
    if (isRangeOrder(session) && !session.deliveryReady) {
      const reason = await rangeDeliveryHold(session, work);
      if (reason) return nativeEvidenceResponse(work, { status: 'held', reason });
    }
    if (nativeDelivery && session.deliveryReady) return readPersistedNativeDelivery(session, work, read, deliveryRead);
    const recheck = paymentRecheck(session, work);
    const waiting = () => heldNativeEvidence(work, { disposition: 'indeterminate', reason: 'payment_readback_required' });
    const recovery = await withDeliveryCheck(recheck.check, () => recoverNativeDeliveryBinding(session, work));
    if (recheck.refused) return waiting();
    if (recovery.status === 'held') {
      session.deliveryHold = { reason: recovery.reason, ...(session.deliveryHold?.result ? { result: session.deliveryHold.result } : {}) };
      persist(session);
      // The unknown-send marker is private to a delegated payment's explicit resume, whose transport answers it as uncertain. The
      // ordinary payment answer, a fresh delegated payment and a read-only recheck keep their held progress answer.
      const resumed = readDelegatedPaymentCreate()?.explicitResumeScope != null;
      return nativeEvidenceResponse(work, { status: 'held', reason: recovery.reason, ...(resumed && recovery.sendUnresolved ? { sendUnresolved: true } : {}) });
    }
    const delivery = await withDeliveryCheck(recheck.check, () => runSdkDeliveryReady(session, work, read));
    const resumeRefusal = resumeAdmission.getStore()?.refused;
    if (resumeRefusal && !recheck.refused) throw resumeRefusal;
    if (delivery.status !== 'delivery-ready') {
      session.deliveryHold = { reason: recheck.refused ? 'payment_readback_required' : delivery.reason, ...(delivery.result ? { result: structuredClone(delivery.result) } : {}) };
      persist(session);
      // Listed for the operator until the reads agree. The order stays paid and open, and the next ask reads the same delivery again.
      if (delivery.result?.code === DELIVERY_READS_DIFFER) {
        await updatePaymentsToCheck(session.jobId, (directory) => recordPaymentToCheck({ directory, jobId: session.jobId, txHash: work.txHash, at: now(), code: DELIVERY_READS_DIFFER }));
      }
      if (recheck.refused || delivery.result?.reasons?.[0] === 'payment_readback_required') return waiting();
      if (nativeDelivery && delivery.result?.code === 'delivery-submission-ambiguous' &&
          delivery.result.safeToRetryDelivery === false && delivery.result.recovery?.action === 'reconcile-delivery' && !await deliverableAskUnanswered(session, work, delivery.result)) {
        if (await unresolvedDelivery(session, work, delivery.result)) paymentWarning(session, work, 'delivery_unresolved');
        throw new SellerAgentError('native_delivery_reconciliation_required', 'the original Deliverable CREATE outcome requires authenticated read-only reconciliation', 503);
      }
      return nativeEvidenceResponse(work, { status: 'held', reason: delivery.reason });
    }
    const result = delivery.ready.result, deliveredHash = sha256Hex(canonicalize(result.artifact.anchoredValue));
    const retainedSignature = ownFinish.getStore()?.retainedSignature;
    if (retainedSignature && retainedSignature !== result.evidence.signature.value) throw ownFinishRefused('the delivery evidence differs from the completed signature');
    session.deliveryReady = { fulfilmentId: result.fulfilmentId, logicalAddress: result.logicalAddress, contentHash: deliveredHash,
      anchorReceipt: structuredClone(result.anchorReceipt), evidenceHash: result.evidenceHash, evidence: structuredClone(result.evidence), paymentPermitId: work.intake.permitId,
      finalisation: structuredClone(delivery.ready.finalisation), auditSource: structuredClone(delivery.auditSource),
      ...(nativeDelivery ? { deliveryBinding: nativeDeliveryBinding(session, result.artifact.anchoredValue, result.fulfilmentId), substrate: 'source-native-one-node-delivery' } : { substrate: 'loopback-sr2-fixture' }) };
    session.stage = 'delivery-ready';
    // Record the absence of a journal with the delivery, even if payment was evidenced first.
    if (work.deliveryFirst === true && deliverableJournal === null && session.deliveryWalletJournal === undefined) {
      work.deliveredWithoutJournal = true;
    }
    persist(session);
    if (session.deliveryHold) await updatePaymentsToCheck(session.jobId, (directory) => removePaymentsToCheck({ directory, jobId: session.jobId, txHash: work.txHash }));
    return finishDeliveryEvidence(session, work, result.artifact.anchoredValue, { status: 'delivery-ready', fulfilmentId: result.fulfilmentId, logicalAddress: result.logicalAddress,
      contentHash: deliveredHash, anchorReceipt: result.anchorReceipt, evidenceHash: result.evidenceHash,
      ...(nativeDelivery ? { deliveryBinding: nativeDeliveryBinding(session, result.artifact.anchoredValue, result.fulfilmentId) } : {}),
      substrate: nativeDelivery ? nativeDeliverySubstrate : 'mixed-test-native-payment-plus-loopback-sr2-delivery', evidencePublication: 'deferred-to-explicit-sdk-finaliser' });
  }

  // Reads the persisted native Deliverable again and checks it against the retained delivery-ready result. `resend` is the read's options
  // (`PASSIVE_RETAINED_READ` for a read that never sends again). Resolves with `{ ready, report, binding, reread, problem }`; `problem` is null when it authenticates.
  async function checkPersistedNativeDelivery(session, work, resend) {
    const ready = session.deliveryReady, report = deliveryReport(session, work.intake.settlementId);
    const binding = nativeDeliveryBinding(session, report, ready.fulfilmentId);
    if (!session.deliverySentReport && binding.payloadHash !== ready.contentHash) {
      if (deliverableProducer) tellOpenReportProblem(session.jobId, 'report-invalid', Buffer.byteLength(canonicalize(report)));
      return { problem: 'the service report differs from the retained delivery hash' };
    }
    const reread = await readNativeDemDelivery(nativeDelivery, { jobId: session.jobId, logicalAddress: ready.logicalAddress, report, receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: binding }, resend);
    const valid = reread.status === 'present' && reread.artifact && canonicalize(reread.artifact) === canonicalize(report) && ready.paymentPermitId === work.intake.permitId && ready.contentHash === sha256Hex(canonicalize(report)) &&
      canonicalize(ready.deliveryBinding) === canonicalize(binding) && sameNativeDeliveryReceipt(reread.receipt, ready.anchorReceipt) &&
      await verifyNativeDemDeliveryReceipt(nativeDelivery, {jobId:session.jobId,logicalAddress:ready.logicalAddress,report,receipt:reread.receipt,receiptContentHash:ready.contentHash,deliveryBinding:binding,signedProjection:reread.signedProjection}) === 'valid';
    return { ready, report, binding, reread, problem: valid ? null : reread.reason ?? 'persisted SDK delivery-ready result did not authenticate on fresh native read' };
  }

  async function readPersistedNativeDelivery(session, work, paymentRead, delivery) {
    if (delivery?.status === 'rejected') throw delivery.reason;
    const { ready, report, binding, reread, problem } = delivery ? delivery.value : await checkPersistedNativeDelivery(session, work);
    if (problem) return nativeEvidenceResponse(work, { status: 'held', reason: problem });
    // A delivery-ready session retained before this seller kept its own copy
    // (below) has only the evidence hash. The exact signed evidence is still in
    // the SDK's durable evidence-publication checkpoint: recover it there and
    // accept it only against that retained hash. Nothing is rebuilt, signed or
    // submitted to the Deliverable again.
    if (deliveryEvidenceEnabled && !ready.evidence) {
      const recovered = await recoverRetainedDeliveryEvidence(session, work, paymentRead);
      if (recovered.reason) return nativeEvidenceResponse(work, { status: 'held', reason: recovered.reason });
    }
    // A two-sided order answers with the receipt it saved, once the fresh read matches it, so a restart leaves its answer unchanged.
    const anchorReceipt = twoSidedOrder(session.jobId) ? structuredClone(ready.anchorReceipt) : reread.receipt;
    return finishDeliveryEvidence(session, work, report, { status: 'delivery-ready', fulfilmentId: ready.fulfilmentId, logicalAddress: ready.logicalAddress,
      contentHash: ready.contentHash, anchorReceipt, evidenceHash: ready.evidenceHash, deliveryBinding: binding,
      substrate: nativeDeliverySubstrate, evidencePublication: 'deferred-to-explicit-sdk-finaliser' });
  }

  async function recoverRetainedDeliveryEvidence(session, work, paymentRead) {
    try {
      const delivery = await withDeliveryCheck(paymentRecheck(session, work).check, () => runSdkDeliveryReady(session, work, paymentRead));
      const evidence = delivery.status === 'delivery-ready' ? delivery.ready?.result?.evidence : undefined;
      if (!evidence) return { reason: 'retained delivery evidence is unavailable from the SDK checkpoint' };
      if (contentHash(evidence) !== session.deliveryReady.evidenceHash) return { reason: 'SDK checkpoint delivery evidence differs from the retained hash' };
      session.deliveryReady.evidence = structuredClone(evidence);
      persist(session);
      return { evidence };
    } catch (error) {
      return { reason: `retained delivery evidence recovery failed: ${String(error?.message ?? error).slice(0, 200)}` };
    }
  }

  // What the seller's own finish needs proven before reservation and again under the claim. A signed
  // payment checkpoint records an unanswered approval. A missing projection alone proves nothing.
  // The anchor's journal proof includes the approval ledger and wallet lane when it has them.
  // Never substitute a plain miss, or a weaker read when the journal cannot give its proof.
  async function unsignedCreate(logicalAddress, artifactKind) {
    const query = { logicalAddress, artifactKind };
    return isProvenUnsignedAbsence(await (nativeArtifactAnchor.unsignedProof
      ? nativeArtifactAnchor.unsignedProof(query)
      : readRetainedBounded(nativeArtifactAnchor, { ...query, fresh: true, proofOfNoIntent: true }, PASSIVE_RETAINED_READ)));
  }
  const waitsForBuyerApproval = work => ['operator_closing', 'approval_ask_expired'].includes(work.anchorError?.code);
  async function openProblem(jobId, afterSession) {
    const session = sessionView(durable?.loadSession(jobId)), work = session?.nativeEvidenceWork;
    if (!work) return 'no payment work is retained';
    return (await deliverySweep.run(session, jobSlotReleased, () => readOpenDelivery(session, work, afterSession), twoSidedOrder)).problem ?? null;
  }
  // The permit can already be consumed when a delivery-first seller stops.
  // Resume the same SDK handoff only after checking the retained authorization.
  // A submitted CREATE is read back unless its own journal proves it unsigned.
  async function readDeliveryFirst(session, work) {
    const { jobId } = session;
    const request = { jobId, txHash: work.txHash, payerPayingKey: work.payerPayingKey };
    if (work.evidenceDiffers || work.deliveryEvidenceRecord !== 1) return { problem: 'payment evidence needs review' };
    const problem = await checkNativePaymentWork(session, work, request);
    if (problem) return { problem: problem.reason };
    if (work.nativeReceipt && (await readNativeEvidenceWork(session, work, request)).disposition !== 'present') {
      return { problem: 'the payment evidence is not read back' };
    }
    const unsigned = await deliveryIsUnsigned(session);
    if (session.deliveryReady) {
      const { problem } = await checkPersistedNativeDelivery(session, work, PASSIVE_RETAINED_READ);
      if (problem) return { problem };
    } else if (!unsigned) {
      const fulfilmentId = session.deliveryAdapter?.fulfilmentId;
      if (!fulfilmentId || canonicalize(session.deliverySubmitted ?? null) !== canonicalize([fulfilmentId])) return { problem: 'no single submitted Deliverable is retained' };
      const report = deliveryReport(session, work.intake.settlementId);
      const query = { jobId, logicalAddress: deliverableAddress(jobId), report, receiptContentHash: sha256Hex(canonicalize(report)),
        deliveryBinding: nativeDeliveryBinding(session, report, fulfilmentId) };
      const read = await readNativeDemDelivery(nativeDelivery, query, PASSIVE_RETAINED_READ);
      if (read?.status !== 'present' || canonicalize(read.artifact) !== canonicalize(report) ||
          await verifyNativeDemDeliveryReceipt(nativeDelivery, { ...query, receipt: read.receipt, signedProjection: read.signedProjection }) !== 'valid') {
        return { problem: 'the Deliverable is not read back' };
      }
    }
    const address = deliveryEvidenceAddress(jobId);
    const signing = session.deliveryEvidenceSigning;
    const record = !session.deliveryReady && signing ? durable.signature(`signature:${signing.bytesHash}`) : null;
    const retainedSignature = record?.disposition === 'present' ? record.value : null;
    const unsignedEvidenceHash = record?.disposition === 'absent' ? signing.bytesHash : null;
    if (!session.deliveryReady && signing && !retainedSignature && !unsignedEvidenceHash) return { problem: 'the delivery evidence signature is unresolved' };
    let first = true;
    if (drivesDeliveryEvidence(session)) {
      if (session.deliveryEvidenceWork) {
        const read = await readRetainedBounded(nativeArtifactAnchor, { logicalAddress: address, artifactKind: 'SettlementEvidence', proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
        if (read?.status === 'present') first = false;
        else if (!await unsignedDeliveryEvidence(session, work, address, read, unsignedCreate)) return { problem: 'the delivery evidence that was sent is not read back' };
      } else if (!await unsignedCreate(address, 'SettlementEvidence')) return { problem: 'the delivery evidence may have been signed before' };
    }
    return { payment: unsigned, first, retainedSignature, unsignedEvidenceHash, needsEvidence: !work.nativeReceipt };
  }
  async function readOpenDelivery(session, work, afterSession = false, locked = false) {
    if (nativeDelivery && deliveryContext && work.deliveryFirst && twoSidedOrder(session.jobId)) return readDeliveryFirst(session, work);
    if (!nativeDelivery || !deliveryContext || !deliveryEvidenceEnabled) return { problem: 'this seller finishes no delivery evidence' };
    const { jobId } = session, address = deliveryEvidenceAddress(jobId);
    const paid = await readNativeEvidenceWork(session, work, { jobId, txHash: work.txHash, payerPayingKey: work.payerPayingKey });
    const unstarted = session.deliveryReady === undefined && session.deliveryAdapter === undefined &&
      session.deliverySubmitted === undefined && session.deliverySentReport === undefined && session.deliveryJournalUnsigned === undefined;
    const retry = async (proof, query) => {
      const recorded = session.deliveryWalletJournal;
      const sameJournal = deliverableJournal
        ? (unstarted && recorded === undefined) || recorded === deliverableJournal.journalId
        : recorded === undefined && hasDevnetPurchasedReportReader(nativeDelivery);
      if (!sameJournal) return { problem: 'wallet_journal_changed: restore the recorded Deliverable journal' };
      const logicalAddress = deliverableAddress(jobId);
      const replacing = Boolean(deliverableJournal && proof);
      if (deliverableJournal && (!unstarted || paid.disposition !== 'present')) {
        const signed = await deliverableJournal.readSignedProjection({ logicalAddress });
        if (replacing && deliverySweep.proven(proof, logicalAddress, query.receiptContentHash, signed, query.deliveryBinding)) {
          preparedDelivery.pin(jobId, signed.hash);
        } else if (replacing || signed !== null) return { problem: 'the Deliverable journal needs proof for its signed CREATE' };
      }
      if (unstarted) {
        if ((nativeArtifactAnchor.unsignedProof || paid.disposition !== 'present') && !await unsignedCreate(logicalAddress, 'Deliverable')) {
          return { problem: 'the Deliverable CREATE may have been signed before' };
        }
        const unsigned = await readUnsignedStep({ paid, session, work, walletJournal, deliverableJournal, deliverableAddress: logicalAddress,
          readUnasked: () => readRetainedBounded(nativeArtifactAnchor, { logicalAddress, artifactKind: 'Deliverable', proofOfNoIntent: true, fresh: true }, PASSIVE_RETAINED_READ) });
        if (unsigned.problem) return unsigned;
        const permit = await rawReceiptStore.inspectPermit(work.intake.permitId);
        const consumedHere = permit.status === 'already-consumed' && paid.disposition === 'present' &&
          permit.claim?.jobId === jobId && permit.claim.settlementId === work.intake.settlementId;
        if (permit.status !== 'available' && !consumedHere) return { problem: 'the delivery permit is not available' };
        if (paid.disposition === 'present') {
          const check = (row) => verifyDeliverableBeforeSigning({ jobId, agreement: row.agreement, committed: true,
            settlementId: work.intake.settlementId, paidSession: row, consumed: consumedHere });
          if (locked || work.reportDraft === undefined) {
            if (!await check(session)) return { problem: 'the report is not ready for delivery' };
          } else {
            const problem = await durable.withJob(jobId, current => sweepReportProblem(session, current, row => {
              sessions.set(jobId, row);
              return check(row);
            }));
            if (problem) return { problem };
          }
        }
      }
      if (work.deliveryEvidenceRecord !== 1 || session.deliveryReady || session.deliveryEvidenceSigning || session.deliveryEvidenceWork ||
          (deliveryEvidenceEnabled && !await unsignedCreate(address, 'SettlementEvidence'))) {
        return { problem: 'the delivery evidence may have been signed before' };
      }
      return { payment: true, first: true, replacing, needsEvidence: paid.disposition !== 'present' };
    };
    if (paid.disposition !== 'present') {
      // Every attempt is saved before approval. Only the original journal can rule out a kept CREATE.
      if (work.evidenceSigning !== undefined) return { problem: 'the wallet was asked to sign the payment evidence' };
      const problem = paymentEvidenceProblem(work.anchorError);
      if (problem) return { problem };
      if (!afterSession && waitsForBuyerApproval(work)) {
        return { problem: 'the buyer can still request payment approval' };
      }
      if (isEvidenceMissing(paid) && !work.nativeReceipt && !work.publicSignedProjection && !work.publicSignedProjectionJson &&
          unstarted && !session.deliveryHold &&
          work.journalVersion === 1 && walletJournal && work.walletJournal === walletJournal.journalId &&
          work.anchorOutcome === 'not-sent' && !work.anchorAnswer && Number.isSafeInteger(work.anchorAttempts) &&
          work.anchorAttempts >= 0) return retry();
      return { problem: 'the payment evidence is not read back' };
    }
    // A verified payment can precede both the saved receipt and the first delivery attempt.
    if (unstarted) return retry();
    if (session.deliveryReady) {
      const { problem, reread } = await checkPersistedNativeDelivery(session, work, PASSIVE_RETAINED_READ);
      if (problem) return { problem: reread ? 'the retained Deliverable did not authenticate on readback' : problem };
    } else {
      const fulfilmentId = session.deliveryAdapter?.fulfilmentId;
      if (!fulfilmentId || canonicalize(session.deliverySubmitted ?? null) !== canonicalize([fulfilmentId])) return { problem: 'no single submitted Deliverable is retained' };
      const report = deliveryReport(session, work.intake.settlementId), receiptContentHash = sha256Hex(canonicalize(report));
      const query = { jobId, logicalAddress: deliverableAddress(jobId), report, receiptContentHash, deliveryBinding: nativeDeliveryBinding(session, report, fulfilmentId) };
      const { read, open } = await preparedDelivery.inspect(deliverableJournal, session, query, afterSession, {
        nativeReader: hasDevnetPurchasedReportReader(nativeDelivery),
        readDelivery: () => readNativeDemDelivery(nativeDelivery, query, PASSIVE_RETAINED_READ), isMiss: isDeliverableMiss,
        released: jobSlotReleased, evidenceReady: () => !deliveryEvidenceEnabled || unsignedCreate(address, 'SettlementEvidence'),
      });
      if (open) return open;
      if (session.deliverySentReport?.settlementId === work.intake.settlementId &&
          canonicalize(session.deliveryAdapter.deliveryBinding) === canonicalize(query.deliveryBinding)) {
        if (deliverySweep.proven(read, query.logicalAddress, receiptContentHash)) return retry(read, query);
        if (isProvenUnsignedAbsence(read) && await unsignedCreate(query.logicalAddress, 'Deliverable')) return retry();
      }
      if (read?.status !== 'present' || canonicalize(read.artifact) !== canonicalize(report) ||
          await verifyNativeDemDeliveryReceipt(nativeDelivery, { ...query, receipt: read.receipt, signedProjection: read.signedProjection }) !== 'valid') return { problem: 'the Deliverable is not read back' };
    }
    if (!deliveryEvidenceEnabled && (!deliverableJournal || session.deliveryWalletJournal !== deliverableJournal.journalId ||
        session.deliveryEvidenceWork)) return { problem: 'this seller finishes no delivery evidence' };
    if (session.deliveryEvidenceWork) {
      const read = await readRetainedBounded(nativeArtifactAnchor, { logicalAddress: address, artifactKind: 'SettlementEvidence', proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
      if (read?.status === 'present') return { first: false };
      if (await unsignedDeliveryEvidence(session, work, address, read, unsignedCreate)) return { first: true };
      return { problem: 'the delivery evidence that was sent is not read back' };
    }
    const ready = session.deliveryReady, signing = session.deliveryEvidenceSigning;
    const retainedSignature = !ready && signing ? deliverySignature(signing) : null;
    const retained = ready ? ready.evidence && contentHash(ready.evidence) === ready.evidenceHash : !signing || retainedSignature;
    if (work.deliveryEvidenceRecord !== 1 || !retained || (deliveryEvidenceEnabled && !await unsignedCreate(address, 'SettlementEvidence'))) return { problem: 'the delivery evidence may have been signed before' };
    return { first: true, retainedSignature };
  }

  // The job lock and payment claim are checked again before each signature and send.
  async function finishOpenDelivery({ jobId }) {
    await commit({ jobId }, { readbackOnly: true, checkReport: false });
    const session = sessions.get(jobId);
    await assertPaymentStillVerifies(session, session.nativeEvidenceWork);
    return keepSentDeliveryOpen(session, await deliverySweep.run(session, jobSlotReleased, () => finishPaidDelivery(session, session.nativeEvidenceWork), twoSidedOrder));
  }
  async function finishPaidDelivery(session, work) {
    const { jobId } = session, { txHash, payerPayingKey } = work;
    // The locked review can see a different approval wait from the initial review.
    const open = await readOpenDelivery(session, work, preparedDelivery.sessionEnded(jobId), true);
    if (open.problem) return nativeEvidenceResponse(work, { status: 'held', reason: open.problem });
    if (open.needsEvidence) return ownFinish.run(open, () => submitNativePaymentEvidence({
      session, jobId, txHash, payerPayingKey, requestedEvidence: NATIVE_PAYMENT_EVIDENCE,
    }));
    const read = await reduceNativeEvidenceWork(session, work, { jobId, txHash, payerPayingKey });
    if (read.disposition !== 'present') return heldNativeEvidence(work, read);
    return ownFinish.run(open, () => advanceAuthenticatedNativeDelivery(session, work, read));
  }

  // The option only gates new publication; retained work is always read back.
  const drivesDeliveryEvidence=(session)=>deliveryEvidenceEnabled||Boolean(session.deliveryEvidenceWork);

  async function finishDeliveryEvidence(session, work, report, pointer) {
    if (work.deliveryFirst && !work.nativeReceipt) {
      deliverySaved();
      return { pointer: { report, pointer } };
    }
    if(!drivesDeliveryEvidence(session))return nativeEvidenceResponse(work,pointer);
    const ready=session.deliveryReady,address=deliveryEvidenceAddress(session.jobId),evidence=ready.evidence;
    const held=(reason)=>nativeEvidenceResponse(work,{...pointer,evidencePublication:'held-readback-only',reason});
    if(!isNativeDeliveryEvidence(evidence,claim,address)||contentHash(evidence)!==ready.evidenceHash||evidence.deliverableContentHash!==sha256Hex(canonicalize(report)))return held('retained delivery evidence differs from the verified Deliverable');
    const check=await verifySettlementEvidence(evidence,{orchestrator:claim,agreement:{amount:agreementTerms(session.agreement).price.amount,currency:'DEM'},attestationRef:signedFixtureRef(address,ready.evidenceHash),result:{ok:true},expectedAnchorLocator:deliverableAddress(session.jobId)},ed25519Deps);
    if(check.decision!=='pass')return held('delivery evidence verifier refused the retained evidence');
    // The sweep checks the saved evidence and the anchor's proof again under the payment claim.
    let read;
    const evidencePass=jobCreatePass(session.jobId,ready.evidenceHash,(current)=>current.deliveryEvidenceWork?.evidenceHash);
    // An explicit resume sends the withheld evidence CREATE of exactly this verified Deliverable, under the job's Agreement, once; the
    // readback below then reads it. A session whose Agreement no longer hashes to its own record passes no Agreement and is refused.
    if(unusedResumeFor(PAYMENT_PATHS)&&session.deliveryEvidenceWork?.address===address&&session.deliveryEvidenceWork.evidenceHash===ready.evidenceHash
      &&await withheldKind(session.jobId,'SettlementEvidence')){
      await resumeWithheldCreate({paths:PAYMENT_PATHS,logicalAddress:address,artifactKind:'SettlementEvidence',currentAuthorization:evidencePass.currentAuthorization,
        expectedAgreementHash:session.agreementHash===contentHash(session.agreement)?session.agreementHash:null});
    }
    const own=ownFinish.getStore();
    if (twoSidedOrder(session.jobId)) await allowWork(session, 'write-delivery-evidence');
    const publish=()=>nativeArtifactAnchor.publish({logicalAddress:address,artifact:evidence,artifactKind:'SettlementEvidence',...(own?{resend:false}:{}),authorize:heldFor(session.jobId),authorizeSigning:heldFor(session.jobId),...evidencePass});
    try{
      if(!session.deliveryEvidenceWork){
        if(own&&!own.first)return held('the delivery evidence may have been signed before');
        session.deliveryEvidenceWork={address,evidenceHash:ready.evidenceHash};persist(session);
        read=await publish();
      }else{
        if(session.deliveryEvidenceWork.address!==address||session.deliveryEvidenceWork.evidenceHash!==ready.evidenceHash)return held('retained delivery evidence work differs from the verified Deliverable');
        // Only a seller that publishes delivery evidence may send its retained CREATE again,
        // and only while the check that authorized signing it still holds.
        read=await readRetainedBounded(nativeArtifactAnchor,{logicalAddress:address,artifactKind:'SettlementEvidence',proofOfNoIntent:true},own?PASSIVE_RETAINED_READ:{resend:deliveryEvidenceEnabled,authorizeResend:heldFor(session.jobId)});
        if(deliveryEvidenceEnabled && (own ? own.first && await unsignedDeliveryEvidence(session, work, address, read, unsignedCreate) : mayPublishAgain(read) || canContinueCreate(read))) read=await publish();
      }
    }catch(error){return held(String(error?.message??error).slice(0,240));}
    if(read?.status!=='present')return held(read?.reason??'original delivery evidence CREATE requires authenticated readback; no resend');
    if(session.deliveryEvidenceWork.address!==address||session.deliveryEvidenceWork.evidenceHash!==ready.evidenceHash||canonicalize(read.artifact)!==canonicalize(evidence))return held('delivery evidence readback differs');
    const cause=(error)=>`delivery evidence verifier unavailable: ${String(error?.message??error).slice(0,200)}`;
    // A verifier that throws or cannot answer is an unavailable readback, not a
    // failed effect: the paid claim stays a retry, never a thrown 503.
    let verdict;
    try{verdict=await readAdmissionCapability(nativeArtifactAnchor,'verifyReceipt',{logicalAddress:address,artifact:evidence,artifactKind:'SettlementEvidence',receipt:read.receipt,signedProjection:read.signedProjection});}
    catch(error){return held(cause(error));}
    if(verdict==='indeterminate')return held('delivery evidence readback is unavailable');
    if(verdict!=='valid')return held('delivery evidence readback differs');
    const retained=session.deliveryEvidenceWork.receipt;
    if(retained){
      if(!sameNativeDeliveryReceipt(retained,read.receipt))return held('retained delivery evidence receipt differs');
      try{verdict=await readAdmissionCapability(nativeArtifactAnchor,'verifyReceipt',{logicalAddress:address,artifact:evidence,artifactKind:'SettlementEvidence',receipt:retained,signedProjection:read.signedProjection});}
      catch(error){return held(cause(error));}
      if(verdict==='indeterminate')return held('retained delivery evidence receipt is unavailable');
      if(verdict!=='valid')return held('retained delivery evidence receipt differs');
    }
    session.deliveryEvidenceWork.receipt??=structuredClone(read.receipt);
    session.stage='delivered';persist(session);
    return nativeEvidenceResponse(work,{...pointer,status:'delivered',evidencePublication:'native-read-back',evidenceRef:signedFixtureRef(address,ready.evidenceHash),evidenceReceipt:session.deliveryEvidenceWork.receipt});
  }

  // Everything before the durable work checkpoint is free of external effects:
  // the commitment is only read back, and the SDK permit claim, settlement
  // binding and evidence signature are local and replay-idempotent for this
  // exact job/payment. The intake's own refusal is returned as it is. A failure
  // caught here judges nothing about the payment: it is a no-effect transport
  // answer, always indeterminate, so the buyer retries the paid order. If it were
  // thrown, the transport would stay fenced as uncertain with no retained work to
  // reconcile, and the order could not be delivered. A durable checkpoint still throws.
  // The claim intake's observer for one job: with the host's callback, the intake waits for it after the observation and before
  // its settlement claim; a callback that rejects makes the observation fail. The later re-checks and the readback are not wrapped.
  // A late report's own check comes first, so a refused one reaches neither.
  const hashOnly = 'demos-hash-only-signature';
  const observeForClaim = (jobId, late) => (!twoSidedOrder(jobId) && afterPaymentObservation === null && late === undefined ? nativeEvidence.observeDemosTransfer : async (txHash) => {
    const observation = await nativeEvidence.observeDemosTransfer(txHash);
    const review = late !== undefined && observation?.status === 'unavailable' && observation.code === 'hash-only-signature'
      ? { status: 'unavailable', code: 'hash-only-signature', payer: observation.payer, payee: observation.payee } : null;
    if (late !== undefined) {
      const unreadable = observation?.status === 'unavailable' && observation.code === 'amount-unreadable';
      assertLateClaim(jobId, txHash, observation?.includedAt, late, review, unreadable);
      if (unreadable) return observation;
    }
    if (twoSidedOrder(jobId) && !review) {
      const session = sessionFor(jobId), { proofStart, proofReached } = session;
      if (!hostChecks || !proofStart) return { status: 'pending' };
      // The claim gate verified this session's saved request. Let intake refuse a failed transfer.
      const failed = savedScopes.has(session) && observation?.status === 'failed';
      if (!failed && (observation?.status !== 'included' || !await hostChecks().listed({ jobId, txHash, blockNumber: observation.blockNumber,
        proofStart, reached: proofReached, onReached: reached => {
          if (session !== sessionFor(jobId) || session.proofStart !== proofStart || recordedPayment(jobId)) throw new Error('payment state changed');
          if (session.proofReached?.height >= reached.height) return;
          persistChanged(session, { proofReached: reached });
          session.proofReached = reached;
        } }))) return { status: 'pending' };
    }
    await afterPaymentObservation?.({ jobId, txHash, observation });
    if (review) assertLateClaim(jobId, txHash, undefined, late, review);
    return review ?? observation;
  });
  // Review requires a live report and an uncontested order. A claim also requires timely inclusion.
  function assertLateClaim(jobId, txHash, includedAt, late, review, unreadable = false) {
    const id = canonicalSellerSettlementId({ kind: 'demos', txHash });
    const needsTime = !review && !(unreadable && includedAt === undefined);
    late.refused = needsTime && !Number.isSafeInteger(includedAt) ? 'late_payment_unproven' : needsTime && includedAt >= late.includedBefore ? 'late_payment_after_end'
      : durable.keptSettlementClaim(id) !== null && !hasSettlementCredit(id, jobId) ? 'late_payment_other_order' : late.claimable(review) ? null : 'late_payment_read_timeout';
    if (late.refused !== null) throw new SellerAgentError(late.refused, 'the late payment report is not taken', 408);
  }
  // Changes the operator's record of this order's payments to check (payments-to-check.mjs). The record decides nothing, so a change
  // that fails is reported and leaves the payment's answer as it is. The next ask that runs the payment makes the change again; an
  // order whose payment is already answered as evidenced runs it no more, so its record then stays until a person removes it.
  async function updatePaymentsToCheck(jobId, change) {
    try { await change(join(durableDirectory, PAYMENTS_TO_CHECK_DIRECTORY)); }
    catch (error) { process.stderr.write(`seller-payments: ${JSON.stringify(sellerDiagnostic('seller_payment_record_failed', { jobId, fsCode: error?.code }))}\n`); }
  }
  // Only for a payment that already consumed its permit. An earlier session
  // snapshot must never turn that payment into another delivery attempt.
  const paidReadbacks = new WeakSet();
  async function recoverPaidDelivery(session, request, intake) {
    const { jobId, txHash, payerPayingKey } = request;
    const held = reason => {
      const answer = { status: 'held', reason };
      // Even if all local work is gone, this consumed permit rules out no-effect.
      openDeliveryAnswers.add(answer);
      return answer;
    };
    try {
      const status = await getDeliveryFinalisationStatus(fulfilmentStore, jobId, protocolSupport(listing, negotiationMode).phases.delivery);
      if (status.milestone !== 'delivery-ready') return held('the SDK delivery checkpoint is unavailable');
      const copy = structuredClone(session);
      savedScopes.set(copy, savedScopes.get(session));
      paidReadbacks.add(copy);
      const terms = agreementTerms(copy.agreement);
      const address = paymentEvidenceAddress(jobId, terms.rail, terms.paymentPhaseIndex);
      const payment = await walletJournal.readSignedProjection({ logicalAddress: address });
      const logicalAddress = deliverableAddress(jobId);
      const projection = await deliverableJournal.readSignedProjection({ logicalAddress });
      if (!payment || !projection || (copy.deliveryWalletJournal && copy.deliveryWalletJournal !== deliverableJournal.journalId)) {
        return held('the original payment and delivery journals are required');
      }
      const work = copy.nativeEvidenceWork ??= {
        txHash, payerPayingKey, agreementHash: contentHash(copy.agreement), commitmentHash: contentHash(copy.commitment.record),
        listingPin: pin, intake, address, evidence: payment.content.data[1].data,
        walletJournal: walletJournal.journalId, journalVersion: 1, evidenceSignRecord: 1, evidenceSigning: true,
        anchorOutcome: 'sent', deliveryFirst: true, deliveryEvidenceRecord: 1,
        deliveryEvidenceRequired: deliveryEvidenceEnabled || Boolean(copy.deliveryEvidenceWork),
      };
      if (work.walletJournal !== walletJournal.journalId || work.evidenceDiffers ||
          (work.publicSignedProjectionJson && !sameNativeEvidenceProjection(retainedNativeEvidenceProjection(work), payment))) {
        return held('the payment journal differs from the retained evidence');
      }
      await assertPaymentStillVerifies(copy, work);
      const paid = await readNativeEvidenceWork(copy, work, request);
      if (paid.disposition !== 'present' || !sameNativeEvidenceProjection(payment, paid.signedProjection)) {
        return held('the original payment evidence is unavailable');
      }
      const { data: report, metadata } = projection.content.data[1];
      const id = metadata.deliveryBinding?.fulfilmentId;
      const binding = nativeDeliveryBinding(copy, report, id);
      if (!id || report.jobId !== jobId || report.agreementHash !== work.agreementHash ||
          report.settlementId !== work.intake.settlementId || !candidateMatches(report, copy, work.intake.settlementId, null) ||
          canonicalize(metadata.deliveryBinding) !== canonicalize(binding) ||
          (copy.deliveryAdapter && (copy.deliveryAdapter.fulfilmentId !== id ||
            canonicalize(copy.deliveryAdapter.deliveryBinding) !== canonicalize(binding))) ||
          (copy.deliverySubmitted && !copy.deliverySubmitted.includes(id))) return held('delivery binding differs');
      const query = { logicalAddress, jobId, report, deliveryBinding: binding, receiptContentHash: binding.payloadHash };
      const read = await readNativeDemDelivery(nativeDelivery, query, PASSIVE_RETAINED_READ);
      if (read.status !== 'present' || canonicalize(report) !== canonicalize(read.artifact) ||
          read.receipt?.transactionRef?.value !== projection.hash ||
          await verifyNativeDemDeliveryReceipt(nativeDelivery, { ...query, receipt: read.receipt, signedProjection: projection }) !== 'valid') {
        return held('the original delivery is unavailable');
      }

      // Reconstruct only in memory. The SDK projects the signed evidence
      // from its completed checkpoint with all effect callbacks disabled.
      copy.deliveryWalletJournal = deliverableJournal.journalId;
      copy.deliverySubmitted ??= [id];
      copy.deliverySentReport ??= { settlementId: work.intake.settlementId, canonical: canonicalize(report) };
      copy.deliveryAdapter ??= { fulfilmentId: id, deliveryBinding: binding, reconciliationId: projection.hash,
        substrate: 'source-native-delivery-recovered-readonly' };
      recordPaymentPhase(copy, work, null);
      work.auditSource ??= copy.deliveryReady?.auditSource ??
        fulfilmentAuditSource(copy, signedFixtureRef(work.address, work.intake.evidenceHash));
      const delivery = await withDeliveryCheck(paymentRecheck(copy, work).check, () => runSdkDeliveryReady(copy, work, paid));
      if (delivery.status !== 'delivery-ready') return held(delivery.reason);
      const { result, finalisation } = delivery.ready;
      if (result.fulfilmentId !== id || result.logicalAddress !== logicalAddress ||
          !sameNativeDeliveryReceipt(read.receipt, result.anchorReceipt) ||
          (copy.deliveryReady && (copy.deliveryReady.evidenceHash !== result.evidenceHash ||
            copy.deliveryReady.paymentPermitId !== work.intake.permitId ||
            !sameNativeDeliveryReceipt(copy.deliveryReady.anchorReceipt, result.anchorReceipt)))) return held('delivery checkpoint differs');
      const signed = signingBytesFor(result.evidence, 'SettlementEvidence', isSettlementEvidence);
      if (!signed.ok) return held('invalid delivery evidence');
      const signing = { bytesHash: sha256Hex(signed.value.bytes) };
      if (deliverySignature(signing) !== result.evidence.signature.value ||
          (copy.deliveryEvidenceSigning && copy.deliveryEvidenceSigning.bytesHash !== signing.bytesHash)) return held('delivery signature differs');
      copy.deliveryEvidenceSigning = signing;
      const pointer = { fulfilmentId: id, logicalAddress, contentHash: binding.payloadHash,
        anchorReceipt: result.anchorReceipt, evidenceHash: result.evidenceHash, deliveryBinding: binding };
      copy.deliveryReady = { ...pointer, evidence: result.evidence, paymentPermitId: work.intake.permitId,
        finalisation, auditSource: work.auditSource, substrate: 'source-native-one-node-delivery' };
      let deliveryAnswer = { ...pointer, status: 'delivery-ready', substrate: nativeDeliverySubstrate,
        evidencePublication: 'deferred-to-explicit-sdk-finaliser' };
      if (work.deliveryEvidenceRequired || drivesDeliveryEvidence(copy)) {
        const evidenceAddress = deliveryEvidenceAddress(jobId);
        const scope = { logicalAddress: evidenceAddress, artifactKind: 'SettlementEvidence' };
        const published = await readRetainedBounded(nativeArtifactAnchor, { ...scope, fresh: true }, PASSIVE_RETAINED_READ);
        const prior = copy.deliveryEvidenceWork;
        if (published.status !== 'present' || canonicalize(published.artifact) !== canonicalize(result.evidence) ||
            (prior && (prior.address !== evidenceAddress || prior.evidenceHash !== result.evidenceHash ||
              (prior.receipt && !sameNativeDeliveryReceipt(prior.receipt, published.receipt)))) ||
            await readAdmissionCapability(nativeArtifactAnchor, 'verifyReceipt', { ...scope, artifact: result.evidence,
              receipt: published.receipt, signedProjection: published.signedProjection }) !== 'valid') return held('delivery evidence is unavailable');
        copy.deliveryEvidenceWork = { address: evidenceAddress, evidenceHash: result.evidenceHash, receipt: published.receipt };
        deliveryAnswer = { ...deliveryAnswer, status: 'delivered', evidencePublication: 'native-read-back',
          evidenceRef: signedFixtureRef(evidenceAddress, result.evidenceHash), evidenceReceipt: published.receipt };
      }
      const priorReceipt = copy.phaseResults[terms.paymentPhaseIndex]?.result.anchorReceipt;
      if (priorReceipt && !sameNativeDeliveryReceipt(priorReceipt, paid.receipt)) return held('payment receipt differs');
      work.nativeReceipt ??= priorReceipt ?? paid.receipt;
      work.publicSignedProjectionJson ??= JSON.stringify(payment);
      recordPaymentPhase(copy, work, work.nativeReceipt);
      copy.stage = deliveryAnswer.status;
      if (!hasEveryPaymentRecord(copy)) return held('payment records are incomplete');
      const answer = nativeEvidenceResponse(work, deliveryAnswer);
      persist(copy);
      sessions.set(jobId, copy);
      return answer;
    } catch {
      return held('paid delivery readback unavailable');
    }
  }

  async function startNativePaymentEvidence({ session, jobId, hash, payerPayingKey, requestedEvidence, late }) {
    let step = 'commitment-readback';
    try {
      await commit({ jobId }, { readbackOnly: true, checkReport: false });
      const terms = agreementTerms(session.agreement);
      step = 'payment-intake';
      if (twoSidedOrder(session.jobId)) await allowWork(session, 'claim-receipt');
      const intake = await verifySellerPaymentIntake({ jobId, phaseIndex: terms.paymentPhaseIndex, railId: terms.rail, payerPayingKey, receipt: { kind: 'pay-dem', txHash: hash } }, { ...intakeDepsFor(jobId), observeDemosTransfer: observeForClaim(jobId, late) });
      if (intake.disposition !== 'verified' && PAYMENT_REVIEW_CODES.has(intake.reason)) {
        await updatePaymentsToCheck(jobId, (directory) => recordPaymentToCheck({ directory, jobId, txHash: hash, at: now(), code: intake.reason }));
      }
      if ([...settlementJobs].some(([id,kept]) => kept.jobId === jobId && !hasSettlementCredit(id,jobId))) return { answer: { status: 'indeterminate', reason: 'settlement-collision' } };
      if (intake.disposition !== 'verified' || !['claim', 'already-claimed'].includes(intake.fulfilment)) return { answer: intake.disposition === 'rejected' ? refusedPayment(intake, hash, jobId) : { status: 'indeterminate', reason: intake.reason } };
      network.assertWrite();
      step = 'settlement-binding';
      if (!await bindWhenNoSigningGate(signingGates, intake.settlementId, () => bindSettlement(intake.settlementId, jobId))) return { answer: { status: 'indeterminate', reason: 'settlement-collision' } };
      // A refused report must leave the order unchanged. Keep the authenticated
      // report and its signed end only for the verified claim, before signing.
      if (late) {
        const latePaymentReport = { jobId, txHash: hash, payerPayingKey, nativePaymentEvidence: requestedEvidence, includedBefore: late.includedBefore };
        persistChanged(session, { latePaymentReport });
        session.latePaymentReport = latePaymentReport;
      }
      step = 'evidence-signing';
      const twoSided = twoSidedOrder(session.jobId);
      if (twoSided && intake.reason === 'payment-already-consumed') {
        return { answer: await recoverPaidDelivery(session, { jobId, txHash: hash, payerPayingKey }, intake) };
      }
      if (twoSided) await allowWork(session, 'sign-payment-evidence', intake);
    const evidence = await signEvidence(jobId, structuredClone(intake.evidenceInput));
      if (contentHash(evidence) !== intake.evidenceHash) throw new SellerAgentError('evidence_hash_mismatch', 'SDK signed evidence hash differs', 500);
      step = 'evidence-check';
      const check = await checkNativePaymentEvidence({ artifact: evidence, agreement: session.agreement, writer: claim, txHash: hash, blockNumber: intake.settlementIdentity.blockNumber });
      if (check.decision !== 'pass') throw new SellerAgentError('native_evidence_invalid', check.reasons.join('; '));
      step = 'work-checkpoint';
      const work = session.nativeEvidenceWork = { txHash: hash, payerPayingKey, agreementHash: contentHash(session.agreement), commitmentHash: contentHash(session.commitment.record),
        listingPin: pin, intake: JSON.parse(JSON.stringify(intake)), evidence, address: paymentEvidenceAddress(jobId, terms.rail, terms.paymentPhaseIndex),
        walletJournal:walletJournal.journalId,journalVersion:1, anchorAttempts:0, anchorOutcome:'not-sent',
        evidenceSignRecord:1, // From here on `evidenceSigning` keeps that the wallet was asked to sign this evidence's CREATE.
        reportDraft: null,
        deliveryFirst: twoSidedOrder(session.jobId) && !isRangeOrder(session), deliveryEvidenceRequired: deliveryEvidenceEnabled, deliveryEvidenceRecord:1 }; // From here on the session keeps each delivery evidence signature (signDeliveryEvidence).
      if (work.deliveryFirst) recordPaymentPhase(session, work, null);
      session.stage = 'native-payment-evidence-held'; persist(session);
      return { work };
    } catch (error) {
      if (durable.loadSession(jobId)?.nativeEvidenceWork) throw error;
      delete session.nativeEvidenceWork;
      const cause = typeof error?.code === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(error.code) ? error.code : step==='evidence-signing'?'evidence-signing-failed':'unclassified';
      return { answer: { status: 'indeterminate', reason: 'seller_native_evidence_not_started', step, cause } };
    }
  }

  // Throws payment_readback_required unless the node still verifies the transfer as the checkpoint's payment.
  async function assertPaymentStillVerifies(session,work) {
    const terms=agreementTerms(session.agreement);
    const deps = intakeDepsFor(session.jobId);
    // Recheck the exact winner without claiming again under the settlement signing gate.
    if (twoSidedOrder(session.jobId)) deps.receiptStore = retainedPaymentStore(receiptStore, work.intake.permitId);
    const current=await verifySellerPaymentIntake({jobId:session.jobId,phaseIndex:terms.paymentPhaseIndex,railId:terms.rail,payerPayingKey:work.payerPayingKey,receipt:{kind:'pay-dem',txHash:work.txHash}},deps);
    if(current.disposition!=='verified'||!['claim','already-claimed'].includes(current.fulfilment)||current.settlementId!==work.intake.settlementId||current.permitId!==work.intake.permitId||current.evidenceHash!==work.intake.evidenceHash
      ||canonicalize(current.evidenceInput)!==canonicalize(work.intake.evidenceInput))throw new SellerAgentError('payment_readback_required',current.reason??'payment is not freshly authenticated',503);
    if (!twoSidedOrder(session.jobId)) return;
    const checks = hostChecks?.(), rule = checks?.finalResultFrom, blockNumber = work.intake.settlementIdentity?.blockNumber;
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || current.settlementIdentity?.blockNumber !== blockNumber
      || (rule !== 'not-active' && (!Number.isSafeInteger(rule) || rule < 0))) {
      throw new SellerAgentError('payment_readback_required', 'payment block or result rule unavailable', 503);
    }
    if (rule !== 'not-active' && blockNumber >= rule && !await checks.listed?.({ jobId: session.jobId, txHash: work.txHash,
      blockNumber, proofStart: session.proofStart, reached: session.proofReached, onReached() {} })) throw new SellerAgentError('payment_readback_required', 'payment result not proven', 503);
  }

  function recordAnchorError(work, error) {
    const reason = saveAnchorError(work, error), jobId = work.evidence.jobId;
    if (reason) tellOnce(jobId, reason, `seller-payment: ${jobId} ${reason}`);
  }
  async function ensureNativePaymentEvidence(session,work,connectionId) {
    durable.assertHeld(session.jobId);assertSettlementCredit(session.jobId);
    // Bind only an older checkpoint that demonstrably predates its first call.
    if(!work.walletJournal&&work.evidenceSigning===undefined&&work.anchorOutcome==='not-sent'&&!work.anchorAttempts&&!work.anchorAnswer){work.walletJournal=walletJournal.journalId;persist(session);}
    if(work.walletJournal!==walletJournal.journalId)throw new SellerAgentError('wallet_journal_changed','restore the original evidence journal',503);
    await assertPaymentStillVerifies(session,work);
    durable.assertHeld(session.jobId);assertSettlementCredit(session.jobId);
    // Keep an unanswered request for the buyer if the session changed during readback.
    if (ownFinish.getStore() && !ownFinish.getStore().lateReport && waitsForBuyerApproval(work) && !preparedDelivery.sessionEnded(session.jobId)) return;
    if (twoSidedOrder(session.jobId)) await allowWork(session, 'write-payment-evidence');
    work.anchorAttempts = (work.anchorAttempts ?? 0) + 1;
    // A buyer retry keeps a refusal that needs review until the wallet answers successfully, and clears any stale retry error before persisting.
    if (!paymentEvidenceProblem(work.anchorError)) delete work.anchorError;
    delete work.anchorRetryError;
    persist(session);
    try {
      // The transfer is read again after the wallet's own reads and signing, right before the evidence is sent.
      const answer=await walletJournal.ensureEvidence({connectionId,expectedJournalId:work.walletJournal,recheck:()=>assertPaymentStillVerifies(session,work),
        beforeSignature: () => {
          if (work.evidenceSigning === undefined) { work.evidenceSigning = true; persist(session); }
        },
        authorize:()=>{assertSettlementCredit(session.jobId);return heldFor(session.jobId)();},logicalAddress:work.address,artifact:structuredClone(work.evidence),writer:claim,artifactKind:'SettlementEvidence',jobId:session.jobId,
        receiptContentHash:work.intake.evidenceHash,...(work.journalVersion===1?{}:{attempt:{outcome:work.anchorOutcome,answer:structuredClone(work.anchorAnswer??null)}})});
      work.journalVersion=1;work.anchorAnswer=walletAnswer(answer);work.anchorOutcome='sent';delete work.anchorError;delete work.anchorRetryError;
    } catch(error) {
      recordAnchorError(work, error);
      // The answer of a sent write can be lost. Only the wallet's journal can show that it keeps none; it takes no attempt from version 1 on.
      if(work.journalVersion===1&&work.anchorOutcome==='not-sent'&&(error?.txHash || await mayBeSent(work)))work.anchorOutcome='unknown';
    }
    persist(session);
  }
  async function mayBeSent(work) {
    try{return await walletJournal.readSignedProjection({logicalAddress:work.address})!==null;}catch{return true;}
  }

  async function submitNativePaymentEvidence(input) {
    return keepSentDeliveryOpen(input.session, await advanceNativePayment(input));
  }

  // Progress after a possible send must not end the wire attempt as a no-effect retry.
  async function keepSentDeliveryOpen(session, answer) {
    const work = session.nativeEvidenceWork;
    if (work?.deliveryFirst && twoSidedOrder(session.jobId) && isPendingPaymentAnswer(answer)) {
      if (session.deliveryReady || work.evidenceSigning ||
          (session.deliverySubmitted?.length && !await deliveryIsUnsigned(session))) openDeliveryAnswers.add(answer);
    }
    return answer;
  }

  async function advanceNativePayment({ session, jobId, txHash, payerPayingKey, requestedEvidence, late }) {
    if (!nativeEvidence || requestedEvidence !== NATIVE_PAYMENT_EVIDENCE) throw new SellerAgentError('native_evidence_held', 'the explicit native evidence capability/terms are absent');
    if (!session.commitment || !(session.agreementAnchor || session.agreement?.derivedFromPattern === 'rfq')) throw new SellerAgentError('not_committed', 'native Agreement and seller commitment must be retained');
    const hash = paymentTxHash(txHash);
    let work = session.nativeEvidenceWork, paymentRead, deliveryRead;
    if (work) {
      if (work.txHash !== hash || work.payerPayingKey !== payerPayingKey || work.agreementHash !== contentHash(session.agreement)
          || work.commitmentHash !== contentHash(session.commitment.record)) throw new SellerAgentError('seller_native_evidence_conflict', 'the retained exact payment/Agreement/commitment cannot change', 409);
      try {
        if (commitOnSignature && nativeDelivery && session.deliveryReady && work.nativeReceipt && twoSidedOrder(jobId) &&
            session.deliverySentReport?.settlementId === work.intake.settlementId &&
            (!work.deliveryFirst || !missingDeliveryRecords(session, deliveryEvidenceEnabled).length)) {
          // A retained commitment adopts its authenticated copy. Keep the two other
          // readers on an immutable checkpoint and drain all three before any save.
          const snapshot = structuredClone(session), saves = [];
          const saveCommit = (state, finalized) => saves.push([structuredClone(state), finalized]);
          const [commitment, payment, delivery] = await Promise.allSettled([
            commit({ jobId }, { readbackOnly: true, checkReport: false, saveCommit }),
            readNativeEvidenceWork(snapshot, snapshot.nativeEvidenceWork, { jobId, txHash: hash, payerPayingKey }),
            checkPersistedNativeDelivery(snapshot, snapshot.nativeEvidenceWork),
          ]);
          if (commitment.status === 'rejected') throw commitment.reason;
          for (const [state, finalized] of saves) {
            if (finalized) releaseFinalizedSignatureCommitment(state, jobId);
            persist(state);
          }
          paymentRead = payment;
          deliveryRead = delivery;
        } else await commit({ jobId }, { readbackOnly: true, checkReport: false });
      }
      catch (error) {
        // The commitment readback of a talked price (rangeCheck) fails with the payment's own code.
        const talkReadback = error?.code === 'payment_readback_required' && isRangeOrder(session);
        if (error instanceof SellerAgentError && !RETAINED_READBACK_FAILURES.has(error.code) && !talkReadback) throw error;
        return heldNativeEvidence(work, { disposition: 'indeterminate', reason: `seller-commitment-readback-unavailable: ${String(error?.message ?? error).slice(0, 200)}`,
          code: typeof error?.code === 'string' ? error.code : 'unclassified' });
      }
      // Commitment readback adopts an authenticated copy of the session.
      // Continue on its checkpoint so later wallet answers are persisted.
      work = session.nativeEvidenceWork;
    } else {
      const started = await startNativePaymentEvidence({ session, jobId, hash, payerPayingKey, requestedEvidence, late });
      if (!started.work) return started.answer;
      work = started.work;
    }
    // The checkpoint holds the verified payment. It is saved first, so a stop in between leaves the removal to the next ask.
    // The saved review survives an intervening hold that replaces the session's last result.
    await updatePaymentsToCheck(jobId, (directory) => removePaymentsToCheck({ directory, jobId, txHash: hash, deliveryPending: !session.deliveryReady }));
    const request = { jobId, txHash: hash, payerPayingKey };
    const twoSided = twoSidedOrder(jobId);
    if (twoSided && work.deliveryFirst && ['delivery-ready', 'delivered'].includes(session.stage)) {
      const missing = missingDeliveryRecords(session, deliveryEvidenceEnabled);
      // An intact delivery can be saved before either evidence publication.
      // Only that checkpoint may continue the original delivery-first attempt.
      const phase = session.phaseResults?.[agreementTerms(session.agreement).paymentPhaseIndex]?.result;
      const own = ownFinish.getStore();
      const awaitingPayment = session.stage === 'delivery-ready' && !session.deliveryEvidenceWork &&
        !work.nativeReceipt && !work.publicSignedProjectionJson && !work.publicSignedProjection &&
        phase && !Object.hasOwn(phase, 'anchorReceipt') && !Object.hasOwn(phase, 'attestationRef') &&
        missing.every(field => field === 'payment receipt' || field === 'deliveryEvidenceWork' ||
          // A seller with no delivery journal never saved its id (runSdkDeliveryReady).
          (field === 'deliveryWalletJournal' && deliverableJournal === null &&
            session.deliveryWalletJournal === undefined && work.deliveryFirst === true &&
            (own === undefined || own.first === true)));
      // The payment receipt is saved before the delivery evidence attempt and its readback.
      // Recheck the retained payment and Deliverable below instead of rebuilding from a journal.
      const awaitingDeliveryEvidence = session.stage === 'delivery-ready' && work.deliveryFirst === true &&
        work.deliveryEvidenceRecord === 1 && work.deliveryEvidenceRequired === true && deliveryEvidenceEnabled &&
        work.deliveredWithoutJournal === true && session.deliveryWalletJournal === undefined && deliverableJournal === null &&
        !work.evidenceDiffers && work.nativeReceipt && typeof work.publicSignedProjectionJson === 'string' &&
        phase?.anchorReceipt && phase.attestationRef && missing.length === 1 && missing[0] === 'deliveryEvidenceWork' &&
        (session.deliveryEvidenceWork === undefined ||
          (session.deliveryEvidenceWork && !Object.hasOwn(session.deliveryEvidenceWork, 'receipt')));
      if (missing.length && !awaitingPayment && !awaitingDeliveryEvidence) return recoverPaidDelivery(session, request, work.intake);
    }
    if (twoSided && work.deliveryFirst && !work.nativeReceipt && !work.evidenceDiffers) {
      const problem = await checkNativePaymentWork(session, work, request);
      if (problem) return heldNativeEvidence(work, { ...problem, disposition: 'indeterminate' });
      return deliverThenRecord(session, {
        deliver: read => advanceAuthenticatedNativeDelivery(session, work, read),
        unsigned: () => deliveryIsUnsigned(session),
        save: () => persist(session),
        warn: reason => paymentWarning(session, work, reason),
        evidence: () => readOrEnsurePaymentEvidence(session, work, request),
        finish: ({ report, pointer }) => finishDeliveryEvidence(session, work, report, pointer),
        deferred: reason => nativeEvidenceResponse(work, { status: 'held', reason }),
        held: (reason, read) => pendingDelivery(session) ?? heldNativeEvidence(work, { ...read, disposition: 'indeterminate', reason }),
      });
    }
    // A retained delivery is not a shortcut: the payment evidence it rests on is
    // authenticated again below, and advanceAuthenticatedNativeDelivery then
    // reads the Deliverable back.
    const read = paymentRead ? differingEvidence(session, work, await reduceNativeEvidenceWork(session, work, request, paymentRead)) :
      await readOrEnsurePaymentEvidence(session, work, request);
    if (read.disposition === 'present') return advanceAuthenticatedNativeDelivery(session, work, read, deliveryRead);
    if (twoSided && work.deliveryFirst && session.deliveryReady && read.disposition === 'rejected') {
      paymentWarning(session, work, 'payment_evidence_differs');
      return heldNativeEvidence(work, { ...read, disposition: 'indeterminate', reason: 'payment_evidence_differs' });
    }
    return heldNativeEvidence(work, read);
  }

  function paymentWarning(session, work, reason) {
    if (reason === 'payment_evidence_differs' && !work.evidenceDiffers) { work.evidenceDiffers = true; persist(session); }
    tellOnce(session.jobId, reason, `seller-payment: ${session.jobId} ${reason}`);
  }

  // The place of a delivered two-sided order's payment evidence holds the record of another transaction.
  function differingEvidence(session, work, read) {
    return work.deliveryFirst && session.deliveryReady && twoSidedOrder(session.jobId) &&
      read.createdByAnother === true ? { ...read, disposition: 'rejected' } : read;
  }

  // Whether the operator is told that a two-sided delivery may have been sent without a known outcome.
  async function unresolvedDelivery(session, work, result) {
    return work.deliveryFirst === true && result?.code === 'delivery-submission-ambiguous' && twoSidedOrder(session.jobId) &&
      !await deliveryIsUnsigned(session);
  }

  async function deliveryIsUnsigned(session) {
    if (session.deliveryReady || session.deliveryEvidenceSigning || session.deliveryEvidenceWork) return false;
    const address = deliverableAddress(session.jobId);
    try {
      if (session.deliveryWalletJournal) {
        return session.deliveryWalletJournal === deliverableJournal?.journalId &&
          await deliverableJournal.readSignedProjection({ logicalAddress: address }) === null;
      }
      return await unsignedCreate(address, 'Deliverable');
    } catch { return false; }
  }

  async function readOrEnsurePaymentEvidence(session, work, request) {
    let read = await reduceNativeEvidenceWork(session, work, request);
    if (isEvidenceMissing(read) && !work.nativeReceipt && !(work.evidenceDiffers && twoSidedOrder(session.jobId))) {
      // Only a buyer command can ask the journal to send retained evidence again.
      if (ownFinish.getStore() &&
          (work.evidenceSignRecord !== 1 || work.evidenceSigning !== undefined || work.journalVersion !== 1 ||
           work.anchorOutcome !== 'not-sent' || work.anchorAnswer || work.walletJournal !== walletJournal.journalId)) {
        return read;
      }
      try {await ensureNativePaymentEvidence(session,work,read.connectionId);}
      catch(error){recordAnchorError(work, error);persist(session);}
      read=await reduceNativeEvidenceWork(session,work,request);
    }
    // A two-sided order whose record may have been sent looks again within this claim. The seller's own pass over all orders never waits.
    if (recordWait && (work.deliveryFirst || isRangeOrder(session)) && twoSidedOrder(session.jobId) && !ownFinish.getStore() && !work.nativeReceipt && ['sent', 'unknown'].includes(work.anchorOutcome)) {
      read = await watchPaymentRecord({ ...recordWait, first: read, held: heldFor(session.jobId), readBack: () => reduceNativeEvidenceWork(session, work, request) });
    }
    if(read.disposition==='absent')read={...read,disposition:'indeterminate',reason:'native-payment-evidence-not-read-back'};
    return differingEvidence(session, work, read);
  }
  // ---- DACS-5: completed two-sided bundle ----
  // DACS-5 §10.3.1 ST-11 and CORE §5.1 SR2-9: a completed bundle is signed
  // only after every required record (both Vet records, the commitment, the
  // settlement evidence and the bundle copy itself) has a finalized receipt
  // and resolves independently. That finalizer is not wired here, so no
  // profile signs, countersigns or anchors a completed bundle.
  const refuseBundleFinalization = () => {
    throw new SellerAgentError('bundle_finalization_unavailable', 'the seller signs no completed DACS-5 bundle: the ST-11 finalizer (finalized, independently resolved Vet, commitment, settlement and bundle records) is not available', 503);
  };
  async function bundleRequest({ jobId }) {
    const session = sessionFor(jobId);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    if (!session.payment) throw new SellerAgentError('not_delivered', 'nothing was delivered for this job');
    refuseBundleFinalization();
  }

  async function countersign({ jobId }) {
    const session = sessionFor(jobId);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    refuseBundleFinalization();
  }

  async function confirmBuyerCopy({ jobId }) {
    const session = sessionFor(jobId);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    if (!session.sellerCopy) throw new SellerAgentError('no_seller_copy', 'the seller copy is not anchored');
    refuseBundleFinalization();
  }

  // ---- One fenced recovery of an uncertain authenticated transport command ----
  // Runs under the job fence, after the transport store's claim and the
  // authenticated restore (reconcileTransport). The exact request is checked
  // again against the restored session, then one closed table runs it: live,
  // through the command's own durable reducer, whose journals replay what was
  // signed or sent; under an expired delegation, read back only.
  // The job's retained session, or null for a job that has none. A retained session that cannot be verified is unknown work, never no work:
  // this throws seller_state_unverified (503).
  const verifiedRetainedSession = (jobId) => {
    if (!isCanonicalJobId(jobId)) return null;
    const session = durable?.loadSession(jobId) ?? sessions.get(jobId);
    const problem = session && (retainedSnapshotProblem(session) ?? retainedSessionProblem(session));
    if (problem) throw new SellerAgentError('seller_state_unverified', problem, 503);
    return session ?? null;
  };
  // A payment this seller recorded for the job: payment work, evidence work or a settlement bound to the job. Read only, not verified.
  const recordedPayment = (jobId, session = durable?.loadSession(jobId) ?? sessions.get(jobId)) =>
    Boolean(session?.payment || session?.paymentWork || session?.nativeEvidenceWork || durable?.settlementBoundTo(jobId));
  const proposalWork = (jobId) => { const s = durable?.loadSession(jobId) ?? sessions.get(jobId); return Boolean(s?.agreementSignatureKey || s?.sellerContribution || s?.commitment); };
  // Countersignature work a bundle route must finish: kept for the buyer's signature, with no seller copy anchored yet.
  const unfinishedBundleWork = (session) => Boolean(session?.countersignatureWork && !session.sellerCopy);
  // Work of exactly this command that forbids releasing its effect.
  const retainedWork = (path, jobId) => path === '/dacs/v1/agreements/proposals' ? proposalWork(jobId) : path === '/dacs/v1/payments' ? api.retainsPaymentWork(jobId)
    : BUNDLE_PATHS.has(path) && unfinishedBundleWork(durable?.loadSession(jobId) ?? sessions.get(jobId));
  async function recoverTransport({ request, body, rawBody, readOnly, transport, ownRun = false }) {
    const same = (a, b) => canonicalize(a) === canonicalize(b);
    const proposal = request.path === '/dacs/v1/agreements/proposals', session = sessions.get(request.jobId) ?? null;
    // A talk's order had no proposal on this wire. Its parties and Agreement are those of its own saved record.
    const identity = proposal ? body.transportIdentity : session?.rangeDeal?.adopted
      ? { seller: claim, buyer: session.buyerBundle.presentedBy, agreementHash: session.rangeDeal.agreementHash } : session?.transportIdentity;
    // The body is the admitted one; the exact bytes it was admitted from are bound to the request by their hash.
    if (request.method !== 'POST' || request.seller !== claim || !same(request.listingPin, pin) || sha256Hex(rawBody) !== request.bodyHash ||
        request.jobId !== (body.transportIdentity?.jobId ?? body.jobId) || identity?.seller !== claim || request.buyer !== identity?.buyer || request.agreementHash !== identity?.agreementHash ||
        (proposal ? request.buyer !== body.buyerIdentityBundle?.presentedBy : request.agreementHash !== session?.agreementHash)) return { held: 'seller_transport_context_mismatch' };
    try {
      switch (request.path) {
        case '/dacs/v1/agreements/proposals': {
          if (!readOnly) { const answer=await receiveProposal(body,{transport});transport?.check();return {answer}; }
          // Read only, a proposal completes from its durable final checkpoint
          // alone, never from a contribution saved without it.
          if (!session?.proposal || !session.sellerContribution || !same(body.proposal, session.proposal) || !same(body.transportIdentity, session.transportIdentity) ||
              session.agreementHash !== request.agreementHash || session.sellerContributionProposalHash !== body.proposal.proposalHash ||
              session.buyerBundleHash !== identityBundleHash(body.buyerIdentityBundle)) return { held: 'seller_proposal_state_incomplete' };
          assertVetContext(); assertSessionAdmission(); assertRailPin(session.railPin, 'in-flight');
          assertBuyer(request.buyer, request.jobId, { proposal: true });
          const agreement = await finalizeFixedPriceAgreementContributions(session.proposal.plan, [session.proposal.buyerContribution, session.sellerContribution], contributionVerifier);
          return contentHash(agreement) === request.agreementHash ? { answer: withCosignatureAnswer({ disposition: 'complete', contribution: structuredClone(session.sellerContribution) }, session) } : { held: 'seller_proposal_state_incomplete' };
        }
        case '/dacs/v1/agreements/state': return { answer: agreementState(body.transportIdentity) };
        case '/dacs/v1/commitments': case '/dacs/v1/commitments/signature': {
          const proof = await reconcileCommitmentTransport({ request, body, readOnly });
          return proof?.disposition === 'present' ? { answer: proof.value } : { held: proof?.reason ?? 'seller_commitment_readback_indeterminate', cause: proof?.cause };
        }
        case '/dacs/v1/payments': {
          if (session.nativeEvidenceWork || (nativeEvidence && body.nativePaymentEvidence === NATIVE_PAYMENT_EVIDENCE)) {
            const work = session.nativeEvidenceWork ?? null;
            if (body.nativePaymentEvidence !== NATIVE_PAYMENT_EVIDENCE || body.payerPayingKey !== request.buyer ||
                (work && (work.txHash !== paymentTxHash(body.txHash) || work.payerPayingKey !== request.buyer))) {
              return { held: 'seller_native_delivery_context_mismatch' };
            }
            // Native payment recovery can sign or send retained wallet work.
            // Only a live delegation may run it; fixture readback below is pure.
            if (readOnly) return { held: 'peer_delegation_expired: a payment claim runs again only under a live session delegation' };
            assertPaymentChain();
            if (ownRun) return work && transport ? { answer: await finishOpenDelivery(request) } : { held: 'seller_own_finish_without_payment_work' };
            return { answer: work
              ? await submitNativePaymentEvidence({ session, jobId: request.jobId, txHash: body.txHash, payerPayingKey: body.payerPayingKey, requestedEvidence: body.nativePaymentEvidence })
              : await submitPayment(body) };
          }
          const work = session?.nativeEvidenceWork ?? session?.paymentWork;
          if (work && (work.txHash !== paymentTxHash(body.txHash) || work.payerPayingKey !== body.payerPayingKey)) return { held: 'seller_payment_context_mismatch' };
          if (!readOnly) {
            // Retained anchor checkpoints are reconciled first: a held anchor holds the payment. The inner payment runs under the job lock already held.
            if (work && (await durable.reconcileJob(request.jobId, anchors)).status === 'held') return { held: 'seller_reconciliation_required' };
            return { answer: await submitPayment(body) };
          }
          return fixtureSettlement ? { answer: await fixtureSettlement.readPayment(body) } : { held: 'seller_payment_readback_unavailable' };
        }
        // Recovery runs under the job's lock, so a job with no retained countersignature work has no worker: the route's own refusal answers.
        case '/dacs/v1/bundles/request': case '/dacs/v1/bundles/countersignature':
          if (unfinishedBundleWork(session)) return { held: 'seller_bundle_work_retained' };
          return { answer: await (request.path === '/dacs/v1/bundles/request' ? bundleRequest : countersign)({ jobId: request.jobId }) };
        case '/dacs/v1/bundles/buyer-copy': return { held: 'bundle_finalization_unavailable' };
        default: return { held: 'seller_transport_reconciliation_unsupported' };
      }
    } catch (error) { return { error }; }
  }

  // Seller-owned recovery seam, deliberately not an HTTP route. It resumes
  // only retained, previously verified work after every unknown anchor has
  // authenticated exact readback. Absence never authorizes resubmission.
  async function resume({ jobId }, { transport } = {}) {
    const session = sessionFor(jobId);
    assertBuyer(session.buyerBundle.presentedBy,jobId);
    const reconciliation = await durable.reconcileJob(jobId, anchors);
    if (reconciliation.status === 'held') throw new SellerAgentError('seller_reconciliation_required', 'an anchor outcome remains unknown', 503);
    if (transport?.ownRun === true) {
      // The buyer may have finished while the sweep waited for this job.
      transport.check();
      if (!twoSidedOrder(jobId)) throw heldProfile(jobId);
      if (!transport.owesPaymentEvidence(session)) return { status: 'retained', stage: session.stage };
      assertPaymentChain();
      assertRailPin(session.railPin, 'in-flight');
      if (!nativeEvidence || !nativeDelivery || !deliveryContext) throw heldProfile(jobId);
      if (!session.deliveryReady || session.nativeEvidenceWork.nativeReceipt) return finishOpenDelivery({ jobId });

      // Delivery-first orders can owe the payment receipt even on a seller that
      // publishes no delivery evidence. Authenticate the saved delivery passively.
      await commit({ jobId }, { readbackOnly: true, checkReport: false });
      const current = sessionFor(jobId), work = current.nativeEvidenceWork;
      if (!current.deliveryReady || !transport.owesPaymentEvidence(current)) throw heldProfile(jobId);
      await assertPaymentStillVerifies(current, work);
      return keepSentDeliveryOpen(current, await deliverySweep.run(current, jobSlotReleased, () => ownFinish.run({ first: false }, async () => {
        const { problem } = await checkPersistedNativeDelivery(current, work, PASSIVE_RETAINED_READ);
        if (problem) return heldNativeEvidence(work, { disposition: 'indeterminate', reason: problem });
        const request = { jobId, txHash: work.txHash, payerPayingKey: work.payerPayingKey };
        transport.check();
        let read = await reduceNativeEvidenceWork(current, work, request);
        if (isEvidenceMissing(read) && !work.nativeReceipt && !paymentEvidenceProblem(work.anchorError) &&
            !waitsForBuyerApproval(work) && work.evidenceSignRecord === 1 && work.evidenceSigning === undefined &&
            work.journalVersion === 1 && walletJournal && work.walletJournal === walletJournal.journalId &&
            work.anchorOutcome === 'not-sent' && !work.anchorAnswer && !work.publicSignedProjection && !work.publicSignedProjectionJson &&
            Number.isSafeInteger(work.anchorAttempts) && work.anchorAttempts >= 0) {
          transport.check();
          try { await ensureNativePaymentEvidence(current, work, read.connectionId); }
          catch (error) { recordAnchorError(work, error); persist(current); }
          read = await reduceNativeEvidenceWork(current, work, request);
        }
        if (read.disposition !== 'present') return heldNativeEvidence(work, read);
        if (!transport.owesPaymentEvidence(current)) return { status: 'retained', stage: current.stage };
        return finishPaidDelivery(current, work);
      }), twoSidedOrder));
    }
    if (session.countersignatureWork && !session.sellerCopy) return countersign({ jobId, buyerSignature: session.countersignatureWork.buyerSignature });
    if (session.paymentWork && !session.payment) return submitPayment({ jobId, txHash: session.paymentWork.txHash, payerPayingKey: session.paymentWork.payerPayingKey });
    if (session.nativeEvidenceWork && (!session.deliveryReady || drivesDeliveryEvidence(session) || owesPaymentEvidence(session) ||
      (session.nativeEvidenceWork.evidenceDiffers && twoSidedOrder(jobId)))) return continuingPayment(jobId, () => submitPayment({ jobId, txHash: session.nativeEvidenceWork.txHash,
      payerPayingKey: session.nativeEvidenceWork.payerPayingKey, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }));
    if (session.commitCreatedAt && !session.commitment) return commit({ jobId });
    return { status: 'retained', stage: session.stage };
  }

  // A delegated session's payment, which runs only inside the delegated admission its command made for this job (withPaymentResume).
  async function delegatedPayment(input) {
    if (readDelegatedPaymentCreate()?.jobId !== input?.jobId) throw new SellerAgentError('session_scope_refused', 'a delegated payment runs only inside its command\'s admission of this job', 403);
    return submitPayment(input);
  }
  // The Deliverable journal question about the job's retained delegated CREATE, asked of the journal recorded for its order.
  const retainedCreateQuery = (jobId) => { const session = durable?.loadSession(jobId) ?? sessions.get(jobId);
    return deliverableJournal && session?.deliveryWalletJournal ? { logicalAddress: deliverableAddress(jobId), jobId, expectedJournalId: session.deliveryWalletJournal } : null; };
  // The resume scope of the job's retained delegated Deliverable CREATE that never reached a broadcast, or null.
  async function retainedPaymentCreate(jobId) {
    const query = retainedCreateQuery(jobId);
    return query === null ? null : deliverableJournal.readWithheldCreateScope(query);
  }
  // A lookup checks the wire lease inside the job lock before counting a prepared CREATE.
  function paymentWithheldNeverInvoked(jobId, includePrepared = false) {
    if (typeof includePrepared === 'function') return durable?.withJob(jobId, () => includePrepared() && paymentWithheldNeverInvoked(jobId, true));
    const query = retainedCreateQuery(jobId);
    if (query === null || query.expectedJournalId !== deliverableJournal.journalId) return false;
    try { const marker = deliverableJournal.withheldMarkerOf(query); return marker === 'withheld' || (includePrepared && marker === 'prepared'); } catch { return false; }
  }
  function delegatedWithheldAnswer(jobId, result) {
    if (pendingRecheck(result.answer)) return result;
    const finished = Object.hasOwn(result, 'answer') && !isPendingPaymentAnswer(result.answer);
    if (finished || isResumeAnswer(result.error) || readDelegatedPaymentCreate()?.jobId !== jobId) return result;
    return paymentWithheldNeverInvoked(jobId, true) ? { error: resumeRequired() } : result;
  }
  // Runs `work()` as the delegated payment of `jobId`: fresh with a null `scope`, else as the buyer's explicit resume of the retained
  // CREATE `scope` names, which is compared with the journal first (session_scope_refused when it is not that CREATE). `resent` is for
  // the stored signed request of an earlier call, which the wire answers as a replay (peer_request_replayed, peer_expired) when that
  // call reached it: the comparison is then left to the journal, which makes it again before any send.
  async function withPaymentResume({ jobId, scope, resent = false, recoverOnly = false }, work) {
    if (scope !== null && !resent) {
      const query = retainedCreateQuery(jobId);
      if (query === null) throw new SellerAgentError('session_scope_refused', 'the job keeps no Deliverable CREATE to resume', 403);
      await deliverableJournal.requireWithheldCreateScope({ ...query, scope });
    }
    return withDelegatedPaymentCreate({ jobId, explicitResumeScope: scope, recoverOnly }, work);
  }
  // A late claim continues the job's own unsent CREATE only after the payment verifies before the signed end.
  async function latePayment({ includedBefore, claimable, recoverOnly = false, ...payment }) {
    const { jobId } = payment, late = { includedBefore, claimable, refused: null };
    const refuseLate = (code) => { throw new SellerAgentError(code, 'the late payment report is not taken', 408); };
    if (!durable || !nativeProfile) refuseLate('late_payment_unproven');
    const scope = await retainedPaymentCreate(jobId);
    const session = sessionFor(jobId), work = session.nativeEvidenceWork;
    if (recoverOnly) {
      const includedAt = work?.intake?.settlementIdentity?.includedAt;
      if (!session.latePaymentReport || canonicalize(session.latePaymentReport) !== canonicalize({ ...payment, includedBefore })
        || work?.txHash !== payment.txHash || work?.payerPayingKey !== payment.payerPayingKey
        || !Number.isSafeInteger(includedBefore) || !Number.isSafeInteger(includedAt) || includedAt < 0 || includedAt >= includedBefore
        || !claimable()) refuseLate('late_payment_unproven');
      // Recheck under the job lock in case an intervening buyer request was refused.
      const problem = paymentEvidenceProblem(work.anchorError);
      if (problem) return { status: 'held', reason: problem };
      if (scope !== null && deliverableJournal.withheldMarkerOf(retainedCreateQuery(jobId)) !== 'prepared') {
        return { status: 'held', reason: 'the withheld Deliverable needs a buyer request' };
      }
    }
    if (!recoverOnly && work && session.deliveryReady && (!drivesDeliveryEvidence(session) || session.deliveryEvidenceWork?.receipt)) {
      if (!claimable()) refuseLate('late_payment_read_timeout');
    } else if (work) {
      await assertPaymentStillVerifies(session, work);
      assertLateClaim(jobId, work.txHash, work.intake.settlementIdentity.includedAt, late);
    }
    const submit = () => withPaymentResume({ jobId, scope, recoverOnly }, () => continuingPayment(jobId, () => submitPayment(payment, { late })));
    // A buyer may have advanced the delivery since the pass inspected it. Only
    // this check runs with the restored session under the job lock.
    const answer = recoverOnly ? await deliverySweep.run(session, jobSlotReleased, async () => {
      const open = await readOpenDelivery(session, work, true, true);
      if (open.problem) return { status: 'held', reason: open.problem };
      if (!claimable()) refuseLate('late_payment_read_timeout');
      return ownFinish.run({ ...open, lateReport: true }, submit);
    }, twoSidedOrder) : await submit();
    if (answer?.status === 'indeterminate' && answer.reason === hashOnly) return answer;
    if (!session.nativeEvidenceWork) {
      // The buyer's money can still have reached this seller, so the operator sees the transfer although the report is not taken.
      if (late.refused === 'late_payment_after_end') {
        let saved = false;
        await updatePaymentsToCheck(jobId, async (directory) => {
          saved = await recordPaymentToCheck({ directory, jobId, txHash: paymentTxHash(payment.txHash), at: now(), code: late.refused });
        });
        // An ordinary order keeps its refusal when the list is full or the save fails.
        if (!saved && twoSidedOrder(jobId)) throw new SellerAgentError('seller_payment_record_failed', 'the late payment could not be saved for operator review', 503);
      }
      // Keep the intake answer for accounting only. The buyer still gets the same expired capability refusal.
      const cause = late.refused === 'late_payment_other_order'
        ? refusedPayment({ reason: 'settlement-identity-replay' }, payment.txHash, jobId) : answer;
      throw new LatePaymentRefusal(late.refused ?? 'late_payment_unproven', 'the late payment report is not taken', 408, { cause });
    }
    return answer;
  }
  // An entry of the ordinary payment route or of the seller's own recovery, run under the direct admission of its job.
  const directEntry = (entry) => (input, options) => withDirectPaymentCreate({ jobId: input?.jobId }, () => entry(input, options));

  const api = {
    ...(awaitingReaders.length ? { async restoreDirectedSessions() {
      for (const session of awaitingReaders) await restore(session);
      awaitingReaders.length = 0;
    } } : {}),
    assertAuthenticatedPayment:()=>{assertPaymentChain();if(nativeProfile)return;throw new SellerAgentError('settlement_profile_unavailable','authenticated payment recovery is not assembled',503);},
    assertSettlementCredit,
    claim,
    listingPin: pin,
    admitSessionPresentation,
    receiveProposal: gated('receiveProposal', recoveryCall(receiveProposal)),
    agreementState,
    resumeHint,
    commit: gated('commit', recoveryCall(commit)),
    // Reauthenticates cached transport answers without authorizing a new CREATE.
    readCommitment: recoveryCall(({jobId,signedProjection,signatureAgreement}) => commit({jobId,signedProjection}, {readbackOnly:true,signatureAgreement})),
    // The one recovery of an uncertain authenticated command. The HTTP
    // transport hands in its store capabilities: claim, inside the job fence
    // before anything is restored or run, and settle, before the fence is
    // released. A trusted direct caller without them only gets the outcome.
    // The recovery keeps the payment admission it was called in: none (the ordinary route's retry) is direct, a delegated command's stays delegated, and one of another job is held session_scope_refused; its inner payment calls take no second fence.
    reconcileTransport: durable ? ({ transport, admitResume, ...input } = {}) => durable.withJob(input.request?.jobId, (session) => {
      const admitted = readPaymentCreateAdmission();
      const reconcile = () => runVetStep(async () => {
        const claimed=transport?.claim();
        const { path, jobId } = input.request, readOnly = input.readOnly === true || claimed?.live===false;
        let result, scoped = false;
        // A retained context of another mode is held before anything else runs:
        // no replay, adoption, readback or recovery transmission continues it.
        const modeProblem = session && retainedVetModeProblem(session);
        // An unpaid outside buyer only has issued unknown writes inspected:
        // nothing is restored or run. Live and read-only proposal replay each
        // apply the proposal wallet and profile gates themselves.
        if (admitted !== null && admitted.jobId !== jobId) result = { held: 'session_scope_refused' };
        else if (modeProblem) result = { held: modeProblem };
        else if (path !== '/dacs/v1/agreements/proposals' && access && session && buyerAccessClosed(session, jobId)) {
          result = { held: await readIssued?.(jobId, { unknownOnly: true }) ? 'buyer_access_closed; issued unknown writes inspected read-only; retained outcome unchanged' : `buyer_access_closed; ${readIssued ? 'no unknown issued write' : 'no reader of issued writes is configured'}, nothing was read; retained outcome unchanged` };
        } else {
          sessions.delete(jobId); await restore(session);
          // A live recovery runs with the request's explicit resume and the claim's check; a read-only one ignores it.
          const recovery = typeof claimed?.check==='function'?claimed:undefined, admission = readOnly || !recovery ? null : admissionFor(path, admitResume, () => recovery.check());
          // The buyer's explicit resume of a delegated payment runs every heldFor check with the claim's own, and a send that stops
          // again before its broadcast answers the resume answer, which ends this attempt with no outcome. Its checks end with the
          // request, so a new write that needs the operator is not asked here: it ends `held`, and the next ordinary claim asks.
          scoped = recovery !== undefined && !readOnly && readDelegatedPaymentCreate()?.explicitResumeScope != null;
          const recover = () => recoverTransport({ ...input, readOnly, transport: recovery });
          result = await withheldAnswer(path, jobId, await resumeAdmission.run(admission, scoped ? () => runWithAskLimit(() => 0, () => transportAuthority.run(recovery, recover))
            : input.ownRun === true ? () => transportAuthority.run(recovery, recover) : recover), admission);
          // An ordinary report also needs an unanswered command matching the latest wire attempt.
          if (recovery !== undefined && !readOnly) result = delegatedWithheldAnswer(jobId, result);
        }
        const outcome = transportOutcome(path, result, { retained: retainedWork(path, jobId), recovering: true, readOnly, scopedResume: scoped });
        if (outcome.settle) await transport?.settle(outcome);
        return outcome;
      });
      return admitted === null ? withDirectPaymentCreate({ jobId: input.request?.jobId }, reconcile) : reconcile();
    }) : undefined,
    commitOnSignature: gated('commitOnSignature', recoveryCall((input) => {
      if (!input || canonicalize(Object.keys(input).sort()) !== canonicalize(['agreement', 'jobId', 'signedProjection']) || !input.agreement || typeof input.agreement !== 'object') throw new SellerAgentError('signature_agreement_invalid', 'expected exactly jobId, Agreement and signedProjection');
      return commit({ jobId: input.jobId, signedProjection: input.signedProjection }, { signatureAgreement: input.agreement });
    })),
    submitPayment: gated('submitPayment', directEntry(recoveryCall(submitPayment))),
    // A delegated session's payment command entry, inside the delegated admission its command made (withPaymentResume).
    submitDelegatedPayment: gated('submitDelegatedPayment', recoveryCall(delegatedPayment)),
    // A payment reported after its approval ended (latePayment), under the job's lock and the same admission checks as any payment.
    // Candidates only. Recovery reloads the authenticated session under the same job lock as a buyer report.
    latePaymentReports: () => [...sessions.values()].filter(session => session.latePaymentReport?.jobId === session.jobId
      && session.nativeEvidenceWork && (!session.deliveryReady || (drivesDeliveryEvidence(session) && !session.deliveryEvidenceWork?.receipt)))
      .map(session => structuredClone(session.latePaymentReport)),
    submitLatePayment: gated('submitLatePayment', recoveryCall(latePayment, (session, _, { startReport }) => {
      // Take the hold under the job lock, before even the reads that restore the session.
      if (nativeProfile && session?.commitment && (session.agreementAnchor || isRangeOrder(session))) startReport?.();
    })),
    withPaymentResume,
    retainedPaymentCreate,
    paymentWithheldNeverInvoked,
    bundleRequest: gated('bundleRequest', recoveryCall(bundleRequest)),
    countersign: gated('countersign', recoveryCall(countersign)),
    confirmBuyerCopy: gated('confirmBuyerCopy', recoveryCall(confirmBuyerCopy)),
    ...rangeRecord,
    transportAgreementOf: (jobId) => {
      const session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId));
      return structuredClone(session?.agreement ?? session?.rangeDeal?.agreement ?? session?.proposal?.plan?.draft ?? null);
    },
    /**
     * The job's durable commitment and Agreement as JSON texts, `{ commitmentText, agreementText }`, or null when either is not
     * retained. Read-only: it never signs or reads the chain. Throws the durable state's read or validation errors.
     */
    continuationEvidenceOf: (jobId) => {
      const session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId));
      return session?.commitment && session.agreement ? { commitmentText: JSON.stringify(session.commitment), agreementText: JSON.stringify(session.agreement) } : null;
    },
    stageOf: (jobId) => sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId))?.stage ?? null,
    deliveryStateOf: (jobId) => {
      assertSettlementCredit(jobId);
      const session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId));
      return structuredClone(session?.deliveryReady ?? session?.deliveryHold ?? null);
    },
    // Read-only copies of this seller's own authenticated durable sessions, for
    // an operator whose seller policy and resume pass read seller records
    // (sellerApproval.purchaseSource "seller"). Synchronous; never signs or reads the chain.
    // The copy of an existing session carries `settlementBound`, read from the settlement table on each call: true once a
    // settlement is bound to the job, even before the session holds its payment work. It is never stored in the session.
    durableSessionOf: durable ? (jobId) => {
      const session = sessionView(durable.loadSession(jobId));
      return session && { ...session, settlementBound: durable.settlementBoundTo(jobId) };
    } : undefined,
    // The durable owner of this exact settlement, absent while contested.
    settlementJob: durable ? (settlementId) => durable.settlementJob(settlementId) : undefined,
    // Whether this seller retains payment work for exactly this claim (its
    // transaction and payer): the transport then never releases the claim's
    // effect as one that started nothing. Synchronous and read only. Throws
    // seller_state_unverified (503) for a retained session it cannot verify.
    retainsPaymentClaim: (jobId, { txHash, payerPayingKey } = {}) => {
      const session = verifiedRetainedSession(jobId), work = session?.nativeEvidenceWork ?? session?.paymentWork;
      return Boolean(work) && work.txHash === paymentTxHash(txHash) && work.payerPayingKey === payerPayingKey;
    },
    ...(nativeProfile && vetMode === 'counterparty' && durable ? {
      // Undefined for an ordinary order: its completed answer needs no second look.
      completedPaymentHold(jobId) {
        if (!twoSidedOrder(jobId)) return undefined;
        const session = durable.loadSession(jobId);
        const hash = durable.recordedTransfer(jobId);
        if (hash && hasEveryPaymentRecord(session) &&
            (!deliveryEvidenceEnabled || session.deliveryEvidenceWork?.receipt)) return null;
        const missing = missingDeliveryRecords(session, deliveryEvidenceEnabled);
        if (!hash) missing.unshift(durable.settlementBoundTo(jobId) ? 'a single uncontested settlement claim' : 'settlement record');
        return `txHash=${hash || 'unavailable'} missing ${missing.join(', ') || 'payment proof'}. Restore journal and chain access, then retry the same payment with submitPayment.`;
      },
    } : {}),
    firstDiagnostic,
    // Both checks can record an operator notice. The second also considers unanswered approvals after the session.
    openDeliveryProblem: (jobId) => openProblem(jobId, false),
    openPaymentProblem: (jobId) => openProblem(jobId, true),
    // Whether this seller retains any payment work for the job (fixture or native work, or a completed payment), whatever claim asks:
    // the transport then never ends a payment attempt with no outcome. Synchronous and read only.
    // Throws seller_state_unverified (503) for a retained session it cannot verify.
    retainsPaymentWork: (jobId) => {
      const session = verifiedRetainedSession(jobId);
      return Boolean(session?.paymentWork || session?.nativeEvidenceWork || session?.payment);
    },
    // Whether this seller retains proposal work for the job (a signature
    // intent, a contribution or a commitment): the transport then never
    // releases its proposal effect. Synchronous and read only.
    retainsProposalWork: (jobId) => proposalWork(jobId),
    // Whether an attempt on this route that ended without a stored answer left
    // work a retry must finish: a commitment write with no read-back yet or, for
    // a payment claim, any payment this seller recorded for the job (a recorded
    // payment is finished only by its stored answer). The transport then never
    // retires the job on that attempt. Synchronous and read only.
    retainsUnfinishedWork: ({ jobId, path }) => {
      const session = durable?.loadSession(jobId) ?? sessions.get(jobId);
      return Boolean((session?.commitCreatedAt && !session.commitment && !session.signatureCommitmentHeld) || (BUNDLE_PATHS.has(path) && unfinishedBundleWork(session)) ||
        (path === '/dacs/v1/payments' && recordedPayment(jobId, session)));
    },
    // Whether this seller recorded a payment for the job, finished or not. The host's restart cleanup leaves such a job's
    // session and allocation open until its payments operation has a completed answer. Synchronous and read only.
    holdsRecordedPayment: (jobId) => recordedPayment(jobId),
    paymentInfo, readPayment, assertListingNotRevoked, profileGate: gate,
    async refuseHeldJob(jobId) {
      if (!twoSidedOrder(jobId)) return;
      let buyer;
      try {
        if (pendingPairs.has(jobId) && !verifiedSessions.has(jobId)) await durable.withJob(jobId, restore);
        buyer = verifiedRetainedSession(jobId)?.buyerBundle.presentedBy ?? null;
      } catch (error) {
        if (error?.code === 'VET_RECORD_UNVERIFIED' || error?.code === 'VET_RECORD_REFUSED') throw error;
        throw heldJobRefusal(jobId);
      }
      await refuseHeldJob({ jobId, buyer, readFacts, input: { role: 'seller', seller: claim, local: savedLocal(jobId) },
        profileGate: { verify(input) {
          const answer = gate.verify(input);
          if (answer.ok && !unpaid(input.payment)) allow(answer.value, 'sign-answer');
          return answer;
        } } });
    },
    // Keeps a transfer on the operator's list of payments to check, under the job's lock. Resolves to whether the list names it, and
    // throws when the list cannot be read or written: the host ends no order on a wrong amount that the operator cannot see.
    keepPaymentToCheck: durable ? ({ jobId, txHash, code }) => durable.withJob(jobId, () => recordPaymentToCheck({ directory: join(durableDirectory, PAYMENTS_TO_CHECK_DIRECTORY), jobId, txHash, at: now(), code })) : undefined,
    // The deadline, in milliseconds, of the Agreement this seller retains for the job (the committed Agreement, or the proposal's draft before
    // the commitment), or null when it retains none (a refused or never-made proposal leaves none). A retained Agreement with no deadline
    // answers undefined, so a caller can tell it from none. After the deadline a payment made late is refused. Synchronous and read only; nothing is verified.
    retainedAgreementDeadline: (jobId) => {
      const session = durable?.loadSession(jobId) ?? sessions.get(jobId);
      const agreement = session?.agreement ?? session?.rangeDeal?.agreement ?? session?.proposal?.plan?.draft;
      return agreement ? agreement.terms?.deadline ?? undefined : null;
    },
    /**
     * Reads the sources of a completed proposal, commitment or payment answer again, read only, before the stored answer is signed again.
     * A payment: the retained commitment and buyer access, then the original transfer (read again, never the replaying request's transaction), the
     * retained permit, the evidence, the Deliverable and the delivery evidence, against the stored answer; it never runs or claims the payment.
     * A proposal: the current buyer access, the retained contribution and Agreement, the stored answer against that contribution,
     * and both Vet records with their receipts. A commitment (or early commitment): the retained commitment, its canonical address,
     * its record, transaction and finalized receipt, read from the commitment's source in passive mode, against the stored answer,
     * and the buyer's current job-scoped access.
     * Resolves with nothing when every one authenticates. Throws SellerTransportError `seller_source_unavailable`
     * (503) with a cause of `absent`, `changed`, `timeout`, `too_large` or `unavailable`, the closed-access refusal as its own
     * SellerTransportError, and a TypeError for a path that has no completed answer here. It writes nothing and signs nothing.
     */
    revalidateCompletedAnswer: async ({ path, jobId, outcome }) => {
      if (COMMITMENT_PATHS.has(path)) return revalidateCommitmentAnswer({ path, jobId, outcome });
      if (path === '/dacs/v1/payments') return revalidatePaymentAnswer({ jobId, outcome });
      if (path !=='/dacs/v1/agreements/proposals') throw new TypeError(`a completed ${path} answer is not revalidated here`);
      let session;
      try { session = sessionView(durable?.loadSession(jobId) ?? sessions.get(jobId)); }
      catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
      if (!session?.proposal || !session.sellerContribution) throw sourceUnavailable('absent');
      try { assertBuyer(session.buyerBundle.presentedBy, jobId, { proposal: true }); }
      catch (error) { throw error?.code === 'buyer_access_closed' ? new SellerTransportError(error.code, error.status) : error; }
      let stored; try { stored = JSON.parse(outcome.text); } catch { /* not the retained answer */ }
      const agreement = await finalizeFixedPriceAgreementContributions(session.proposal.plan, [session.proposal.buyerContribution, session.sellerContribution], contributionVerifier).catch(() => null);
      if (stored?.disposition !== 'complete' || canonicalize(stored.contribution) !== canonicalize(session.sellerContribution) ||
          agreement === null || contentHash(agreement) !== session.agreementHash || retainedVetModeProblem(session) !== null) throw sourceUnavailable('changed');
      let problem;
      try { problem = verifiesRetainedVet(session) ? await retainedVetEvidenceProblem(session) : null; }
      catch (error) { throw sourceUnavailable(sourceCauseOf(error)); }
      if (problem) throw sourceUnavailable('changed');
    },
    // Whether this seller retains commitment work for the job (a CREATE time, a publication request, an early attempt or a
    // commitment): the transport then never ends the commitment attempt with no outcome. Synchronous and read only.
    // Throws seller_state_unverified (503) for a retained session it cannot verify.
    retainsCommitmentWork: (jobId) => {
      const session = verifiedRetainedSession(jobId);
      return hasCommitmentWork(session);
    },
    durableSessions: durable ? () => durable.sessions().map(sessionView) : undefined,
    // For the host that holds the seller state lock: releases the job lock rows
    // of holders that are gone and returns [{ job, owner, reason }]; undefined
    // without durable state. See releaseStaleLocks in seller-durable-state.mjs.
    releaseStaleLocks: durable ? () => durable.releaseStaleLocks() : undefined,
    reconcile: durable ? async({ jobId }) => {
      const session=durable.loadSession(jobId);
      // An unpaid outside buyer may only read back an issued unknown CREATE.
      if(access&&session&&buyerAccessClosed(session,jobId)){
        const unknown=await readIssued?.(jobId,{unknownOnly:true});
        if(unknown)return unknown;
        throw new SellerAgentError('buyer_access_closed',closedAccessMessage,409);
      }
      return durable.reconcileJob(jobId, anchors);
    } : undefined,
    resume: durable ? directEntry(recoveryCall(resume,async(session,jobId)=>{
      if(access&&session?.buyerBundle&&buyerAccessClosed(session,jobId)){
        const unknown=await readIssued?.(jobId,{unknownOnly:true});if(unknown)return unknown;
        throw new SellerAgentError('buyer_access_closed',closedAccessMessage,409);
      }
    })) : undefined,
    close: () => {if(!closed){durable?.close();closed=true;}},
    // Test/ops visibility only: never a signing capability.
    hasRestoredDelivery: (jobId) => Boolean(sessions.get(jobId)?.deliveryReady),
    finalityCommitmentAddress,
  };
  for(const [name,operation]of Object.entries(api))if(typeof operation==='function'&&name!=='close')api[name]=(...args)=>{requireOpen();return operation.apply(api,args);};
  return api;
  } catch(error) {
    try{durable?.close();}catch(cause){throw new AggregateError([error,cause],'seller initialization cleanup failed',{cause:error});}
    throw error;
  }
}

export { canonicalSignature, proposalTimeProblem };
