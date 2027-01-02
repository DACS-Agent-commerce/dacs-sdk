import { openPaymentHelp, PURCHASE_STATUS_HELP } from '../purchase-status.mjs';
import { readAlternateDeliveryRecords } from './alternate-payment.mjs';
import { separateStart, restartHelp } from './restart-stop.mjs';
import { BEGIN_REQUEST_MISSING, refusalErrorFor, savedRefusalError } from './delegated-commands.mjs';
import { walletLane, walletLaneTarget } from '../wallet/wallet-lane.mjs';
import { failedPaymentHeld, sharePaymentLane } from '../wallet/payment-proof-lane.mjs';
import { isTwoSidedVet, joinTwoSidedVet, mutualAgreementInput, requireApprovedPolicy, sellerIdentityMatches } from './two-sided-vet.mjs';
import { transferClaimsKey, onCreateAuthorized } from '../wallet/devnet-native-transport.mjs';
import { createProvenUnpaid, createRetirementProof, NO_PAYMENT_REQUEST, refreshUnpaidDomain, requireUnpaid, unmarkedApprovalHeld } from './unpaid-closing.mjs';
import { checkBuyerStart } from './buyer-start.mjs';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { peerCode, peerRefusalText } from '@kynesyslabs/dacs/ingress/v1';
import { assertPurchaseActionsAdmitted } from './action-admission.mjs';
import { buyerAdmission, assertPublicPurchase, purchaseActionsAdmitted, assertWithinFeeCeiling, assertWriteWithinFeeCeiling, expectedPurchaseChargeOs, retainedCreateChargeOs, CREATE_STORAGE_RESERVE_OS } from '../public-admission.mjs';
import { bindHostStop, createHostStop, isHostStopRefusal, stopRefuses } from '../host-stop.mjs';
import { commitOnSignatureConfig } from './commit-on-signature.mjs';
import { CLOSE_REQUIRED, decideWalletRelease, endedKeptPayments, findIssuedNativeTransfer, noPaymentCopy, observeTransferReadOnly, paymentToClose, readFailedPaymentEnd, readIssuedArtifacts, readIssuedWallet, unissuedAfterPaymentEnd } from '../devnet-demo/issued-readback.mjs';
import { deliveryDeadlineView, DELIVERY_TIME_SOURCE, verifiedDelivery } from './delivery-deadline-watch.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';
import { projectDiagnostic } from '../diagnostic-projection.mjs';
// The plugin's buyer side of one DACS fixed-price pay-dem purchase, driven
// from a purchase operation's durable state (operation.state.protocol).
//
// The user's own wallet produces every buyer signature in the portal: the
// IdentityBundle presentation, the Agreement contribution, each SR-2 write
// authorization and the DACS-5 counter-signature. The server verifies each
// one against the purchase's bound wallet before using it and never holds a
// buyer key. Payment stays the existing approval + wallet handoff (nonce
// fence, single send, one-RPC readback); this module adds the protocol gates
// around it: no approval or handoff before the seller's finalized commitment
// is read back independently, the transfer is bound to the committed payee
// and amount, and nothing after the transfer is accepted without verified
// DACS-4 evidence, delivery and DACS-5 copies.
//
// Only the source-bound native Agreement profile remains. Fixture and
// complete simulated profiles have no admission or continuation path.
import { createPaidOrderCheck, serviceVerified } from './open-paid-orders.mjs';
import { admitRawJson, canonicalize, contentHash, decodeDemosAnchorReceiptProof, demosSignedTransactionProofHash, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { CLOSED_BEFORE_SIGNING, isDevnetAgreementTransport, DEVNET_AGREEMENT_KIND } from '../wallet/devnet-native-transport.mjs';
import { NOT_AUTHORIZED, PAYMENT_SIGN_MIN_LEFT_MS, paymentSignTooShortMessage } from '../wallet/approval-hold.mjs';
import { boundJournalId, journalHolders } from '../wallet/journal-identity.mjs';
import { isRange, rangeSelection, sessionEnd, talkTimes, verifiedRangeListing } from './rfq-window.mjs';
import { GUARD_ISSUED, issueRfqPaymentGuard } from './rfq-payment-guard.mjs';
import { SDK_GAS_OS } from '../wallet/signed-write-fees.mjs';
import { BUYER_TALKS } from './negotiation-switch.mjs';
import { createBuyerAdoption } from './rfq-adoption.mjs';
import { hasRfqPaymentTerms } from './rfq-payment-record.mjs';
import { retainedDeal } from './rfq-purchase-checks.mjs';
import { approvalDigest, rangeApprovalEnd, rangeApprovalMatches, valuesDigest } from './rfq-approval.mjs';
import { ownWalletDelivery } from './own-wallet-delivery.mjs';
import { readClosedDelivery } from './agreement-delivery-mark.mjs';
import { NotWiredError, OperationError, requestHashOf } from '../client-errors.mjs';
import { verifyDemosSignature, claimForAddress, decodeSignature } from '../signatures.mjs';
import { attachIdentityPresentation, buildUnsignedIdentityBundle } from './listing.mjs';
import { EXPLICIT_RESUME_REQUIRED, OPERATION_SUSPENDED, RETAINED_ROUTES, sellerEndpointOrigin, SELLER_REQUEST_POLICY, sellerRequestPolicy, SellerRefusedError, SellerUnavailableError, sellerFailureCause, sellerFailureAttempt, withheldPaymentError } from './seller-http.mjs';
import { appendDispatchRow, readSellerWireDispatch, registerDispatchAttempt } from './seller-wire-dispatch-history.mjs';
import { purchaseListingPin } from './retained-seller-continuation.mjs';
import { createSellerHttpsConnector, SellerHttpsConnectorError } from './seller-https-connector.mjs';
import { obtainEndpointProof } from './endpoint-proof.mjs';
import { createListingEligibilityReader } from './listing-eligibility-reader.mjs';
import { bindRequestFeeCeiling } from '../wallet/signed-write-fees.mjs';
import { approvalWindowElapsed, expireElapsed, paymentClock, expiryClock, twoSidedOrder } from '../host/purchase-ops.mjs';
import { BUYER_RECORD } from '../wallet/buyer-record-create.mjs';
import { checkPlans, freeUnusedCheckPlan, heldCheckText } from './buyer-check-plans.mjs';
import { registerIssuanceReader, readForPayment, paymentLaneRequest, bindIssuanceLane } from './purchase-issuance.mjs';
import { registerAgreementSettlement } from './retained-agreement.mjs';
import { failedCreates } from './failed-agreement.mjs';
import { TOO_LATE_FOR_AGREEMENT, createAgreementCreateClaim, createReadbackDue, endedCreateHelp, failedCreateHelp } from './agreement-create-claim.mjs';
import { missingDelivery, pendingDelivery } from './prepared-create-end.mjs';
import { createDemosSr2WalletBridge, createPathOf, pendingClosedPlan, preparedAgreementPlans, readClaimedAgreementCreate, retireUnsentAgreementCreate, DemosSr2BridgeError, PAID_WRITE_NOT_ISSUED_CODES, SR2_WALLET_KIND } from './demos-sr2-wallet-bridge.mjs';
import { DemosSr2Error, DENIED_UNSIGNED, isDemosSr2Contradiction } from './demos-sr2-adapter.mjs';
import {
  agreementTerms,
  boundTermsMismatch,
  deliverableAddress,
  deliveryEvidenceAddress,
  deliveryEvidenceIsFinal, deliveryNotice, deliveredWithoutReceipt,
  exchangeAgreement,
  fixedPriceAgreementLogicalAddress,
  ORCHESTRATION,
  paymentEvidenceAddress,
  pendingDeliveryPatch,
  planAgreement,
  planAgreementFromInput,
  plainJson,
  PROTOCOL_LIMITS,
  protocolSupport,
  revalidateProposalResult,
  verifyProposalResult,
} from './purchase-protocol.mjs';
import { exactKeys, AGREEMENT_CONTEXT_SOURCE, agreementChallengeScope, agreementContextConfig, captureAuthenticatedAgreementContextAnswer, resolveAgreementContext } from './agreement-context-consumer.mjs';
import { askPlannedProposal } from './proposal-retry.mjs';
import { COMMITMENT_NOT_READ_BACK, HANDED_OUT, PAYMENT_NOT_READ_BACK, REASK_GAP_MS, answeredHandoffEntry, approvalHoldText, commandExpectation, commandFailures, delegatedCommandBody, lastHoldText, mayHaveReachedSeller, paidHeldText, paidText, paymentSoFar, pendingHandoffEntry, reaskHeldBack, refusedWithoutResult, routeEntries, runOrAskAgain, savedAnswer, savedCommandBody, selectedEffectEntry, stillUndecided, undecidedAgain, undecidedWait } from './delegated-commands.mjs';
import { assertLatePaymentDue, mayUseReadyAnswer, rebaseLatePayment, reportLate } from './late-payment.mjs';
import { storeCall } from './purchase-store-failure.mjs';
import { paymentRecoveryDoubt } from './payment-close-journal.mjs';
import { closeUncalledPayment, readEarlierHandoff } from '../wallet/payment-key.mjs';
import { endPaymentKey, paymentLane } from '../wallet/payment-key-end.mjs';
import { lookupBody, paymentLookup, pollPayment } from './payment-progress.mjs';
import { paymentCommandRoom } from './payment-command-room.mjs';
import { pendingResume, refusedResumeScope, resumeGuidance, sendPaymentResume } from './payment-resume-retry.mjs';
import { readResumeOutcome, resumeHead, sendingAt, suspensionToRestore, unanswered, withheldEntry } from './delegated-payment-resume.mjs';
import { isAgreementContextRouteResolver } from './agreement-context-resolver.mjs';
import { VET_NON_PASS, bootstrapEndPatch, bootstrapOutcomeOf } from './bootstrap-outcome.mjs';
import { expiredChallengeHelp, PAYMENT_UNCERTAIN_REASON } from './purchase-display.mjs';
import { DEM_DELIVERY_CONTEXT_SOURCE, demDeliveryContextConfig, demDeliveryContextReadBackSupplied, readBackDemDeliveryContext, releaseDemDeliveryContext, resolveDemDeliveryBuyerContext } from './dem-delivery-context-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from './seller-sr2-agreement-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT, usesNativeAgreementPayment, usesNativeAgreementPaymentProfile, nativeAgreementPaymentConfig } from './native-agreement-payment-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE, nativePaymentEvidenceConfig, usesNativePaymentEvidence } from './native-payment-evidence-consumer.mjs';
import { assertRetainedProofUnchanged, readRetainedNativeLaneProof } from './retained-native-lane-proof.mjs';
import { rejectedPaymentReport } from '../devnet-demo/rejected-payment-report.mjs';
import { sourceDemoSellerTransportConfig } from './source-demo-seller-transport.mjs';
import { isKeylessBoundary } from './keyless-brands.mjs';
import { verifySellerSessionDelegation, sellerSessionDelegationSigningBytes, DACS_SELLER_HTTP_HEADER, isKnownProfile, isPublicEndpoint, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_ROUTES, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { checkStartHint, finishTwoSidedBootstrap, untilStartFree } from './seller-start-wait.mjs';
import { createSellerSessionCommandClient } from './seller-session-command-client.mjs';
import { SELLER_ANSWER_CLASS } from './seller-response-class.mjs';
import { admitNewSessionRequest, admitReplyRequest, sealedSessionAnswer, sessionAnswerFits, sessionRequest, sessionRequestKey, sessionSnapshot, storedSessionReplay } from './seller-session-records.mjs';
import { anchoredTupleMembers, matchesCommitmentSummary } from './continuation-evidence.mjs';
import { readDemDeliveryReady, heldPaymentEvidence, readPendingDelivery, matchesPendingDelivery } from './dem-delivery-consumer.mjs';
import { CHAIN_POINTER_ASK_LIMIT, CHAIN_READBACK_OPERATOR_ACTION, chainPointerAskDue, deliveryPointerDiffers, missingChainPointers, replacementAnswerProblem } from './seller-session-lifecycle.mjs';
import { createSignatureDomainLatch, hasSignatureDomainActivationHeight } from './transaction-signature-domain.mjs';
import { NATIVE_DEM_DELIVERY_SOURCE, nativeDemDeliveryConfig } from './native-dem-delivery-consumer.mjs';
import { DEVNET_NATIVE_COMMITMENT_MARKER, devnetNativeCommitmentConfig } from '../devnet-demo/commitment-consumer.mjs';
import { createBuyerChainReadback, POINTER_MISSING, signedCreateBytes, signedCreateFor } from './buyer-chain-readback.mjs';
import { cutText } from '../util/text.mjs';
import { projectPurchaseResults, publicPurchase } from '../util/public-purchase.mjs';
import { settleOnAbort } from '../util/http.mjs';
import { isRecord, OS_INTEGER } from './chain.mjs';
import { closingForks } from '@kynesyslabs/dacs/substrate';
import { payloadHash } from './wallet-transactions.mjs';
import { assertNewText } from '../util/combining.mjs';
import { hasOrderPayment, savedPlanOf } from './seller-answer-text.mjs';
// Retained native Agreement profile; consumer capabilities are bound in terms.
export const OFFLINE_AGREEMENT_MODE = 'dacs-sr2-wallet-agreement';
export const OFFLINE_AGREEMENT_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
export const isOfflineWalletAgreement = (operation) => operation?.terms?.protocol?.profile === OFFLINE_AGREEMENT_PROFILE;
export const OFFLINE_AGREEMENT_LIMITS = Object.freeze({
  substrate: 'source-pinned-native',
  wallet: 'explicit-packaged-wallet-and-shared-journal; source-bound-browser-broker',
  vet: 'not-performed',
  railRegistry: PROTOCOL_LIMITS.railRegistry,
  commitment: 'awaiting-authenticated-seller-commitment-and-context',
  payment: 'held',
  bundleFinalization: 'held',
  finality: 'single-node-inclusion; not-established',
  humanAcceptance: 'not-recorded',
});
// Prepared while an operator Agreement context provider was configured: the
// plan must use that provider's bound context and never the placeholder refs.
export const usesDemDeliveryContext = (operation) => isOfflineWalletAgreement(operation) && operation.terms.protocol.agreementContext === DEM_DELIVERY_CONTEXT_SOURCE;
export const usesNativeDemDelivery = (operation) => usesDemDeliveryContext(operation) && operation.terms.protocol.nativeDelivery === NATIVE_DEM_DELIVERY_SOURCE;
export const usesAgreementContext = (operation) => isOfflineWalletAgreement(operation)
  && [AGREEMENT_CONTEXT_SOURCE, DEM_DELIVERY_CONTEXT_SOURCE].includes(operation.terms.protocol.agreementContext);
export const OPERATOR_CONTEXT_LIMITS = Object.freeze({
  ...OFFLINE_AGREEMENT_LIMITS,
  vet: 'operator-provider-record-refs-bound; Vet not performed or verified by the plugin',
  agreementContext: 'operator-configured-provider; its authority is not established by the plugin',
});
export const DEM_DELIVERY_CONTEXT_LIMITS = Object.freeze({
  ...OFFLINE_AGREEMENT_LIMITS,
  substrate: 'native Agreement/payment evidence plus loopback-fixture Vet/commitment/deliverable; mixed TEST substrate',
  vet: 'two partyVetCore composites produced, seller/orchestrator-signed, independently read back and closure-verified',
  agreementContext: 'explicit TEST application producer; exact buyer/seller Vet invocation provenance retained',
  bundleFinalization: 'delivery evidence publication and DACS-5 finalization deferred',
  finality: 'native source is one-node fixture view; loopback SR-2 records have fixture finality only',
});
// The authenticated source seller signs native CREATEs only after its exact
// interactive approval and then waits for Node2 inclusion; 15s is too short.
// A composition may set dacsProtocol.sellerRequestTimeoutMs (1-300s).
const AUTHENTICATED_SELLER_TIMEOUT_MS = 240000;
// A page request waits this long for a running Agreement plan step (which can
// wait on seller approvals), inside a tunnel's 100 s response limit. A
// composition may set dacsProtocol.planWaitMs (1-90s).
const PLAN_WAIT_MS = 60000;
const SESSION_CLAIM_PREFIX = 'did:demos:agent:';
const START_WAIT_ENDED = 'the seller had no free start in time; nothing was paid: your wallet only signed its request to start, which moves no money; start the purchase again';
// The seller's challenge nonce: 32 random bytes as lowercase hex.
const SESSION_NONCE = /^[0-9a-f]{64}$/;
// The begin proof the buyer's wallet signs: this text, then the canonical JSON of the proof payload.
const SESSION_BEGIN_PROOF_DOMAIN = 'dacs-session-begin:v1:';
// The members of the request a seller session answer names, sorted.
const SESSION_REQUEST_MEMBERS = ['requestId', 'method', 'path', 'route', 'bodyHash', 'wireBodyHash', 'jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash',
  'agreementHash', 'nonce', 'expiresAt', 'generation'].sort();
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sessionAnswerInvalid = () => new OperationError('seller_session_answer_invalid', 'the seller session answer does not match the saved session request; nothing was kept');
// The JSON object an authenticated session answer carries, or seller_session_answer_invalid.
function sessionAnswerObject(bodyBytes) {
  let value = null;
  try { if (bodyBytes.length <= DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) value = JSON.parse(STRICT_UTF8.decode(bodyBytes)); } catch { /* refused below */ }
  if (!isRecord(value)) throw sessionAnswerInvalid();
  return value;
}
// A seller's authenticated session refusal: exactly a nonempty public code and message.
function sessionRefusal(status, answer) {
  if (!hasExactly(answer, ['error', 'message']) || ![answer.error, answer.message].every((text) => typeof text === 'string' && text.length > 0)) throw sessionAnswerInvalid();
  return { status, error: answer.error, message: answer.message };
}
const isTwoSided = row => row?.terms?.protocol?.partyCheck === 'two-sided';
// The request a session answer must name for `body` sent on `path` under the begin `scope`; `members` sets the seller-derived ones.
const sessionProjection = (path, body, scope, members) => ({ requestId: body.requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(canonicalize(body)), wireBodyHash: null,
  jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: null, expiresAt: null,
  generation: null, ...members });
const projectionHolds = (request, expected) => hasExactly(request, SESSION_REQUEST_MEMBERS)
  && SESSION_REQUEST_MEMBERS.every((name) => canonicalize(request[name]) === canonicalize(expected[name]));
// A begin body whose challenge scope is missing or names another job, buyer, seller or Listing pin than its scope is never sent.
function assertBeginConsistent({ scope, challengeScope }) {
  if (!isRecord(challengeScope) || !isRecord(scope) || ['jobId', 'buyer', 'seller', 'listingPin'].some((name) => canonicalize(challengeScope[name] ?? null) !== canonicalize(scope[name] ?? null))) {
    throw new OperationError('invalid_state', 'the saved begin request is not consistent; nothing was sent');
  }
}
// Purchase statuses in which an unsent Agreement plan can be retired.
const RETIRABLE_STATUSES = new Set(['cancelled', 'expired', 'agreement_rejected', 'terms_changed']);
const ANCHOR_INTENT = 'protocol_wallet_anchor_intent';
const ANCHOR_NOT_ISSUED = 'protocol_wallet_anchor_not_issued';
const agreementLock = id => `plugin/agreement/${id}`;
// The members, sorted, of the host's `readAgreementDelivery` answer and of its `delivery`.
const DELIVERY_RECORD_NAMES = ['complete', 'delivery', 'operationId'];
const DELIVERY_NAMES = ['requestHash', 'state'];

// Ended purchase statuses, after which a job's Agreement context is never read again.
const ENDED_STATUSES = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
// Ended purchases whose sent payment can still land.
const PAYMENT_CAN_LAND_STATUSES = new Set(['superseded', 'payment_failed']);
// Before a new seller write, reserve 7 minutes for payment and 2 for the Agreement write and the seller's commitment.
// This applies through the first Agreement signature, including the plan. The seller answers work already started
// from its journal even after expiry.
export const SELLER_DELEGATION_SAFETY_MARGIN_MS = 9 * 60 * 1000;
// Start a purchase only if every approval deadline leaves 3 minutes for the steps before payment and 7 for payment.
export const PURCHASE_START_MIN_LEFT_MS = 10 * 60 * 1000;
// At approval and handoff, leave time for the wallet to send the payment and for its block to arrive before every
// approval deadline. The seller session key can expire sooner because a payment included in time can be reported later.
export const PAYMENT_START_MIN_LEFT_MS = 7 * 60 * 1000;
// The Agreement is signed only while the seller session's own key has at least this long left: the seller commits with it.
const COMMITMENT_MIN_LEFT_MS = 2 * 60 * 1000;
// The time kept free, right before an Agreement is written, for that write and the seller's commitment.
const AGREEMENT_WRITE_MS = 60 * 1000;
/** When the seller session of a delegated purchase's `protocol` state takes no new command any more: at the end of its command key, its begin scope or the approval it began under, whichever is first. A range purchase also needs a live delegation. */
export function sellerSessionEnd(protocol) {
  const { originalDeadline, currentDeadline } = approvalBaseline(protocol);
  if (protocol.listing?.pricing?.kind === 'negotiable') {
    if (!Number.isSafeInteger(protocol.sessionCommandCapability?.expiresAt)) return -Infinity;
    return rangeApprovalEnd(protocol, originalDeadline, currentDeadline);
  }
  return Math.min(protocol.sessionCommandCapability.expiresAt, protocol.sessionBegin.scope.expiresAt, originalDeadline, currentDeadline);
}
export const usesSellerSr2Commitment = (operation) => isOfflineWalletAgreement(operation) && operation.terms.protocol.sellerCommitment === DEVNET_NATIVE_COMMITMENT_MARKER;
const sellerSr2CommitmentLimits = (operation) => ({
  agreementAnchor:'buyer native Agreement CREATE',commitmentAnchor:'seller native FinalityCommitmentRecord CREATE; one-node inclusion, not consensus finality',
  commitment: operation.state?.protocol?.commitment ? `seller-commitment-read-back-independently; ${operation.terms.protocol.sellerCommitment===DEVNET_NATIVE_COMMITMENT_MARKER?'native source':'retained source-pinned'} record; not strict finality` : 'requested-after-native-agreement-anchor; not read back yet',
});
export { paymentSoFar };

export function assertAgreementPaymentHeld(operation) {
  if (usesNativeAgreementPaymentProfile(operation)) return;
  if (isOfflineWalletAgreement(operation)) throw new OperationError('agreement_payment_held', 'this offline wallet Agreement profile stops before verified commitment; payment, claims and completion remain held');
}

// The seller receipt: the seller's signed ordinary commit answer declares `sellerReceipt: {agreementHash, reservedMaximumOs}`, the
// most the buyer reserves for this Agreement. It is a contract budget, not proof of held funds. Pay opens only when the Pay's
// debit (the price plus the chain's current network fee, gas included) fits within it, and it is no more than the buyer's own
// price plus its Pay and anchor fee ceilings and no more than the buyer's mandate cap. The seller's ceilings need not equal
// the buyer's.
const RECEIPT_FEE_CEILING_NAMES = ['anchorFeeCeilingOs', 'payFeeCeilingOs'];
const SELLER_RECEIPT_NAMES = ['agreementHash', 'reservedMaximumOs'];
const AGREEMENT_HASH_TEXT = /^[0-9a-f]{64}$/;
const isOsText = (value) => typeof value === 'string' && OS_INTEGER.test(value);
const hasExactly = (value, names) => isRecord(value) && Object.keys(value).sort().join() === names.join();
const receiptRefusal = (operation) => new OperationError('seller_receipt_reservation_insufficient',
  operation && isRange(operation) ? 'Check the negotiated seller receipt, the payment fee including gas and the mandate cap.' :
  `the seller receipt is missing, malformed, bound to another Agreement, below the Pay debit (price plus network fee), above the price plus both fee ceilings, or above the mandate cap; ${paymentSoFar(operation, 'nothing was reserved, offered or signed')}`);
// The native composition's two explicit ceilings and mandate cap, each canonical decimal OS text. Nothing is defaulted or inferred.
function receiptLimitsConfig(receiptFeeCeilings, buyerMandateCapOs) {
  if (!hasExactly(receiptFeeCeilings, RECEIPT_FEE_CEILING_NAMES) || !RECEIPT_FEE_CEILING_NAMES.every((name) => isOsText(receiptFeeCeilings[name]))) {
    throw new OperationError('receipt_fee_ceilings_invalid', 'native payment needs receiptFeeCeilings: exactly { payFeeCeilingOs, anchorFeeCeilingOs }, each canonical decimal OS text');
  }
  if (!isOsText(buyerMandateCapOs)) throw new OperationError('buyer_mandate_cap_invalid', 'native payment needs buyerMandateCapOs as canonical decimal OS text');
  return Object.freeze({ payFeeOs: BigInt(receiptFeeCeilings.payFeeCeilingOs), anchorFeeOs: BigInt(receiptFeeCeilings.anchorFeeCeilingOs), capOs: BigInt(buyerMandateCapOs) });
}
// A copy of the receipt when it is exactly the two members, canonical, and names this Agreement; otherwise null.
function boundSellerReceipt(receipt, agreementHash) {
  if (!hasExactly(receipt, SELLER_RECEIPT_NAMES) || !AGREEMENT_HASH_TEXT.test(receipt.agreementHash) || receipt.agreementHash !== agreementHash || !isOsText(receipt.reservedMaximumOs)) return null;
  return { agreementHash: receipt.agreementHash, reservedMaximumOs: receipt.reservedMaximumOs };
}

// The anchor write record: the buyer's Agreement CREATE as a protocol purchase saves it at prepare, before any signature. Its
// id names the intended write; it is not evidence the CREATE was sent or used the nonce read at prepare.
const ANCHOR_WRITE_KIND = 'agreement-create';
const ANCHOR_WRITE_NAMES = ['expectedNonce', 'from', 'jobId', 'kind', 'network', 'nonceFence', 'reservedWriteId'];
const ANCHOR_WRITE_ID_TEXT = /^[0-9a-f]{64}$/;
const anchorWriteUnsaved = () => new OperationError('anchor_write_unsaved', 'the operation is not a protocol purchase with a saved anchor write record');
const anchorWriteInvalid = (member) => new OperationError('anchor_write_invalid', `the saved anchor write record's ${member} does not match this purchase`, { member });

/**
 * buildAnchorWrite({network,from,nonceFence,jobId}) returns the frozen anchor write record a protocol purchase saves at prepare:
 * {kind:'agreement-create',network,from,nonceFence,expectedNonce:nonceFence+1,jobId,reservedWriteId}, where reservedWriteId is
 * the payloadHash of the other six members. It reads, writes and signs nothing.
 */
export function buildAnchorWrite({ network, from, nonceFence, jobId }) {
  const members = { kind: ANCHOR_WRITE_KIND, network, from, nonceFence, expectedNonce: nonceFence + 1, jobId };
  return Object.freeze({ ...members, reservedWriteId: payloadHash(members) });
}

// Refuses anchor_write_invalid, naming the member, unless the record is exactly what buildAnchorWrite returns for these terms.
function assertAnchorWriteMatches(record, terms) {
  if (!hasExactly(record, ANCHOR_WRITE_NAMES)) throw anchorWriteInvalid('member list');
  if (record.kind !== ANCHOR_WRITE_KIND) throw anchorWriteInvalid('kind');
  if (record.network !== terms.network) throw anchorWriteInvalid('network');
  if (record.from !== terms.buyer.wallet) throw anchorWriteInvalid('from');
  if (record.jobId !== terms.protocol.jobId) throw anchorWriteInvalid('jobId');
  if (!Number.isSafeInteger(record.nonceFence) || record.nonceFence < 0) throw anchorWriteInvalid('nonceFence');
  if (!Number.isSafeInteger(record.expectedNonce) || record.expectedNonce !== record.nonceFence + 1) throw anchorWriteInvalid('expectedNonce');
  if (!ANCHOR_WRITE_ID_TEXT.test(record.reservedWriteId) || record.reservedWriteId !== buildAnchorWrite(record).reservedWriteId) throw anchorWriteInvalid('reservedWriteId');
}

/**
 * readAnchorReservedWriteId(operation) returns the reservedWriteId (64 lowercase hex) of the anchor write record a protocol purchase
 * saved at prepare, for an operation as the operations store's get returns it. It throws OperationError(anchor_write_unsaved) for a
 * missing operation, one that is not a protocol purchase, or one with no saved record, and OperationError(anchor_write_invalid) when
 * the record is not exactly the one prepare builds for the operation's network, buyer wallet and job id (details.member names the
 * member). It reads nothing else and writes nothing.
 */
export function readAnchorReservedWriteId(operation) {
  const terms = operation?.terms;
  if (operation?.kind !== 'purchase' || !isRecord(terms) || typeof terms.network !== 'string' || typeof terms.buyer?.wallet !== 'string'
    || typeof terms.protocol?.jobId !== 'string') throw anchorWriteUnsaved();
  const record = operation.state?.protocol?.anchorWrite;
  if (record === undefined || record === null) throw anchorWriteUnsaved();
  assertAnchorWriteMatches(record, terms);
  return record.reservedWriteId;
}

// One line per stage; the layers below keep transfer, DACS purchase evidence,
// delivery, completed copies and human acceptance apart.
export const STAGE_HELP = {
  suspended: 'The seller or this host stopped work on this purchase, so retries are suspended and the outcome stays unknown. Readback still works. To resume, call protocolRecheck with resumeSuspensionId set to the suspension id shown here; admission is checked again first. Do not pay again.',
  'suspended-ended': 'The seller or this host stopped work on this purchase after it ended. A payment already sent can still land, so the outcome stays unknown. Readback still works. Nothing can be resumed. Do not pay again.',
  identity: 'Open the approval link: approve the seller session delegation, then present your wallet identity over the seller\'s challenge to start the DACS Agreement. Nothing is signed for payment and nothing is paid at this step.',
  'agreement-signing': 'Sign the Agreement and its anchor authorization in your wallet (approval link). Nothing is paid at this step.',
  'agreement-anchored': 'Both parties signed the Agreement and it is anchored, but the seller\'s finalized commitment has not been read back yet. Payment is not possible before that; re-open the approval link or call verify_deal to re-check.',
  committed: 'The seller\'s finalized commitment was read back independently of the seller. Approve the payment to the committed payee and amount in the approval link.',
  'awaiting-claim': 'The transfer was observed (one RPC node, tuple-only), but the seller has not yet verified the payment claim. Call verify_deal to retry the claim with the same transaction; never pay again.',
  'delivered-evidence-pending': 'Delivered. The payment record is being written. Do not pay again.',
  'payment-evidenced': 'DACS-4 payment evidence from the seller verifies at the canonical address for your transaction, block and amount. Delivery is not verified yet; call verify_deal to re-check.',
  'delivery-ready': 'The purchased report and its seller-written canonical SR-2 receipt verify. Delivery evidence publication and completed DACS-5 copies remain unfinished; do not pay again.',
  delivered: 'Payment evidence and the delivered test report verify. The completed bundle is not signed yet; call verify_deal to request it.',
  'awaiting-countersignature': 'Payment evidence and delivery verify. Review and counter-sign the completed DACS-5 bundle in your wallet (approval link). Your signature records protocol completion, not satisfaction with the service.',
  completed: 'DACS purchase evidenced, test report delivered, and both completed DACS-5 copies verified. Explicit source-pinned observations only; Vet not performed, finality not independently established, and no human acceptance is recorded.',
  'bootstrap-failed': 'The purchase bootstrap ended. Start a new purchase to try again, with a new job, seller challenge and wallet delegation. The earlier attempt may have done seller work.',
  'agreement-rejected': 'The DACS Agreement was refused or could not be bound to these terms. Nothing was paid.',
  'claim-rejected': 'Your transfer was observed, but the seller refused the payment claim. Do not pay again; keep the transaction hash.',
  'evidence-rejected': 'The seller\'s DACS-4 payment evidence does not verify for your transaction. Do not pay again; this is recorded as a failed DACS purchase step.',
  'delivery-rejected': 'Payment evidence verifies, but the delivered report or its delivery evidence does not. Do not pay again.',
  'bundle-rejected': 'Payment and delivery verify, but the completed bundle copies do not (missing, invalid or divergent). Nothing more was signed.',
};

const ACCEPTED = new Set(['delivered-evidence-pending', 'committed', 'awaiting-claim', 'payment-evidenced', 'delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'claim-rejected', 'evidence-rejected', 'delivery-rejected', 'bundle-rejected']);

const COUNTERSIGNED_HELP = 'Your counter-signature is saved and the buyer copy write was sent once. It is only read back, never sent again, and nothing more is signed. Call verify_deal, or re-check in the approval link, to read it back and finish the copy exchange.';

const CLAIMED_CREATE_HELP = 'The one request for this Agreement CREATE was made and is never made again: the CREATE is only read back, from your wallet\'s record and the source-pinned chain. If the seller refuses the Agreement, cancel this purchase and then re-check it: that frees your wallet once the CREATE is found on the chain and verified or its failure is proven. A CREATE that failed in a block counts as proven only while the node reports the rule that it never applies a hash of a confirmed block again; until then the wallet stays held. A later account number alone proves nothing. If your wallet never signed the CREATE, call retireUnsentAgreementPlan after the purchase ends. Nothing is paid at this step.';

// Only a buyer copy reference saved from an authenticated readback counts.
// Older checks saved it from the write acknowledgement alone, so a completed
// purchase saved that way reads as counter-signed and awaiting the readback
// until a re-check authenticates the copy.
const buyerCopyReadBack = (p) => p?.bundle?.buyerCopyReadBack === true;
const shownStage = (p) => (p?.stage === 'completed' && !buyerCopyReadBack(p) ? 'awaiting-countersignature' : p?.stage);

// The stages that say more of a paid purchase than that its delivery is not confirmed: the delivery itself, or a part that was refused.
const PAID_REFUSED = new Set(['claim-rejected', 'evidence-rejected', 'delivery-rejected']);
// Whether the purchase's payment was withheld by the seller and its capability, the window to resume it, has ended at `time`.
const suspensionOver = (p, time) => p.sellerSuspension.cause === EXPLICIT_RESUME_REQUIRED && !(p.sessionCommandCapability?.expiresAt > time);
// What happens to a paid order whose seller cannot write on chain; the seller's own words are never shown.
const SELLER_CANNOT_WRITE = 'the seller has recorded your payment and keeps the order, but its deployment record does not let it write on chain now; it delivers once it runs with a current record, so ask again later';
// Whether the seller answered the last check so. A later check that got no such answer has another reason.
const sellerCannotWrite = ({ nativeEvidence, attempts }) => nativeEvidence?.anchorError?.code === 'deployment_unqualified' && attempts?.at(-1)?.reason === nativeEvidence.reason;

// Until the Agreement is anchored its deadline belongs to the saved draft.
function sellerAskEnd(operation) {
  const p = operation.state.protocol, { scope, approvalSnapshot } = p.sessionBegin;
  return Math.min(Date.parse(operation.expiresAt), approvalSnapshot?.originalDeadline ?? Infinity, approvalSnapshot?.currentDeadline ?? Infinity,
    p.agreement?.artifact?.terms?.deadline ?? p.planned?.draft?.terms?.deadline ?? Infinity, scope.expiresAt, p.sessionCommandCapability?.expiresAt ?? Infinity);
}

const paymentHandedOut = p => p.nativePaymentLaneIssued || p.transfer || p.claim || p.paymentEvidence || p.nativeEvidence
  || p.stage === 'payment-observed' || (p.sessionBegin?.scope && routeEntries(p, DACS_SELLER_HTTP_PATHS.payments).length);

// A pending ask with the planned hash continues the same proposal wait. An answered entry supersedes the earlier ask.
function waitingForSeller(operation, paid, now) {
  const p = operation?.state?.protocol;
  if (!p?.sessionBegin?.scope || (!paid && !['agreement_pending', 'awaiting_approval', 'expired'].includes(operation.status))) return;
  const proposals = DACS_SELLER_HTTP_PATHS.proposals;
  const proposal = p.stage === 'agreement-signing' && routeEntries(p, proposals)[0]?.[1];
  const waiting = Object.entries(p.sellerRequests ?? {}).some(([key, record]) => {
    if (!record?.undecided || record.stage !== p.stage) return false;
    const entry = p.delegatedCommandHandoffs?.[key.slice('session:'.length)];
    if (entry?.route === proposals) return proposal?.stage === 'pending' && (entry === proposal || record.previousUndecided);
    return !entry || (entry.stage === 'pending' && routeEntries(p, entry.route)[0]?.[1] === entry);
  });
  if (!waiting && !(operation.status === 'expired' && proposal?.stage === 'pending' && p.signatures?.agreement && !p.walletAnchor)) return;
  if (!paid && paymentHandedOut(p)) return HANDED_OUT;
  if (!paid && p.stage === 'agreement-signing' && p.walletAnchorClaimed) return CLAIMED_CREATE_HELP;
  if (proposal && (!['agreement_pending', 'expired'].includes(operation.status) || p.proposalResult || p.agreementBinding || p.agreement || proposal.stage !== 'pending')) return;
  if (!waiting) return 'The approval window expired before payment approval.';
  if (operation.status === 'expired') return 'The approval window expired. This purchase ended unpaid.';
  const end = paid ? p.agreement?.artifact?.terms?.deadline ?? Date.parse(operation.expiresAt) : sellerAskEnd(operation);
  if (!Number.isSafeInteger(end) || end < 0 || end > 8640000000000000) return;
  const until = new Date(end).toISOString(), time = now();
  if (paid) return paidText(p, time >= end ? `the deadline ${until} has passed; ask again to check delivery` : `ask again to check delivery before the deadline ${until}`);
  if (!proposal) return `the seller has not confirmed the result; ${time >= end ? 'the request window closed at' : 'ask again until'} ${until}`;
  if (time >= Date.parse(operation.expiresAt)) return 'The order window expired. This purchase ended unpaid.';
  if (time >= end) return `The order window expired at ${until}. You can no longer ask the seller for this order. No payment was signed or sent, and nothing was paid. You can cancel the order now or wait for it to end automatically when approval expires at ${operation.expiresAt}.`;
  return `Waiting for the seller. No payment was signed or sent, and nothing was paid. You can ask again until ${until}.`;
}

function checkedPendingReport(operation, pending) {
  const report = pending?.delivery?.report;
  return report?.jobId && report.jobId === operation.terms.protocol.jobId && pending.settlementId && report.settlementId === pending.settlementId;
}

export function protocolStageHelp(operation, { now = () => Date.now(), approvalHeld } = {}) {
  if (isTwoSided(operation) && (approvalHeld ?? unmarkedApprovalHeld(operation))) return PAYMENT_UNCERTAIN_REASON;
  const p = operation?.state?.protocol, paid = operation?.status === 'settled_verified' && p && !serviceVerified(p.stage) && !PAID_REFUSED.has(p.stage);
  const signing = p?.stage === 'agreement-signing';
  const pendingProposal = signing && p.signatures?.agreement && !p.walletAnchor && !p.walletAnchorClaimed && p.sessionBegin?.scope
    && routeEntries(p, DACS_SELLER_HTTP_PATHS.proposals)[0]?.[1].stage === 'pending';
  if (!paid && (signing || p?.stage === 'agreement-rejected') && paymentHandedOut(p)) {
    return p.sellerSuspension && !ENDED_STATUSES.has(operation.status) ? STAGE_HELP.suspended : HANDED_OUT;
  }
  if (RETIRABLE_STATUSES.has(operation?.status) && (signing || p?.stage === 'agreement-rejected') && !p.notSaved) {
    if (p.walletAnchorFailure) return failedCreateHelp(p.walletAnchorFailure);
    if (pendingProposal && operation.status === 'cancelled') return 'This purchase was cancelled before payment approval.';
    const walletPlan = isOfflineWalletAgreement(operation) && (!p.sessionBegin || p.agreementBinding);
    if (walletPlan || p.walletAnchor !== undefined || p.walletAnchorReceipt) return endedCreateHelp(p);
    // Expired session proposals retain the saved request and CREATE readback instructions below.
    if (!(operation.status === 'expired' && p.sessionBegin) && (signing || p.walletAnchorClaimed)) return endedCreateHelp(p);
  }
  if (operation?.status === 'expired' && p?.sessionBegin) return waitingForSeller(operation, false, now) ?? null;
  const action = paid && p.sellerSuspension && resumeGuidance(p, now(), sellerSessionEnd);
  if (action) return action;
  if (paid && p.sellerSuspension && suspensionOver(p, now())) return paidText(p);
  if ((!paid && p?.walletAnchorFailure) || p?.sellerSuspension) return !paid && p.walletAnchorFailure ? failedCreateHelp(p.walletAnchorFailure) : STAGE_HELP[PAYMENT_CAN_LAND_STATUSES.has(operation.status) ? 'suspended-ended' : 'suspended'];
  const notSaved = operation?.state?.protocol?.notSaved;
  if (notSaved) return `This check's result was not saved: another check saved newer progress for this purchase first (saved step: ${notSaved.savedStage ?? 'unset'}). Call verify_deal again, or re-check in the approval link, to read the saved state.`;
  if (p?.stage === 'delivered-evidence-pending' && operation.terms?.protocol?.partyCheck === 'two-sided') {
    if (!paid) return null;
    const pending = p.deliveredPending;
    if (checkedPendingReport(operation, pending)) {
      return pending.evidenceDiffers === true
        ? 'Delivered, evidence differs. The purchase remains open. Do not pay again.'
        : 'Delivered. The payment record is pending. We cannot tell whether it is being written. Do not pay again.';
    }
  }
  const hold = paid && (sellerCannotWrite(p) ? SELLER_CANNOT_WRITE : lastHoldText(p));
  if (hold) return paidText(p, hold);
  if (paid && pendingPaymentId(operation, now())) return paidText(p, 'check again or call protocolRecheck with the displayed resumeSuspensionId to ask the seller to resume delivery');
  const waiting = waitingForSeller(operation, paid, now);
  if (waiting) return waiting;
  if (paid) return paidText(p);
  const expired = isTwoSided(operation) && expiredChallengeHelp(operation);
  if (expired) return expired;
  if (shownStage(operation?.state?.protocol) === 'awaiting-countersignature' && operation.state.protocol.bundle?.buyerSignature) return COUNTERSIGNED_HELP;
  if (pendingProposal && operation.status === 'agreement_pending') return 'Your Agreement signature is saved, the seller’s answer is still pending and nothing was paid, so use “Re-check DACS steps” or call verify_deal on this purchase.';
  if (p?.stage === 'agreement-signing' && p.walletAnchorClaimed === true) return CLAIMED_CREATE_HELP;
  if (p?.stage === 'seller-committed' && ['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(operation.status)) return openPaymentHelp(operation) ?? PURCHASE_STATUS_HELP[operation.status];
  if(operation.terms?.protocol?.transportBinding?.source==='devnet-agreement-transport/v1'){
    if(operation.state?.protocol?.stage==='payment-observed')return 'One source-pinned RPC reports the approved native DEM tuple. The Agreement and seller commitment CREATEs used the same explicit transport. Finality is not independently established; unknown writes are readback-only and no payment is resent.';
    if(operation.state?.protocol?.stage==='seller-committed')return 'The two-party signed Agreement and seller FinalityCommitmentRecord both verify on the explicit source-pinned transport. Separately approve the exact native DEM debit; one-node inclusion is not independent finality.';
    if(operation.state?.protocol?.stage==='agreement-signing')return 'Sign the original Agreement, then separately approve its exact CREATE, source pin and full wallet debit. A retained issued/unknown write is readback-only; no identity or publication writes are enabled.';
    if(operation.state?.protocol?.stage==='agreement-anchored')return 'The exact native Agreement CREATE and source-pinned single-node readback verify. Awaiting the seller FinalityCommitmentRecord CREATE on that same source; payment remains held until its fresh readback verifies.';
  }
  const notice = deliveryNotice(operation);
  if (notice) return notice;
  if (isOfflineWalletAgreement(operation)) {
    if (usesNativePaymentEvidence(operation) && operation.state?.protocol?.stage === 'delivered') return 'The purchased report, payment evidence and delivery evidence verify on fresh native readback. DACS-5 bundle finalization remains deferred; do not pay again.';
    if (usesNativePaymentEvidence(operation) && operation.state?.protocol?.stage === 'delivery-ready' && operation.state.protocol.delivery?.evidenceHold) return operation.state.protocol.delivery.evidenceHold.status === 'rejected'
      ? 'The purchased report (delivery.report) and its seller-written receipt verify. The seller\'s delivery evidence did not verify (delivery.evidenceHold), so delivered is not claimed. Do not pay again.'
      : 'The purchased report (delivery.report) and its seller-written receipt verify. The seller\'s delivery evidence has not read back yet (delivery.evidenceHold); verify_deal re-checks it. Do not pay again.';
    if (usesNativePaymentEvidence(operation) && operation.state?.protocol?.stage === 'delivery-ready') return STAGE_HELP['delivery-ready'];
    if (usesNativePaymentEvidence(operation) && operation.state?.protocol?.nativeEvidence) return 'An opt-in claim was requested for the same native payment. Only fresh native evidence readback plus the pinned SDK verifier can establish payment evidence on the explicit source-pinned transport (a single-node view). The SDK bft-final label is not independent chain finality. Any missing/unknown anchor is readback-only; never pay again. Delivery remains pending unless an authenticated delivery-ready result is present.';
    if (usesNativeAgreementPayment(operation) && operation.state?.protocol?.stage === 'seller-committed') return 'Your native SR-2 Agreement and seller commitment verify on the source-pinned transport. Separately approve the exact native DEM payment. The handoff is issued once; unknown outcomes are readback-only. One-node inclusion is not independent finality.';
    if (usesNativeAgreementPaymentProfile(operation) && operation.state?.protocol?.stage === 'payment-observed') return 'One source-pinned RPC reports the approved native DEM tuple in its reserved nonce slot. Unknown outcomes are readback-only; do not pay again. Independent finality and completion are not established.';
    if (operation.state?.protocol?.stage === 'agreement-anchored') return 'The buyer-wallet-approved Agreement CREATE and source-pinned native readback verify. Awaiting authenticated seller commitment and context; payment remains held.';
    if (operation.state?.protocol?.stage === 'agreement-signing') return 'Sign the Agreement, then approve its exact storage CREATE, source pin and network debit in the packaged wallet. Payment remains held. A pending write is resumed by readback only.';
    if (operation.state?.protocol?.stage === 'seller-committed') return 'The native Agreement CREATE and seller commitment verify on the explicit source-pinned transport. Independent finality and completion are not established.';
  }
  return STAGE_HELP[operation?.state?.protocol?.stage] ?? null;
}

// Approval binding additions: the wallet-signed approval names the job, the
// Agreement and the read-back commitment record (present once committed).
export function protocolApprovalFields(operation) {
  const p = operation?.state?.protocol;
  if (!operation?.terms?.protocol || !p?.commitment) return {};
  return {
    'dacs-job': operation.terms.protocol.jobId,
    'dacs-agreement': p.agreement.hash,
    'dacs-commitment': p.commitment.contentHash,
    'dacs-commitment-signer': p.commitment.signer,
  };
}

// A paid buyer may name the latest undecided report to request a signed state read. The report proves no suspension.
function pendingPaymentId(row, time) {
  const p = row?.state?.protocol;
  if (row?.status !== 'settled_verified' || p?.sellerSuspension || !p?.sessionBegin?.scope || !(p.sessionCommandCapability?.expiresAt > time)) return;
  const [id, entry] = routeEntries(p, DACS_SELLER_HTTP_PATHS.payments)[0] ?? [], [, head] = resumeHead(p) ?? [];
  if (entry && !entry.resumeOf && unanswered(entry) && p.sellerRequests?.[sessionRequestKey(id)]?.undecided && !(head && (unanswered(head) || head.refusedUnsent))) return id;
}

const lateResume = (p, time) => {
  const match = pendingResume(p, time);
  return match && time >= sellerSessionEnd(p) ? match : null;
};

// Pure status projection for MCP and the portal (no network). A view marked
// notSaved is one check's own result that lost to newer saved progress: its
// fields describe that check only, and it offers nothing to sign.
export function protocolView(operation, deadlineOptions = {}) {
  const p = operation?.state?.protocol;
  if (!operation?.terms?.protocol || !p) return null;
  const stage = shownStage(p), resumeSuspensionId = pendingPaymentId(operation, (deadlineOptions.now ?? Date.now)());
  const notSaved = p.notSaved ?? null;
  const deliveryDeadline = deliveryDeadlineView(operation, deadlineOptions);
  const reached = (...stages) => stages.includes(stage);
  // Delivery is a current projection, not an audit-history field. A later
  // unsuccessful fresh read downgrades the stage and must make any retained
  // legacy bytes non-projectable even before a repaired reducer rewrites them.
  const currentDelivery = reached('delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bundle-rejected') ? p.delivery : null;
  return {
    profile: operation.terms.protocol.profile,
    jobId: operation.terms.protocol.jobId,
    ...(operation.terms.protocol.partyCheck === 'two-sided' ? { vet: p.vet ?? { buyerAboutSeller: { result: 'absent' }, sellerAboutBuyer: { result: 'absent' } } } : {}),
    orchestration: operation.terms.protocol.orchestration,
    sellerAgent: operation.terms.protocol.sellerAgent,
    substrate: operation.terms.protocol.substrate,
    stage,
    revision: p.revision ?? 0,
    ...(p.sellerSuspension ? { sellerSuspension: p.sellerSuspension } : resumeSuspensionId ? { resumeSuspensionId } : {}),
    ...(notSaved ? { notSaved: { savedRevision: notSaved.savedRevision, savedStage: notSaved.savedStage } } : {}),
    next: protocolStageHelp(operation, deadlineOptions),
    agreement: p.agreement ? { hash: p.agreement.hash, ref: p.agreement.ref, ...p.agreement.terms, ...(isOfflineWalletAgreement(operation) ? { anchorReceipt: p.agreement.anchorReceipt, nativeAddress: p.agreement.anchorReceipt?.nativeAddress } : {}) } : null,
    commitment: p.commitment ?? null,
    claim: p.claim ?? null,
    paymentEvidence: p.paymentEvidence ?? null,
    ...(stage === 'delivered-evidence-pending' && p.deliveredPending ? { deliveredPending: {
      delivery: p.deliveredPending.delivery, evidenceAddress: p.deliveredPending.evidenceAddress, evidenceHash: p.deliveredPending.evidenceHash,
      settlementId: p.deliveredPending.settlementId, retryAt: p.deliveredPending.retryAt, evidenceDiffers: p.deliveredPending.evidenceDiffers,
    } } : {}),
    ...(deliveryDeadline ? { deliveryDeadline } : {}),
    ...(p.nativeEvidence ? { nativeEvidence: p.nativeEvidence } : {}),
    delivery: currentDelivery ? { status: currentDelivery.status, fulfilmentId: currentDelivery.fulfilmentId, deliverableRef: currentDelivery.deliverableRef,
      anchorReceipt: currentDelivery.anchorReceipt, evidenceRef: currentDelivery.evidenceRef, evidenceHash: currentDelivery.evidenceHash,
      evidencePublication: currentDelivery.evidencePublication, evidenceReceipt:currentDelivery.evidenceReceipt, ...(currentDelivery.evidenceHold ? { evidenceHold: currentDelivery.evidenceHold } : {}), payloadHash: currentDelivery.payloadHash, deliveredAt: currentDelivery.deliveredAt, substrate:currentDelivery.substrate, report: currentDelivery.report } : null,
    bundle: p.bundle ? { bundleHash: p.bundle.bundleHash, finalisedAt: p.bundle.finalisedAt, buyerCopy: buyerCopyReadBack(p) ? p.bundle.buyerCopyRef : null, sellerCopy: p.bundle.sellerCopyRef ?? null, counterSigned: Boolean(p.bundle.buyerSignature), message: stage === 'awaiting-countersignature' && !notSaved && !p.bundle.buyerSignature ? p.bundle.message : undefined } : null,
    layers: {
      transfer: operation.status === 'settled_verified' ? 'observed-by-one-rpc-tuple-only' : 'not-observed',
      dacsPurchase: reached('payment-evidenced', 'delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'delivery-rejected', 'bundle-rejected') ? 'payment-evidence-verified' : 'not-evidenced',
      service: serviceVerified(stage) || (operation.terms.protocol?.partyCheck === 'two-sided' && stage === 'delivered-evidence-pending' && operation.status === 'settled_verified' && checkedPendingReport(operation, p.deliveredPending))
        ? 'test-report-delivered-and-verified' : operation.status === 'settled_verified' ? 'not-confirmed' : 'not-delivered',
      completedCopies: stage === 'completed' ? 'both-copies-verified' : 'not-exchanged',
      humanAcceptance: 'not-recorded',
    },
    limits: { ...(usesDemDeliveryContext(operation) ? DEM_DELIVERY_CONTEXT_LIMITS : usesAgreementContext(operation) ? OPERATOR_CONTEXT_LIMITS : OFFLINE_AGREEMENT_LIMITS),
      ...(usesSellerSr2Commitment(operation) ? sellerSr2CommitmentLimits(operation) : {}),
      ...(usesNativeAgreementPaymentProfile(operation) ? { payment: 'normal-exact-approval; one-time native handoff; explicit source-pinned transport', bundleFinalization: 'held' } : {}),
      ...(operation.terms.protocol.transportBinding?.source==='devnet-agreement-transport/v1' ? {substrate:operation.terms.protocol.sellerCommitment===DEVNET_NATIVE_COMMITMENT_MARKER?'native signed Listing/Vet/Agreement/commitment/payment evidence/deliverable CREATEs on one explicit source transport':'native Agreement CREATE and DEM transfer on explicit source-pinned transport; authenticated seller commitment read separately',wallet:'same-origin packaged SDK; exact independent source binding and normal approval',agreementAnchor:'native CREATE; exact original signed projection/executed content/native/block membership verified',payment:'normal-exact-approval; durable one-send native DEM; unknown readback-only',finality:'not-established; single-node inclusion is not validator-quorum evidence'}:{}),
      ...(usesDemDeliveryContext(operation) ? { vet: DEM_DELIVERY_CONTEXT_LIMITS.vet, agreementContext: DEM_DELIVERY_CONTEXT_LIMITS.agreementContext,
        bundleFinalization: stage==='delivered'?'DACS-5 finalization deferred':DEM_DELIVERY_CONTEXT_LIMITS.bundleFinalization,
        delivery: usesNativeDemDelivery(operation)?'authenticated SDK delivery-ready via seller packaged-wallet native CREATE and fresh buyer native readback; live Node2 authority/finality not established':'authenticated SDK delivery-ready on loopback SR-2; source-native live Node2 delivery is not established' } : {}) },
    ...(usesNativeAgreementPaymentProfile(operation) ? { nativePayment: { delivery: 'one-time; no reissue', observation: 'single-rpc-tuple-only', subsequentProtocol: deliveryNotice(operation) ?? (usesNativePaymentEvidence(operation) ? (stage === 'delivered' ? 'delivery evidence read back; DACS-5 completion deferred' : stage === 'delivery-ready' ? (p.delivery?.evidenceHold ? 'SDK durable fulfilment delivery-ready; delivery evidence readback pending or held; DACS5 completion deferred' : 'SDK durable fulfilment delivery-ready; evidence publication/DACS5 completion deferred') : 'opt-in-SDK-claim-attempt; native-evidence-readback-required; delivery pending') : 'claims/delivery/completion-held') } } : {}),
    ...(p.agreementContext ? { agreementContext: { source: p.agreementContext.source, authority: p.agreementContext.authority } } : {}),
    ...(p.storageGap ? { storageGap: p.storageGap } : {}),
    lastAttempt: p.attempts?.at(-1) ?? null,
  };
}

// A protocol save whose caller read an older revision than the stored one.
// Nothing was saved; `operation` is the caller's own view, marked notSaved.
export class StaleProtocolCheck extends OperationError {
  constructor(operation) {
    super('protocol_check_stale', 'another check saved newer progress for this purchase first; this check was not saved');
    this.operation = publicPurchase(operation);
  }
}
class StaleRequestRecords extends StaleProtocolCheck {}

// Public projections describe saved protocol state without offering actions.
export function diagnosticProtocolView(operation, options = {}) {
  const view = protocolView(operation, options);
  return view ? projectDiagnostic({ ...view, historical: true,
    next: 'Stored protocol state is historical. Purchase actions are held; public readback cannot establish settlement or delivery.' }) : null;
}

// DC-CW12: the synchronous plan-flight readers, keyed by the protocol object the
// purchase service was given. Module-private, so nothing outside the package can register one.
const flightReaders = new WeakMap();
export const journalOf = protocol => flightReaders.get(protocol)?.journal;
export const unpaidProofOf = protocol => flightReaders.get(protocol)?.provenUnpaid;
/** checksBothSides(protocol) returns whether the host built that protocol with the two-sided check, also when it can only read. Package-internal. */
export const checksBothSides = protocol => flightReaders.get(protocol)?.checksBothSides === true;

/** requirePurchasePolicy(protocol) refuses to go on to the payment of a two-sided purchase unless the check this protocol was built with has an approved policy. An object that this package did not build has none to ask. Package-internal. */
export const requirePurchasePolicy = protocol => { flightReaders.get(protocol)?.requirePolicy(); };
export const buyerAdoptionOf = protocol => flightReaders.get(protocol)?.buyerAdoption?.();
/** Whether this build can start a price talk at all. A command asks this first, so it can say so before it opens a wallet. */
export const priceTalksOn = () => BUYER_TALKS;
export const buyerTalkOf = protocol => flightReaders.get(protocol)?.buyerTalk;
export const buyerEntryOf = protocol => flightReaders.get(protocol)?.negotiationEntry;
export const buyerChecksOf = protocol => flightReaders.get(protocol)?.buyerChecks;
export const buyerCommandsOf = protocol => flightReaders.get(protocol)?.buyerCommands;
export const rfqPaymentLaneOf = protocol => flightReaders.get(protocol)?.rfqPaymentLane;
// Only the negotiated payment host, which already holds both payer locks, passes this.
const PAYER_HELD = Symbol('payer locks held');
export const paidOrderOf = protocol => flightReaders.get(protocol)?.paidOrder;
/** settlementRuleOf(protocol, operation, info, options) says whether the node shows l2psSettlement in force on the signed genesis: 'active', 'missing' (a clear no) or 'unread'. `info` is the answer an earlier step read; without it the node is asked once. An object that this package did not build has no node to ask. Package-internal. */
export const settlementRuleOf = (protocol, ...args) => flightReaders.get(protocol)?.settlementRule(...args) ?? 'active';

/** registerPlanFlightReader(publicProtocol, internalProtocol) lets the purchase service read `internalProtocol`'s synchronous plan-flight state through the public object. Returns undefined. */
export function registerPlanFlightReader(publicProtocol, internalProtocol) {
  sharePaymentLane(publicProtocol, internalProtocol);
  flightReaders.set(publicProtocol, flightReaders.get(internalProtocol));
}

/** planRunningOf(protocol, operation) returns true while this process runs the purchase's plan step. It is false for any object that is neither an internal protocol object nor a registered public one. It never returns a Promise and never throws for an unknown object. */
export function planRunningOf(protocol, operation) {
  return flightReaders.get(protocol)?.planRunning(operation) === true;
}
const approvalTime = (row, db, now) => row.terms.protocol?.partyCheck === 'two-sided' ? paymentClock(db, now) : now();
const changedApproval = () => new OperationError('approval_scope_changed', 'this purchase was approved under other values than this program has, or it was saved without them, so no payment was started; nothing was signed or sent. Cancel it and prepare a new purchase');
function approvalReader(protocol, operation) {
  const reader = flightReaders.get(protocol);
  if (!reader && operation.status === 'awaiting_approval' && operation.terms.protocol?.sellerTransport?.delegation) throw changedApproval();
  if (!reader && separateStart(operation) && operation.terms.protocol?.partyCheck === 'two-sided') throw new OperationError('approval_scope_changed', 'The approved values cannot be checked. Restore the approved connection to continue.');
  return reader;
}
/** approvalRenewalOf(protocol, operation, challengeId) returns null unless this program needs the buyer's fresh approval to go on. Without a challenge id it returns the line that approval signs; with the consumed one's id it saves this program as the purchase's holder and returns the saved row. */
export const approvalRenewalOf = (protocol, operation, challengeId) => approvalReader(protocol, operation)?.approvalRenewal(operation, challengeId) ?? null;
/** continuationOf(protocol, operation, challengeId) is the same for a two-sided purchase, whose request to go on names no payment: without a challenge id it returns that request's `{ connection, until }`. It returns null for every other purchase. */
export const continuationOf = (protocol, operation, challengeId) => approvalReader(protocol, operation)?.continuation(operation, challengeId) ?? null;
/** checkedRenewalOf(protocol, operation) resolves what approvalRenewalOf returns without a challenge id. Rejects approval_scope_changed when this program does not have the approved values. It waits, so no transaction may be open. Package-internal. */
export const checkedRenewalOf = async (protocol, operation) => await approvalReader(protocol, operation)?.checkedRenewal(operation) ?? null;
export const restartReaderOf = protocol => flightReaders.get(protocol)?.restart;
/** What the purchase service's own buyer cancel passes to `cancelNativePayment`; only with it is a payment ever closed. Package-internal. */
export const BUYER_CANCEL = Symbol('buyer-cancel');
/** closesPayments(protocol) returns whether the host gave that protocol its action that closes a payment its relay began. Package-internal. */
export const closesPayments = (protocol) => flightReaders.get(protocol)?.closesPayments === true;
/** earlierHandoffOf(protocol, operation) resolves what the wallet's own store knows of a payment already handed out for that order (readEarlierHandoff), or null without a native payment source. Package-internal. */
export const earlierHandoffOf = async (protocol, operation) => (await flightReaders.get(protocol)?.earlierHandoff(operation)) ?? null;
/** closeUncalledOf(protocol, operation, handedHash) resolves true once the wallet's own store closed that payment before any key call (closeUncalledPayment). Package-internal. */
export const closeUncalledOf = async (protocol, operation, handedHash) => (await flightReaders.get(protocol)?.closeUncalled(operation, handedHash)) === true;
// The final check of each closed payment, by the very result cancelNativePayment returned; nothing else can stand for it.
const closedPayments = new WeakMap();
/**
 * finishPaymentClose(held, { operation, coordinates, events }) confirms, inside the caller's status transaction, that `held` is a
 * payment closed here, or one its relay never took, and that the rows read in that transaction still name it, and asks the host once more. Synchronous, returns
 * undefined, and throws for anything else. Package-internal.
 */
export function finishPaymentClose(held, rows) {
  const finish = closedPayments.get(held);
  if (!finish) throw new OperationError('payment_recovery_uncertain', 'nothing shows that this payment was closed; its wallet stays held');
  finish(rows);
}

// Stored seller requests (DC-CW5): the transport and records share one closed route policy.
const REPLAY_STAGES = new Set(['delivered-evidence-pending', 'agreement-anchored', 'seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held', 'delivery-ready', 'delivery-rejected', 'delivered']);
const UNSTARTED_CLASSES = new Set([SELLER_ANSWER_CLASS.NOT_STARTED, SELLER_ANSWER_CLASS.NOT_SENT]);
const CLOSED_APPROVAL = new Set(['approval_missing', 'approval_withdrawn', 'approval_terminal', 'approval_unreadable']);
const APPROVAL_FIELDS = ['current', 'purchaseId', 'buyer', 'binding', 'signedDelegation', 'rev', 'originalDeadline',
  'currentDeadline', 'approvedAt', 'approvedAmountOs', 'terminal', 'withdrawn'];
const digestString = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const nonempty = value => typeof value === 'string' && value.length > 0;
const amountOs = value => typeof value === 'string' && OS_INTEGER.test(value);
const validPair = pair => isRecord(pair?.payload) && nonempty(pair.signature);
const approvalError = (code, cause) => new OperationError(code, NOT_AUTHORIZED, undefined, { cause });
// The approval check's refusal `error` as the buyer reads it: of a paid purchase it says that it is paid and why it is held.
const approvalRefusal = ({ status }, error) => (status === 'settled_verified' && error?.message === NOT_AUTHORIZED
  ? new OperationError(error.code, approvalHoldText(error.code), undefined, { cause: error.cause }) : error);
const scopeRefusal = (row, saved, changed) => (changed && row.status === 'agreement_pending' && (saved.valuesDigest === undefined || saved.holder === undefined)
  ? new OperationError('approval_scope_changed', 'this purchase was saved without restart comparison values, so it cannot go on after a restart; nothing was sent by this request')
  : approvalError('approval_scope_changed'));
const unreadable = cause => approvalError('approval_unreadable', cause);

function readApproval(read, id, fields) {
  let answer;
  try { answer = read(id); } catch (cause) { throw unreadable(cause); }
  if (answer instanceof Promise) void answer.catch(() => {});
  if (exactKeys(answer, ['current', 'code']) && answer.current === false && CLOSED_APPROVAL.has(answer.code)) throw approvalError(answer.code);
  if (!exactKeys(answer, fields) || answer.current !== true) throw unreadable(answer);
  return answer;
}

export function purchaseTimes(db, ops, row, time) {
  if (!['agreement_pending', 'awaiting_approval', 'approved'].includes(row.status)) return [time, time];
  const p = row.state.protocol, approval = db.prepare('SELECT approved_at, challenge_id FROM approvals WHERE operation_id = ?').get(row.id);
  const stamp = (value = time) => Number.isSafeInteger(value) ? value : NaN;
  let latest = Math.max(time, approvalDate(row.createdAt), approvalDate(row.updatedAt), approval ? approvalDate(approval.approved_at) : time,
    stamp(p?.challengeScope?.generatedAt), stamp(p?.sessionBegin?.challengeScope?.generatedAt), stamp(p?.sessionBegin?.approvalSnapshot?.approved?.approvedAt), stamp(p?.sessionDelegation?.payload?.notBefore)), sinceApproval = latest;
  const challengeTimes = db.prepare("SELECT c.issued_at, c.consumed_at FROM operations o JOIN challenges c ON c.consumed_by = ? OR CASE WHEN c.account_id = o.account_id THEN json_extract(c.binding, '$.operation') END = o.id WHERE o.id = ?");
  for (const c of challengeTimes.all(row.id, row.id)) latest = Math.max(latest, approvalDate(c.issued_at), c.consumed_at === null ? time : approvalDate(c.consumed_at));
  for (const { at, type, data } of ops.history(row.id)) {
    sinceApproval = Math.max(approval && type === 'approved' && data.challengeId === approval.challenge_id ? Math.max(time, approvalDate(approval.approved_at)) : sinceApproval, approvalDate(at), stamp(data.paymentTime));
    latest = Math.max(latest, sinceApproval);
  }
  if (!Number.isSafeInteger(latest)) throw new OperationError('approval_unreadable', 'the saved purchase time is unreadable');
  return [latest, sinceApproval];
}
/** Returns the milliseconds of a saved approval date, exactly as `Date.toISOString()` writes one. Throws OperationError approval_unreadable for any other value. */
export function approvalDate(value) {
  const ms = Date.parse(value);
  if (typeof value !== 'string' || !Number.isSafeInteger(ms) || new Date(ms).toISOString() !== value) throw unreadable(value);
  return ms;
}

/**
 * The ends of the approval, including the Agreement deadline once the Agreement is saved.
 * Every entry must be a whole number of milliseconds.
 */
export function approvalEnds(operation) {
  const { terms, state, expiresAt } = operation;
  const dated = (value) => { try { return approvalDate(value); } catch { return null; } }, p = state?.protocol;
  if (isRange(operation)) return [rangeApprovalEnd(p, dated(terms.approvalExpiresAt), dated(expiresAt)),
    ...(p.agreement ? [p.agreement.terms?.deadline] : [])];
  return [dated(terms.approvalExpiresAt), dated(expiresAt),
    ...(terms.protocol?.partyCheck === 'two-sided' && p?.agreement ? [p.agreement.artifact?.terms?.deadline] : []),
    ...(terms.protocol?.sellerTransport?.delegation ? [p?.sessionBegin?.scope?.expiresAt, p?.sessionDelegation?.payload?.expiresAt] : [])];
}
function approvalEnd(operation) {
  const ends = approvalEnds(operation);
  return ends.length && ends.every(Number.isSafeInteger) ? Math.min(...ends) : -Infinity;
}
/** The last time at which a payment of `operation` can still be approved and handed out: PAYMENT_START_MIN_LEFT_MS before its approval's first end. */
export const paymentPossibleUntil = (operation) => approvalEnd(operation) - PAYMENT_START_MIN_LEFT_MS;
export function agreementWriteLate(operation, written) {
  const end = paymentPossibleUntil(operation);
  return (isTwoSided(operation) ? !(written <= end) : written > end)
    || (Boolean(operation.terms.protocol?.sellerTransport?.delegation) && !(written < operation.state.protocol.sessionCommandCapability?.expiresAt));
}
/** Refuses payment_time_too_short when `time` is after paymentPossibleUntil(operation). Only for a purchase whose payment was not handed out. */
export function requirePaymentTime(operation, time) {
  if (time <= paymentPossibleUntil(operation)) return time;
  throw new OperationError('payment_time_too_short', `less than ${PAYMENT_START_MIN_LEFT_MS / 60000} minutes of this approval are left, so no payment was started; prepare a new purchase`);
}

function approvalBaseline({ sessionBegin: begin, listing }) {
  const saved = begin?.approvalSnapshot;
  if (saved == null) throw approvalError('approval_missing');
  const { approved, signedRev } = saved;
  if (listing?.pricing?.kind === 'negotiable' || Object.hasOwn(saved, 'termsHash')) {
    if (listing?.pricing?.kind !== 'negotiable' || !digestString(saved.termsHash) || !digestString(saved.valuesDigest)) throw unreadable(saved);
  }
  if (!nonempty(saved.purchaseId) || !nonempty(saved.buyer) || !digestString(saved.bindingDigest)
    || ![saved.originalDeadline, saved.currentDeadline, saved.expiresAt, begin.scope?.expiresAt].every(Number.isSafeInteger)
    || (signedRev !== null && !digestString(signedRev))
    || (approved !== null && !(Number.isSafeInteger(approved?.approvedAt) && amountOs(approved.approvedAmountOs)))) throw unreadable(saved);
  return saved;
}

// A reopened Node wallet has a new connection. This digest covers the rest of
// its admission (the network included), the wallet and its durable journal.
function recoveryDigest(binding, journal, buyer, profile = binding.profile) {
  const journalId = boundJournalId(binding, journal, buyer);
  if (!journalId) return null;
  const { recordDigest, local: { endpoint, transportAuthority } } = binding;
  return approvalDigest({ journalId, buyer, profile, recordDigest, endpoint, transportAuthority });
}

function requireRangeValues(row, saved, feeLimits) {
  if (isRange(row) && !rangeApprovalMatches(row, saved, feeLimits)) throw approvalError('approval_scope_changed');
}
// Whether the wallet journal, buyer, network and node connection of the approval are this program's.
const recoversHere = (saved, binding, journal) => digestString(saved?.recoveryDigest) && recoveryDigest(binding, journal, saved.buyer) === saved.recoveryDigest;
// Whether the saved begin request record is present on `protocol`.
const hasBeginRequest = (protocol) => nonempty(protocol?.sessionBegin?.requestId) && isRecord(protocol?.sellerRequests?.[sessionRequestKey(protocol.sessionBegin.requestId)]);
// Whether everything approved but the connection is as saved, before and after the payment. A value that was not saved differs.
const approvedAsSaved = (row, saved, binding, journal, feeLimits) => ((!twoSidedOrder(row) && !isRange(row)) || hasBeginRequest(row.state.protocol))
  && recoversHere(saved, binding, journal)
  && (isRange(row) ? rangeApprovalMatches(row, saved, feeLimits) : valuesDigest(row, feeLimits) === saved.valuesDigest);

// Compare the original approval using the verified delegation's profile.
// The live binding still identifies the connection and the journal.
function approvedUnderProfile(row, saved, binding, journal, feeLimits, profile) {
  if (isRange(row) || !isKnownProfile(profile, binding.profile) || profile.revision === binding.profile.revision) return false;
  if (canonicalize(row.terms.protocol?.wireProfile ?? null) !== canonicalize(profile) || valuesDigest(row, feeLimits) !== saved.valuesDigest) return false;
  return approvalDigest({ ...binding, profile }) === saved.bindingDigest
    || (digestString(saved.recoveryDigest) && recoveryDigest(binding, journal, saved.buyer, profile) === saved.recoveryDigest);
}
// Only payment reports and the transfer block may gain times after an alpha.2 start. The request keeps its route after handoff cleanup.
const ALPHA2_APPROVAL_FIELDS = ['purchaseId', 'buyer', 'bindingDigest', 'recoveryDigest', 'originalDeadline', 'currentDeadline', 'expiresAt', 'signedRev', 'approved'];
const ALPHA2_BEGIN_FIELDS = new Set(['requestId', 'scope', 'challengeScope', 'proofPayload', 'buyerProofMessage', 'approvalSnapshot', 'body', 'claim']);
const ALPHA2_REQUEST_FIELDS = new Set(['path', 'stage', 'bodyB64', 'bodyHash', 'attemptId', 'attempts', 'clearAttempts', 'lastClass', 'answer']);
const TIME_FIELD = /(?:^at|At|Ms|Time|Date|Deadline|Since|Until)$/;
const fieldsWithin = (record, allowed) => isRecord(record) && Object.keys(record).every((name) => allowed.has(name));
const namesNoTime = (record) => isRecord(record) && !Object.keys(record).some((name) => TIME_FIELD.test(name));
function begunByAlpha2(protocol) {
  const { sessionBegin, sellerRequests, delegatedCommandHandoffs = {}, transfer = {} } = protocol;
  function paymentReport(key, request) {
    let command;
    try { command = JSON.parse(storedRequestBody(request, DACS_SELLER_SESSION_PATHS.commands).canonical); } catch { return false; }
    return typeof command?.requestId === 'string' && key === sessionRequestKey(command.requestId) && command.body?.route === DACS_SELLER_HTTP_PATHS.payments && command.scope?.route === command.body.route;
  }
  return exactKeys(sessionBegin.approvalSnapshot, ALPHA2_APPROVAL_FIELDS) && fieldsWithin(sessionBegin, ALPHA2_BEGIN_FIELDS) && isRecord(sellerRequests?.[sessionRequestKey(sessionBegin.requestId)])
    && Object.entries(sellerRequests).every(([key, { sentAt, ...request }]) => (sentAt === undefined || paymentReport(key, request)) && fieldsWithin(request, ALPHA2_REQUEST_FIELDS))
    && fieldsWithin(transfer, new Set(['txHash', 'blockNumber', 'includedAt'])) && namesNoTime(protocol) && Object.values(delegatedCommandHandoffs).every(namesNoTime);
}
export function needsPaidReadback(operation, binding) {
  const p = operation.state.protocol, saved = p.sessionBegin?.approvalSnapshot;
  if (!saved || (!isTwoSided(operation) && !begunByAlpha2(p)) || approvalDigest(binding) === saved.bindingDigest) return false;
  return !isTwoSided(operation) || p.sessionDelegation?.payload?.profile?.revision !== binding.profile.revision || begunByAlpha2(p);
}
// A signed Agreement may continue under the delegation verified at admission. A new holder always needs the same journal.
function keptAgreement(row, saved, binding, journal, feeLimits) {
  const { signatures, sessionDelegation } = row.state.protocol;
  if (!nonempty(signatures?.agreement) || !validPair(sessionDelegation) || approvalDigest(sessionDelegation) !== saved.signedRev) return false;
  const { profile } = sessionDelegation.payload;
  return digestString(saved.recoveryDigest) && recoveryDigest(binding, journal, saved.buyer, profile) === saved.recoveryDigest
    && approvedUnderProfile(row, saved, binding, journal, feeLimits, profile);
}

// The snapshot that makes this program the holder of a purchase whose payment is not open yet, or null. Everything but the connection
// must be as saved, and the saved holder must be `wanted`: one that nothing proves gone needs the buyer's fresh approval.
function takenOver(row, saved, binding, journal, feeLimits, wanted = 'ended') {
  const twoSided = twoSidedOrder(row);
  if (row.status !== 'agreement_pending' || !(approvedAsSaved(row, saved, binding, journal, feeLimits)
    || (twoSided && hasBeginRequest(row.state.protocol) && keptAgreement(row, saved, binding, journal, feeLimits)))) return null;
  const { holder, holderState } = journalHolders.get(journal), state = holderState(saved.holder);
  if (state === 'unproven' && twoSided && separateStart(row)) throw new OperationError('invalid_state', restartHelp);
  if (state === 'unproven' && wanted === 'ended') throw new OperationError('approval_renewal_required', 'nothing proves that the program that held this purchase has ended, so nothing was sent; '
    + (twoSided ? 'sign the request to go on with this purchase here, which pays nothing' : 'approve the same payment again to go on here'));
  return state === wanted ? { ...saved, bindingDigest: approvalDigest(binding), holder } : null;
}

function checkSessionWindow(row, saved, time, scope, closing = false) {
  const originalDeadline = approvalDate(row.terms.approvalExpiresAt), currentDeadline = approvalDate(row.expiresAt);
  if (!Number.isSafeInteger(time)) throw unreadable(time);
  if (!closing && time >= (isRange(row) ? approvalEnd(row) : Math.min(originalDeadline, currentDeadline, scope.expiresAt))) throw approvalError('session_key_expired');
  if (originalDeadline !== saved.originalDeadline || currentDeadline !== saved.currentDeadline || scope.expiresAt !== saved.expiresAt) throw approvalError('approval_deadline_changed');
  if (row.id !== saved.purchaseId || claimForAddress(row.terms.buyer.wallet) !== saved.buyer || scope.buyer !== saved.buyer) throw approvalError('approval_scope_changed');
}
function checkBeginApproval(row, binding, time, journal, feeLimits) {
  const protocol = row.state.protocol, saved = approvalBaseline(protocol);
  checkSessionWindow(row, saved, time, protocol.sessionBegin.scope);
  requireRangeValues(row, saved, feeLimits);
  const changed = approvalDigest(binding) !== saved.bindingDigest, taken = changed ? takenOver(row, saved, binding, journal, feeLimits) : null;
  if (changed && !taken) throw scopeRefusal(row, saved, changed);
  return taken;
}

// Compare both the reader's signed bytes and the retained pair against the first verified revision.
// `readback` is a lookup of a payment already reported in the session: it asks for no new work, so only the session's end does not stop it.
// Nor does it stop the payment command of a purchase whose transfer the buyer verified on the chain, which starts no payment.
// Only this payment report may use the transfer it read again on the chain (readPaidAgain).
// `goesOn` says that the caller has already compared everything but the connection with the approval (checkPayer).
function checkApproval(row, answer, binding, time, payment, journal, readback, feeLimits, provenHash, goesOn = false) {
  const protocol = row.state.protocol, saved = approvalBaseline(protocol);
  requireRangeValues(row, saved, feeLimits);
  const { sessionBegin: { scope }, sessionDelegation } = protocol;
  const { signedDelegation, rev, originalDeadline, currentDeadline, approvedAt, approvedAmountOs } = answer;
  if (!sessionDelegation || saved.signedRev === null) throw approvalError('approval_missing');
  if (!validPair(sessionDelegation) || !validPair(signedDelegation) || !exactKeys(signedDelegation, ['payload', 'signature'])
    || !digestString(rev) || !isRecord(answer.binding) || !nonempty(answer.purchaseId) || !nonempty(answer.buyer)
    || answer.terminal !== false || answer.withdrawn !== false || ![time, originalDeadline, currentDeadline].every(Number.isSafeInteger)
    || (approvedAt !== null && !Number.isSafeInteger(approvedAt)) || (approvedAmountOs !== null && !amountOs(approvedAmountOs))
    || (!payment && (approvedAt === null) !== (approvedAmountOs === null))) throw unreadable(answer);
  const { payload, signature } = sessionDelegation;
  let retained, returned;
  try { retained = approvalDigest({ payload, signature }); returned = approvalDigest(signedDelegation); }
  catch { throw unreadable(answer); }
  if (returned !== rev) throw unreadable(answer);
  const paid = row.status === 'settled_verified' && Boolean(protocol.transfer?.txHash);
  if (!(payment && (readback || paid)) && time >= (isRange(row) ? approvalEnd(row) : Math.min(originalDeadline, currentDeadline, scope.expiresAt))) throw approvalError('session_key_expired');
  if (rev !== saved.signedRev || retained !== saved.signedRev) throw approvalError('approval_revision_changed');
  if (originalDeadline !== saved.originalDeadline || currentDeadline !== saved.currentDeadline || scope.expiresAt !== saved.expiresAt) {
    throw approvalError('approval_deadline_changed');
  }
  const twoSided = twoSidedOrder(row);
  const recovering = paid && ((approvedAsSaved(row, saved, binding, journal, feeLimits)
    && (!twoSided || canonicalize(payload.profile ?? null) === canonicalize(binding.profile)))
    || (payment && provenHash === protocol.transfer.txHash && ((twoSided && approvedUnderProfile(row, saved, binding, journal, feeLimits, payload.profile))
      || (begunByAlpha2(protocol) && recoversHere(saved, binding, journal)))));
  const changed = approvalDigest(binding) !== saved.bindingDigest && !recovering && !goesOn, taken = changed ? takenOver(row, saved, binding, journal, feeLimits) : null;
  if (paid && twoSided && !hasBeginRequest(protocol)) throw new OperationError('approval_scope_changed', BEGIN_REQUEST_MISSING);
  if (answer.purchaseId !== saved.purchaseId || row.id !== saved.purchaseId || answer.buyer !== saved.buyer || scope.buyer !== saved.buyer
    || answer.binding !== binding
    || (payment && (approvedAt === null || approvedAmountOs === null))
    || (isRange(row) && row.status === 'agreement_pending' && (payment || approvedAt !== null || approvedAmountOs !== null))
    || (approvedAmountOs !== null && approvedAmountOs !== row.terms.price.amountOs)
    || (saved.approved && (saved.approved.approvedAt !== approvedAt || saved.approved.approvedAmountOs !== approvedAmountOs))) {
    throw approvalError('approval_scope_changed');
  }
  if (changed && !taken) throw scopeRefusal(row, saved, changed);
  return approvedAt !== null && !saved.approved ? { ...saved, approved: { approvedAt, approvedAmountOs } } : taken;
}

const BEGIN_LIMIT = 1024 * 1024, STATE_LIMIT = 128 * BEGIN_LIMIT;
const APPROVAL_EXTENSION = 256, RESUME_RESERVE = 4096;
function checkApprovalSpace(state, protocol) {
  const { sessionBegin, challengeScope, sessionDelegation, delegatedCommandHandoffs } = protocol;
  const response = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
  // Charge actual JSON including escapes and both challenges. Reserve missing bodies, answer,
  // signature and the keys, hash, time and amount still to be added to the snapshot.
  const reserve = (sessionBegin.body ? 0 : MAX_REQUEST_BYTES) + (sessionBegin.claim || sessionBegin.refusal ? 0 : response)
    + (sessionDelegation?.signature ? 0 : MAX_REQUEST_BYTES) + (sessionBegin.approvalSnapshot?.approved ? 0 : APPROVAL_EXTENSION);
  const fits = (value, limit) => {
    const text = JSON.stringify(value);
    return text.length <= limit && Buffer.byteLength(text) <= limit;
  };
  const pending = Object.values(delegatedCommandHandoffs ?? {}).filter(entry => entry.answer === undefined).length;
  if (!fits({ sessionBegin, challengeScope, sessionDelegation }, BEGIN_LIMIT - reserve)
    || !fits({ ...state, protocol }, STATE_LIMIT - reserve - pending * response - RESUME_RESERVE)) {
    throw new OperationError('seller_request_limit', 'the purchase has no room for the delegated session');
  }
}

const MAX_REQUEST_BYTES = DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes;
const MAX_STORED_BODY_B64 = Math.ceil(MAX_REQUEST_BYTES / 3) * 4;
const isCounter = (value) => Number.isSafeInteger(value) && value >= 0;

// Inherited rows seed semantic progress before request bookkeeping advances the physical revision.
const progressGenerationOf = (row) => row.state?.protocol?.progressGeneration ?? row.state?.protocol?.revision ?? 0;
const sameProgress = (a, b) => a.status === b.status && progressGenerationOf(a) === progressGenerationOf(b);

// One codec for initial serialization and restart reads: lossy JSON never becomes a durable request.
function requestBody(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new Error('request byte limit');
  const canonical = canonicalize(admitRawJson(Buffer.from(text), { maxBytes: MAX_REQUEST_BYTES }));
  return { text, canonical };
}

// Checked proposal bytes (the latest command for a delegated purchase), or null if absent or corrupt.
function storedProposalTextOf(row) {
  const p = row.state.protocol, record = p.sellerRequests?.[DACS_SELLER_HTTP_PATHS.proposals];
  if (record !== undefined) {
    try { return storedRequestBody(record, DACS_SELLER_HTTP_PATHS.proposals).text; } catch { return null; }
  }
  if (!p.sessionBegin?.scope) return null;
  const [latest] = routeEntries(p, DACS_SELLER_HTTP_PATHS.proposals), session = latest && p.sellerRequests?.[sessionRequestKey(latest[0])];
  try { return session ? storedRequestBody(session, DACS_SELLER_SESSION_PATHS.commands).text : null; } catch { return null; }
}

// The body bytes of a stored record, or stored_request_corrupt. Nothing is re-derived from the caller's body.
function storedRequestBody(record, path) {
  const corrupt = (reason) => new OperationError('stored_request_corrupt', `the stored seller request ${reason}`);
  if (typeof record.bodyB64 !== 'string' || record.bodyB64.length > MAX_STORED_BODY_B64) throw corrupt('exceeds its byte limit');
  const bytes = Buffer.from(record.bodyB64, 'base64url');
  if (bytes.toString('base64url') !== record.bodyB64 || sha256Hex(bytes) !== record.bodyHash || record.path !== path) throw corrupt('does not match its hash');
  if (typeof record.attemptId !== 'string' || !record.attemptId || !isCounter(record.attempts) || record.attempts >= Number.MAX_SAFE_INTEGER
    || !isCounter(record.clearAttempts) || record.clearAttempts > record.attempts) throw corrupt('has malformed attempt counts');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw corrupt('is not UTF-8');
  try { return requestBody(text); } catch { throw corrupt('is not JSON'); }
}

/**
 * Creates the request records of one flow, bound to its `{get(), set(next)}` holder over the purchase row (DC-CW5).
 * `start(path, body, late, readback)` runs in one transaction: it reloads the row, refuses a purchase that no longer authorizes the
 * request, stores the exact bytes (or finds the stored ones) and counts the attempt by revision compare-and-set, then
 * returns the attempt `{text, stored, continuation, newPurchase, check(), refused(error), finish(answerClass, cause)}` (`stored` is false for reads;
 * `refused(error)` records the suspension for a re-hold or host stop raised before dispatch, while signing or before the first byte;
 * `finish('suspended', cause)` records the suspension with the outcome in one write). Throws StaleProtocolCheck when
 * the row moved on, stored_request_mismatch when the body differs from the stored one, stored_request_corrupt when the
 * stored bytes fail their hash, and invalid_state when the purchase is ended, expired or suspended. On a signed effect route
 * whose stored outcome is still `unknown` or `suspended` it throws seller_request_readback_required (details `{path, attemptId,
 * lastClass}`) and writes nothing, unless `readbackReplay` is true: a readback replay sends the stored bytes again under the
 * seller's per-operation deduplication. A profile_not_admitted
 * refusal while purchases are held, or a host stop refusal (writes_stopped, stop_check_failed, stop_check_invalid, stop_check_timeout), also records a
 * suspension: on a route that stores its request whether or not work is queued, on a read route only with queued work.
 * A purchase keeps its first suspension and its id.
 * On a route whose policy row is `session`, the request is kept under `session:<requestId>` as the canonical JSON of
 * `body` (seller-session-records.mjs), and the attempt also carries `replay`: null, or for an ID with a stored answer that
 * answer `{status, headers, body}`, with nothing to send. After the caller has authenticated the answer and saved its
 * stage, `finish(answerClass, {status, headers, body})` stores it. An attempt that is sent also carries `undecided()`, which marks its
 * still unanswered record `undecided` until the next send of the ID, but on no purchase that has no digest of its terms and fee limits
 * saved. A bad request ID or answer throws seller_request_invalid,
 * and a new ID past the purchase's session bounds seller_request_limit.
 * `hostStop` is the factory's stop gate: `start` and the pre-send `check()` read it after the hold, and `assertNotStopped(path)` reads it for the wire signer.
 * `suspend(cause)` records one for a caller that saw the stop or re-hold, `resume(id)` clears it.
 * `failure(error)` records a swallowed failure for the operator, retaining its bounded class and cause.
 */
export function createSellerRequestRecords({ db, ops, transaction, holder, now, hostStop = createHostStop(), readBeginState, readbackReplay = false }) {
  // The stored row; changes made only by request records or kept pointers are adopted, any other change is stale.
  function reload() {
    const seen = holder.get(), stored = ops.get(seen.accountId, seen.id);
    if (!stored || !sameProgress(seen, stored)) throw new StaleProtocolCheck(seen);
    return stored;
  }
  // A seller command whose canonical `body` only reads the Agreement state may run while the purchase is suspended, as a direct
  // state read may. A late report can use saved commands of a pending payment after approval ends.
  function assertAuthorizes(row, path, body, lateReport, readback) {
    assertPurchaseActionsAdmitted();
    hostStop.assert();
    const settled = row.status === 'settled_verified', protocol = row.state.protocol;
    const command = path === DACS_SELLER_SESSION_PATHS.commands, route = command && body?.body?.route;
    const payment = settled && route === DACS_SELLER_HTTP_PATHS.payments;
    const late = payment && lateResume(protocol, now()) && typeof body.bodyHash === 'string'
      && protocol.delegatedCommandHandoffs[body.requestId]?.bodyHash === body.bodyHash;
    if ((ENDED_STATUSES.has(row.status) && !settled) || (['agreement_pending', 'awaiting_approval'].includes(row.status) && !(Date.parse(row.expiresAt) > now()))
      || (protocol.sellerSuspension && sellerRequestPolicy(path)?.durable && route !== DACS_SELLER_HTTP_PATHS.state && !late)) throw new OperationError('invalid_state', 'the purchase no longer authorizes this seller request');
    const recovery = payment && (readback || (lateReport && protocol.transfer?.txHash && body.body.payload?.txHash === protocol.transfer.txHash));
    if (command && protocol.sessionCommandCapability && !recovery && now() >= sellerSessionEnd(protocol)) {
      const prior = protocol.sellerRequests?.[sessionRequestKey(body.requestId)], entry = protocol.delegatedCommandHandoffs?.[body.requestId];
      const contextRetry = route === DACS_SELLER_HTTP_PATHS.context && row.status === 'agreement_pending' && protocol.buyerBundle
        && protocol.challenge?.expiresAt === protocol.sessionCommandCapability.expiresAt && protocol.contextAcceptance?.requestId === body.requestId
        && entry?.stage === 'pending' && entry.route === route && prior?.path === path && prior.lastClass === SELLER_ANSWER_CLASS.UNKNOWN
        && prior.bodyB64 === entry.bodyB64 && entry.bodyB64 === Buffer.from(canonicalize(body)).toString('base64url');
      if (!contextRetry) throw approvalError('session_key_expired');
      checkSessionWindow(row, approvalBaseline(protocol), now(), protocol.sessionBegin.scope);
    }
  }
  // Taking a resume changes the active act. Request-only writes keep the progress generation.
  function writeProtocol(row, patch, event, data) {
    const protocol = row.state.protocol;
    return ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, ...patch, revision: (protocol.revision ?? 0) + 1, progressGeneration: progressGenerationOf(row) + (patch.delegatedCommandHandoffs ? 1 : 0) } }, event, data });
  }
  const write = (row, path, record, patch = {}) => writeProtocol(row, { ...patch, sellerRequests: { ...row.state.protocol.sellerRequests, [path]: record } },
    'seller_request_recorded', { path, attemptId: record.attemptId, lastClass: record.lastClass });
  // Queued work: a request whose outcome is still unknown (answered unknown or suspended), or buyer contributions waiting to be sent.
  const UNRESOLVED_CLASSES = new Set([SELLER_ANSWER_CLASS.UNKNOWN, SELLER_ANSWER_CLASS.SUSPENDED]);
  const hasQueuedWork = (protocol) => Boolean(protocol.signatures) || Object.values(protocol.sellerRequests ?? {}).some((record) => UNRESOLVED_CLASSES.has(record.lastClass));
  // One transaction on the latest stored row: a newer save, even one that moved the status or stage, does not drop the suspension.
  // An ended purchase takes no further requests, so nothing is recorded for it. A payment can still land after `superseded` or
  // `payment_failed`, so a stop is recorded there.
  // A purchase keeps its first suspension and its id: a later stop or re-hold writes nothing, and only `resume(id)` clears it.
  // With an attempt id the route's unknown outcome becomes `suspended`, under the kept suspension when there is one; the attempt
  // counts are untouched, so it stays possibly dispatched.
  // A stop for an attempt that is no longer the route's unresolved one (a newer attempt replaced or answered it) records nothing.
  const resumeRoute = (cause, path) => cause === EXPLICIT_RESUME_REQUIRED && path === DACS_SELLER_HTTP_PATHS.commitmentSignature ? DACS_SELLER_HTTP_PATHS.commitments : path;
  function recordSuspension(cause, path, { attemptId, queuedOnly = false, resumePath = resumeRoute(cause, path) } = {}) {
    const saved = transaction(db, () => {
      const seen = holder.get(), row = ops.get(seen.accountId, seen.id), protocol = row?.state.protocol;
      if (!row) throw new StaleProtocolCheck(seen);
      const prior = protocol.sellerRequests?.[path], kept = protocol.sellerSuspension;
      const current = prior?.attemptId === attemptId && prior?.lastClass === SELLER_ANSWER_CLASS.UNKNOWN;
      if ((ENDED_STATUSES.has(row.status) && row.status !== 'settled_verified' && !PAYMENT_CAN_LAND_STATUSES.has(row.status)) || (queuedOnly && !hasQueuedWork(protocol)) || (attemptId ? !current : kept)) return row;
      const outcome = attemptId ? { sellerRequests: { ...protocol.sellerRequests, [path]: { ...prior, lastClass: SELLER_ANSWER_CLASS.SUSPENDED } } } : {};
      return writeProtocol(row, { ...outcome, sellerSuspension: kept ?? { id: randomUUID(), cause, path: resumePath, at: new Date(now()).toISOString() } }, 'seller_suspended', { cause, path });
    });
    if (sameProgress(holder.get(), saved)) holder.set(saved);
  }
  // An observed re-hold or host stop suspends the purchase on a route that stores its request, whether or not work is
  // queued; a read route queues no effect, so there only queued work is suspended. `profile_not_admitted` is a re-hold
  // only while purchases are held: a binding refusal while admitted is not. The refusal keeps its own cause; a failed
  // suspension write is kept as `error.details.suspensionWriteError`.
  function noteRefusal(path, error) {
    if (!((error?.code === 'profile_not_admitted' && !purchaseActionsAdmitted()) || isHostStopRefusal(error))) return;
    try { recordSuspension(error.code, path, { queuedOnly: !sellerRequestPolicy(path)?.durable }); } catch (cause) { error.details = { ...error.details, suspensionWriteError: cause }; }
  }
  function suspendOnHold(path, work) {
    try { return work(); } catch (error) { noteRefusal(path, error); throw error; }
  }
  function finishAttempt(path, attemptId, lastClass) {
    const saved = transaction(db, () => {
      const row = reload(), prior = row.state.protocol.sellerRequests?.[path];
      if (!prior || prior.attemptId !== attemptId || prior.lastClass !== SELLER_ANSWER_CLASS.UNKNOWN || lastClass === SELLER_ANSWER_CLASS.UNKNOWN) return row;
      return write(row, path, { ...prior, lastClass, clearAttempts: prior.clearAttempts + (UNSTARTED_CLASSES.has(lastClass) ? 1 : 0) });
    });
    holder.set(saved);
  }
  // The stored text for a route that has a record; the caller's body must be the same JSON value.
  function storedText(row, path, prior, body) {
    const stored = storedRequestBody(prior, path);
    let sameBody = false;
    try { sameBody = stored.canonical === canonicalize(body); } catch { /* a malformed body is a different body */ }
    if (!sameBody) throw new OperationError('stored_request_mismatch', 'the seller request differs from the stored body for this route');
    const stage = row.state.protocol.stage;
    if (prior.stage !== stage && !(sellerRequestPolicy(path).retained && REPLAY_STAGES.has(stage))) throw new StaleProtocolCheck(row);
    return stored.text;
  }
  // An effect route whose last send may have reached the seller is held: only a readback replay may send it again.
  function assertResolved(path, prior) {
    if (!EFFECT_ROUTE_PATHS.has(path) || !UNRESOLVED_CLASSES.has(prior.lastClass)) return;
    throw new OperationError('seller_request_readback_required', 'the last request on this seller route may have reached the seller; recheck the purchase to read its outcome back; this step signed and sent nothing',
      { path, attemptId: prior.attemptId, lastClass: prior.lastClass });
  }
  const attemptFor = (path, text, newPurchase, finish, late, readback) => ({ text, stored: sellerRequestPolicy(path).durable, continuation: false, newPurchase,
    check: () => suspendOnHold(path, () => { const row = reload(); assertAuthorizes(row, path, JSON.parse(text), late, readback); holder.set(row); }), refused: (error) => noteRefusal(path, error), finish });
  // The read-only part of an attempt on `row`: the purchase still authorizes the request, and the exact bytes it would store.
  function draft(row, path, body, late, readback) {
    assertAuthorizes(row, path, body, late, readback);
    const policy = sellerRequestPolicy(path);
    if (!policy) throw new OperationError('seller_request_unknown_route', 'unknown seller route');
    let proposed;
    try {
      proposed = requestBody(JSON.stringify(body, (key, value) => { if (value === undefined) throw new Error(`undefined JSON member ${key}`); return value; }));
      if (proposed.canonical !== canonicalize(body)) throw new Error('lossy JSON');
    } catch { throw new OperationError('seller_request_invalid', 'the seller request is not lossless bounded JSON'); }
    // A session request is keyed by its request ID, so its stored bytes are found and checked by `startSession`, not by path.
    if (policy.session) return { policy, canonical: proposed.canonical };
    if (!policy.durable) return { policy, text: proposed.text };
    const prior = row.state.protocol.sellerRequests?.[path];
    const text = prior ? storedText(row, path, prior, body) : proposed.text;
    if (prior && !readbackReplay) assertResolved(path, prior);
    return { policy, prior, text };
  }
  // A reservation's dispatch log registration on a retained route (`signedWith` set), written with its request; a full log refuses a capability.
  function registration(protocol, path, bodyHash, signedWith) {
    if (signedWith === undefined || !RETAINED_ROUTES.has(path)) return { registered: false };
    const log = registerDispatchAttempt(protocol.sellerDispatchHistory?.[path], bodyHash);
    if (log === null && signedWith !== null) throw new OperationError('seller_dispatch_history_full', 'this seller route has registered its last attempt; nothing was sent');
    return log === null ? { registered: false } : { registered: true, patch: { sellerDispatchHistory: { ...protocol.sellerDispatchHistory, [path]: log } } };
  }
  // Writes the attempt `draft` described against the same row; a route that is not durable writes nothing.
  function record(row, path, { policy, prior, text }, signedWith) {
    const forOrder = attempt => row.terms?.protocol?.partyCheck === 'two-sided' ? { ...attempt, partyCheck: 'two-sided' } : attempt;
    if (!policy.durable) return { row, attempt: forOrder(attemptFor(path, text, false, () => {})) };
    const protocol = row.state.protocol;
    const { attempts = 0, clearAttempts = 0 } = prior ?? {}, attemptId = randomUUID(), bodyHash = sha256Hex(text);
    // Read from the row this attempt is written against, so of two concurrent first requests only the winner is new.
    const newPurchase = policy.bootstrap && protocol.planned === undefined && attempts === clearAttempts;
    const { registered, patch } = registration(protocol, path, bodyHash, signedWith);
    const saved = write(row, path, { path, stage: prior?.stage ?? protocol.stage, bodyB64: Buffer.from(text).toString('base64url'), bodyHash,
      attemptId, attempts: attempts + 1, clearAttempts, lastClass: SELLER_ANSWER_CLASS.UNKNOWN }, patch);
    const finish = (answerClass, cause) => (answerClass === SELLER_ANSWER_CLASS.SUSPENDED ? recordSuspension(cause ?? answerClass, path, { attemptId }) : finishAttempt(path, attemptId, answerClass));
    const attempt = forOrder(attemptFor(path, text, newPurchase, finish));
    return { row: saved, attempt: signedWith === undefined ? attempt : { ...attempt, continuation: signedWith !== null, attemptId, registered } };
  }
  // Stores an authenticated answer for the attempt that is still the record's unresolved one; a snapshot over the
  // session byte bound is not stored and leaves the request unanswered.
  function finishSession(key, path, attemptId, answerClass, snapshot) {
    const checked = sessionSnapshot(path, snapshot);
    const saved = transaction(db, () => {
      const row = reload(), prior = row.state.protocol.sellerRequests?.[key];
      if (!prior || prior.attemptId !== attemptId || prior.lastClass !== SELLER_ANSWER_CLASS.UNKNOWN) return row;
      const answer = sealedSessionAnswer(key, path, prior.bodyHash, checked);
      const p = row.state.protocol;
      if (!sessionAnswerFits(p, answer)) return row;
      // The command client verified this exact response before finish. Keep the
      // original header with the challenge attempt, never a later seller reply.
      const challenge = row.terms?.protocol?.partyCheck === 'two-sided' && path === DACS_SELLER_SESSION_PATHS.commands
        && p.contextChallenge?.requestId && key === sessionRequestKey(p.contextChallenge.requestId)
        && answer.status >= 200 && answer.status < 300;
      return write(row, key, { ...prior, lastClass: answerClass, answer },
        challenge ? { peer: answer.headers[DACS_SELLER_HTTP_HEADER] } : {});
    });
    holder.set(saved);
  }
  // The current attempt stays open for retry and status checks. Purchases without a saved digest keep their original record format.
  function markUndecided(key, attemptId, scopeRefused) {
    holder.set(transaction(db, () => {
      const row = reload(), { sellerRequests, sessionBegin } = row.state.protocol, prior = sellerRequests?.[key];
      const marks = sessionBegin?.approvalSnapshot?.valuesDigest !== undefined;
      return marks && prior?.attemptId === attemptId && prior.lastClass === SELLER_ANSWER_CLASS.UNKNOWN ? write(row, key, { ...prior, undecided: true, ...(scopeRefused ? { scopeRefused: true } : {}) }) : row;
    }));
  }
  // A lookup keeps the original attempt. A late report counts a new attempt with the same stored bytes.
  function startSession(row, path, body, canonical, admission, late, readback) {
    const request = sessionRequest(body, canonical), { key } = request;
    const protocol = row.state.protocol, prior = protocol.sellerRequests?.[key];
    let text = request.text;
    if (prior) {
      const stored = prior.path === path ? storedRequestBody(prior, path) : null;
      if (stored?.canonical !== text) throw new OperationError('stored_request_mismatch', 'the seller session request differs from the stored one for this request ID');
      text = stored.text;
      const replay = storedSessionReplay(prior, key, path);
      if (!late && (replay || readback)) {
        const finish = (kind, snapshot) => { if (kind === SELLER_ANSWER_CLASS.RESULT && !holder.get().state.protocol.sellerRequests[key].answer) finishSession(key, path, prior.attemptId, kind, snapshot); };
        return { row, attempt: { ...attemptFor(path, text, false, finish, late, readback), replay } };
      }
    }
    const bodyB64 = Buffer.from(text).toString('base64url');
    // Context waits inside its own call. Commitments and live payment re-asks also check their remaining window.
    const route = path === DACS_SELLER_SESSION_PATHS.commands ? body.body?.route : null;
    if (late && route === DACS_SELLER_HTTP_PATHS.payments) assertLatePaymentDue(protocol, body.body.payload, now());
    const { context, contextChallenge, commitments, state, bundleBuyerCopy, bundleRequest, bundleCountersignature } = DACS_SELLER_HTTP_PATHS;
    if (![context, contextChallenge, commitments].includes(route)) {
      const freshId = !prior && protocol.delegatedCommandHandoffs && [state, bundleBuyerCopy, bundleRequest, bundleCountersignature].includes(route);
      const previous = freshId ? routeEntries(protocol, route)[0]?.[0] : undefined;
      const last = previous ? protocol.sellerRequests?.[sessionRequestKey(previous)] : prior, time = now();
      // As in `reaskWait`, a wait that would run past the end of the session holds nothing back. One that starts after that end does.
      const end = protocol.sessionCommandCapability ? sellerSessionEnd(protocol) : protocol.sessionBegin?.scope?.expiresAt ?? Infinity;
      const crossesEnd = last?.sentAt < end && last.sentAt + REASK_GAP_MS >= end;
      if (last?.undecided && !crossesEnd && time >= last.sentAt && time - last.sentAt < REASK_GAP_MS) {
        if (route) throw stillUndecided();
        throw new OperationError('seller_session_answer_invalid', 'the seller has not answered yet; ask again after the wait');
      }
    }
    if (!prior) {
      const admit = path === DACS_SELLER_SESSION_PATHS.replies ? admitReplyRequest : admitNewSessionRequest;
      admit(admission?.sellerRequests ? admission : protocol, bodyB64);
    }
    // A lookup cannot supply a missing send record for a pending handoff.
    if (!prior && readback && !late && protocol.delegatedCommandHandoffs?.[body.requestId]?.stage === 'pending') return { row, attempt: attemptFor(path, text, false, () => {}, late, readback) };
    const { attempts = 0, clearAttempts = 0 } = prior ?? {}, attemptId = randomUUID();
    const record = { path, stage: prior?.stage ?? protocol.stage, bodyB64, bodyHash: sha256Hex(text), attemptId, attempts: attempts + 1, clearAttempts, lastClass: SELLER_ANSWER_CLASS.UNKNOWN, sentAt: now() };
    // Admission and lost replies count as attempts. Only an undecided reply counts towards the two proposal waits.
    if (route === DACS_SELLER_HTTP_PATHS.proposals && (prior?.undecided || prior?.previousUndecided)) record.previousUndecided = true;
    const admitted = admission && { ...admission, sellerRequests: { ...(admission.sellerRequests ?? protocol.sellerRequests), [key]: record } };
    if (admission?.sellerRequests) checkApprovalSpace(row.state, { ...protocol, ...admitted });
    const resume = admission && Object.hasOwn(admission, 'sellerSuspension');
    const saved = admitted ? writeProtocol(row, admitted, resume ? 'seller_resumed' : 'protocol_seller_command_saved', { requestId: body.requestId, ...(resume ? {} : { route }) })
      : write(row, key, record, late && protocol.paymentProgress?.lateAfterLookup ? { paymentProgress: undefined } : {});
    // A withheld payment's suspension names the payment route for its resume; the record stays under its session key.
    const resumePath = outcome => (outcome === EXPLICIT_RESUME_REQUIRED && body.body?.route === DACS_SELLER_HTTP_PATHS.payments ? DACS_SELLER_HTTP_PATHS.payments : key);
    const finish = (answerClass, outcome) => {
      if (answerClass === SELLER_ANSWER_CLASS.SUSPENDED) return recordSuspension(outcome ?? answerClass, key, { attemptId, resumePath: resumePath(outcome) });
      if (answerClass === SELLER_ANSWER_CLASS.UNKNOWN || UNSTARTED_CLASSES.has(answerClass)) return finishAttempt(key, attemptId, answerClass);
      // The same poll can return a different question. Record its outcome without a replay snapshot.
      if (path === DACS_SELLER_SESSION_PATHS.replies) return finishAttempt(key, attemptId, answerClass);
      return finishSession(key, path, attemptId, answerClass, outcome);
    };
    return { row: saved, attempt: { ...attemptFor(path, text, false, finish, late, readback), replay: null, undecided: (scopeRefused) => markUndecided(key, attemptId, scopeRefused) } };
  }
  function checkBegin(row) {
    hostStop.assert();
    readApproval(readBeginState, row.id, ['current']);
    const time = approvalTime(row, db, now), expiry = row.state.protocol.sessionBegin?.scope?.expiresAt;
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(expiry)) throw unreadable();
    if (time >= expiry) throw approvalError('session_key_expired');
  }
  const previewOf = (row, path, body) => ({ text: draft(row, path, body).text, revision: row.state.protocol.revision ?? 0, refused: (error) => noteRefusal(path, error) });
  // One transaction on the reloaded row; a re-hold or host stop refusal records the suspension.
  const onRow = (path, work) => suspendOnHold(path, () => transaction(db, () => work(reload())));
  const latestRow = () => { const seen = holder.get(); return (typeof ops?.get === 'function' ? ops.get(seen.accountId, seen.id) : null) ?? seen; };
  return {
    /**
     * Clears only the named suspension. A new resume with a verified scope can also name the current pending payment.
     * One write records the in-flight mark on a saved handoff, or admits the new request and its handoff with the clear.
     * A stale ID or a failed admission writes nothing.
     */
    resume(id, { mark, path, body, entry } = {}) {
      const saved = transaction(db, () => {
        const row = reload(), protocol = row.state.protocol, handoffs = protocol.delegatedCommandHandoffs;
        if (!id || (protocol.sellerSuspension?.id ?? (body && pendingPaymentId(row, now()))) !== id) throw new StaleProtocolCheck(row);
        if (!body && !mark) { hostStop.assert(); return writeProtocol(row, { sellerSuspension: undefined }, 'seller_resumed', { id }); }
        const room = body ? paymentCommandRoom(protocol, body, null) : undefined;
        const cleared = { ...row, state: { ...row.state, protocol: { ...protocol, ...room, sellerSuspension: undefined } } };
        if (mark) {
          assertAuthorizes(cleared, DACS_SELLER_SESSION_PATHS.commands, savedCommandBody(handoffs[mark.requestId]));
          return writeProtocol(row, { sellerSuspension: undefined, delegatedCommandHandoffs: { ...handoffs, [mark.requestId]: { ...handoffs[mark.requestId], inFlight: mark.inFlight } } }, 'seller_resumed', { id });
        }
        assertAuthorizes(cleared, path, body);
        const added = { ...entry(cleared), revision: (protocol.revision ?? 0) + 1 };
        return startSession(cleared, path, body, canonicalize(body), { ...room, sellerSuspension: undefined,
          delegatedCommandHandoffs: { ...cleared.state.protocol.delegatedCommandHandoffs, [body.requestId]: added } }).row;
      });
      holder.set(saved);
    },
    /** Records the purchase's suspension with `cause` (naming `path`) on the latest row, whether or not work is queued, and keeps one already there; throws StaleProtocolCheck when the row is gone. */
    suspend: (cause, path = null) => recordSuspension(cause, path),
    /** True when the saved order has a signed, handed-out, suspended or reported payment. */
    paymentStarted: () => hasOrderPayment(latestRow()),
    savedListing: () => latestRow()?.state?.protocol?.listing ?? null,
    savedPlan: () => savedPlanOf(latestRow()),
    /** Reads the host stop for the wire signer and records a suspension when it refuses; throws the stop's OperationError. */
    assertNotStopped: path => suspendOnHold(path, () => readBeginState && path === DACS_SELLER_SESSION_PATHS.begin
      ? checkBegin(holder.get()) : hostStop.assert()),
    start(path, body, late = false, readback = false, admission) {
      let rebased = null;
      const result = onRow(path, (row) => {
        if (readBeginState && path === DACS_SELLER_SESSION_PATHS.begin) checkBegin(row);
        const drafted = draft(row, path, body, late, readback);
        if (drafted.policy.session && late && path === DACS_SELLER_SESSION_PATHS.commands && body.body?.route === DACS_SELLER_HTTP_PATHS.payments) {
          const patch = rebaseLatePayment(row.state.protocol, body.body.payload, now());
          if (patch) { rebased = writeProtocol(row, patch, 'protocol_payment_progress'); return null; }
        }
        if (admission && row.state.protocol.revision !== holder.get().state.protocol.revision) throw new StaleProtocolCheck(row);
        return drafted.policy.session ? startSession(row, path, body, drafted.canonical, admission, late, readback) : record(row, path, drafted);
      });
      if (rebased) { holder.set(rebased); throw stillUndecided(); }
      holder.set(result.row);
      return result.attempt;
    },
    /** The checks of `start` with no write: returns `{text, revision, refused(error)}`, the bytes `start` would store now, the row's revision, and the suspension handoff for a stop or re-hold raised before the attempt exists. Throws as `start` does. */
    preview: (path, body) => onRow(path, (row) => previewOf(row, path, body)),
    /**
     * Writes the attempt for a `preview` taken earlier, as `start` would, only while the row is still at the preview's revision
     * with the same bytes; a route that is not durable writes nothing. Returns the attempt, or `{conflict: true, winner}` with
     * nothing written when the row moved on, where `winner` is a new preview of that row. Throws as `start` does.
     * `signedWith` is the continuation kind the signature carried, or null. On a retained route the same write registers the attempt
     * (`attemptId`, `registered`); a full log registers nothing, or refuses a capability with seller_dispatch_history_full.
     */
    reserve(path, body, preview, { signedWith = null } = {}) {
      const result = onRow(path, (row) => {
        const drafted = draft(row, path, body);
        if (drafted.policy.durable && ((row.state.protocol.revision ?? 0) !== preview.revision || drafted.text !== preview.text)) return { row, conflict: true, winner: previewOf(row, path, body) };
        return record(row, path, drafted, signedWith);
      });
      holder.set(result.row);
      return result.conflict ? { conflict: true, winner: result.winner } : result.attempt;
    },
    /** Appends a `state` row for `passId` of the registered `attemptId` to the log of `path` and returns the saved row; throws as `start` does, or seller_dispatch_history_unavailable. */
    recordDispatch({ path, attemptId, passId, state }) {
      holder.set(onRow(path, (row) => writeProtocol(row, { sellerDispatchHistory: { ...row.state.protocol.sellerDispatchHistory,
        [path]: appendDispatchRow(row.state.protocol.sellerDispatchHistory?.[path], { attemptId, passId, state }) } }, 'seller_dispatch_recorded', { path, attemptId, state })));
      return holder.get();
    },
    failure(error) { ops.record(holder.get().id, 'seller_request_failed', { code: error instanceof OperationError ? error.code : 'seller_unavailable', ...(Object.values(SELLER_ANSWER_CLASS).includes(error?.answerClass) ? { answerClass: error.answerClass } : {}), ...(sellerFailureCause(error?.causeCode) ? { causeCode: error.causeCode } : {}) }); },
  };
}

// The routes a proof of explicit resume can name: the wire's signed effect routes.
const EFFECT_ROUTE_PATHS = new Set(DACS_SELLER_HTTP_ROUTES.filter(route => route.auth === 'signed' && route.effect === 'effect').map(route => route.path));
const ENTRY_ROUTE = DACS_SELLER_HTTP_ROUTES.find(route => route.path === '/dacs/v1/negotiations/entry' && route.method === 'POST' && route.auth === 'signed')?.path;
// The row field that keeps the request ID and body of each delegated context command.
const CONTEXT_COMMAND_FIELDS = Object.freeze({ [DACS_SELLER_HTTP_PATHS.contextChallenge]: 'contextChallenge', [DACS_SELLER_HTTP_PATHS.context]: 'contextAcceptance',
  ...(ENTRY_ROUTE && { [ENTRY_ROUTE]: 'negotiationEntry' }) });

function requireFixedAgreement(operation) {
  if (isRange(operation)) throw new OperationError('invalid_state', 'The fixed-price Agreement steps do not apply to this purchase. Check the purchase status.');
}
// The delegated commands sent only once the seller has bound the purchase's Agreement: the commitment and the payment.
const BINDING_GATED_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.payments]);
// The refusal of a commitment or payment command whose Agreement binding the stored row does not confirm.
const unconfirmedBinding = () => new OperationError('invalid_state', 'the seller has not confirmed the Agreement binding; nothing was sent');
const lateReports = new Set();
// The delivery states in which a payment answer points at the Deliverable.
const DELIVERY_READY = new Set(['delivery-ready', 'delivered']);
// The Agreement coordinator's proposal identity and a signed state answer's `resumeHint`, each with exactly these members (sorted).
const TRANSPORT_IDENTITY_NAMES = ['agreementHash', 'buyer', 'jobId', 'planHash', 'proposalHash', 'seller'];
const RESUME_HINT_NAMES = ['hash', 'lane', 'operationId', 'path'];
const withheldResumeRefusal = (reason) => new OperationError('explicit_resume_unavailable', `${reason}; the withheld CREATE stays suspended and nothing was sent`);
// The shortest seller timeout, for the buyer's own setting and for what is left of it when a payment is asked about again.
const SELLER_TIMEOUT_MIN_MS = 1000;
// A resume's deadline: the resume command's own 30 000 ms expiry and 5 000 ms, so a seller refusal made when its send approval
// outlasts that expiry reaches the buyer on the same call.
const RESUME_TIMEOUT_MS = 35000;
// How long a buyer act's in-flight mark on the resume it sends lasts: the resume deadline and 5 000 ms for the answer save.
const RESUME_IN_FLIGHT_MS = RESUME_TIMEOUT_MS + 5000;
const SUSPENDED_FINISH = Object.freeze({ answerClass: SELLER_ANSWER_CLASS.SUSPENDED, cause: EXPLICIT_RESUME_REQUIRED });
// The refusal of a buyer act after the resume window closed, told by the state of the resume chain's head `head`, which was not read
// back as broadcast.
function closedResumeWindow(head) {
  if (!head) return withheldResumeRefusal('the resume window has closed');
  const told = head.refusedUnsent ? 'the seller refused the last resume before broadcasting the payment; the purchase stays suspended and nothing more is sent'
    : 'a resume was saved for sending and its outcome is unknown; the purchase stays suspended, the chain is read again on each recheck, and nothing more is sent';
  return new OperationError('explicit_resume_unavailable', `the resume window has closed; ${told}`);
}
// D11: `store` is the host's PurchaseStore; `buyerAccess` is the host's
// already-resolved operator capability (null when it has none, so the paths
// that need one refuse with buyer_access_closed).
// `stopped` is the host's synchronous stop check (host-stop.mjs): every place that reads the hold also reads it, so
// while it answers stopped no seller command is sent.
// `feeCeilingOs` limits each write and the purchase total. `chain.getTransactionFees()` reads the fee for one write.
// a missing ceiling or fee refuses the buyer's Agreement write.
// `receiptFeeCeilings` and `buyerMandateCapOs` are the host's explicit seller receipt inputs; a native payment composition needs both.
// `listingVerifier` is the host's trusted `createListingVerifier` instance, the one its prepare uses, and `service` its local TP-1
// service declaration: with the wallet bridge, both are needed for protocol purchases. The seller is reached only at the verified
// chain Listing's `publicEndpoint`, where its signed discovery document is read and verified before the first wallet message.
export function createPublicProtocolPurchases(options) {
  return createProtocolPurchases(options, assertPublicPurchase);
}

export function createProtocolPurchases({ db, ops, coordinates, dacsProtocol, passiveOnly = false, fetchImpl = globalThis.fetch, now = () => Date.now(), deliveryDeadlineWatch = null, readbackCache = null, store, buyerAccess = null, admission, stopped, chain, feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs, listingVerifier, service, onAgreementCreateClaimed }, admitPurchase = null) {
  if (!passiveOnly && dacsProtocol?.twoSidedVet) checkBuyerStart(db, { dacsProtocol }, now);
  const vet = dacsProtocol?.twoSidedVet;
  if (vet !== undefined && !isTwoSidedVet(vet)) throw new TypeError('invalid two-sided check');
  const hostStop = createHostStop(stopped);
  const assertPurchaseOpen = () => { assertPurchaseActionsAdmitted(); hostStop.assert(); };
  const { transaction } = purchaseStore(store);
  const paidOrders = createPaidOrderCheck({ db, ops, chain });
  if (deliveryDeadlineWatch !== null) throw new TypeError('deliveryDeadlineWatch is not wired; invoke the separate watch.observe method explicitly');
  if (dacsProtocol?.buyerAccess !== undefined) throw new TypeError('buyerAccess moved to the top-level createProtocolPurchases option');
  if (dacsProtocol?.sellerEndpoint !== undefined) throw new TypeError('sellerEndpoint is no longer accepted');
  const readListingEligibility = listingVerifier && service ? createListingEligibilityReader({ verifier: listingVerifier, service }) : null;
  if (buyerAccess !== null && (typeof buyerAccess?.assertWallet !== 'function' || Object.prototype.toString.call(buyerAccess.assertWallet) === '[object AsyncFunction]')) throw new NotWiredError('buyer-access-not-wired');
  const commitOnSignature = commitOnSignatureConfig(dacsProtocol?.commitOnSignature);
  const assertWalletAccess = (wallet, operation = null) => {
    requireRangeCheck(operation);
    if(!buyerAccess && (dacsProtocol?.nativeSellerCommitment || operation?.terms?.protocol?.sellerCommitment === DEVNET_NATIVE_COMMITMENT_MARKER))
      throw new OperationError('buyer_access_closed',`operator buyerAccess capability is missing; ${paymentSoFar(operation)}`,{buyerAccessMissing:true});
    const checked = buyerAccess?.assertWallet(wallet);
    if (checked !== undefined) {
      if (checked && typeof checked.then === 'function') Promise.resolve(checked).catch(() => {});
      throw new NotWiredError('buyer-access-not-wired');
    }
  };
  const assertBuyerAccess = (wallet, operation = null) => {
    admitPurchase?.(operation);
    assertWalletAccess(wallet, operation);
  };
  const walletConfig = dacsProtocol?.walletAgreement, readAgreementDelivery = walletConfig?.readAgreementDelivery;
  if (readAgreementDelivery !== undefined && typeof readAgreementDelivery !== 'function') throw new TypeError('readAgreementDelivery must be a function');
  const sellerConnector = createSellerHttpsConnector();
  const sellerRequestTimeoutMs = dacsProtocol?.sellerRequestTimeoutMs ?? AUTHENTICATED_SELLER_TIMEOUT_MS;
  if (!Number.isSafeInteger(sellerRequestTimeoutMs) || sellerRequestTimeoutMs < SELLER_TIMEOUT_MIN_MS || sellerRequestTimeoutMs > 300000) throw new TypeError('sellerRequestTimeoutMs must be an integer from 1000 through 300000');
  const planWaitMs = dacsProtocol?.planWaitMs ?? PLAN_WAIT_MS;
  if (!Number.isSafeInteger(planWaitMs) || planWaitMs < 1000 || planWaitMs > 90000) throw new TypeError('planWaitMs must be an integer from 1000 through 90000');
  const sourceCapability = walletConfig?.sourceCapability ?? null;
  const evidence = { db, now, journal: walletConfig?.journal, claimsKey: wallet => transferClaimsKey(sourceCapability.pins, wallet) };
  const provenUnpaid = passiveOnly || !db ? () => false : createProvenUnpaid(evidence);
  const canRetire = passiveOnly || !db ? () => false : createRetirementProof(evidence);
  const twoSided = vet && !passiveOnly ? joinTwoSidedVet(vet, { binding: admission?.binding, db, store, ops, transaction, now, assertPurchaseOpen, journal: walletConfig?.journal,
    claimsKey: evidence.claimsKey, freeEndedPlans: () => purchases.freeEndedPlans(), transport: sourceCapability }) : null;
  function assertVetAccess(operation) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    if (!joined(operation)) throw new OperationError('two_sided_check_off', 'This purchase has no two-sided check.');
  }
  const joined = operation => {
    if (!twoSidedOrder(operation)) return null;
    if (!twoSided) throw new OperationError('two_sided_check_off', 'The two-sided check is switched off.');
    return twoSided;
  };

  // Neither a retained price range nor its RFQ substrate can fall back to a one-sided purchase.
  function requireRangeCheck(operation) {
    if (!twoSided || !isTwoSided(operation)) assertPublicPurchase(operation);
  }
  if(sourceCapability && !isDevnetAgreementTransport(sourceCapability)) throw new TypeError('opaque Agreement source capability required');
  const signatureDomainLatch = createSignatureDomainLatch();
  async function readSignatureDomainForAnswer() {
    if (typeof sourceCapability?.readRpc !== 'function') return null;
    try {
      const reply = await sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
      if (reply?.result !== 200) return null;
      const domain = signatureDomainLatch.observe(reply.response);
      return hasSignatureDomainActivationHeight(domain) ? domain : null;
    } catch { return null; }
  }
  // The host's reader of a relay that takes signed payments elsewhere (decideWalletRelease).
  const signedLane = dacsProtocol?.signedLane;
  if (signedLane !== undefined && typeof signedLane !== 'function') throw new TypeError('signedLane must be a function');
  // The host's action that closes a payment that relay began, asked only by a buyer's cancel (cancelNativePayment). Null is none.
  const closePayment = dacsProtocol?.closePayment ?? null;
  if (closePayment !== null && (typeof closePayment !== 'function' || !signedLane)) throw new TypeError('closePayment must be a function given with signedLane');
  // Only the exact synchronous answer of a step counts. A throw passes on.
  const askClose = (step, question, expected) => {
    const answer = closePayment({ step, ...question });
    if (answer === expected) return;
    Promise.resolve(answer).catch(() => {}); // a promise is no answer, and its own rejection must not end this process
    throw new OperationError('payment_recovery_uncertain', `the host did not answer that the payment is ${expected}`, { operationId: question.operationId });
  };
  const sourceTerms = (op) => Boolean(sourceCapability && canonicalize(op.terms.protocol.transportBinding) === canonicalize(sourceCapability.transportBinding));
  const walletBridge = walletConfig && !walletConfig.bridgeFor ? createDemosSr2WalletBridge({ ...walletConfig, fetchImpl, now }) : null;
  const bridgeOf = (operation) => (walletConfig?.bridgeFor ? walletConfig.bridgeFor(operation) : walletBridge);
  const walletAvailable = Boolean((walletBridge || typeof walletConfig?.bridgeFor === 'function') && readListingEligibility);
  const available = Boolean(walletAvailable && sourceCapability);
  const supportsMode = (mode) => mode === OFFLINE_AGREEMENT_MODE && available;
  // Optional operator configuration only (agreement-context-consumer.mjs).
  const agreementContext = agreementContextConfig(dacsProtocol?.agreementContext);
  const demDeliveryContext = demDeliveryContextConfig(dacsProtocol?.demDeliveryContext);
  if (demDeliveryContext && !demDeliveryContextReadBackSupplied(demDeliveryContext)) throw new TypeError('demDeliveryContext requires readBack');
  const nativeDemDelivery = nativeDemDeliveryConfig(dacsProtocol?.nativeDemDelivery);
  if (agreementContext && demDeliveryContext) throw new TypeError('configure one Agreement context capability');
  // The fixture seller commitment is refused; the native seller commitment below replaces it.
  if (dacsProtocol?.sellerSr2Commitment) throw new TypeError('fixture seller commitments are not supported');
  const nativeSellerCommitment = devnetNativeCommitmentConfig(dacsProtocol?.nativeSellerCommitment);
  const sellerCommitmentConfig=nativeSellerCommitment;
  // chain readback: the devnet seller's commitment, Deliverable
  // and evidence are read from the chain only, never the seller's journal, and
  // payment evidence only from the signed bytes the buyer was given. A native
  // DEM delivery capability other than the devnet purchased report can only
  // verify through its provider (a seller journal), so it is refused here
  // rather than kept silently; so is chain readback without a source pin.
  const chainReadback = sourceCapability ? createBuyerChainReadback({ sourceCapability, now }) : null;
  // Signed CREATE bytes this purchase has authenticated on chain, by logical address.
  const chainRetained = (operation, creates) => creates && Object.keys(creates).length ? { chainReadback: { ...operation.state.protocol.chainReadback, ...creates } } : {};
  const nativePayment = nativeAgreementPaymentConfig(dacsProtocol?.nativeAgreementPayment, { walletConfig, sellerSr2Commitment:sellerCommitmentConfig, db, ops, coordinates, fetchImpl, now, readbackCache });
  const buyerTalk = BUYER_TALKS && twoSided && typeof dacsProtocol.rfqPaymentScreen === 'function'
    && nonempty(dacsProtocol.buyerTalk?.accountId) ? dacsProtocol.buyerTalk : null;
  if (buyerTalk && admitPurchase === assertPublicPurchase) admitPurchase = buyerAdmission(buyerTalk);
  const rfqPaymentScreen = !admitPurchase || buyerTalk ? dacsProtocol?.rfqPaymentScreen : undefined;
  const nativeEvidence = nativePaymentEvidenceConfig(dacsProtocol?.nativePaymentEvidence);
  const sellerTransport = sourceDemoSellerTransportConfig(dacsProtocol?.sellerTransport);
  if (nativeEvidence && !nativePayment) throw new TypeError('native payment evidence requires the existing native Agreement/payment capability');
  if (nativeDemDelivery && (!demDeliveryContext || !nativeEvidence)) throw new TypeError('native DEM delivery requires DEM context and native payment evidence');
  if (nativeEvidence && nativeEvidence.rpcOrigin !== new URL(walletConfig.rpcUrl).origin) throw new TypeError('native evidence and the approved native wallet must use the same owned fixture origin');
  const receiptLimits = dacsProtocol?.nativeAgreementPayment ? receiptLimitsConfig(receiptFeeCeilings, buyerMandateCapOs) : null;
  // Synchronous and read-only: refuses unless this native composition's operation carries a seller receipt bound to its Agreement
  // that covers the Pay debit, its approved price plus `networkFeeOs` (the fee the chain reports now, a non-negative bigint), and
  // is no more than its price plus both fee ceilings and no more than the mandate cap. Last it checks the time left for the payment, so
  // that nothing is awaited between that check and the transaction that hands the payment out.
  function assertSellerReceiptReservation(operation, networkFeeOs) {
    if (!receiptLimits || !usesNativeAgreementPayment(operation) || typeof networkFeeOs !== 'bigint' || networkFeeOs < 0n) throw receiptRefusal(operation);
    const p = operation.state?.protocol, priceOs = operation.terms.price?.amountOs;
    const receipt = boundSellerReceipt(p?.sellerReceipt, p?.agreement?.hash);
    if (!receipt || !isOsText(priceOs)) throw receiptRefusal(operation);
    const reservedOs = BigInt(receipt.reservedMaximumOs), price = BigInt(priceOs);
    const range = isRange(operation), anchor = range ? 0n : receiptLimits.anchorFeeOs;
    if ((range && networkFeeOs < SDK_GAS_OS) || price + networkFeeOs > reservedOs
      || reservedOs > price + receiptLimits.payFeeOs + anchor || reservedOs > receiptLimits.capOs) throw receiptRefusal(operation);
    requireTimeToPay(operation);
  }
  const anchors = null; // No fixture substrate remains.
  const unavailable = (operation) => new OperationError('dacs_protocol_unavailable', `source-bound DACS protocol purchases are not configured on this server; ${paymentSoFar(operation, 'nothing was prepared')}`);

  function assertSellerDeclaration(operation) {
    const declared = operation.terms.protocol.sellerTransport;
    if (declared && (!sellerTransport || canonicalize(declared) !== canonicalize(sellerTransport.declaration))) throw new OperationError('seller_transport_changed', 'the signed seller transport context is unavailable or changed');
    return declared;
  }
  // A purchase is delegated when the transport names a delegated channel for it: the seller holds its session key and the buyer holds none.
  const isDelegated = (operation) => sellerTransport?.delegatedCommandsFor?.(operation) != null;
  // The delegated endpoint, for a flow that already checked the seller declaration: a URL whose origin is the one the purchase pinned.
  function checkedDelegatedEndpoint(operation) {
    const selection = sellerTransport.delegatedCommandsFor?.(operation), endpoint = selection?.endpoint;
    if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) throw new OperationError('seller_agent_unavailable', `no seller agent endpoint is known for this seller; ${paymentSoFar(operation, 'nothing was signed or paid')}`);
    if (new URL(endpoint).origin !== operation.terms.protocol.sellerAgent) throw new OperationError('seller_agent_changed', `the seller agent endpoint changed since this purchase was prepared; ${paymentSoFar(operation, 'nothing was signed or paid')}`);
    return selection;
  }
  // The session client of one delegated step, checked before the step saves anything; its request records advance the step's row through `holder`.
  function delegatedSessionClient(holder) {
    assertSellerDeclaration(holder.get());
    return delegatedClientOf(holder, checkedDelegatedEndpoint(holder.get())).client;
  }
  // Every delegated request reads the buyer's approval, so both reader methods must be there before the wallet signs the first message.
  function assertApprovalReader({ approval }) {
    if (typeof approval?.readBeginState !== 'function' || typeof approval.read !== 'function') {
      throw new OperationError('seller_agent_unavailable', 'the seller session requires a buyer approval reader');
    }
  }
  const feeLimits = { feeCeilingOs: feeCeilingOs ?? null, receiptFeeCeilings: receiptFeeCeilings ?? null, buyerMandateCapOs: buyerMandateCapOs ?? null };
  function approvalRenewal(operation, challengeId) {
    requireRangeCheck(operation);
    if (separateStart(operation)) return null; // Check the saved values without renewing the connection.
    const row = challengeId === undefined ? operation : ops.get(operation.accountId, operation.id);
    const begin = row?.state.protocol?.sessionBegin, saved = begin?.approvalSnapshot, journal = walletConfig?.journal;
    const unproven = row?.status === 'agreement_pending' && digestString(saved?.recoveryDigest)
      && (recoversHere(saved, admission.binding, journal) || keptAgreement(row, saved, admission.binding, journal, feeLimits))
      && journalHolders.get(journal)?.holderState(saved.holder) === 'unproven';
    if (unproven) {
      checkSessionWindow(row, approvalBaseline(row.state.protocol), approvalTime(row, db, now), begin.scope);
      if (isRange(row) && (row.termsHash !== operation.termsHash || saved.holder !== operation.state.protocol.sessionBegin.approvalSnapshot.holder)) throw approvalError('approval_scope_changed');
    }
    const approvalSnapshot = unproven && takenOver(row, saved, admission.binding, journal, feeLimits, 'unproven');
    if (!approvalSnapshot) {
      if (row.terms.protocol?.partyCheck !== 'two-sided' && (row.status === 'awaiting_approval' || (row.status === 'agreement_pending' && saved))) requireOrdinaryApproval(row);
      if (challengeId !== undefined) throw new OperationError('invalid_state', 'this purchase no longer needs approval renewal');
      return null;
    }
    if (challengeId === undefined) return { 'seller-session': `continue on connection ${approvalSnapshot.bindingDigest}${isRange(row) ? '. Nothing is paid.' : ''}` };
    return save(row, { sessionBegin: { ...begin, approvalSnapshot } }, { event: 'protocol_seller_approval_renewed', data: { challengeId } });
  }
  // The same renewal for a two-sided purchase, asked with a request of its own. It moves no deadline and ends with the first one saved.
  function continuation(operation, challengeId) {
    if (!twoSidedOrder(operation)) return null;
    const renewed = approvalRenewal(operation, challengeId);
    if (!renewed || challengeId !== undefined) return renewed;
    const { originalDeadline, currentDeadline, expiresAt } = operation.state.protocol.sessionBegin.approvalSnapshot;
    return { connection: approvalDigest(admission.binding), until: Math.min(originalDeadline, currentDeadline, expiresAt) };
  }
  // Without a renewal the approved values decide. Their comparison waits, so only approvalRenewal itself runs inside a transaction.
  async function checkedRenewal(operation) {
    const renewal = approvalRenewal(operation), { status, state } = operation;
    if (!renewal && (status === 'awaiting_approval' || (status === 'agreement_pending' && state.protocol?.sessionBegin?.approvalSnapshot))) await requireApprovedValues(operation);
    return renewal;
  }
  const sellerRequestTime = row => ['agreement_pending', 'awaiting_approval', 'approved'].includes(row.status) ? approvalTime(row, db, now) : now();
  // `paid.txHash`: the transfer that the payment report of this client read again on the chain, if it did.
  function delegatedClientOf(holder, { endpoint, approval }, paid = {}) {
    assertApprovalReader({ approval });
    const records = createSellerRequestRecords({ db, ops, transaction, holder, now, hostStop, readBeginState: approval.readBeginState });
    function assertNotStopped(path, route, readback = false) {
      records.assertNotStopped(path);
      const begin = path === DACS_SELLER_SESSION_PATHS.begin;
      const row = holder.get(), answer = begin ? null : readApproval(approval.read, row.id, APPROVAL_FIELDS);
      const payment = route === DACS_SELLER_HTTP_PATHS.payments;
      // Even an empty pair must be checked against an approval another attempt just saved.
      try {
        const saved = transaction(db, () => {
          const latest = ops.get(row.accountId, row.id);
          if (!latest) throw new StaleProtocolCheck(row);
          const time = sellerRequestTime(latest);
          const approvalSnapshot = begin ? checkBeginApproval(latest, admission.binding, time, walletConfig?.journal, feeLimits)
            : checkApproval(latest, answer, admission.binding, time, payment, walletConfig?.journal, readback, feeLimits, paid.txHash);
          // A rival may already have finished this request. Only a new save requires unchanged progress.
          if (!approvalSnapshot) return latest;
          if (!sameProgress(row, latest)) throw new StaleProtocolCheck(row);
          const base = latest.state.protocol;
          const protocol = { ...base, sessionBegin: { ...base.sessionBegin, approvalSnapshot },
            revision: revisionOf(latest) + 1, progressGeneration: progressGenerationOf(latest) };
          checkApprovalSpace(latest.state, protocol);
          return ops.transition(row.id, latest.status, latest.status, { state: { protocol }, event: 'protocol_seller_approval_saved' });
        });
        if (sameProgress(row, saved)) holder.set(saved);
      } catch (cause) {
        if (cause instanceof OperationError && !(cause instanceof StaleProtocolCheck)) throw cause;
        throw unreadable(cause);
      }
    }
    const requestRecords = { ...records, assertNotStopped };
    return { requestRecords, client: createSellerSessionCommandClient({ endpoint, seller: holder.get().terms.seller.claim, connector: sellerConnector, requestRecords,
      partyCheck: holder.get().terms.protocol?.partyCheck, admission, assertNotStopped: requestRecords.assertNotStopped, now }) };
  }
  // The command adapter of a delegated purchase, for a flow that already checked the seller declaration: the pinned endpoint and
  // the saved capability and wallet delegation are checked before anything is built. It holds no key and signs nothing. Its
  // failure members are the seller client's, for the Agreement exchange's notes. Its commitment, payment and bundle methods take the
  // Base seller client's arguments and answer its unwrapped answers; so does `commitOnSignature`, present when the purchase commits
  // on signature.
  const ALT_HANDOFFS = 'alternateCommandHandoffs';
  const progressKey = handoffs => handoffs ? 'alternatePaymentProgress' : 'paymentProgress';
  const laneOf = (p, handoffs) => handoffs ? { ...p, delegatedCommandHandoffs: p[handoffs], paymentProgress: p[progressKey(handoffs)] } : p;
  const commandLane = pipe => laneOf(pipe.holder.get().state.protocol, pipe.handoffs);
  function delegatedCommands(holder, handoffs) {
    const operation = holder.get(), selection = checkedDelegatedEndpoint(operation), p = operation.state.protocol;
    if (!p.sessionCommandCapability || !p.sessionDelegation?.signature) throw new OperationError('invalid_state', `this purchase has no saved seller capability; ${paymentSoFar(operation, 'nothing was sent')}`);
    if (restoreResumeSuspension(holder)) throw withheldPaymentError();
    const paid = {}, { client, requestRecords } = delegatedClientOf(holder, selection, paid), pipe = { holder, client, requestRecords, failures: commandFailures(), ...(handoffs ? { handoffs } : {}) };
    const checkPayment = async () => { await assertPaymentCommitment(holder.get()); paid.txHash = await readPaidAgain(holder.get()); };
    const send = (route) => contextCommand(pipe, route), effect = (route, payload) => effectCommand(pipe, route, payload);
    const { commitments, payments, bundleRequest, bundleCountersignature, bundleBuyerCopy } = DACS_SELLER_HTTP_PATHS;
    return { origin: new URL(selection.endpoint).origin, contextChallenge: () => send(DACS_SELLER_HTTP_PATHS.contextChallenge), request: send,
      reaskContext: (prior) => contextCommand(pipe, DACS_SELLER_HTTP_PATHS.context, prior),
      entry: (jobId) => entryCommand(pipe, jobId),
      propose: (body) => proposalCommand(pipe, body),
      agreementState: async (transportIdentity, { resumeSuspensionId, room } = {}) => {
        await settleProposal(pipe);
        return resumeSuspensionId ? resumeStateRead(pipe, transportIdentity, resumeSuspensionId, room)
          : runCommand(pipe, admitCommand(pipe, DACS_SELLER_HTTP_PATHS.state, { transportIdentity }));
      },
      commit: (jobId, { signedProjection } = {}) => effect(commitments, { jobId, ...(signedProjection === undefined ? {} : { signedProjectionText: JSON.stringify(signedProjection) }) }), // P303B02B-AMEND-1216 A1: preserve the signed CREATE bytes.
      submitPayment: async (body) => { await checkPayment(); return paymentCommand({ ...pipe, checkPayment }, payments, body); },
      bundleRequest: (jobId) => bundleCommand(pipe, bundleRequest, { jobId }),
      countersign: (jobId, buyerSignature) => bundleCommand(pipe, bundleCountersignature, { jobId, buyerSignature }),
      confirmBuyerCopy: async (jobId) => runCommand(pipe, admitCommand(pipe, bundleBuyerCopy, { jobId })),
      // Its own failure record, so a detached early commitment never changes the cause the Agreement exchange reads.
      ...(commitOnSignature ? { commitOnSignature: (jobId, agreement, signedProjection) => signatureCommitment({ ...pipe, failures: commandFailures() }, jobId, agreement, signedProjection) } : {}),
      recordFailure: (error) => requestRecords.failure(error),
      get failureCause() { return pipe.failures.cause; },
      get failureDispatched() { return pipe.failures.dispatched; } };
  }
  // One context command on `route`. Its request ID and body are saved once, with a 'pending' handoff entry; a restart sends the same
  // ID and bytes, and a saved answer or signed refusal answers with nothing sent.
  // With `reaskOf`, the ID of a saved answered command whose outcome the seller left unknown, one new command is admitted that records it.
  // After the seller's undecided answer the same ID and bytes go out again once the gap since that send is over, all within one route
  // timeout; a call made inside the gap first waits for the rest of it. Without the time for another ask that answer is thrown.
  async function contextCommand(pipe, route, reaskOf) {
    const field = CONTEXT_COMMAND_FIELDS[route], state = () => pipe.holder.get().state.protocol, limit = SELLER_REQUEST_POLICY[route].timeoutMs, end = performance.now() + limit;
    if (reaskOf || !state()[field]) admitCommand(pipe, route, {}, { patch: (requestId, body) => ({ [field]: { requestId, body } }), ...(reaskOf ? { members: { reaskOf } } : {}) });
    const operation = pipe.holder.get(), { requestId } = operation.state.protocol[field];
    const ask = () => runContext(pipe, state, requestId, limit, end);
    return route === DACS_SELLER_HTTP_PATHS.context && joined(operation) ? twoSided.context(operation, ask) : ask();
  }
  async function runContext(pipe, state, requestId, limit, end) {
    for (let timeoutMs = limit, undecided = null; ;) {
      const wait = reaskWait(state(), requestId, contextAskEnd);
      if (undecided || wait) timeoutMs = Math.floor(end - performance.now() - wait);
      if (undecided && (wait === null || timeoutMs < SELLER_TIMEOUT_MIN_MS)) throw undecided;
      if (wait) {
        await new Promise((resolve) => { setTimeout(resolve, wait); });
        timeoutMs = Math.min(timeoutMs, Math.floor(end - performance.now()));
        if (timeoutMs < SELLER_TIMEOUT_MIN_MS) throw undecided ?? stillUndecided();
      }
      try { return await runCommand(pipe, requestId, timeoutMs); } catch (error) {
        if (error?.code !== 'seller_command_answer_invalid') throw error;
        undecided = error;
      }
    }
  }
  const entryFlights = new Map();
  function entryCommand(pipe, jobId) {
    pipe.requestRecords.assertNotStopped(DACS_SELLER_SESSION_PATHS.commands, ENTRY_ROUTE);
    const p = pipe.holder.get().state.protocol, field = CONTEXT_COMMAND_FIELDS[ENTRY_ROUTE];
    const saved = p[field], payload = { jobId }, generation = p.sessionCommandCapability.generation;
    const entries = routeEntries(p, ENTRY_ROUTE);
    if (entries.length !== (saved ? 1 : 0) || entries[0]?.[0] !== saved?.requestId) {
      throw new OperationError('stored_request_mismatch', 'The entry request does not match the saved command.');
    }
    if (saved) {
      const { requestId, body } = saved, handoff = p.delegatedCommandHandoffs?.[requestId];
      const expected = canonicalize(delegatedCommandBody(p, requestId, ENTRY_ROUTE, payload, null));
      if (handoff?.route !== ENTRY_ROUTE || saved.generation !== generation || !body || canonicalize(body) !== expected
        || handoff.bodyB64 !== Buffer.from(expected).toString('base64url')
        || (handoff.answer && handoff.request?.generation !== generation)) {
        throw new OperationError('stored_request_mismatch', 'The saved entry differs from this purchase.');
      }
    } else {
      admitCommand(pipe, ENTRY_ROUTE, payload, { agreementHash: null, patch: (requestId, body) => ({ [field]: { requestId, body, generation } }) });
    }
    const { requestId, body: { bodyHash } } = pipe.holder.get().state.protocol[field];
    if (!entryFlights.has(bodyHash)) {
      entryFlights.set(bodyHash, runCommand(pipe, requestId).finally(() => entryFlights.delete(bodyHash)));
    }
    return entryFlights.get(bodyHash);
  }
  // What is left of the wait after the seller's undecided answer to the latest ask of the command first saved under `firstId`, or null
  // when no such answer holds it back. A wait that would reach `endOf` the asks, the end of the session or the approval, is none.
  function reaskWait(p, firstId, endOf = sellerSessionEnd) {
    const wait = undecidedWait(p, firstId, now());
    return wait !== null && now() + wait < endOf(p) ? wait : null;
  }
  // A context step also needs the safety margin of the seller's delegation (requireDelegationMargin).
  const contextAskEnd = (p) => Math.min(sellerSessionEnd(p), p.sessionDelegation.payload.expiresAt - SELLER_DELEGATION_SAFETY_MARGIN_MS);
  // The proposal: the latest entry with the same payload answers or is sent again, and only without one is a new ID admitted. Before
  // the seller bound an Agreement it carries no Agreement hash and accepts an answer that bound the planned Agreement or none.
  async function proposalCommand(pipe, payload) {
    const route = DACS_SELLER_HTTP_PATHS.proposals;
    keepSavedBinding(pipe.holder);
    const selected = selectedEffectEntry(pipe.holder.get().state.protocol, route, payload);
    if (selected && pipe.holder.get().state.protocol.delegatedCommandHandoffs[selected].stage === 'pending') return resendProposal(pipe, selected);
    return runCommand(pipe, selected ?? admitCommand(pipe, route, payload));
  }
  // A withheld lookup permits one linked report in budget. Only one late check per purchase runs here at a time.
  async function effectCommand(pipe, route, payload, timeoutMs) {
    const operation = pipe.holder.get(), { id } = operation, p = commandLane(pipe), payments = route === DACS_SELLER_HTTP_PATHS.payments, selected = selectedEffectEntry(p, route, payload);
    pipe.failures.unsent(() => assertStoredBinding(pipe.holder.get()));
    const candidate = payments && !selected ? paymentCandidate(p, operation) : undefined;
    if (candidate) return savedAnswer(candidate, operation);
    const entry = p.delegatedCommandHandoffs?.[selected], unsent = entry !== undefined && entry.stage !== 'answered' && !entry.resumeOf;
    const late = payments && !pipe.handoffs && lateResume(p, now());
    if (late || (payments && sessionEnded(p) && (selected === null || unsent || refusedResumeScope(p, entry) || answerOpen(p, selected, operation)))) {
      if (pipe.handoffs || lateReports.has(id)) throw stillUndecided();
      lateReports.add(id);
      try {
        const answer = await reportLate(pipe, payload, timeoutMs ?? sellerRequestTimeoutMs, selected, { now, minimum: SELLER_TIMEOUT_MIN_MS, paymentOpen, admit: () => admitCommand(pipe, route, payload, { late: true }),
          reload: async () => {
            const seen = pipe.holder.get(), row = ops.get(seen.accountId, id);
            if (!row || !sameProgress(seen, row) || revisionOf(row) !== revisionOf(seen)
              || !sessionEnded(row.state.protocol) || row.state.protocol.transfer?.txHash !== payload.txHash) throw new StaleRequestRecords(seen);
            pipe.holder.set(row);
            pipe.requestRecords.assertNotStopped(DACS_SELLER_SESSION_PATHS.commands, route, true);
            assertBuyerAccess(row.terms.buyer.wallet, row);
            assertStoredBinding(row);
            await pipe.checkPayment();
          },
          remember: (paymentProgress) => pipe.holder.set(save(pipe.holder.get(), { paymentProgress }, { event: 'protocol_payment_progress' })),
          rebase: (_patch, time) => pipe.holder.set(save(pipe.holder.get(), (base) => rebaseLatePayment(base, payload, time), { event: 'protocol_payment_progress' })) });
        if (late && !paymentOpen(answer)) pipe.holder.set(saveHandoffEntry(pipe.holder.get(), late[0], { ...late[1], lateReported: true }, { sellerSuspension: undefined }, 'protocol_seller_resume_reported'));
        return answer;
      } finally { lateReports.delete(id); }
    }
    const reaskOf = selected === null ? null : p.delegatedCommandHandoffs[selected].reaskOf ?? selected;
    const assertReaskDue = () => { if (reaskWait(commandLane(pipe), reaskOf)) throw stillUndecided(); };
    const askAnew = () => { assertReaskDue(); return admitCommand(pipe, route, payload, { members: { reaskOf } }); };
    if (selected === null || !answerOpen(p, selected, operation)) {
      if (payments || selected === null || p.delegatedCommandHandoffs[selected].stage === 'answered') {
        return runCommand(pipe, selected ?? admitCommand(pipe, route, payload), timeoutMs);
      }
      assertReaskDue();
      if (undecidedAgain(p, selected)) return runCommand(pipe, askAnew(), timeoutMs);
      return runOrAskAgain({ requestId: selected, run: (requestId) => runCommand(pipe, requestId, timeoutMs), refusalOf: () => undefined,
        sentBefore: (requestId) => mayHaveReachedSeller(p, requestId), admitAgain: askAnew });
    }
    const held = reaskHeldBack(p, reaskOf, now(), (sellerRequests) => pipe.holder.set(save(pipe.holder.get(), { sellerRequests })));
    if (held) return savedAnswer(held, operation);
    if (payments && unsent && !mayHaveReachedSeller(p, selected)) { assertReaskDue(); return runCommand(pipe, selected, timeoutMs); }
    if (!payments || !paymentLookup(p, selected)) return runCommand(pipe, askAnew(), timeoutMs);
    // For expiry, link only after the lookup and a peer_expired answer to the identical resend.
    const end = performance.now() + timeoutMs;
    for (const replayOnly of [true, false]) {
      try { return await runCommand(pipe, selected, timeoutMs, replayOnly); } catch (error) {
        timeoutMs = Math.floor(end - performance.now());
        if (error?.code !== 'seller_command_answer_invalid' || timeoutMs < SELLER_TIMEOUT_MIN_MS || sessionEnded(p)) throw error;
        const record = p.sellerRequests?.[sessionRequestKey(selected)];
        if (!record) throw error;
        if (replayOnly ? error.details?.withheldLookup : error.details?.peerExpired) return runCommand(pipe, askAnew(), timeoutMs);
        if (!replayOnly || entry.stage !== 'pending' || !error.details?.undecided) throw error;
        const sent = record.sentAt;
        if (sent === undefined ? !begunByAlpha2(p) : !Number.isSafeInteger(sent) || now() - sent < REASK_GAP_MS) throw error;
        assertReaskDue();
      }
    }
  }
  async function paymentCommand(pipe, route, payload) {
    const { holder } = pipe;
    const before = commandLane(pipe);
    try {
      return await pollPayment({ protocol: () => commandLane(pipe), route, payload, now, budget: sellerRequestTimeoutMs, minimum: SELLER_TIMEOUT_MIN_MS, sessionEnd: sellerSessionEnd,
        ask: (timeoutMs) => effectCommand(pipe, route, payload, timeoutMs),
        remember: (paymentProgress, sellerRequests) => holder.set(save(holder.get(), { [progressKey(pipe.handoffs)]: paymentProgress, ...(sellerRequests && { sellerRequests }) }, { event: 'protocol_payment_progress' })) });
    } catch (error) {
      // Keep the ask and its wait intact. The saved pointer still needs a fresh chain read.
      if (!mayUseReadyAnswer(before, error)) throw error;
      const entry = paymentCandidate(before, holder.get());
      if (!entry || !heldEvidence(entry.answer.result.answer.delivery)
        || canonicalize(savedCommandBody(entry).body.payload) !== canonicalize(payload)) throw error;
      return savedAnswer(entry, holder.get());
    }
  }
  const sessionEnded = p => now() >= sellerSessionEnd(p);
  // A bundle request or countersignature, asked again under a new request ID when the saved one ran out without a usable answer.
  function bundleCommand(pipe, route, payload) {
    const entryOf = (requestId) => pipe.holder.get().state.protocol.delegatedCommandHandoffs[requestId];
    return runOrAskAgain({ requestId: selectedEffectEntry(pipe.holder.get().state.protocol, route, payload) ?? admitCommand(pipe, route, payload),
      run: (requestId) => runCommand(pipe, requestId), refusalOf: (requestId) => entryOf(requestId).refusal, sentBefore: (requestId) => mayHaveReachedSeller(pipe.holder.get().state.protocol, requestId),
      admitAgain: (requestId) => admitCommand(pipe, route, payload, { members: { reaskOf: entryOf(requestId).reaskOf ?? requestId } }) });
  }
  // Refuses invalid_state unless the stored purchase row holds the seller's binding of the row's Agreement hash. The stored row is
  // read, not the caller's copy, so a binding removed or changed since that copy was taken is seen.
  function assertStoredBinding(operation) {
    const p = ops.get(operation.accountId, operation.id)?.state.protocol, bound = p?.agreementBinding?.agreementHash;
    if (typeof bound !== 'string' || bound !== p.agreement?.hash) throw unconfirmedBinding();
  }
  // The early commitment of a purchase that commits on signature, sent through the same command path. The wallet's callback is
  // detached, so the gate reads the stored row: the seller's saved binding, the hash of the Agreement the callback names and the
  // planned Agreement hash must be one string, or it refuses invalid_state with nothing admitted, saved or sent. Only then is a
  // saved entry with the same payload answered or sent again; otherwise a new one is admitted under the checked hash. The payload
  // carries the signed CREATE as its JSON text, because the CREATE's hash covers its key order and the command bytes are canonical.
  async function signatureCommitment(pipe, jobId, agreement, signedProjection) {
    const agreementHash = signatureBinding(pipe.holder.get(), agreement), route = DACS_SELLER_HTTP_PATHS.commitmentSignature;
    const payload = { jobId, agreement, signedProjectionText: JSON.stringify(signedProjection) };
    const selected = selectedEffectEntry(pipe.holder.get().state.protocol, route, payload);
    return runCommand(pipe, selected ?? admitCommand(pipe, route, payload, { agreementHash }));
  }
  // The stored binding's Agreement hash when it equals the hash of `agreement` and the planned hash; else unconfirmedBinding. An
  // `agreement` that cannot be hashed is refused; one that is not an Agreement cannot have the planned hash.
  function signatureBinding(operation, agreement) {
    const p = ops.get(operation.accountId, operation.id)?.state.protocol, bound = p?.agreementBinding?.agreementHash;
    let signed;
    try { signed = contentHash(agreement); } catch { /* refused below */ }
    if (typeof bound !== 'string' || bound !== signed || bound !== p.planned?.plan?.agreementHash) throw unconfirmedBinding();
    return bound;
  }
  // The answered payment entry that points at a ready delivery and carries the payment evidence's signed projection: the purchase
  // reads it back from the chain before it relies on it, and while it is kept answered no other payment is sent.
  const paymentCandidate = (p, operation) => routeEntries(p, DACS_SELLER_HTTP_PATHS.payments).map(([, entry]) => entry).find((entry) => entry.stage === 'answered' && !entry.refusal
    && DELIVERY_READY.has(savedAnswer(entry, operation).delivery?.status) && isRecord(savedAnswer(entry, operation).signedProjection));
  // The same payment claim stays open while the seller waits for delivery evidence.
  const heldEvidence = delivery => delivery?.status === 'delivery-ready' && delivery.evidencePublication === 'held-readback-only';
  const paymentOpen = (answer) => answer.status !== 'rejected' && (!DELIVERY_READY.has(answer.delivery?.status) || heldEvidence(answer.delivery));
  // Recheck a refusal without a result, a pending re-ask or a payment awaiting the seller.
  // An unanswered resume opens for ordinary checks once delivery reads back or a late report has a final answer.
  function answerOpen(p, requestId, operation) {
    const entry = p.delegatedCommandHandoffs[requestId];
    if (entry.stage !== 'answered' && entry.resumeOf) return entry.lateReported === true || entry.resumeReadback === 'included';
    if (entry.stage !== 'answered') return entry.reaskOf !== undefined || (entry.route === DACS_SELLER_HTTP_PATHS.payments && mayHaveReachedSeller(p, requestId));
    if (entry.refusal) return refusedWithoutResult(entry.route, entry.refusal);
    if (entry.route !== DACS_SELLER_HTTP_PATHS.payments) return false;
    return paymentOpen(savedAnswer(entry, operation));
  }
  // Before any other Agreement command: a saved bound proposal answer whose binding was not saved yet saves it, and the latest
  // proposal, when its answer was never saved, is sent again.
  async function settleProposal(pipe) {
    keepSavedBinding(pipe.holder);
    const [latest] = routeEntries(pipe.holder.get().state.protocol, DACS_SELLER_HTTP_PATHS.proposals);
    if (latest?.[1].stage === 'pending') await resendProposal(pipe, latest[0]);
  }
  // Two undecided replies delay the first resend and the planned request. A bound seller can return its result immediately.
  async function resendProposal(pipe, requestId) {
    const p = pipe.holder.get().state.protocol, body = savedCommandBody(p.delegatedCommandHandoffs[requestId]);
    if (body.scope.agreementHash !== null) return askPlannedProposal(pipe, requestId, body, runCommand, reaskWait);
    if (reaskWait(p, requestId)) throw stillUndecided();
    if (!undecidedAgain(p, requestId)) {
      try { return await runCommand(pipe, requestId); }
      catch (error) {
        if (error?.code !== 'seller_command_answer_invalid'
          || pipe.holder.get().state.protocol.sellerRequests?.[sessionRequestKey(requestId)]?.undecided) throw error;
      }
    }
    return runCommand(pipe, admitCommand(pipe, body.body.route, body.body.payload, { agreementHash: p.planned.plan.agreementHash }));
  }
  // Reuse only the state read for this suspension. With a saved read, room(null) checks capacity without writing.
  async function resumeStateRead(pipe, transportIdentity, resumeSuspensionId, room) {
    const payload = canonicalize({ transportIdentity }), [saved] = routeEntries(pipe.holder.get().state.protocol, DACS_SELLER_HTTP_PATHS.state)
      .find(([, entry]) => entry.resumeOf === resumeSuspensionId && canonicalize(savedCommandBody(entry).body.payload) === payload) ?? [];
    if (saved) pipe.failures.unsent(() => room(null));
    return runCommand(pipe, saved ?? admitCommand(pipe, DACS_SELLER_HTTP_PATHS.state, { transportIdentity }, { room, members: { resumeOf: resumeSuspensionId } }));
  }
  // Save a pending command before sending. At capacity its request, handoff and removal of earlier progress
  // share one revision-checked write. The state read of a resume reserves room for both commands.
  function admitCommand({ holder, requestRecords, failures, handoffs }, route, payload, { patch = () => ({}), agreementHash, room = () => {}, members = {}, late = false } = {}) {
    return failures.unsent(() => {
      const requestId = randomUUID(), body = delegatedCommandBody(holder.get().state.protocol, requestId, route, payload, agreementHash);
      const p = holder.get().state.protocol, space = route === DACS_SELLER_HTTP_PATHS.payments ? paymentCommandRoom(laneOf(p, handoffs), body) : room(body);
      // Both histories share one size limit. Only compact entries belonging to this command's lane.
      const key = handoffs ?? 'delegatedCommandHandoffs';
      const other = handoffs ? p.delegatedCommandHandoffs : p[ALT_HANDOFFS];
      const entries = space?.delegatedCommandHandoffs ?? p[key];
      const entry = { ...pendingHandoffEntry({ delegatedCommandHandoffs: { ...other, ...entries } }, body), ...members };
      const compact = space && { sellerRequests: space.sellerRequests, ...patch(requestId, body),
        [key]: { ...entries, [requestId]: { ...entry, revision: revisionOf(holder.get()) + 1 } } };
      if (ENTRY_ROUTE && route === ENTRY_ROUTE) {
        // Persist the ID with its handoff. The session client records the attempt before transmission.
        requestRecords.preview(DACS_SELLER_SESSION_PATHS.commands, body);
        admitNewSessionRequest(p, entry.bodyB64);
      } else requestRecords.start(DACS_SELLER_SESSION_PATHS.commands, body, late, false, compact);
      if (!compact) holder.set(saveHandoffEntry(holder.get(), requestId, entry, patch(requestId, body), 'protocol_seller_command_saved', handoffs));
      return requestId;
    });
  }
  // Reuse every saved answer, including refusals, except a payment progress answer. Only a timed out state read gets one more
  // attempt here, with the same bytes.
  // A payment lookup uses the exact saved command. Save its verified handoff before the request snapshot.
  // A withheld payment suspends the purchase, including when answered from the saved entry.
  async function runCommand({ holder, client, requestRecords, failures, handoffs }, requestId, timeoutMs, replayOnly = false) {
    const operation = holder.get(), p = laneOf(operation.state.protocol, handoffs), entry = p.delegatedCommandHandoffs[requestId];
    if (entry.answer && entry.refusal?.cause === EXPLICIT_RESUME_REQUIRED) { if (!handoffs) requestRecords.suspend(EXPLICIT_RESUME_REQUIRED, DACS_SELLER_HTTP_PATHS.payments); throw withheldPaymentError(); }
    if (entry.answer && !replayOnly) return savedAnswer(entry, operation);
    if (entry.resumeOf && entry.route === DACS_SELLER_HTTP_PATHS.payments) return sendResume({ holder, client, requestRecords, failures }, requestId, entry);
    const sellerWrite = BINDING_GATED_ROUTES.has(entry.route) || entry.route === DACS_SELLER_HTTP_PATHS.commitmentSignature;
    const body = entry.answer ? lookupBody(p, requestId) : savedCommandBody(entry), end = performance.now() + sellerRequestTimeoutMs;
    const send = ms => failures.send(() => client.command({ body, expected: commandExpectation(p, body), replayOnly, timeoutMs: ms }));
    const sent = await send(timeoutMs ?? (sellerWrite ? sellerRequestTimeoutMs : undefined)).catch(error => {
      if (entry.route !== DACS_SELLER_HTTP_PATHS.state || body.body?.route !== entry.route || !(error instanceof SellerHttpsConnectorError) || error.causeCode !== 'timeout') throw error;
      const left = Math.min(approvalEnd(holder.get()), sellerSessionEnd(p)) - now();
      const ms = Math.floor(Math.min(left, end - performance.now(), SELLER_REQUEST_POLICY[DACS_SELLER_SESSION_PATHS.commands].timeoutMs));
      if (!(ms >= SELLER_TIMEOUT_MIN_MS)) throw error;
      return send(ms);
    });
    const answered = answeredHandoffEntry(entry, sent.request, sent.bodyBytes, sent.status, operation);
    if (entry.answer && !answered.refusal && canonicalize(entry.answer) === canonicalize(answered.answer)) return finishAnswer(sent, requestRecords, entry, handoffs, operation);
    // The two-sided payment check needs the signed replay. Neither half may commit alone.
    if (entry.route === DACS_SELLER_HTTP_PATHS.contextChallenge && !answered.refusal && twoSidedOrder(operation)) {
      return transaction(db, () => {
        const saved = saveAnswer(holder, requestId, () => ({ entry: answered }));
        sent.finish();
        const { peer, sellerRequests } = holder.get().state.protocol;
        if (!peer || sellerRequests[sessionRequestKey(requestId)]?.answer?.headers[DACS_SELLER_HTTP_HEADER] !== peer) {
          throw new OperationError('invalid_state', 'The signed seller challenge could not be saved with its answer.');
        }
        return savedAnswer(saved, operation);
      });
    }
    // A lookup keeps the time its payment was sent, so a signed answer without a result saves its own pause before the next ask.
    const paymentProgress = refusedWithoutResult(entry.route, answered.refusal) ? { requestId, received: now(), pause: REASK_GAP_MS, lookup: false } : undefined;
    const saved = saveAnswer(holder, requestId, () => ({ entry: answered, patch: replayOnly ? { [progressKey(handoffs)]: paymentProgress } : {} }), undefined, handoffs);
    if (!handoffs && replayOnly && saved.refusal?.cause === EXPLICIT_RESUME_REQUIRED) requestRecords.suspend(EXPLICIT_RESUME_REQUIRED, entry.route);
    keepBinding(holder, saved);
    return finishAnswer(sent, requestRecords, saved, handoffs, operation);
  }
  // Store the saved answer. A withheld payment raises a suspension that only the buyer's explicit resume clears.
  function finishAnswer(sent, requestRecords, saved, handoffs, operation) {
    const withheld = saved.refusal?.cause === EXPLICIT_RESUME_REQUIRED;
    try { sent.finish(withheld && !handoffs ? SUSPENDED_FINISH : undefined); } catch (error) { requestRecords.failure(error); }
    if (withheld) throw withheldPaymentError();
    return savedAnswer(saved, operation);
  }
  function sendResume(pipe, requestId, entry) {
    const act = explicitResumeScope.getStore()?.act;
    if (!explicitResumeTaker()?.(DACS_SELLER_HTTP_PATHS.payments)) throw withheldPaymentError();
    const saveEntry = (id, change, restore, event) => saveAnswer(pipe.holder, id, (row) => resumeEnding(row, id, act, change, restore), event);
    return sendPaymentResume(pipe, requestId, entry, { saveEntry, finishAnswer, timeout: RESUME_TIMEOUT_MS, minimum: SELLER_TIMEOUT_MIN_MS,
      closed: (head) => resumeWindowClosed(pipe.holder.get()) && closedResumeWindow(head) });
  }
  // The entry and protocol patch that end act `act` on resume entry `requestId` of `row` with `change`: the act's own in-flight mark
  // is removed, and the suspension the entry stands for is written back when `restore` and none is stored, or else cleared when stored.
  function resumeEnding(row, requestId, act, change, restore) {
    const p = row.state.protocol, entry = { ...p.delegatedCommandHandoffs[requestId], ...change }, { id } = entry.resumeSuspension;
    if (resumeHead(p)?.[0] !== requestId || entry.inFlight?.act !== act || entry.lateReported || (restore && entry.resumeReadback)) throw new StaleProtocolCheck(row);
    delete entry.inFlight;
    return { entry, patch: { sellerSuspension: restore ? p.sellerSuspension ?? entry.resumeSuspension : p.sellerSuspension?.id === id ? undefined : p.sellerSuspension } };
  }
  // A lookup overtaken while the same progress entry stands is stale. A competing answer must match exactly.
  // An unanswered resume may retry once over a restore or chain readback that kept the purchase status.
  function saveAnswer(holder, requestId, ending, event = 'protocol_seller_command_answered', handoffs) {
    const write = (row) => { const { entry, patch } = ending(row); holder.set(saveHandoffEntry(row, requestId, entry, patch, event, handoffs)); return entry; };
    try { return write(holder.get()); }
    catch (error) {
      const operation = holder.get(), stored = error instanceof StaleProtocolCheck ? ops.get(operation.accountId, operation.id) : undefined;
      const saved = stored?.state.protocol[handoffs ?? 'delegatedCommandHandoffs']?.[requestId], { entry } = ending(operation);
      if (saved?.resumeSuspension && unanswered(saved) && stored.status === operation.status) return write(stored);
      if (saved?.answer === undefined) throw error;
      const prior = laneOf(operation.state.protocol, handoffs);
      if (paymentLookup(prior, requestId) && canonicalize(saved) === canonicalize(prior.delegatedCommandHandoffs[requestId])) throw error;
      if (canonicalize([saved.answer, saved.refusal ?? null]) !== canonicalize([entry.answer, entry.refusal ?? null])) throw new OperationError('invalid_state', 'this command already has a different saved answer');
      return saved;
    }
  }
  // Saves the Agreement binding a saved proposal answer carries, once: the seller bound the planned Agreement's hash, under the
  // capability generation the answer names. An answer that bound nothing, or a refusal, saves nothing.
  function keepBinding(holder, entry) {
    const p = holder.get().state.protocol, agreementHash = p.planned?.plan.agreementHash;
    if (p.agreementBinding || entry.route !== DACS_SELLER_HTTP_PATHS.proposals || entry.refusal || entry.request?.agreementHash !== agreementHash || !agreementHash) return;
    holder.set(save(holder.get(), { agreementBinding: { agreementHash, generation: entry.request.generation } }, { event: 'protocol_seller_agreement_bound', data: { agreementHash } }));
  }
  // A bound proposal answer saved before its binding was (the process stopped between the two saves) gives the binding, with nothing sent.
  const keepSavedBinding = (holder) => routeEntries(holder.get().state.protocol, DACS_SELLER_HTTP_PATHS.proposals).forEach(([, entry]) => { if (entry.answer) keepBinding(holder, entry); });
  // One revision-checked save of handoff entry `requestId` with `patch`; the entry keeps the revision it was saved at.
  const saveHandoffEntry = (operation, requestId, entry, patch, event, handoffs = 'delegatedCommandHandoffs') => save(operation, { ...patch,
    [handoffs]: { ...operation.state.protocol[handoffs], [requestId]: { ...entry, revision: revisionOf(operation) + 1 } } },
  { event, handoffs, data: { requestId, route: entry.route } });
  const listingPinFor = purchaseListingPin;
  const delegationScope = operation => ({ binding: admission.binding, local: admission.currentLocal(), buyer: buyerClaim(operation), seller: operation.terms.seller.claim,
    listingPin: listingPinFor(operation), jobId: operation.terms.protocol.jobId, time: now(), ...(isTwoSided(operation) && operation.state.protocol.contextAcceptance?.resolved ? { profile: operation.terms.protocol.wireProfile } : {}) });
  // The route and retained-CREATE scope a buyer's explicit resume of a withheld CREATE selected belong to that one call: the call runs
  // in its own context, so only the seller clients it builds can take the scope, once, on its first request for that route. It is never
  // saved and never shared by purchase: another recheck of the same purchase, an automatic retry or a restart finds none, so only the
  // explicit action sends a proof.
  const explicitResumeScope = new AsyncLocalStorage();
  function explicitResumeTaker() {
    const resume = explicitResumeScope.getStore();
    if (!resume) return null;
    return path => {
      if (!resume.scope || resume.path !== path) return null;
      const { scope } = resume;
      resume.path = null;
      resume.scope = null;
      return scope;
    };
  }
  // The purchases' discovery proof sessions by purchase id, in this process only: a restart reads discovery again. A session
  // serves only the actor connection, seller, endpoint and Listing pin it was read for, and only while its purchase is stored,
  // not ended and not committed; expired sessions are dropped at every lookup.
  const proofSessions = new Map();
  const proofScope = (operation) => ({ seller: operation.terms.seller.claim, publicEndpoint: operation.state.protocol.listing?.seller?.publicEndpoint, listingPin: listingPinFor(operation) });
  const sessionKey = (operation) => canonicalize({ ...proofScope(operation), local: admission.currentLocal() });
  function retainedSession(operation) {
    for (const [id, kept] of proofSessions) if (!(kept.session.proof.payload.expiresAt > now())) proofSessions.delete(id);
    const kept = proofSessions.get(operation.id), stored = ops.get(operation.accountId, operation.id);
    if (kept && stored && !ENDED_STATUSES.has(stored.status) && !stored.state.protocol.commitment && kept.key === sessionKey(stored)) return kept.session;
    proofSessions.delete(operation.id);
    return null;
  }
  // The purchase's retained session, or one newly read from discovery; given `expired`, its refresh replaces it. Under `signal`
  // the read is abandoned when the signal aborts, and a proof that arrives later never enters the map.
  async function proofSessionFor(operation, { signal, expired } = {}) {
    const retained = expired ? null : retainedSession(operation);
    if (retained) return retained;
    const key = sessionKey(operation);
    const reading = expired ? expired.refresh() : obtainEndpointProof({ listing: proofScope(operation), binding: admission.binding, local: admission.currentLocal(), now,
      readListingEligibility: readListingEligibility && createListingEligibilityReader({ verifier: listingVerifier, service, storedListing: operation.state.protocol.listing, partyCheck: operation.terms.protocol?.partyCheck }) });
    const session = await (signal ? settleOnAbort(reading, signal) : reading);
    proofSessions.set(operation.id, { session, key });
    return session;
  }
  // Before a wallet message or the delegation's acceptance: a current proof and a fresh Listing read. Every
  // session is checked the same way, because a proof can expire during the Listing read that verified it; a session that is not
  // ready is read again first, so a seller that became ready is seen.
  // The wire reads its authority with no deadline of its own, so the whole check ends at the seller request timeout.
  async function readyProofSession(operation) {
    // The verified begin claim identifies retained work. The HTTPS hint alone grants no session.
    const canProceed = ({ proof, orderRefusal }) => {
      if (proof.ready) return true;
      const begin = operation.state.protocol.sessionBegin;
      return orderRefusal === 'execution_window_unproven' && begin?.claim && isDelegated(operation)
        && begin.scope.jobId === operation.terms.protocol.jobId && ops.get(operation.accountId, operation.id)?.state.protocol.sessionBegin?.claim === begin.claim;
    };
    const signal = AbortSignal.timeout(sellerRequestTimeoutMs);
    try {
      const retained = retainedSession(operation);
      let session = retained?.proof.ready ? retained : await proofSessionFor(operation, { signal, expired: retained ?? undefined });
      if (canProceed(session)) {
        try {
          await settleOnAbort(session.assertCurrent(), signal);
        } catch (error) {
          // The proof can expire during the fresh Listing read this check makes; one fresh discovery read then replaces it.
          if (error?.code !== 'discovery_expired') throw error;
          session = await proofSessionFor(operation, { signal, expired: session });
          // The replacement proof is checked the same way under the same deadline; when it expired during its own Listing
          // read it is refused here, and there is no second read.
          if (canProceed(session)) await settleOnAbort(session.assertCurrent(), signal);
        }
      }
      if (!canProceed(session)) throw new OperationError('seller_not_ready', 'the seller is not ready; nothing was signed');
    } catch (error) {
      throw signal.aborted && error === signal.reason ? sellerAuthorityTimeout(error) : error;
    }
  }
  // holder: the calling flow's `{get(), set(next)}` over its own `current`, so the request records advance the flow's row.
  function sellerFor(holder, handoffs) {
    const operation = holder.get();
    // Seller requests are authenticated only through the declared seller transport; without one nothing can be sent.
    if (!assertSellerDeclaration(operation)) throw new OperationError('seller_agent_unavailable', 'this purchase declares no seller transport to authenticate seller requests; nothing was sent to the seller');
    if (isDelegated(operation)) return delegatedCommands(holder, handoffs);
    const url = operation.state.protocol.listing?.seller?.publicEndpoint;
    if (!url) throw new OperationError('seller_agent_unavailable', `no seller agent endpoint is known for this seller; ${paymentSoFar(operation, 'nothing was signed or paid')}`);
    throw new OperationError('seller_agent_unavailable', `this purchase has no delegated seller command channel; ${paymentSoFar(operation, 'nothing was signed or sent to the seller')}`);
  }
  // fresh: skip any reused native readback (payment-path gates).
  // answer: the seller's commit answer, whose signed CREATE bytes are only a pointer.
  const agreementRef = (operation) => (hasRfqPaymentTerms(operation) ? { purchase: operation } : { agreement: operation.state.protocol.agreement.artifact });
  const readCurrentCommitment=(operation,{fresh=false,answer}={})=>chainReadback.readCommitment({
    ...agreementRef(operation),listing:operation.state.protocol.listing,seller:operation.terms.seller.claim,fresh,twoSided:isTwoSided(operation),
    signedProjection:signedCreateFor(finalityCommitmentAddress(operation.terms.protocol.jobId),{retained:operation.state.protocol.chainReadback,answer})});
  // Before a delegated payments command: the commitment saved with the commit answer must still match a fresh readback from
  // the buyer's own node. Otherwise nothing is admitted, saved or sent.
  async function assertPaymentCommitment(operation) {
    const summary = operation.state.protocol.commitment, readback = summary ? await readCurrentCommitment(operation, { fresh: true }) : undefined;
    if (!matchesCommitmentSummary(readback, summary)) throw new OperationError('commitment_unverified', COMMITMENT_NOT_READ_BACK);
  }

  // Read the released payment before using a saved answer. The binding decides the hold reason and gates any new report.
  async function readPaidAgain(operation) {
    const { status, terms, state: { protocol } } = operation, saved = protocol.sessionBegin?.approvalSnapshot, { txHash, blockNumber } = protocol.transfer ?? {};
    if (!needsPaidReadback(operation, admission.binding)) return undefined;
    const held = (cause) => {
      // A paid two-sided order may still have its approval under the signed profile.
      // This only selects the hold text. Sending still requires the fresh read.
      const { sessionDelegation } = protocol;
      const kept = isTwoSided(operation) && validPair(sessionDelegation) && saved.signedRev === approvalDigest(sessionDelegation)
        && approvedUnderProfile(operation, saved, admission.binding, walletConfig?.journal, feeLimits, sessionDelegation.payload.profile);
      return recoversHere(saved, admission.binding, walletConfig?.journal) || kept
        ? new OperationError('approval_scope_changed', PAYMENT_NOT_READ_BACK, undefined, { cause })
        : approvalError('approval_scope_changed', cause);
    };
    const coords = coordinates.get(operation.id);
    if (status !== 'settled_verified' || !coords?.verifiedAt || !txHash || coords.reportedTxHash !== txHash) throw held();
    let same;
    try {
      const seen = await observeTransferReadOnly({ sourceCapability, hash: txHash });
      same = seen.status === 'included' && (!isTwoSided(operation) || seen.txHash === txHash) && seen.blockNumber === blockNumber && seen.amountOs === terms.price.amountOs
        && claimForAddress(seen.payer) === buyerClaim(operation) && claimForAddress(seen.payee) === claimForAddress(terms.seller.payee);
    } catch (cause) { throw held(cause); }
    if (!same) throw held();
    return txHash;
  }

  // Terms + initial state for prepare (the caller already verified the Listing
  // and bound the network domain). The job id is added by the create path.
  // Nothing here reaches the seller: its endpoint is the verified Listing's, read at Start.
  function prepareTerms({ verification, domain, mode = OFFLINE_AGREEMENT_MODE, accountId }) {
    assertPurchaseOpen();
    const rangeListing = buyerTalk && accountId === buyerTalk.accountId ? verifiedRangeListing(verification) : null;
    const listing = rangeListing ?? verification.listing;
    assertNewText(listing);
    if (!supportsMode(mode)) throw unavailable();
    if (twoSided) requireApprovedPolicy(vet);
    if(sourceCapability && (mode!==OFFLINE_AGREEMENT_MODE || domain.mode!=='public-chain-read' || domain.network!==sourceCapability.pins.network || domain.chainIdentity!==sourceCapability.pins.chainIdentity)) throw new OperationError('network_identity_mismatch','the separate source capability admits only newly bound native Agreement terms');
    if (!sourceCapability || domain.mode !== 'public-chain-read' || domain.chainIdentity !== sourceCapability.pins.chainIdentity || domain.network !== sourceCapability.pins.network) throw new OperationError('network_identity_mismatch', 'native purchase requires its source-bound chain domain');
    admitPurchase?.(null, verification, accountId);
    if (!twoSided) assertPublicPurchase(null, verification);
    const rfq = listing?.pricing?.kind === 'negotiable';
    if (rfq) {
      rangeSelection(listing, verification);
      if (!rangeListing && (!verification.transactable || Object.hasOwn(verification, 'price'))) throw approvalError('approval_scope_changed');
    } else {
      const support = protocolSupport(listing);
      if (!support.supported) throw new OperationError('listing_not_dacs_protocol', `this Listing is not the supported fixed-price pay-dem pipeline: ${support.reasons.join('; ')}`);
    }
    const url = listing?.seller?.publicEndpoint;
    if (!isPublicEndpoint(url)) throw new OperationError('seller_agent_unavailable', 'no public seller agent endpoint is known for this Listing; nothing was prepared');
    if (mode === OFFLINE_AGREEMENT_MODE && domain.network !== walletConfig.network) throw new OperationError('network_identity_mismatch', 'the injected wallet bridge is not bound to the prepared fixture network');
    if (!nativeSellerCommitment) throw new OperationError('seller_commitment_unavailable', 'native seller commitment capability required');
    // A seller endpoint is always a public https origin, and the seller client sends only with the wire authentication
    // that the declared seller transport below provides. The terms declare one only with native payment and its evidence;
    // terms without one would fail at their first Agreement submit, after the buyer signed, so they are refused here.
    if (!(nativePayment && nativeEvidence && sellerTransport)) throw new OperationError('seller_agent_unavailable', 'the seller agent endpoint needs a declared seller transport to authenticate requests; nothing was prepared');
    const prepared = {
      terms: { wireProfile: admission.binding.profile, profile: OFFLINE_AGREEMENT_PROFILE, orchestration: ORCHESTRATION, sellerAgent: sellerEndpointOrigin(url), substrate: rfq ? 'source-pinned-native-rfq' : 'source-pinned-native-fixed-price-demo; finality-held',
        ...(mode === OFFLINE_AGREEMENT_MODE && sourceCapability ? {transportBinding:sourceCapability.transportBinding} : {}),
        ...(mode === OFFLINE_AGREEMENT_MODE && (agreementContext || demDeliveryContext) ? { agreementContext: demDeliveryContext ? DEM_DELIVERY_CONTEXT_SOURCE : AGREEMENT_CONTEXT_SOURCE } : {}),
        ...(mode === OFFLINE_AGREEMENT_MODE && nativeDemDelivery ? {nativeDelivery:NATIVE_DEM_DELIVERY_SOURCE}:{}),
        ...(mode === OFFLINE_AGREEMENT_MODE && sellerCommitmentConfig ? { sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, ...(nativeSellerCommitment ? { sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION } : {}) } : {}),
        ...(mode === OFFLINE_AGREEMENT_MODE && nativePayment ? { nativePayment: NATIVE_AGREEMENT_PAYMENT, ...(nativeEvidence ? { nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, ...(sellerTransport ? {sellerTransport:sellerTransport.declaration}:{}) } : {}) } : {}) },
      // An order without the two-sided check keeps the form phase 0 saved, which has neither mark.
      state: { stage: 'identity', ...(twoSided ? { paymentRequest: NO_PAYMENT_REQUEST } : {}), listing: plainJson(listing), attempts: [], ...(twoSided ? { session: 'vet-pending' } : {}) },
    };
    if (!twoSided) return prepared;
    return twoSided.prepareTerms(accountId, listing.seller.identity.presentedBy, prepared.state.listing).then(({ terms, forJob }) => {
      if (terms?.partyCheck !== 'two-sided') throw new OperationError('two_sided_check_off', 'This purchase has no two-sided check.');
      if (!terms.policyDigest) throw new OperationError('PROFILE-LOCAL-MISSING', "The buyer's profile policy digest is missing.");
      return { ...prepared, terms: { ...prepared.terms, ...terms }, forJob };
    });
  }

  // State writes are one transaction that compares the status and the
  // protocol revision the caller read, then writes revision + 1 (with any
  // status move). A caller that read an older revision writes nothing: another
  // check saved newer progress first. Its check (even a success) goes to the
  // event log only, and its flow ends with StaleProtocolCheck carrying its own
  // unsaved view, so nothing continues from a snapshot that was not saved.
  function save(operation, patch, { event = 'protocol_step', data = {}, toStatus, attempt, handoffs } = {}) {
    const build = typeof patch === 'function' ? patch : () => patch;
    const own = { ...operation.state.protocol, ...build(operation.state.protocol), ...(attempt ? { attempts: withAttempt(operation.state.protocol, attempt) } : {}) };
    const result = transaction(db, () => {
      const stored = ops.get(operation.accountId, operation.id);
      if (!stored) throw new OperationError('not_found', 'operation not found');
      if (stored.status !== operation.status) throw new OperationError('invalid_state', `operation is ${stored.status}, expected ${operation.status}`, { status: stored.status });
      const seen = revisionOf(operation);
      const held = revisionOf(stored);
      // A revision that moved only by request records (another route's record, or an outcome) is not newer progress.
      if (!sameProgress(operation, stored) || (patch.sellerRequests && seen !== held)) {
        const notSaved = { savedRevision: held, savedStage: stored.state.protocol?.stage ?? null };
        ops.appendEvent(operation.id, 'protocol_check_not_saved', { ...data, event, stage: own.stage, revision: seen, ...notSaved });
        return { notSaved };
      }
      const base = stored.state.protocol;
      const resolved = build(base);
      if (resolved === null) return { saved: stored };
      const protocol = { ...base, ...resolved, ...(attempt ? { attempts: withAttempt(base, attempt) } : {}), revision: held + 1, progressGeneration: progressGenerationOf(stored) + 1 };
      // Keep the first claim and latest evidence answer. Session request records stay intact.
      if (event === 'protocol_seller_command_answered' && data.route === DACS_SELLER_HTTP_PATHS.payments) {
        const lane = handoffs === ALT_HANDOFFS ? ALT_HANDOFFS : undefined;
        const priorLane = laneOf(base, lane), entries = laneOf(protocol, lane).delegatedCommandHandoffs;
        const current = entries[data.requestId];
        if (current.reaskOf && !current.resumeOf && heldEvidence(current.answer?.result.answer?.delivery)) {
          for (const [id, prior] of routeEntries(priorLane, data.route)) {
            if (id !== data.requestId && prior.reaskOf === current.reaskOf && !prior.resumeOf && heldEvidence(prior.answer?.result.answer?.delivery)
                && canonicalize(savedCommandBody(prior).body.payload) === canonicalize(savedCommandBody(current).body.payload)) delete entries[id];
          }
        }
        // Retire only the progress snapshot for this lookup. Only a verified result fills the space again.
        if (priorLane.delegatedCommandHandoffs?.[data.requestId]?.answer && paymentLookup(priorLane, data.requestId)) {
          const key = sessionRequestKey(data.requestId), withheld = current.refusal?.cause === EXPLICIT_RESUME_REQUIRED;
          protocol.sellerRequests = { ...base.sellerRequests, [key]: { ...base.sellerRequests[key], answer: undefined, lastClass: withheld ? SELLER_ANSWER_CLASS.SUSPENDED : SELLER_ANSWER_CLASS.UNKNOWN } };
        }
      }
      // The delivery deadline observation is append-only and written only by
      // the deadline watch, so the stored one always stands. A Deliverable
      // verified after an overdue observation records its delivery time once.
      if (base.deliveryDeadline) {
        protocol.deliveryDeadline = { ...base.deliveryDeadline };
        if (base.deliveryDeadline.overdue && !base.deliveryDeadline.laterDelivery && verifiedDelivery(protocol)) {
          const delivery = protocol.delivery;
          protocol.deliveryDeadline.laterDelivery = { verifiedAt: now(), deliveredAt: delivery.deliveredAt,
            deliveredAtSource: DELIVERY_TIME_SOURCE, deliverableRef: delivery.deliverableRef, payloadHash: delivery.payloadHash };
        }
      }
      if (protocol.sessionBegin && (patch.sessionBegin || patch.sessionDelegation)) checkApprovalSpace(stored.state, protocol);
      if (toStatus === 'agreement_rejected' && (stored.terms.protocol?.partyCheck === 'two-sided' || isRange(stored))) requireUnpaid(provenUnpaid, stored);
      const eventData = event === GUARD_ISSUED && isRange(stored) ? data : { stage: protocol.stage, ...data };
      return { saved: ops.transition(operation.id, operation.status, toStatus ?? operation.status, { state: { protocol }, event, data: eventData }) };
    });
    if (result.saved) {
      if (result.saved.terms.protocol.partyCheck === 'two-sided' && (patch.sessionBegin || patch.delegationMessage || patch.identity)) {
        twoSided.track(result.saved);
      }
      return result.saved;
    }
    const Stale = patch.sellerRequests ? StaleRequestRecords : StaleProtocolCheck;
    throw new Stale({ ...operation, state: { ...operation.state, protocol: { ...own, notSaved: result.notSaved } } });
  }
  const revisionOf = (operation) => operation.state?.protocol?.revision ?? 0;
  // chain readback: keep signed CREATE bytes that just
  // authenticated on chain, outside any check's progress. It is not progress,
  // so the revision stays and no caller's snapshot goes stale; a later save
  // starts from the stored row, so they stay. Only the payment gates call this
  // (never while a save that patches chainReadback can run: those are at
  // agreement_pending or settled_verified, and a changed status writes
  // nothing). An address already kept is never replaced.
  function keepChainPointers(operation, creates) {
    if (!creates || !Object.keys(creates).length) return operation;
    return transaction(db, () => {
      const stored = ops.get(operation.accountId, operation.id);
      if (!stored || stored.status !== operation.status) return operation;
      const kept = stored.state.protocol.chainReadback ?? {}, added = Object.fromEntries(Object.entries(creates).filter(([address]) => kept[address] === undefined));
      if (!Object.keys(added).length) return stored;
      return ops.transition(operation.id, stored.status, stored.status, { state: { protocol: { ...stored.state.protocol, chainReadback: { ...kept, ...added } } },
        event: 'protocol_chain_pointer_kept', data: { addresses: Object.keys(added) } });
    });
  }
  // chain readback: a final purchase that can no longer obtain a
  // missing chain pointer (its seller asks are spent, or its seller session key
  // is retired) is held for the operator: the verified result stays, and ops
  // health reports it until a later readback keeps every pointer. Like
  // keepChainPointers it is not progress. The operator's key sweep calls this
  // when it retires a key at the pointer retention bound.
  const heldForOperator = (missing, reason) => ({ action: CHAIN_READBACK_OPERATOR_ACTION, since: new Date(now()).toISOString(), missing, reason: String(reason).slice(0, 240) });
  function holdChainReadback(operation, reason) {
    return transaction(db, () => {
      const stored = ops.get(operation.accountId, operation.id);
      if (!stored || stored.status !== 'settled_verified' || !deliveryEvidenceIsFinal(stored.state.protocol) || stored.state.protocol.chainReadbackHeld) return stored ?? null;
      const missing = missingChainPointers(stored);
      if (!missing.length) return stored;
      const held = { ...heldForOperator(missing, reason), source: 'host-supplied' };
      return ops.transition(stored.id, stored.status, stored.status, { state: { protocol: { ...stored.state.protocol, chainReadbackHeld: held } }, event: 'protocol_chain_readback_held', data: held });
    });
  }
  const withAttempt = (protocol, entry) => [...(protocol?.attempts ?? []).slice(-9), entry];
  // `written: false` is set only where an Agreement-context consumer invoked no
  // provider, so no write can have been made; ops health trusts nothing else.
  // The seller client supplies `dispatched: false` for a failure it reports as
  // unsent: the local TLS guard, a deadline that passed first, or another
  // failure before dispatch that it wraps as unavailable. A host stop or a
  // request-record refusal raised before dispatch rejects as its own error
  // without the flag. The flag describes only this attempt and never resolves
  // an earlier write whose outcome is unknown.
  const recordedAttempt = (outcome, reason, written, causeCode, dispatched, txHash) => ({ outcome, ...(txHash ? { txHash } : {}), ...(dispatched === false ? { dispatched } : {}), ...(sellerFailureCause(causeCode) ? { causeCode } : {}), ...(reason ? { reason: cutText(reason, 240) } : {}), ...(written === false ? { written } : {}) });
  // The purchase was cancelled or expired while this step's call was in flight,
  // so the attempt cannot be saved on it. Its event is still logged: a
  // possibly-issued write is never lost. The purchase is unchanged.
  const noteLost = (operation, step, outcome, reason, { written, data, causeCode, dispatched, txHash } = {}) => {
    try { ops.record(operation.id, `protocol_${step}`, { ...recordedAttempt(outcome, reason, written, causeCode, dispatched, txHash), ...data }); } catch { /* the caller's error stands */ }
  };
  // Only the unsigned late report hint also belongs in the saved attempt.
  const note = (operation, step, outcome, reason, patch = {}, { data, written, causeCode, dispatched, txHash, ...options } = {}) => {
    const recorded = recordedAttempt(outcome, reason, written, causeCode, dispatched, txHash);
    if (step === 'native-evidence' && data?.retryLateReport) recorded.retryLateReport = data.retryLateReport;
    try {
      return save(operation, patch, { event: `protocol_${step}`, data: { ...recorded, ...data }, attempt: { at: new Date(now()).toISOString(), step, ...recorded }, ...options });
    } catch (error) {
      if (error instanceof OperationError && error.code === 'invalid_state') noteLost(operation, step, outcome, reason, { written, data, causeCode, dispatched, txHash });
      throw error;
    }
  };
  // Flows that check and advance: a stale save ends the flow, and the caller
  // gets its own unsaved view (marked notSaved).
  const endIfStale = (flow) => async (...args) => {
    try {
      return await flow(...args);
    } catch (error) {
      if (error instanceof StaleProtocolCheck) return error.operation;
      throw error;
    }
  };
  // Signing requests: a stale save means another request saved first, so the
  // step answers again from the stored operation (its saved signing bytes or
  // plan), never with its unsaved one. A step makes at most this many saves, so
  // a concurrent request can make it lose at most as many times.
  const SIGNING_STEP_RETRIES = 3;
  async function fromStoredOnStale(operation, step) {
    // A restart can leave the authenticated handoff saved before the unpaid purchase closes.
    const checkStored = () => {
      const row = ops.get(operation.accountId, operation.id), p = row?.state?.protocol, id = p?.contextAcceptance?.requestId;
      const entry = p?.delegatedCommandHandoffs?.[id], code = 'context_job_closed';
      if (id && entry?.stage === 'answered' && entry.route === DACS_SELLER_HTTP_PATHS.context && entry.request?.requestId === id
        && entry.request.jobId === row.terms.protocol.jobId && entry.answerClass === SELLER_ANSWER_CLASS.FAILED_BOOTSTRAP
        && entry.refusal?.status === 409 && entry.refusal.error === code && entry.answer?.result?.answer?.error === code) {
        const pending = row.status === 'agreement_pending' && p.stage === 'identity' && !p.planned && !p.bootstrapEnd;
        if (pending) note(row, 'agreement-context', 'rejected', isTwoSided(row) ? peerRefusalText(code) : entry.refusal.message, bootstrapEndPatch({ kind: entry.answerClass, code, status: 409 }), { toStatus: 'agreement_rejected' });
        if (pending || p.bootstrapEnd?.code === code) return savedAnswer(entry, row);
      }
      requireBootstrapOpen(row);
    };
    for (let retries = 0; ; retries++) {
      try { checkStored(); return await step(operation); }
      catch (error) {
        if (error instanceof OperationError && ['invalid_state', 'context_job_closed'].includes(error.code)) checkStored();
        if (!(error instanceof StaleProtocolCheck) || retries === SIGNING_STEP_RETRIES) throw error;
        operation = ops.get(operation.accountId, operation.id);
      }
    }
  }

  const requireBootstrapOpen = (operation) => {
    joined(operation);
    const end = operation?.state?.protocol?.bootstrapEnd;
    if (end?.kind === 'failed-bootstrap' && !end.local && isTwoSided(operation)) throw savedRefusalError({ error: end.code, status: end.status });
    if (end?.kind === 'vet-non-pass' && end.code !== VET_NON_PASS.code) throw new OperationError('seller_refusal_invalid', 'the saved Vet refusal could not be read');
    if (end) {
      const help = end.local && isTwoSided(operation) && expiredChallengeHelp({ ...operation, coordinates: coordinates.get(operation.id) });
      if (help) throw new OperationError(end.code, help);
      if (end.local && end.code === 'context_generated_at') throw new OperationError(end.code, START_WAIT_ENDED);
      throw new OperationError(end.code, STAGE_HELP[operation.state.protocol.stage]);
    }
  };
  const requireStage = (operation, ...stages) => {
    const stage = operation.state?.protocol?.stage;
    if (!stages.includes(stage)) throw new OperationError('invalid_state', `DACS purchase step is ${stage ?? 'unset'}`);
  };
  const buyerClaim = (operation) => claimForAddress(operation.terms.buyer.wallet);
  // The wire reads its authority with no deadline of its own: stop waiting for a read after the seller request timeout.
  const sellerAuthorityTimeout = (cause) => new OperationError('seller_authority_timeout', 'the wire authority read did not finish in time; nothing was signed or sent', undefined, { cause });
  const withinSellerDeadline = (pending) => settleOnAbort(pending, AbortSignal.timeout(sellerRequestTimeoutMs))
    .catch((error) => { throw error?.name === 'TimeoutError' ? sellerAuthorityTimeout(error) : error; });
  const agreementTime = row => row?.terms.protocol?.partyCheck === 'two-sided' ? transaction(db, () => purchaseTimes(db, ops, ops.get(row.accountId, row.id), paymentClock(db, now))[0]) : now();
  function requireDelegationMargin(operation, step) {
    if (!operation.terms.protocol?.sellerTransport?.delegation) return;
    const end = approvalEnd(operation);
    if (end - agreementTime(operation) >= SELLER_DELEGATION_SAFETY_MARGIN_MS) return;
    const when = Number.isSafeInteger(end) ? new Date(end).toISOString() : 'an unreadable time';
    const why = `the approval of this purchase ends at ${when}, less than ${SELLER_DELEGATION_SAFETY_MARGIN_MS / 60000} minutes from now, so too little time could be left to pay after ${step}; nothing was signed or sent.`;
    throw new OperationError('seller_delegation_expiring', `${why} Prepare a new purchase.`);
  }
  // Whether an Agreement whose write starts now can no longer be committed to by the seller, whose session key has ended, or paid in time.
  const tooLateForAgreement = (operation, written = agreementTime(operation) + AGREEMENT_WRITE_MS) => agreementWriteLate(operation, written);
  function requireTimeToCommit(operation) {
    if (!operation.terms.protocol?.sellerTransport?.delegation || operation.state.protocol.sessionCommandCapability?.expiresAt - agreementTime(operation) >= COMMITMENT_MIN_LEFT_MS) return;
    throw new OperationError('seller_delegation_expiring', `the seller session of this purchase ends in less than ${COMMITMENT_MIN_LEFT_MS / 60000} minutes, so the seller may not commit to the Agreement in time; nothing was signed or sent. Prepare a new purchase.`);
  }
  // After handoff the first guard and signature need time left. A payment already sent can still be read back.
  function requireTimeToPay(operation, time = operation.status !== 'payment_handoff' && operation.terms.protocol?.partyCheck === 'two-sided'
    ? paymentClock(db, now) : now()) {
    if (operation.status !== 'payment_handoff') return requirePaymentTime(operation, time);
    if (!operation.terms.protocol?.sellerTransport?.delegation || time < approvalEnd(operation)) return;
    throw new OperationError('session_key_expired', `The seller session has ended, or the wallet's permission for it. T${HANDED_OUT.slice(1)}. Cancelling the purchase ends it only when the wallet's records prove that nothing was sent.`);
  }
  // ---- DACS-1 bootstrap: the wallet delegation, the seller's challenge, then the identity presentation ----
  // Each wallet message is saved before it is returned. Only the call that saves the identity message returns it.
  // Step 1 returns only the delegation message, and only once the seller's discovery proof is verified, ready and current.
  async function identityRequest(operation, address) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    assertStartable(operation, address);
    // Outside the stale-state retries, so a retry reads discovery no second time.
    await readyProofSession(operation);
    return fromStoredOnStale(operation, (current) => identityRequestOnce(current, address));
  }

  function assertStartable(operation, address) {
    requireBootstrapOpen(operation);
    assertSellerDeclaration(operation);
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (address !== operation.terms.buyer.wallet) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase');
    requireStage(operation, 'identity', 'agreement-signing');
    requireSellerChallenge(operation);
    const delegated = isDelegated(operation);
    if (delegated && !operation.state.protocol.sessionBegin?.claim) throw new OperationError('invalid_state', 'complete the begin exchange first');
    return delegated;
  }

  async function identityRequestOnce(operation, address) {
    assertStartable(operation, address);
    const gate = joined(operation);
    if (gate) await gate.identityStep(operation, () => undefined);
    let current = operation;
    if (!current.state.protocol.sessionDelegation) {
      // A payload another request saved meanwhile is adopted: the host's expiry policy is asked only for one this request can save.
      if (ops.get(current.accountId, current.id)?.state.protocol.sessionDelegation) throw new StaleProtocolCheck(current);
      assertPurchaseOpen();
      current = save(current, { sessionDelegation: { payload: sessionDelegationPayload(current) } }, { event: 'protocol_seller_session_requested' });
    }
    requireDelegationMargin(current, 'the wallet delegation');
    if (current.state.protocol.delegationMessage === undefined) {
      const delegationMessage = await delegationWalletMessage(current.state.protocol.sessionDelegation.payload);
      assertPurchaseOpen();
      current = save(current, { delegationMessage }, { event: 'protocol_seller_session_message_saved' });
      requireDelegationMargin(current, 'the wallet delegation');
    }
    const { sessionDelegation, delegationMessage } = current.state.protocol;
    const give = () => ({ operation: current, delegation: { payload: sessionDelegation.payload, message: delegationMessage } });
    return gate ? gate.identityStep(current, give) : give();
  }

  // The presentation carries the nonce of the seller's challenge, which only a declared seller transport can ask for.
  function requireSellerChallenge(operation) {
    if (operation.terms.protocol.sellerTransport?.delegation) return;
    throw new OperationError('seller_challenge_unavailable', 'this purchase declares no seller transport, so it cannot ask the seller for the challenge its identity presentation needs; nothing was signed or sent');
  }

  // Step 2 accepts the wallet's delegation. A delegated purchase sends the bootstrap command;
  // only the seller holds a session key. Only a two-sided order withholds the saved message on a live repeat.
  async function agreementDelegation(operation, delegationSignature) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    // The proof is checked again before the buyer's signature is accepted or the seller is asked; a saved answer is returned as it is.
    const p = operation.state.protocol;
    if (operation.status === 'agreement_pending' && !p.identity && !(isTwoSided(operation) && p.sessionDelegation?.bootstrapRefusal)) await readyProofSession(operation);
    return fromStoredOnStale(operation, (current) => agreementDelegationOnce(current, delegationSignature));
  }

  async function agreementDelegationOnce(operation, delegationSignature) {
    requireBootstrapOpen(operation);
    assertSellerDeclaration(operation);
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    requireStage(operation, 'identity');
    requireSellerChallenge(operation);
    const p = operation.state.protocol, delegated = isDelegated(operation);
    if (p.identity) {
      requireLiveChallenge(operation);
      return { operation, message: twoSidedOrder(operation) ? null : p.identity.message };
    }
    if (p.delegationMessage === undefined) throw new OperationError('invalid_state', 'request the wallet delegation first');
    if (p.sessionDelegation?.bootstrapRefusal) throw refusalErrorFor(operation, p.sessionDelegation.bootstrapRefusal);
    const gate = joined(operation);
    if (gate) await gate.identityStep(operation, () => undefined);
    if (delegated) return delegatedBootstrap(operation, delegationSignature);
    requireDelegationMargin(operation, 'the seller challenge');
    let current = p.challengeScope ? operation : await acceptDelegation(operation, delegationSignature, delegated);
    requireDelegationMargin(current, 'the seller challenge');
    let answer;
    try { answer = await sellerFor({ get: () => current, set: (next) => { current = next; } }).contextChallenge({ scope: current.state.protocol.challengeScope }); }
    catch (error) {
      if (error instanceof SellerUnavailableError || error instanceof SellerRefusedError) note(current, 'context-challenge', error instanceof SellerRefusedError ? 'refused' : 'unavailable', error.message, {}, sellerFailureAttempt(error));
      throw error;
    }
    const challenge = checkedChallenge(answer);
    if (gate) return gate.identityStep(current, prepare => {
      const { patch, message } = prepare(challenge);
      return { operation: save(current, patch, { event: 'protocol_identity_requested' }), message };
    });
    const identity = buildUnsignedIdentityBundle({ address: current.terms.buyer.wallet, presentedAt: now(), sessionNonce: challenge.sessionNonce });
    current = save(current, { challenge, identity }, { event: 'protocol_identity_requested' });
    return { operation: current, message: identity.message };
  }

  // The wire verifies the wallet's delegation over the saved payload; it is saved with the challenge scope it authorizes, in one save.
  // The wire verifies the saved wallet signature again before anything is sent.
  async function acceptDelegation(operation, delegationSignature, delegated) {
    const saved = operation.state.protocol.sessionDelegation;
    let signature;
    try { signature = decodeSignature(delegationSignature ?? saved.signature).toString('base64url'); }
    catch (cause) { throw new OperationError('bad_signature', 'the wallet delegation signature encoding is invalid', undefined, { cause }); }
    const delegation = { payload: saved.payload, signature };
    await withinSellerDeadline(verifySellerSessionDelegation(Buffer.from(JSON.stringify(delegation)), delegationScope(operation)));
    assertPurchaseOpen();
    // A delegated purchase keeps the challenge scope its begin request saved and sent.
    if (delegated) {
      const { sessionBegin } = operation.state.protocol, snapshot = approvalBaseline(operation.state.protocol);
      const signedRev = approvalDigest(delegation);
      if (snapshot.signedRev !== null && snapshot.signedRev !== signedRev) throw approvalError('approval_revision_changed');
      return save(operation, { sessionDelegation: delegation, sessionBegin: { ...sessionBegin, approvalSnapshot: { ...snapshot, signedRev } } },
        { event: 'protocol_seller_session_delegated' });
    }
    const challengeScope = agreementChallengeScope({ operation, buyer: buyerClaim(operation), ...(isRange(operation) ? { listing: operation.state.protocol.listing } : { generatedAt: now() }) });
    return save(operation, { sessionDelegation: delegation, challengeScope }, { event: 'protocol_seller_session_delegated' });
  }

  // The seller's challenge answer, which the wire already verified as the seller's answer to this request: exactly a
  // 64-hex nonce and an expiry still ahead. Anything else is refused before a wallet message exists.
  function checkedChallenge(answer) {
    const { sessionNonce, expiresAt } = answer;
    if (Object.keys(answer).sort().join() !== 'expiresAt,sessionNonce' || typeof sessionNonce !== 'string' || !SESSION_NONCE.test(sessionNonce) || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) {
      throw new OperationError('seller_challenge_invalid', 'the seller challenge answer is not a 64-hex nonce with an expiry ahead; nothing was signed');
    }
    return { sessionNonce, expiresAt };
  }

  // An unused challenge is never rebuilt or asked again: past its expiry, before the presentation is accepted, the bootstrap stops.
  function requireLiveChallenge(operation) {
    const p = operation.state.protocol;
    if (p.buyerBundle || !p.challenge || now() < p.challenge.expiresAt) return;
    rejectBootstrap(operation, { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true }, 'the seller challenge expired before the identity presentation was accepted');
  }

  // The delegation payload uses the claim and expiry saved by the begin exchange.
  // The caller saves the payload, and it is never rebuilt after that.
  function sessionDelegationPayload(operation) {
    const begin = operation.state.protocol.sessionBegin;
    const claim = begin?.claim;
    if (typeof claim !== 'string' || !claim.startsWith(SESSION_CLAIM_PREFIX)) throw new OperationError('seller_delegation_invalid', 'no saved begin claim names the seller session');
    const notBefore = now() - DACS_SELLER_HTTP_LIMITS.maxClockSkewMs;
    const expiresAt = checkedSessionExpiry(begin?.scope?.expiresAt, notBefore);
    return { version: '1', kind: 'seller-session-delegation', buyer: buyerClaim(operation), sessionPublicKey: claim.slice(SESSION_CLAIM_PREFIX.length),
      seller: operation.terms.seller.claim, listingPin: listingPinFor(operation), jobId: operation.terms.protocol.jobId, notBefore, expiresAt, profile: operation.terms.protocol.wireProfile };
  }
  // A saved session expiry bounded before anything is built from it.
  function checkedSessionExpiry(expiresAt, notBefore) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= notBefore || expiresAt - notBefore > DACS_SELLER_HTTP_LIMITS.maxDelegationLifetimeMs) throw new OperationError('seller_delegation_invalid', 'the seller session expiry policy is invalid');
    return expiresAt;
  }

  // The wallet message is the wire's signing bytes of the saved payload. The wire reads its authority
  // asynchronously, so the hold and the actor's connection are checked again before the message leaves.
  async function delegationWalletMessage(payload) {
    const local = admission.currentLocal(), localDigest = canonicalize(local);
    const bytes = await withinSellerDeadline(sellerSessionDelegationSigningBytes(payload, admission.binding, local));
    assertPurchaseOpen();
    if (canonicalize(admission.currentLocal()) !== localDigest) throw new OperationError('tp1_local_binding_changed', 'the actor connection changed before the wallet message');
    return Buffer.from(bytes).toString('utf8');
  }

  // ---- The delegated seller session: begin, bootstrap and identity ----
  // The seller holds the session key; the buyer's wallet signs three messages: the begin proof, the delegation to the seller's session
  // claim and the identity presentation. Each body is saved before it is sent and a resend sends the saved bytes under the same request
  // ID. A signed seller refusal is saved and thrown again on every repeat, with nothing sent.
  // The guards every delegated step runs on its row, in the order identityRequestOnce runs them; returns the row's protocol state.
  function requireDelegatedSession(operation) {
    requireBootstrapOpen(operation);
    assertSellerDeclaration(operation);
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    requireStage(operation, 'identity');
    requireSellerChallenge(operation);
    if (!isDelegated(operation)) throw new OperationError('seller_agent_unavailable', 'this purchase has no delegated seller channel; nothing was sent');
    return operation.state.protocol;
  }
  const holderOf = (operation) => { let current = operation; return { get: () => current, set: (next) => { current = next; } }; };

  // Sends `body` through the session client's `send` and returns the authenticated answer and its JSON when it is a success. An
  // authenticated refusal is saved with `refusalPatch(refusal)`, then finished, then thrown with the seller's status and code.
  async function sessionExchange(holder, send, body, refusalPatch) {
    const answer = await send({ body });
    const parsed = sessionAnswerObject(answer.bodyBytes);
    if (answer.status >= 200 && answer.status < 300) return { answer, parsed };
    const refusal = sessionRefusal(answer.status, parsed);
    holder.set(save(holder.get(), refusalPatch(refusal, holder.get().state.protocol), { event: 'protocol_seller_session_refused', data: { code: isTwoSided(holder.get()) ? peerCode(refusal.error) : refusal.error, status: refusal.status } }));
    answer.finish();
    throw refusalErrorFor(holder.get(), refusal);
  }
  // Saves the step's checked success `patch`, then stores the answer for replay.
  function keepSessionAnswer(holder, answer, patch, event) {
    holder.set(save(holder.get(), patch, { event }));
    answer.finish();
    return holder.get();
  }

  // First wallet message: the begin proof over a new request ID, the scope every session request carries and the challenge scope.
  async function sessionBeginRequest(operation, address) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    return fromStoredOnStale(operation, async (current) => {
      const gate = joined(current);
      if (gate && !current.state.protocol.sessionBegin && address === current.terms.buyer.wallet) {
        requireDelegatedSession(current);
        await checkStartHint(createSellerHttpsConnector(undefined, { startHint: true }), checkedDelegatedEndpoint(current).endpoint);
        assertPurchaseOpen();
        assertBuyerAccess(current.terms.buyer.wallet, current);
      }
      const give = () => sessionBeginRequestOnce(current, address);
      return gate ? gate.identityStep(current, give) : give();
    });
  }

  function sessionBeginRequestOnce(operation, address) {
    const p = requireDelegatedSession(operation);
    if (address !== operation.terms.buyer.wallet) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase');
    assertApprovalReader(checkedDelegatedEndpoint(operation));
    if (p.sessionBegin) {
      const saved = approvalBaseline(p);
      if (isRange(operation)) {
        requireRangeValues(operation, saved, feeLimits);
        checkSessionWindow(operation, saved, now(), p.sessionBegin.scope);
      }
      return { operation, message: p.sessionBegin.buyerProofMessage };
    }
    const buyer = buyerClaim(operation), jobId = operation.terms.protocol.jobId, seller = operation.terms.seller.claim, listingPin = listingPinFor(operation);
    const rfq = isRange(operation);
    const challengeScope = agreementChallengeScope({ operation, buyer, ...(rfq ? { listing: p.listing } : { generatedAt: now() }) }), contextScopeHash = sha256Hex(canonicalize(challengeScope));
    const originalDeadline = approvalDate(operation.terms.approvalExpiresAt), currentDeadline = approvalDate(operation.expiresAt);
    // The session ends with the approval at the latest, so the end that the wallet signs and the seller judges a payment by is never later.
    const wished = rfq ? sessionEnd(ops, operation, expiryClock(now)) : sellerTransport.sessionPolicyFor(operation)?.expiresAt;
    const within = Number.isSafeInteger(wished) ? Math.min(wished, originalDeadline, currentDeadline) : wished;
    const expiresAt = checkedSessionExpiry(within, now() - DACS_SELLER_HTTP_LIMITS.maxClockSkewMs);
    // Before the first wallet message: a purchase with too little time to reach its payment starts nothing.
    if (!(expiresAt - approvalTime(operation, db, now) >= PURCHASE_START_MIN_LEFT_MS)) {
      throw new OperationError('payment_time_too_short', `less than ${PURCHASE_START_MIN_LEFT_MS / 60000} minutes of this approval are left, too little to reach the payment, so this purchase was not started; nothing was signed or sent. Cancel it and prepare a new purchase`);
    }
    const requestId = randomUUID();
    const scope = { buyer, seller, jobId, listingPin, contextScopeHash, agreementHash: null, route: DACS_SELLER_SESSION_PATHS.begin, expiresAt };
    const proofPayload = { requestId, jobId, buyer, seller, listingPin, scopeHash: sha256Hex(canonicalize(scope)), expiresAt };
    const buyerProofMessage = `${SESSION_BEGIN_PROOF_DOMAIN}${canonicalize(proofPayload)}`;
    // The challenge scope is saved once, here: later steps read its time, and the context step compares the seller's copy with it.
    const approvalSnapshot = { purchaseId: operation.id, buyer, bindingDigest: approvalDigest(admission.binding),
      ...(rfq ? { termsHash: operation.termsHash } : {}),
      recoveryDigest: recoveryDigest(admission.binding, walletConfig?.journal, buyer),
      valuesDigest: valuesDigest(operation, feeLimits), holder: journalHolders.get(walletConfig?.journal)?.holder ?? null,
      originalDeadline, currentDeadline, expiresAt, signedRev: null, approved: null };
    const next = save(operation, { sessionBegin: { requestId, scope, challengeScope, proofPayload, buyerProofMessage, approvalSnapshot }, contextScopeHash, challengeScope },
      { event: 'protocol_seller_session_begin_requested' });
    return { operation: next, message: buyerProofMessage };
  }

  // The first wallet signature: the begin proof is verified and saved with the body, the body is sent, and the seller's claim is saved.
  async function sessionBeginAccept(operation, buyerProofSignature) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    return fromStoredOnStale(operation, (current) => sessionBeginAcceptOnce(current, buyerProofSignature));
  }

  async function sessionBeginAcceptOnce(operation, buyerProofSignature) {
    const gate = joined(operation);
    const accept = () => {
      const begin = requireDelegatedSession(operation).sessionBegin;
      if (!begin) throw new OperationError('invalid_state', 'request the begin message first');
      if (begin.claim) return { operation, claim: begin.claim };
      if (begin.refusal) throw refusalErrorFor(operation, begin.refusal);
      const body = begin.body ?? signedBeginBody(operation, begin, buyerProofSignature);
      assertBeginConsistent(body);
      const holder = holderOf(operation), client = delegatedSessionClient(holder);
      if (!begin.approvalSnapshot) throw approvalError('approval_missing');
      if (!begin.body) holder.set(save(operation, { sessionBegin: { ...begin, body } }, { event: 'protocol_seller_session_begin_signed' }));
      return { holder, client, body };
    };
    const accepted = gate ? await gate.identityStep(operation, accept) : accept();
    if (accepted.claim) return accepted;
    const { holder, client, body } = accepted;
    if (gate) await gate.identityStep(holder.get(), () => undefined);
    const path = DACS_SELLER_SESSION_PATHS.begin;
    const { answer, parsed } = await sessionExchange(holder, client.begin, body, (refusal, p) => ({ sessionBegin: { ...p.sessionBegin, refusal } }));
    if (!hasExactly(parsed, ['claim', 'request']) || typeof parsed.claim !== 'string' || !parsed.claim.startsWith(SESSION_CLAIM_PREFIX)
      || !projectionHolds(parsed.request, sessionProjection(path, body, body.scope, { expiresAt: body.scope.expiresAt }))) throw sessionAnswerInvalid();
    const keep = () => keepSessionAnswer(holder, answer, { sessionBegin: { ...holder.get().state.protocol.sessionBegin, claim: parsed.claim } }, 'protocol_seller_session_begun');
    const saved = gate ? await gate.identityStep(holder.get(), keep) : keep();
    return { operation: saved, claim: parsed.claim };
  }

  // The begin body with the buyer wallet's proof, whose signature, in canonical base64url, must verify over the saved begin message.
  function signedBeginBody(operation, begin, buyerProofSignature) {
    let signature;
    try { signature = decodeSignature(buyerProofSignature).toString('base64url'); }
    catch (cause) { throw new OperationError('bad_signature', 'the begin proof signature encoding is invalid', undefined, { cause }); }
    if (!verifyDemosSignature({ address: operation.terms.buyer.wallet, message: begin.buyerProofMessage, signature })) throw new OperationError('bad_signature', 'the begin proof signature does not verify for the purchase wallet');
    return { requestId: begin.requestId, scope: begin.scope, challengeScope: begin.challengeScope, buyerProof: { payload: begin.proofPayload, signature } };
  }

  // The second wallet signature, on a delegated purchase: the delegation is verified and saved, the bootstrap request is sent under the
  // begin request ID, and the seller's challenge nonce and the identity message over it are saved.
  async function delegatedBootstrap(operation, delegationSignature) {
    const p = operation.state.protocol;
    requireDelegationMargin(operation, 'the seller challenge');
    const holder = holderOf(operation), client = delegatedSessionClient(holder);
    if (!p.sessionDelegation.signature) holder.set(await acceptDelegation(operation, delegationSignature, true));
    requireDelegationMargin(holder.get(), 'the seller challenge');
    const { sessionBegin: begin, sessionDelegation: { payload, signature } } = holder.get().state.protocol, path = DACS_SELLER_SESSION_PATHS.bootstrap;
    const body = { requestId: `${begin.requestId}-bootstrap`, scope: begin.scope, claim: begin.claim, delegation: { payload, signature } };
    const ask = () => sessionExchange(holder, client.bootstrap, body, (refusal, q) => ({ sessionDelegation: { ...q.sessionDelegation, bootstrapRefusal: refusal } }));
    const expire = () => rejectBootstrap(holder.get(), { kind: 'failed-bootstrap', code: 'context_generated_at', local: true }, START_WAIT_ENDED);
    const { answer, parsed } = joined(holder.get()) ? await untilStartFree(ask, now, begin.challengeScope.generatedAt, expire) : await ask();
    if (!hasExactly(parsed, ['expiresAt', 'request', 'sessionNonce'])
      || !projectionHolds(parsed.request, sessionProjection(path, body, begin.scope, { nonce: parsed.sessionNonce, expiresAt: parsed.expiresAt }))) throw sessionAnswerInvalid();
    const challenge = checkedChallenge({ sessionNonce: parsed.sessionNonce, expiresAt: parsed.expiresAt });
    const gate = joined(holder.get());
    if (gate) return finishTwoSidedBootstrap(gate, holder.get(), challenge, now, expire,
      patch => keepSessionAnswer(holder, answer, patch, 'protocol_identity_requested'));
    const identity = buildUnsignedIdentityBundle({ address: operation.terms.buyer.wallet, presentedAt: now(), sessionNonce: challenge.sessionNonce });
    return { operation: keepSessionAnswer(holder, answer, { challenge, identity }, 'protocol_identity_requested'), message: identity.message };
  }

  // The third wallet signature: the presentation is verified and saved, the identity request is sent, the seller's session capability is
  // saved, and the seller's context challenge is asked under it and saved. The capability token stays in the purchase row only.
  async function sessionIdentityAccept(operation, presentationSignature) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    return fromStoredOnStale(operation, (current) => sessionIdentityAcceptOnce(current, presentationSignature));
  }

  async function sessionIdentityAcceptOnce(operation, presentationSignature) {
    const p = requireDelegatedSession(operation);
    if (!p.identity) throw new OperationError('invalid_state', 'accept the wallet delegation first');
    if (p.contextChallenge?.answer) return { operation };
    const presented = p.sessionCommandCapability ? operation : await presentIdentity(operation, p, presentationSignature);
    return { operation: await acceptContextChallenge(holderOf(presented)) };
  }

  // The seller's context challenge, asked with the saved capability: it must answer the nonce the accepted presentation carries.
  async function acceptContextChallenge(holder) {
    requireDelegationMargin(holder.get(), 'the seller challenge');
    const challenge = checkedChallenge(await sellerFor(holder).contextChallenge());
    const current = holder.get(), p = current.state.protocol;
    if (challenge.sessionNonce !== p.challenge.sessionNonce) throw new OperationError('seller_challenge_invalid', 'the seller\'s context challenge differs from the saved challenge; no context was accepted');
    return save(current, { contextChallenge: { ...p.contextChallenge, answer: challenge } }, { event: 'protocol_seller_context_challenged' });
  }

  function identityAnswer(operation, p, presentationSignature) {
    if (isTwoSided(operation) && p.buyerBundle && presentationSignature === undefined) return p.buyerBundle;
    let presented;
    try { presented = attachIdentityPresentation(p.identity, presentationSignature); }
    catch { throw new OperationError('bad_signature', 'the identity presentation signature does not verify for the purchase wallet'); }
    if (p.buyerBundle && canonicalize(p.buyerBundle) !== canonicalize(presented)) throw new OperationError('bad_signature', 'the identity presentation differs from the one already accepted');
    return presented;
  }

  async function presentIdentity(operation, p, presentationSignature) {
    if (p.sessionDelegation.identityRefusal) throw refusalErrorFor(operation, p.sessionDelegation.identityRefusal);
    const presented = identityAnswer(operation, p, presentationSignature);
    const gate = joined(operation);
    const holder = holderOf(operation), client = delegatedSessionClient(holder);
    requireDelegationMargin(operation, 'the identity presentation');
    if (!p.buyerBundle) {
      requireLiveChallenge(operation);
      const accept = () => save(operation, { buyerBundle: presented }, { event: 'protocol_identity_presented' });
      holder.set(gate ? await gate.identityStep(operation, accept) : accept());
    } else if (gate) await gate.identityStep(operation, () => undefined);
    const { sessionBegin: begin, sessionDelegation: { payload, signature }, challenge, buyerBundle } = holder.get().state.protocol, path = DACS_SELLER_SESSION_PATHS.identity;
    const body = { requestId: `${begin.requestId}-identity`, scope: begin.scope, claim: begin.claim, sessionNonce: challenge.sessionNonce, delegation: { payload, signature },
      buyerIdentityBundle: buyerBundle };
    const { answer, parsed } = await sessionExchange(holder, client.identity, body, (refusal, q) => ({ sessionDelegation: { ...q.sessionDelegation, identityRefusal: refusal } }));
    const { capability, scope, generation, expiresAt } = parsed;
    if (!hasExactly(parsed, ['capability', 'expiresAt', 'generation', 'request', 'scope']) || typeof capability !== 'string' || !capability || !isRecord(scope)
      || scope.contextScopeHash !== p.contextScopeHash || scope.agreementHash !== null || !Number.isSafeInteger(generation) || !Number.isSafeInteger(expiresAt)
      || !projectionHolds(parsed.request, sessionProjection(path, body, begin.scope, { nonce: challenge.sessionNonce, expiresAt, generation }))) throw sessionAnswerInvalid();
    return keepSessionAnswer(holder, answer, { sessionCommandCapability: { token: capability, scope, generation, expiresAt } }, 'protocol_seller_session_capability_saved');
  }

  // The seller's context, accepted with the saved capability once its challenge is saved: the context command is sent and the
  // seller's authenticated answer is checked and saved with its result, which the plan step reads. No provider is asked.
  async function sessionContextAccept(operation) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    try { return await fromStoredOnStale(operation, (current) => sessionContextAcceptOnce(current)); }
    catch (error) {
      if (error.code !== 'vet_signature_required' || !joined(operation)) throw error;
      return { operation: ops.get(operation.accountId, operation.id) };
    }
  }

  async function sessionContextAcceptOnce(operation, { reaskOf } = {}) {
    const p = requireDelegatedSession(operation);
    if (!usesAgreementContext(operation)) throw new OperationError('invalid_state', 'this purchase has no seller context step; nothing was sent');
    if (!p.contextChallenge?.answer || !p.buyerBundle) throw new OperationError('invalid_state', 'accept the identity presentation first; nothing was sent');
    if (p.contextAcceptance?.resolved) return { operation };
    requireDelegationMargin(operation, 'the Agreement context');
    const holder = holderOf(operation), seller = sellerFor(holder), read = { operation, listing: p.listing, buyerBundle: p.buyerBundle, ...(isRange(operation) ? {} : { generatedAt: p.challengeScope.generatedAt }) };
    const ask = () => (reaskOf ? seller.reaskContext(reaskOf) : seller.request(DACS_SELLER_HTTP_PATHS.context));
    let answer = null, resolved;
    if (usesDemDeliveryContext(operation) || isAgreementContextRouteResolver(agreementContext)) {
      // A transport failure leaves the command pending for retry. Only a verified answer can settle the context.
      let sendError = null;
      const route = () => ask().then((value) => { answer = value; return value; }, (error) => { sendError = error; throw error; });
      resolved = usesDemDeliveryContext(operation)
        ? await resolveDemDeliveryBuyerContext(demDeliveryContext, { ...read, db, writable: writableCheck(operation), route })
        : await resolveAgreementContext(agreementContext, { ...read, sendContextBody: route });
      if (sendError) throw sendError;
    } else {
      answer = await ask();
      resolved = captureAuthenticatedAgreementContextAnswer(answer, { ...read, authority: operation.terms.seller.claim });
    }
    const current = holder.get();
    if (joined(current) && resolved?.disposition === 'rejected') {
      const outcome = bootstrapOutcomeOf(resolved, isTwoSided(current));
      if (outcome.kind !== 'held') twoSided.endContext(current, outcome.code);
    }
    return { operation: save(current, { contextAcceptance: { ...current.state.protocol.contextAcceptance, answer, resolved } }, { event: 'protocol_seller_context_accepted' }) };
  }

  // With `started` the same session of a talk that has begun: also after the last start time, and also for the adopted row,
  // whose price, Agreement and binding requireRangeValues compares with the original approval.
  function assertEntryAllowed(current, jobId, started = false) {
    requireRangeCheck(current);
    assertPurchaseOpen();
    const p = requireDelegatedSession(current);
    if (!isRange(current) || !usesAgreementContext(current) || current.terms.protocol.jobId !== jobId
      || (!started && Object.hasOwn(current.terms, 'price')) || !p.contextAcceptance?.resolved || !p.contextChallenge?.answer
      || !p.buyerBundle || p.sellerSuspension || !nonempty(p.sessionCommandCapability?.token)) {
      throw new OperationError('invalid_state', 'Entry requires an accepted range purchase context.');
    }
    requireRangeValues(current, approvalBaseline(p), feeLimits);
    const { generation, scope, expiresAt } = p.sessionCommandCapability;
    if (!Number.isSafeInteger(generation) || generation < 1 || scope?.generation !== generation
      || scope.expiresAt !== expiresAt || scope.agreementHash !== null || scope.contextScopeHash !== p.contextScopeHash
      || !['jobId', 'buyer', 'seller', 'listingPin'].every(key => canonicalize(scope[key]) === canonicalize(p.sessionBegin.scope[key]))
      || expiresAt !== p.sessionDelegation?.payload?.expiresAt
      || expiresAt !== sessionEnd(ops, current, expiryClock(now), started ? talkTimes : undefined)) {
      throw approvalError('approval_scope_changed');
    }
    assertBuyerAccess(current.terms.buyer.wallet, current);
  }
  // The talk asks separately, including on restart with an already accepted context.
  async function negotiationEntry({ accountId, id }, jobId, gate) {
    if (!ENTRY_ROUTE || typeof gate?.talkAllowed !== 'function') throw new OperationError('invalid_state', 'Entry is unavailable.');
    const operation = ops.get(accountId, id);
    if (!operation) throw new OperationError('not_found', 'operation not found');
    return fromStoredOnStale(operation, async current => {
      assertEntryAllowed(current, jobId);
      const allowed = await gate.talkAllowed(jobId);
      if (allowed?.ok !== true || allowed.value !== null || !exactKeys(allowed, ['ok', 'value'])) throw approvalError('approval_scope_changed');
      const latest = ops.get(accountId, id);
      if (!latest || !sameProgress(current, latest)) throw new StaleProtocolCheck(current);
      assertEntryAllowed(latest, jobId);
      requireDelegationMargin(latest, 'entry');
      return delegatedCommands(holderOf(latest)).entry(jobId);
    });
  }

  // ---- DACS-3 plan: the exact Agreement the wallet will sign ----
  // Async only for the operator context read; every other path is unchanged.
  // One plan step per purchase runs at a time: its context read can wait on
  // seller approvals for longer than the page's HTTP request lives. A second
  // request with the same signatures waits for the running one and gets its
  // answer; one with other signatures is told it is already running, and
  // nothing is read, signed or saved for it. A saved plan never waits, and a
  // purchase no longer pending is refused before any running step is joined.
  const planFlights = new Map();
  const flightKey = (operation) => canonicalize([operation.accountId, operation.id]);
  const flightArgs = (presentationSignature, intentGeneratedAt) => canonicalize([presentationSignature ?? null, intentGeneratedAt ?? null]);
  // A waiter gives up after planWaitMs with 202 plan_in_progress. The step
  // keeps running and saves its plan or its attempt note, which the page reads
  // from the purchase status; no other step is started for the waiter.
  function waitForPlan(flight) {
    let timer;
    const bound = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new OperationError('plan_in_progress', 'the Agreement plan step for this purchase is still running (it can wait on seller approvals); nothing else was started or signed for this request. Check the purchase status: once the plan is saved, continue from it'), { httpStatus: 202 })), planWaitMs);
    });
    return Promise.race([flight, bound]).finally(() => clearTimeout(timer));
  }
  // The authenticated check the portal route makes before its domain, balance
  // and fee reads: the running step's own signatures wait for it, others are
  // told at once. Null when no step runs (or none may be joined).
  function runningPlan(operation, presentationSignature, intentGeneratedAt) {
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    if (operation.status !== 'agreement_pending' || operation.state?.protocol?.planned) return null;
    const running = planFlights.get(flightKey(operation));
    if (!running) return null;
    if (running.args !== flightArgs(presentationSignature, intentGeneratedAt)) throw new OperationError('plan_in_progress', 'the Agreement plan step for this purchase is already running; nothing was signed for this request. Check the purchase status: once the plan is saved, continue from it');
    return waitForPlan(running.flight);
  }
  // Whether this process runs the purchase's plan step now. In memory only:
  // a restart ends the step, and a client may then submit its retained
  // signatures again.
  const planRunning = (operation) => planFlights.has(flightKey(operation));
  // Every plan step this process runs now, so an owner's shutdown can drain
  // them like its admitted requests. Each settles when its step ends.
  const planFlightsRunning = () => [...planFlights.values()].map((running) => running.flight);
  async function planRequest(operation, presentationSignature, intentGeneratedAt) {
    assertPurchaseOpen();
    requireFixedAgreement(operation);
    joined(operation);
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    assertSellerDeclaration(operation);
    requireBootstrapOpen(operation);
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (operation.state?.protocol?.planned) return planRequestStep(operation, presentationSignature, intentGeneratedAt);
    const running = runningPlan(operation, presentationSignature, intentGeneratedAt);
    if (running) return running;
    const key = flightKey(operation);
    const flight = planRequestStep(operation, presentationSignature, intentGeneratedAt).finally(() => planFlights.delete(key));
    flight.catch(() => {});
    planFlights.set(key, { args: flightArgs(presentationSignature, intentGeneratedAt), flight });
    return waitForPlan(flight);
  }

  async function planRequestStep(operation, presentationSignature, intentGeneratedAt) {
    const planned = await fromStoredOnStale(operation, (current) => planRequestOnce(current, presentationSignature, intentGeneratedAt));
    // The provider keeps only the saved request's context, for the seller.
    if (usesDemDeliveryContext(planned.operation) && planned.operation.state.protocol.planned) releaseDemDeliveryContext(demDeliveryContext, { jobId: planned.operation.terms.protocol.jobId, generatedAt: planned.operation.state.protocol.planned.draft.generatedAt });
    return planned;
  }
  // A plan step can end with its context indeterminate before the seller's Vet
  // record writes read back as included, and nothing else in this process
  // reads them again. While no plan step runs, a recheck asks the DEM delivery
  // context to read them back (readback only: nothing is signed or sent) and,
  // once they all do, notes it, so the next plan request completes from them.
  // One readback per purchase runs at a time; concurrent rechecks share it. A
  // recheck waits for it up to the seller request deadline: one still running
  // then answers nothing new (it never rejects otherwise), and the next recheck
  // joins it.
  const contextReadbacks = new Map();
  async function readBackAgreementContext(operation) {
    const last = operation.state.protocol.attempts?.at(-1);
    if (!usesDemDeliveryContext(operation) || planRunning(operation) || last?.step !== 'agreement-context' || last.outcome !== 'indeterminate') return operation;
    const key = flightKey(operation);
    if (!contextReadbacks.has(key)) contextReadbacks.set(key, readBackDemDeliveryContext(demDeliveryContext, { jobId: operation.terms.protocol.jobId, buyer: buyerClaim(operation) }).finally(() => contextReadbacks.delete(key)));
    const read = await withinSellerDeadline(contextReadbacks.get(key)).catch(() => null);
    return read?.disposition === 'present' ? note(operation, 'agreement-context-readback', 'present', read.reason) : operation;
  }

  // Once a purchase ends, the provider drops the job's in-memory entries.
  if (demDeliveryContext) ops.onTransition?.((changed) => {
    if (!ENDED_STATUSES.has(changed.status) || !usesDemDeliveryContext(changed)) return;
    if (ENDED_STATUSES.has(ops.get(changed.accountId, changed.id)?.status)) releaseDemDeliveryContext(demDeliveryContext, { jobId: changed.terms.protocol.jobId });
  });

  function rejectBootstrap(operation, outcome, reason) {
    const end = bootstrapEndPatch(outcome);
    if (!end) return;
    const saved = note(operation, 'agreement-context', 'rejected', reason, end, { toStatus: 'agreement_rejected' });
    throw new OperationError(end.bootstrapEnd.code, (isTwoSided(saved) && expiredChallengeHelp(saved)) || reason);
  }

  // Step 3: the wallet's presentation is accepted and saved before the context read, then the Agreement is planned.
  async function planRequestOnce(operation, presentationSignature, intentGeneratedAt) {
    requireFixedAgreement(operation);
    const gate = joined(operation);
    if (gate) await gate.step(operation, () => undefined);
    requireBootstrapOpen(operation);
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    requireStage(operation, 'identity', 'agreement-signing');
    const p = operation.state.protocol;
    // Refused here, before the Agreement is signed and the seller gets a proposal. A bridge that cannot answer counts as a no.
    if (!p.signatures) {
      const bridge = bridgeOf(operation);
      if (typeof bridge?.keepsFeeLimit !== 'function') throw new OperationError('paid-write-limit-unsupported', 'the purchase wallet bridge has no keepsFeeLimit(), so nothing says its wallet keeps the fee limit; the Agreement was not signed and no proposal was sent');
      if (bridge.keepsFeeLimit() !== true) throw new OperationError('paid-write-limit-unsupported', 'the wallet does not say it keeps the fee limit (enforcesFeeCeiling: true); the Agreement was not signed and no proposal was sent');
    }
    if (p.planned) return plannedRequest(operation);
    if (!p.identity) throw new OperationError('invalid_state', 'present your wallet identity first');
    const delegated = Boolean(operation.terms.protocol.sellerTransport?.delegation);
    if (delegated && !p.sessionDelegation?.signature) throw new OperationError('invalid_state', 'accept the wallet delegation first');
    const presented = identityAnswer(operation, p, presentationSignature);
    if (!p.buyerBundle) {
      requireLiveChallenge(operation);
      const accept = () => save(operation, { buyerBundle: presented }, { event: 'protocol_identity_presented' });
      operation = gate ? await gate.identityStep(operation, accept) : accept();
    }
    const buyerBundle = operation.state.protocol.buyerBundle;
    if (delegated) {
      assertSellerDeclaration(operation);
      // Before the context read: it can already make seller Vet writes.
      await withinSellerDeadline(verifySellerSessionDelegation(Buffer.from(JSON.stringify(operation.state.protocol.sessionDelegation)), delegationScope(operation)));
      requireDelegationMargin(operation, 'the Agreement plan');
    }
    const generatedAt = planGeneratedAt(operation, intentGeneratedAt);
    const writable = writableCheck(operation);
    if (gate && !usesAgreementContext(operation)) throw new OperationError('agreement_context_held', 'the Agreement needs both checked records');
    if (!usesAgreementContext(operation)) return savePlan(operation, buyerBundle, planAgreement({ jobId: operation.terms.protocol.jobId, listing: p.listing, buyerBundle, generatedAt }));
    // Delegated purchases read the accepted answer or ask again after an unknown outcome.
    const route = (body) => sellerFor({ get: () => operation, set: (next) => { operation = next; } }).request(DACS_SELLER_HTTP_PATHS.context, body);
    const resolved = isDelegated(operation) ? await acceptedSellerContext(operation)
      : usesDemDeliveryContext(operation) ? await resolveDemDeliveryBuyerContext(demDeliveryContext, { db, operation, listing: p.listing, buyerBundle, generatedAt, writable, route })
        : await resolveAgreementContext(agreementContext, { operation, listing: p.listing, buyerBundle, generatedAt,
          ...(isAgreementContextRouteResolver(agreementContext) ? { sendContextBody: route } : {}) });
    // Re-read after the await: an exact plan saved meanwhile is never replaced.
    const current = ops.get(operation.accountId, operation.id);
    const changed = current?.status !== 'agreement_pending' || current.termsHash !== operation.termsHash;
    // Expiry is applied lazily at entry points; the approval window can elapse
    // during the provider read. Refuse before returning or saving any plan; the
    // next entry point records the expiry through the purchase service.
    const elapsed = !changed && (current.terms.protocol?.partyCheck === 'two-sided'
      ? !(Date.parse(current.expiresAt) > paymentClock(db, now)) : Date.parse(current.expiresAt) <= now());
    // A provider answer other than present may follow a seller Vet write.
    if ((changed || elapsed) && resolved.disposition !== 'present') noteLost(operation, 'agreement-context', resolved.disposition, resolved.reason, { written: resolved.written });
    if (changed) throw new OperationError('invalid_state', 'the purchase changed while its Agreement context was read; no Agreement was planned or signed');
    if (elapsed) throw new OperationError('invalid_state', 'the purchase approval window elapsed while its Agreement context was read; no Agreement was planned or signed');
    if (current.state.protocol.planned) return plannedRequest(current);
    // The context read may have signed and sent Vet records; only the
    // Agreement is known to be neither planned nor signed here.
    if (resolved.disposition !== 'present') {
      const outcome = bootstrapOutcomeOf(resolved, isTwoSided(current));
      if (gate && bootstrapEndPatch(outcome)) gate.endContext(current, outcome.code);
      else if (!gate) rejectBootstrap(current, outcome, resolved.reason);
      note(current, 'agreement-context', resolved.disposition, resolved.reason, {}, { written: resolved.written });
      if (resolved.code === 'legacy_party_vet_state_missing') throw new OperationError(resolved.code, 'this purchase was started by an earlier server version; nothing was signed or sent; start a new purchase');
      throw new OperationError('agreement_context_held', `the operator Agreement context is ${resolved.disposition} (${resolved.reason}); no Agreement was planned or signed`);
    }
    const input = gate ? await gate.step(current, mutual => {
      const bound = mutualAgreementInput(resolved.input, mutual);
      if (canonicalize(bound.buyer.identityBundle) !== canonicalize(current.state.protocol.buyerBundle)
        || !sellerIdentityMatches(db, current, bound.seller.identityBundle)) {
        throw new OperationError('agreement_context_held', 'The Agreement identities differ from the saved purchase.');
      }
      return bound;
    }) : resolved.input;
    let planned;
    try {
      planned = planAgreementFromInput(input);
    } catch (error) {
      throw new OperationError('agreement_context_held', `the SDK refused the bound Agreement context (${String(error?.message ?? error).slice(0, 160)}); no Agreement was planned or signed`);
    }
    const parties = planned.draft.parties;
    if (!['buyer', 'seller'].every((role) => canonicalize(parties.find((x) => x.role === role)?.vetRecordRef) === canonicalize(input[role].vetRecordRef))) {
      throw new OperationError('agreement_context_held', 'the derived Agreement does not carry the bound context Vet refs; no Agreement was planned or signed');
    }
    return savePlan(current, buyerBundle, planned, { source: usesDemDeliveryContext(current) ? DEM_DELIVERY_CONTEXT_SOURCE : AGREEMENT_CONTEXT_SOURCE,
      authority: resolved.authority, scopeHash: contentHash(resolved.scope), resolvedAt: new Date(now()).toISOString() });
  }

  // Read again right before each Vet signature or anchor intent: a purchase no longer pending starts no new write.
  const writableCheck = (operation) => () => {
    const current = ops.get(operation.accountId, operation.id);
    if (current?.status !== 'agreement_pending') return `purchase is ${current?.status ?? 'absent'}`;
    if (current.termsHash !== operation.termsHash) return 'purchase terms changed';
    return Date.parse(current.expiresAt) > approvalTime(current, db, now) || 'the purchase approval window elapsed';
  };
  // A delegated purchase plans from the seller context its context step saved: no provider is asked. When the saved context answer is
  // one the seller left unknown (a signed 408 or 5xx), this plan call asks once more under a new command ID that records the old one;
  // the old ID is never sent again, and a settled or refused answer is never asked again. An answer that is still unknown refuses.
  async function acceptedSellerContext(operation) {
    const stored = () => ops.get(operation.accountId, operation.id).state.protocol;
    const unknownContextId = (p) => {
      const id = p.contextAcceptance?.requestId, entry = p.delegatedCommandHandoffs?.[id];
      return entry?.stage === 'answered' && entry.answerClass === SELLER_ANSWER_CLASS.UNKNOWN ? id : null;
    };
    const resolved = operation.state.protocol.contextAcceptance?.resolved;
    if (resolved) return resolved;
    const prior = unknownContextId(operation.state.protocol);
    if (prior === null) throw new OperationError('invalid_state', 'accept the seller context first; no Agreement was planned or signed');
    try { await sessionContextAcceptOnce(operation, { reaskOf: prior }); }
    catch (error) { if (error?.code === 'approval_renewal_required' || unknownContextId(stored()) === null || unknownContextId(stored()) === prior) throw error; }
    const asked = stored().contextAcceptance?.resolved;
    if (!asked) throw new OperationError('invalid_state', 'the seller context is still not established; no Agreement was planned or signed');
    return asked;
  }

  // The Agreement's generation time. The seller's context route requires the context scope to carry the time the saved
  // challenge scope bound, so a context purchase uses that time on every plan step and retry, and refuses an approved
  // time from the intent route that differs. Any other purchase uses the intent route's approved time, or now.
  function planGeneratedAt(operation, intentGeneratedAt) {
    if (!usesAgreementContext(operation)) return intentGeneratedAt ?? now();
    const bound = operation.state.protocol.challengeScope?.generatedAt;
    if (bound === undefined) throw new OperationError('invalid_state', 'accept the wallet delegation first: no seller challenge scope is saved; no Agreement was planned or signed');
    if ((intentGeneratedAt ?? bound) !== bound) throw new OperationError('agreement_time_mismatch', 'the approved Agreement generation time differs from the one the seller challenge binds; no context was read and no Agreement was planned or signed');
    return bound;
  }

  async function savePlan(operation, buyerBundle, planned, context) {
    requireFixedAgreement(operation);
    if (operation.terms.protocol.sellerTransport?.delegation) {
      try { await withinSellerDeadline(verifySellerSessionDelegation(Buffer.from(JSON.stringify(operation.state.protocol.sessionDelegation)), { ...delegationScope(operation), deadline: planned.draft.terms.deadline })); }
      catch (cause) {
        if (cause?.code === 'seller_authority_timeout') throw cause;
        throw new OperationError('seller_delegation_invalid', 'the seller delegation is expired or differs from the derived Agreement', undefined, { cause });
      }
      requireDelegationMargin(operation, 'the Agreement plan');
    }
    const bound = boundTermsMismatch(operation, planned.draft);
    if (bound) throw new OperationError('agreement_terms_mismatch', `the derived Agreement differs from the prepared terms (${bound}); nothing was signed`);
    assertPurchaseOpen();
    const gate = joined(operation);
    const keep = mutual => {
      if (gate) {
        mutualAgreementInput(Object.fromEntries(planned.draft.parties.map(p => [p.role, p])), mutual);
        assertPurchaseOpen();
      }
      return save(operation, { stage: 'agreement-signing', buyerBundle, planned: plainJson(planned), ...(context ? { agreementContext: context } : {}),
        ...(gate ? { session: 'negotiate-pending' } : {}) }, { event: 'protocol_agreement_planned', data: { agreementHash: planned.plan.agreementHash } });
    };
    return plannedRequest(gate ? await gate.step(operation, keep) : keep());
  }

  function plannedRequest(operation) {
    const gate = joined(operation);
    const give = () => ({ operation, request: signingText(operation) });
    return gate ? gate.step(operation, give) : give();
  }

  function signRequest(operation) {
    assertPurchaseOpen();
    requireFixedAgreement(operation);
    return joined(operation) ? checkedSigningText(operation) : signingText(operation);
  }

  async function checkedSigningText(operation) {
    // Refuse before any record lookup, and check access again before returning the bytes.
    requireSigningAccess(operation);
    return (await plannedRequest(operation)).request;
  }

  function requireSigningAccess(operation) {
    requireFixedAgreement(operation);
    if (separateStart(operation)) requireHolder(ops.get(operation.accountId, operation.id));
    assertPurchaseOpen();
    if (joined(operation) && operation.state.protocol.signatures) throw new OperationError('invalid_state', 'The Agreement is already signed.');
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    assertSellerDeclaration(operation);
  }

  function signingText(operation) {
    requireSigningAccess(operation);
    const p = operation.state.protocol;
    paidOrders.check(operation);
    const t = p.planned.draft.terms;
    return {
      agreementMessage: p.planned.agreementMessage,
      anchorMessage: p.planned.anchorMessage,
      agreementHash: p.planned.plan.agreementHash,
      summary: {
        jobId: p.planned.draft.jobId,
        listing: p.planned.draft.listingRef,
        seller: operation.terms.seller.claim,
        payee: t.payoutBindings[0].payeeAddress,
        amount: `${t.price.amount} ${t.price.currency}`,
        amountOs: operation.terms.price.amountOs,
        network: `${operation.terms.network} · ${operation.terms.rail}`,
        deadline: new Date(t.deadline).toISOString(),
      },
      ...(isOfflineWalletAgreement(operation) ? { anchorMessage: null, anchorKind: sourceTerms(operation) ? DEVNET_AGREEMENT_KIND : SR2_WALLET_KIND, storageApproval: 'exact-create-and-debit-in-packaged-wallet', payment: 'held' } : {}),
    };
  }

  // ---- DACS-3 exchange, anchor, commitment readback ----
  // Only a matching intent can supply a missing record when cancellation raced the approval page.
  function unsentAnchorProof(operation) {
    if (!RETIRABLE_STATUSES.has(operation.status)) {
      throw new OperationError('invalid_state', 'retirement requires cancellation, expiry, changed terms or Agreement rejection', { status: operation.status });
    }
    const protocol = operation.state.protocol, planned = protocol?.planned;
    const logicalAddress = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
    const agreementHash = planned?.plan?.agreementHash, intent = protocol?.walletAnchor;
    const events = ops.history(operation.id).filter(e => e.type === ANCHOR_INTENT || e.type === ANCHOR_NOT_ISSUED);
    const last = events.at(-1), recorded = last?.type === ANCHOR_NOT_ISSUED;
    const hostDeliveryId = recorded ? last.data?.hostDeliveryId : undefined;
    if (!agreementHash || planned.anchorAddress !== logicalAddress || !events.length
      || events.some(e => e.data?.logicalAddress !== logicalAddress || e.data.agreementHash !== agreementHash)
      || (recorded && !hostDeliveryId ? intent !== null : intent?.logicalAddress !== logicalAddress || intent.receiptContentHash !== agreementHash)) {
      throw new OperationError('agreement_anchor_unproven', 'the stored wallet intent and anchor history do not establish this Agreement');
    }
    // `unfetched`: the event was saved on the host's record, which a retry whose plan is still open reads again.
    const savedReason = recorded && last.data.reason;
    return { writer: buyerClaim(operation), twoSided: isTwoSided(operation), logicalAddress, agreementHash, recorded, savedReason, hostClaim: createClaim.hostClaimOf(operation),
      hostDeliveryId, ownClosed: savedReason === 'handoff-never-signed' && !hostDeliveryId, unfetched: ['request-not-fetched', 'handoff-never-signed'].includes(savedReason) };
  }

  // Passes only when the host's record, read in this transaction, says the request of this ended purchase never left the host, or that it
  // was fetched and retired: never signed, with no signature possible any more. For a retired one it returns `confirmed`, whether the
  // wallet journal and the chain agreed. With `closed`, the wallet's own closed row is the proof, unless the host retired this request.
  function assertRequestUnfetched(operation, requestHash, confirmed, closed, prepared, plan) {
    const { accountId, id } = operation;
    let record, cause;
    try { record = readAgreementDelivery({ accountId, operationId: id }); } catch (error) { cause = error; }
    if (typeof record?.then === 'function') Promise.resolve(record).catch(() => {});
    const delivery = hasExactly(record, DELIVERY_RECORD_NAMES) && record.complete === true && record.operationId === id ? record.delivery : undefined;
    const matches = hasExactly(delivery, DELIVERY_NAMES);
    if (matches && delivery.state === 'retired' && delivery.requestHash === requestHash) return confirmed;
    if (!matches && !closed && !confirmed) {
      const mark = readClosedDelivery(record, operation, createClaim.hostClaimOf(operation), plan, requestHash, sourceCapability.pins);
      if (mark) return mark;
    }
    if (!confirmed && closed) return true;
    if (matches && delivery.state === 'claimed') throw pendingDelivery(new OperationError('agreement_handoff_issued', 'the Agreement request was fetched from the host'));
    if (confirmed || !matches || !(prepared || ['issued']).includes(delivery.state) || delivery.requestHash !== requestHash) {
      throw pendingDelivery(new OperationError('agreement_delivery_unproven', prepared ? missingDelivery(matches || delivery === null ? delivery : undefined, requestHash) : 'the host\'s delivery record does not prove that this Agreement request was never fetched or never signed', undefined, { cause }));
    }
  }

  // Recheck delivery and any wallet proof in the saving transaction. `prepared` lists acceptable states for a marked claim.
  function recordMissingAnchor(current, proof, requestHash, refused, confirmed = false, called = false, prepared = false, plan, checked) {
    assertPurchaseOpen();
    return transaction(db, () => {
      assertPurchaseOpen();
      const latest = ops.get(current.accountId, current.id);
      if (!latest) throw new OperationError('not_found', 'purchase not found for this account');
      const { recorded, savedReason, logicalAddress, agreementHash, writer, hostClaim, hostDeliveryId } = unsentAnchorProof(latest);
      if (logicalAddress !== proof.logicalAddress || agreementHash !== proof.agreementHash || writer !== proof.writer || (prepared && hostClaim?.requestHash !== requestHash)) {
        throw new OperationError('agreement_anchor_unproven', 'the stored Agreement changed before retirement');
      }
      if (latest.terms.protocol?.partyCheck === 'two-sided') requireUnpaid(canRetire, latest);
      if (recorded && proof.recorded && !proof.unfetched && requestHash === undefined) return undefined;
      const answer = called ? Boolean(readAgreementDelivery) && ownWalletDelivery(readAgreementDelivery, latest, requestHash) : requestHash === undefined ? refused : assertRequestUnfetched(latest, requestHash, confirmed, refused, prepared, plan);
      if (checked && (!answer?.deliveryId || canonicalize(answer) !== canonicalize(checked))) {
        throw pendingDelivery(new OperationError('agreement_delivery_unproven', 'The host changed its answer during the storage read.'));
      }
      if (typeof called === 'function' && (!answer || !called())) return false;
      if (requestHash !== undefined && answer === false) return false;
      const reason = called && !refused ? 'key-call-ended' : answer ? 'handoff-never-signed' : requestHash === undefined ? 'handoff-not-issued' : 'request-not-fetched';
      if (recorded && (savedReason !== reason || hostDeliveryId !== answer?.deliveryId)) throw new OperationError('agreement_anchor_unproven', 'The saved Agreement outcome needs its matching proof.');
      // The first pass asks for the storage read. Keep this claimed intent available for passive readback even after closure.
      if (answer?.deliveryId && !checked) return answer;
      if (called && !confirmed) return answer;
      if (!recorded) save(latest, checked ? {} : { walletAnchor: null }, { event: ANCHOR_NOT_ISSUED,
        data: { logicalAddress, agreementHash, reason, ...(checked && { hostDeliveryId: checked.deliveryId }) } });
      return true;
    });
  }

  const withAgreementLock = (id, work) => walletConfig.journal.withWalletLock(agreementLock(id), work);

  // Re-read under the same lock as submission. The argument identifies the purchase but cannot prove its state.
  async function retireUnsentAgreementPlan(operation) {
    assertPurchaseOpen();
    const { accountId, id } = operation ?? {};
    if (typeof accountId !== 'string' || !accountId || typeof id !== 'string' || !id) {
      throw new OperationError('not_found', 'purchase not found for this account');
    }
    if (!available || !walletConfig.journal || walletConfig.network !== sourceCapability.pins.network
      || walletConfig.rpcUrl !== sourceCapability.pins.endpoint) throw unavailable();
    // A two-sided order that ended before its Agreement was planned can hold the wallet only with its own check.
    const order = ops.get(accountId, id);
    if (RETIRABLE_STATUSES.has(order?.status) && order.terms.protocol?.partyCheck === 'two-sided' && !order.state.protocol?.planned) {
      const [saved] = (await checkPlans(walletConfig, buyerClaim(order))).filter(([, plan]) => plan.stage === 'prepared' && plan.artifact?.jobId === order.terms.protocol.jobId);
      if (saved && await freeCheckPlan({ accountId, id }, ...saved)) return { retired: true };
    }
    return withAgreementLock(id, () => retireUnsentPlanOf(accountId, id));
  }

  // The one release of an unsent plan, for the host's call above and for the trigger in agreement-create-claim.mjs.
  // The caller holds the purchase's Agreement lock.
  async function retireUnsentPlanOf(accountId, id) {
    assertPurchaseOpen();
    const current = ops.get(accountId, id);
    if (current?.kind !== 'purchase' || current.accountId !== accountId || current.id !== id) {
      throw new OperationError('not_found', 'purchase not found for this account');
    }
    assertBuyerAccess(current.terms.buyer.wallet, current);
    if (!isOfflineWalletAgreement(current) || !current.terms.protocol.transportBinding || !sourceTerms(current)) throw unavailable();
    const proof = unsentAnchorProof(current);
    if (current.terms.protocol?.partyCheck === 'two-sided') requireUnpaid(canRetire, current);
    try {
      return await retireUnsentAgreementCreate({ ...walletConfig, readAgreementDelivery }, proof, (...told) => recordMissingAnchor(current, proof, ...told));
    } catch (cause) {
      if (cause instanceof DemosSr2Error && cause.code.startsWith('agreement_')) {
        throw new OperationError(cause.code, cause.message, undefined, { cause: cause.cause ?? cause });
      }
      throw cause;
    }
  }

  // The rejection is final. A retry can still finish its unsigned handoff proof.
  async function retryRejectedAgreement(operation) {
    if (operation.status !== 'agreement_rejected' || !walletAvailable || !createReadbackDue(operation) || operation.state.protocol.walletAnchorReceipt) return;
    assertPurchaseOpen();
    const claim = createClaim.soleClaimOf(operation);
    if (!claim || !(await preparedAgreementPlans(walletConfig, buyerClaim(operation))).some(plan =>
      plan.stage === 'handoff-issued' && plan.planId === claim.planId && plan.requestHash === claim.requestHash)) return;
    try { await retireUnsentAgreementPlan(operation); }
    catch (error) { if (!(error instanceof OperationError && error.code.startsWith('agreement_'))) throw error; }
  }

  const purchaseOfJob = jobId => (typeof jobId === 'string' && db.prepare("SELECT account_id, id FROM operations WHERE kind = 'purchase' AND job_id = ?").get(jobId)) || null;

  // The one release of the unused check plan of an ended order. The order and the plan are read again under the purchase lock,
  // and the order once more under the wallet lock. Returns whether the release ran.
  const freeCheckPlan = ({ accountId, id }, key, plan, retire = ({ plan }, stillEnded) => freeUnusedCheckPlan(walletConfig, plan.planId, stillEnded)) => withAgreementLock(id, async () => {
    const current = await walletConfig.journal.get(key);
    const stillEnded = () => {
      assertPurchaseOpen();
      const purchase = ops.get(accountId, id);
      if (!RETIRABLE_STATUSES.has(purchase.status) || purchase.terms.protocol.jobId !== plan.artifact.jobId) return false;
      if (purchase.terms.protocol?.partyCheck === 'two-sided') requireUnpaid(canRetire, purchase);
      assertBuyerAccess(purchase.terms.buyer.wallet, purchase);
      return true;
    };
    assertPurchaseOpen();
    if (current?.stage !== 'prepared' || canonicalize(current) !== canonicalize(plan) || !stillEnded()) return false;
    await retire({ accountId, id, plan }, stillEnded);
    return true;
  });

  // Before this wallet's next write: the unused check plans of ended orders. An order whose window passed is saved as expired first.
  // What cannot be freed stays, and the wallet fence answers for it. Without such a plan this only reads the journal.
  async function releaseEndedChecks(writer, wants) {
    if (!walletConfig?.journal) return;
    for (const [key, plan] of await checkPlans(walletConfig, writer)) {
      const found = plan.stage === 'prepared' && purchaseOfJob(plan.artifact?.jobId);
      if (!found || !wants(found.id, plan)) continue;
      const { account_id: accountId, id } = found;
      try {
        assertPurchaseOpen();
        const { status } = transaction(db, () => expireElapsed(ops, ops.get(accountId, id), now, provenUnpaid));
        if (RETIRABLE_STATUSES.has(status)) await freeCheckPlan({ accountId, id }, key, plan);
      } catch { /* The plan stays as it was saved. */ }
    }
  }
  const heldCheckOf = writer => heldCheckText(walletConfig, writer, jobId => purchaseOfJob(jobId)?.id);

  async function freeEndedPlans(retireCheckPlan) {
    assertPurchaseOpen();
    const journal = walletConfig?.journal, kept = [];
    if (!journal) throw unavailable();
    for (const [key, plan] of await journal.entries()) {
      if (plan?.stage !== 'prepared') continue;
      const agreement = plan.artifactKind === 'Agreement';
      if (!agreement && plan.artifactKind !== BUYER_RECORD) continue;
      const ended = purchaseOfJob(plan.artifact?.jobId);
      if (!ended) continue;
      const { account_id: accountId, id } = ended;
      try {
        const row = ops.get(accountId, id);
        if (!RETIRABLE_STATUSES.has(row.status)) continue;
        if (agreement) {
          if (row.state.protocol.planned?.anchorAddress === plan.logicalAddress) await retireUnsentAgreementPlan({ accountId, id });
        } else await freeCheckPlan({ accountId, id }, key, plan, retireCheckPlan);
      } catch (error) { kept.push({ operationId: id, code: error?.code ?? 'unknown' }); }
    }
    return kept;
  }


  async function submitAgreement(operation, { agreementSignature, anchorSignature } = {}) {
    requireFixedAgreement(operation);
    assertPurchaseOpen();
    joined(operation);
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    assertSellerDeclaration(operation);
    if (isOfflineWalletAgreement(operation)) {
      await retryRejectedAgreement(operation);
      if (!walletAvailable) throw unavailable();
      const work = () => walletConfig.journal.withWalletLock(agreementLock(operation.id), () => {
        const current = ops.get(operation.accountId, operation.id);
        try { if (nativePayment) nativePayment.unresolved(current); }
        catch (error) { paidOrders.laneRefusal(current, error); }
        return submitAgreementCore(current, { agreementSignature, anchorSignature });
      });
      return nativePayment ? nativePayment.withWorkflow(operation, work) : work();
    }
    return submitAgreementCore(operation, { agreementSignature, anchorSignature });
  }

  async function submitAgreementCore(operation, { agreementSignature, anchorSignature } = {}) {
    requireFixedAgreement(operation);
    if (separateStart(operation)) requireHolder(operation);
    if (!available) throw unavailable();
    if (operation.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    const readBack = await readBackOnly(operation);
    if (readBack) return readBack;
    // Until a CREATE intent is retained this submission can issue the buyer's Agreement CREATE, a paid write whose network
    // fee must fit the host's ceiling. A retained intent is only read back through the bridge's resume.
    let createFeeCeilingOs;
    if (!operation.state.protocol.walletAnchor) {
      const fee = await assertWriteWithinFeeCeiling(feeCeilingOs, chain);
      assertWithinFeeCeiling(feeCeilingOs, expectedPurchaseChargeOs(fee));
      createFeeCeilingOs = String(BigInt(feeCeilingOs) - BigInt(CREATE_STORAGE_RESERVE_OS) - fee);
      paidOrders.check(operation);
    }
    let current = operation;
    const p = current.state.protocol;
    if (agreementSignature || anchorSignature) {
      requireStage(current, 'agreement-signing');
      // The first signature starts the seller proposal, the buyer's Agreement
      // CREATE and the seller commit. A resubmission resumes that work.
      if (!p.signatures) {
        requireDelegationMargin(current, 'the Agreement exchange');
        requireTimeToCommit(current);
      }
      const wallet = current.terms.buyer.wallet;
      if (!verifyDemosSignature({ address: wallet, message: p.planned.agreementMessage, signature: agreementSignature ?? '' })) throw new OperationError('bad_signature', 'the Agreement signature does not verify for the purchase wallet');
      assertPurchaseOpen();
      const gate = joined(current);
      const signatures = { agreement: agreementSignature, ...(anchorSignature ? { anchor: anchorSignature } : {}) };
      if (gate && (p.signatures || p.walletAnchor)) {
        if (!p.signatures || canonicalize(signatures) !== canonicalize(p.signatures)) throw new OperationError('bad_signature', 'The saved Agreement signature differs.');
      } else {
        const signed = () => {
          if (gate) assertPurchaseOpen();
          return save(current, { signatures, ...(gate ? { session: 'commit-pending' } : {}) }, { event: 'protocol_agreement_signed' });
        };
        current = gate ? await gate.step(current, signed) : signed();
      }
    }
    requireStage(current, 'agreement-signing', 'agreement-anchored');
    if (!current.state.protocol.signatures) throw new OperationError('invalid_state', 'sign the Agreement first');
    return continueWalletAgreement(current, createFeeCeilingOs);
  }

  const createClaim = createAgreementCreateClaim({ db, ops, transaction, onAgreementCreateClaimed, unsentAnchorProof, now: row => row ? agreementTime(row) : now(),
    provenUnpaid, withAttempt, pins: sourceCapability?.pins, isStopped: () => stopRefuses({ assert: assertPurchaseOpen }),
    isSuspended: (row) => Boolean(row?.state?.protocol?.sellerSuspension), isTooLate: tooLateForAgreement, isEnded: (row) => ENDED_STATUSES.has(row.status), sameProgress, nextProgress: (row) => ({ revision: revisionOf(row) + 1, progressGeneration: progressGenerationOf(row) + 1 }), bridgeFor: bridgeOf,
    preparedPlans: (writer) => preparedAgreementPlans(walletConfig, writer),
    // The running submission holds its own purchase's Agreement lock already.
    retire: ({ accountId, id }, currentId, check) => (id === currentId ? check(() => retireUnsentPlanOf(accountId, id)) : withAgreementLock(id, () => check(() => retireUnsentPlanOf(accountId, id)))) });
  // Once the purchase closed or its approval is withdrawn, a claimed CREATE is only read back: a withdrawn purchase asks its seller nothing
  // more and goes no further. Any saved withdrawn_at but NULL counts, as for the approval reader. Null when `operation` may go on.
  async function readBackOnly(operation) {
    const withdrawn = operation.status === 'agreement_pending' && operation.state?.protocol?.walletAnchorClaimed === true
      && db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(operation.id).withdrawn_at !== null;
    if (createReadbackDue(operation, withdrawn)) {
      if (operation.state.protocol.walletAnchorReceipt && !await pendingClosedPlan(walletConfig, createClaim.readbackClaimOf(operation))) return operation;
      return createClaim.readBackClosed(operation, withdrawn);
    }
    return withdrawn ? operation : createClaim.readBackPrepared(operation, intentFits, note);
  }

  // The Agreement exchange's exact six-member proposal identity, saved by revision compare-and-set before the exchange publishes or
  // reads anything under it; a withheld CREATE's explicit resume reads the seller's Agreement state with this stored copy. The same
  // identity again writes nothing; another one for this purchase is refused. Throws StaleProtocolCheck when the save loses its race.
  function keepTransportIdentity(operation, identity) {
    const kept = operation.state.protocol.agreementTransportIdentity;
    if (kept === undefined) {
      assertPurchaseOpen();
      return save(operation, { agreementTransportIdentity: plainJson(identity) }, { event: 'protocol_agreement_identity_kept' });
    }
    if (canonicalize(kept) !== canonicalize(identity)) throw new OperationError('agreement_identity_changed', 'the Agreement exchange named another proposal identity for this purchase; nothing was sent');
    return operation;
  }

  // Native receipt contract for the bounded offline mode. Retain the exact
  // SDK-produced artifact before wallet approval. An intent with no surviving
  // handoff stays indeterminate; re-entry never substitutes a new send.
  // Save by status, revision and prior-result CAS; return {saved} and advance the holder, or {refusal}.
  async function saveProposalResult({ holder, operation, result, expectedRevision, expectedPrior }) {
    try {
      holder.set(transaction(db, () => {
        const row = ops.get(operation.accountId, operation.id), p = row?.state.protocol;
        if (row?.status !== operation.status || (p.revision ?? 0) !== expectedRevision || canonicalize(p.proposalResult ?? null) !== canonicalize(expectedPrior)) throw new StaleProtocolCheck(operation);
        return ops.transition(row.id, row.status, row.status, { state: { protocol: { ...p, proposalResult: result, revision: (p.revision ?? 0) + 1, progressGeneration: progressGenerationOf(row) + 1 } },
          event: 'protocol_proposal_result_saved', data: { acceptedRequestHash: result.acceptedRequestHash } });
      }));
      return { saved: holder.get() };
    } catch (error) { return { refusal: `the proposal result was not saved: ${cutText(String(error?.message ?? error), 160)}` }; }
  }
  function proposalResultGateFor(holder) {
    const read = () => { const row = holder.get(); return { row, p: row.state.protocol, storedProposalText: storedProposalTextOf(row) }; };
    return {
      verify: ({ answer, stateContribution, anchorInput }) => {
        const { row, p, storedProposalText } = read();
        // Delegated reconciliation can recover the complete answer before the coordinator decides whether to publish.
        if (!answer && isDelegated(row)) {
          const [latest] = routeEntries(p, DACS_SELLER_HTTP_PATHS.proposals);
          if (latest?.[1].stage === 'answered' && !latest[1].refusal) answer = savedAnswer(latest[1], row);
        }
        return verifyProposalResult({ plan: p.planned.plan, buyerSignature: p.signatures.agreement, storedProposalText, answer, stateContribution, anchorInput });
      },
      save: ({ result }) => { const { row, p } = read(); return saveProposalResult({ holder, operation: row, result, expectedRevision: p.revision ?? 0, expectedPrior: p.proposalResult ?? null }); },
      revalidate: ({ anchorInput }) => { const { row, storedProposalText } = read(); return revalidateProposalResult({ row, storedProposalText, anchorInput }); },
    };
  }
  // Runs before the Agreement coordinator. When the seller holds the proposal, the coordinator reads it from the seller's state and
  // never sees a complete answer again, so a lost one would leave no result to anchor on. A stored proposal with no saved result
  // that verifies is therefore sent again with its stored bytes when its dispatch log shows it may have reached the seller, or
  // when the log was full and so holds no row for the current attempt (sent again as an ordinary request that asks for no
  // capability, which a draining seller refuses seller_not_ready before signing). Its verified complete answer is saved by compare-and-set. Resolves `{pending: reason}` when
  // the call ends here, or `{}` when the exchange goes on: after the save, with nothing to send again, or after a definite
  // refusal or a rejected answer, whose outcome the coordinator's own state reads decide.
  async function replayStoredProposal({ holder, seller, proposalResultGate }) {
    const row = holder.get(), path = DACS_SELLER_HTTP_PATHS.proposals, record = row.state.protocol.sellerRequests?.[path];
    if (!record) return {};
    try {
      const { text } = storedRequestBody(record, path);
      if ((await proposalResultGate.revalidate({})).result) return {};
      const history = readSellerWireDispatch({ operation: row, path, storedRequest: record });
      const unregistered = history.full && !history.rows.some((entry) => entry.attemptId === record.attemptId);
      if (history.classification.status !== 'earlier-possible' && !unregistered) return {};
      const answer = await seller.propose(JSON.parse(text), { ordinaryOnly: unregistered, retryWhileReady: !unregistered });
      if (answer.disposition === 'rejected') return {};
      if (answer.disposition !== 'complete') return { pending: `the seller answered ${answer.disposition}` };
      const verified = await proposalResultGate.verify({ answer });
      const refusal = verified.refusal ?? (await proposalResultGate.save({ result: verified.result })).refusal;
      return refusal ? { pending: refusal } : {};
    } catch (error) {
      if (error instanceof StaleProtocolCheck || error?.code === 'approval_renewal_required') throw error;
      if (error instanceof SellerRefusedError) return {};
      return { pending: [error?.code, error?.answerCode ?? error?.cause?.code, String(error?.message ?? error)].filter(Boolean).join(': ') };
    }
  }
  // Whether the saved CREATE `intent` is this purchase's: its job, buyer, address, Agreement hash and terms.
  function intentFits(operation, intent) {
    const { jobId } = operation.terms.protocol, agreementHash = operation.state.protocol.planned?.plan.agreementHash;
    return intent?.artifactKind === 'Agreement' && intent.jobId === jobId && intent.artifact?.jobId === jobId
      && intent.writer === buyerClaim(operation) && intent.logicalAddress === fixedPriceAgreementLogicalAddress(jobId) && intent.receiptContentHash === agreementHash
      && !boundTermsMismatch(operation, intent.artifact) && contentHash(intent.artifact) === agreementHash;
  }
  async function continueWalletAgreement(operation, createFeeCeilingOs) {
    requireFixedAgreement(operation);
    // Browser authentication must precede a fresh retained CREATE intent. The
    // loopback broker's resumed bridge cannot deliver or broadcast again.
    const walletBridgeForOperation = bridgeOf(operation), createPath = createPathOf(walletBridgeForOperation);
    let current = operation;
    const p = current.state.protocol;
    const writer = buyerClaim(current);
    const jobId = current.terms.protocol.jobId;
    const logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
    const agreementHash = p.planned.plan.agreementHash;
    const sameInput = (input) => p.planned.anchorAddress === logicalAddress && input.logicalAddress === logicalAddress && input.agreementHash === agreementHash;
    const retainedInput = () => current.state.protocol.walletAnchor;
    const sameRetainedScope = (retained) => intentFits(current, retained);
    // Rejected only for the adapter's authenticated contradiction or the bridge's own wallet refusals; an unmarked
    // `invalid` (bytes or a node answer that did not authenticate, or local input) proves nothing.
    const bridgeError = (error) => ({ disposition: isDemosSr2Contradiction(error) || ['wrong-writer', 'conflict', 'hash-profile-held'].includes(error?.code) ? 'rejected' : 'indeterminate',
      reason: `wallet anchor: ${error?.code ?? 'unavailable'}: ${String(error?.message ?? error).slice(0, 180)}` });
    // The bridge proves no wallet handoff was issued, so nothing was signed or sent.
    const provesNotIssued = (error) => error instanceof DemosSr2BridgeError && PAID_WRITE_NOT_ISSUED_CODES.includes(error.code);
    // After an attempt that failed with `error`. If the purchase closed meanwhile it cannot ask again, so its unused plan is released
    // here; a release that fails is finished before this wallet's next CREATE, and `error` stands. When nothing was issued, drop the
    // retained intent: the next submission passes the fee check and anchors with a fresh host approval instead of reading back a CREATE
    // that never existed.
    let attemptError;
    const checkedPlans = new Set();
    // The caller holds this order's own purchase lock.
    const releaseChecks = () => releaseEndedChecks(writer, id => id !== operation.id);
    const settleFailedAttempt = async (error, notIssued) => {
      attemptError = error;
      if (isTwoSided(operation)) await releaseChecks().catch(() => undefined);
      if (createPath) await createClaim.releaseUnusedPlans(writer, operation.id, checkedPlans).catch(() => undefined);
      if (notIssued) current = createClaim.dropUnissuedIntent(current, error.code);
    };
    // Set when the purchase had closed by the time the host answered and never claimed its CREATE, so nothing was sent. The caller is told that.
    const gate = operation.state.protocol.walletAnchor ? null : joined(operation);
    let closedUnsent = null, anchorRefusal, checkClaim;
    const told = (cause) => (closedUnsent && cause?.code === 'invalid_state'
      ? new OperationError('invalid_state', closedUnsent.message, { status: closedUnsent.status }, { cause }) : cause);
    const readRetainedCreate = (retained) => (createClaim.claimOf(current) ? createClaim.observe(createPath, current) : walletBridgeForOperation.resume(retained));
    // Set by a result that proves that this CREATE was never signed: its plan was retired on that proof, or the wallet closed its own row.
    const isUnsigned = (result) => result.plan?.stage === DENIED_UNSIGNED || result.neverSigned === true;
    let provenUnsigned = false, stoppedBeforeRequest = false, failedCreate;
    const withProof = (result) => { if (failedCreates.has(result)) failedCreate = result; provenUnsigned = isUnsigned(result); return result; };
    // Why a CREATE is not there. With that proof the buyer is told it; the purchase keeps its claim and never asks for this CREATE again.
    const createReason = (result) => (isUnsigned(result) ? `the wallet refused the Agreement CREATE before signing it (${result.code})` : result.code);
    function nativeResult(result) {
      if (result.status !== ('native-read-visible')) return { disposition: result.status === 'rejected' ? 'rejected' : 'indeterminate', reason: createReason(result) ?? 'native readback is unavailable' };
      return { disposition: 'present', value: { artifact: result.artifact, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: result.receipt.contentHash }, anchorReceipt: result.receipt } };
    }
    const anchorAdapter = {
      ...(commitOnSignature && (walletConfig.onCreateAuthorized || (isTwoSided(current) && sourceCapability)) ? { onCreateAuthorized: (input, notify) => {
        if (!sameInput(input)) return;
        if (walletConfig.onCreateAuthorized) return walletConfig.onCreateAuthorized(current.id, notify);
        return onCreateAuthorized(sourceCapability, { ...input, writer }, notify);
      } } : {}),
      anchorAgreement: async (input) => {
        if (!sameInput(input) || boundTermsMismatch(current, input.artifact) || contentHash(input.artifact) !== input.agreementHash) return { disposition: 'rejected', reason: 'native CREATE differs from prepared Agreement scope' };
        const expected = { logicalAddress, artifact: plainJson(input.artifact), writer, artifactKind: 'Agreement', jobId, receiptContentHash: agreementHash };
        const previous = retainedInput();
        if (previous && canonicalize(previous) !== canonicalize(expected)) return { disposition: 'rejected', reason: 'retained CREATE scope differs from the signed Agreement' };
        if (createFeeCeilingOs !== undefined) bindRequestFeeCeiling(expected, createFeeCeilingOs);
        if (!previous) {
          // Only a bridge that lets the purchase claim its CREATE under the wallet lock may be asked for one.
          if (!createPath) return { disposition: 'indeterminate', reason: 'this wallet bridge cannot claim the Agreement CREATE; nothing was sent' };
          // An approval that is over goes on to the claim's release, which saves the expiry.
          if (!approvalWindowElapsed(current, now) && tooLateForAgreement(current)) return { disposition: 'indeterminate', reason: `${TOO_LATE_FOR_AGREEMENT}; nothing was sent` };
          try { if (isTwoSided(operation)) await releaseChecks(); await createClaim.releaseUnusedPlans(writer, operation.id, checkedPlans); assertPurchaseOpen(); } catch (error) { return bridgeError(error); }
          try { paidOrders.check(current); }
          catch (error) { anchorRefusal = error; throw error; }
          const intent = (_, recheck) => {
            if (gate) assertPurchaseOpen();
            checkClaim = recheck;
            return save(current, { walletAnchor: expected, ...(onAgreementCreateClaimed || p.walletAnchorDelivery ? { walletAnchorDelivery: Boolean(onAgreementCreateClaimed) } : {}) }, { event: ANCHOR_INTENT, data: { logicalAddress, agreementHash: input.agreementHash } });
          };
          try { current = gate ? await gate.step(current, intent) : intent(); }
          catch (error) { if (isTwoSided(operation)) anchorRefusal = error; throw error; }
        }
        let result;
        const claim = create => {
          const take = () => createClaim.claim(current, create);
          current = checkClaim ? checkClaim(current, take) : take();
          return { accountId: current.accountId, operationId: current.id, requestHash: create.requestHash,
            originalRequestHash: requestHashOf(create.request) };
        };
        try { result = withProof(previous ? await readRetainedCreate(expected) : await createPath.anchor(expected, claim, createFeeCeilingOs, Boolean(onAgreementCreateClaimed || readAgreementDelivery))); }
        catch (error) {
          // In the pinned adapter `wallet-fenced` precedes any new
          // plan/handoff/wallet request, so a fresh intent is discarded for it.
          // A bridge code that proves no handoff was issued discards any unclaimed intent.
          // Every other pre-existing intent stays readback-only, including
          // issued/unknown handoffs and wallet rejections.
          await settleFailedAttempt(error, provesNotIssued(error) || (!previous && (createClaim.hookRefused(error) || (error instanceof DemosSr2Error && error.code === 'wallet-fenced'))));
          // Read after the release, which first saves an approval window that has passed as the expiry.
          if (error?.code === 'create-not-claimed' || provesNotIssued(error)) {
            const row = ops.get(current.accountId, current.id), { status } = row, late = error.code === 'create-not-claimed';
            if (status !== 'agreement_pending' && !createClaim.claimOf(row)) closedUnsent = { status, message: late ? `the purchase was already ${status} when the approval arrived, so nothing was sent` : `the purchase is already ${status}, and nothing was sent` };
          }
          const heldText = error?.code === 'wallet-fenced' && isTwoSided(operation) && await heldCheckOf(writer).catch(() => null);
          if (heldText) return { disposition: 'indeterminate', reason: heldText };
          return bridgeError(error);
        }
        // A fee refusal leaves the purchase pending and cancellable. The issued intent remains readback-only.
        stoppedBeforeRequest = result.stoppedBeforeRequest === true && !previous;
        if (result.code === 'write-fee-cap') return { disposition: 'indeterminate', reason: createReason(result) };
        return result.status === ('native-read-visible') ? { disposition: 'submitted' } : { disposition: result.status === 'rejected' ? 'rejected' : 'indeterminate', reason: createReason(result) ?? 'wallet CREATE outcome is unknown' };
      },
      reconcileAgreementAnchor: async (input) => {
        if (!sameInput(input)) return { disposition: 'rejected', reason: 'Agreement reconciliation scope changed' };
        const retained = retainedInput();
        if (!retained) return { disposition: 'absent', reason: 'this operation has not issued a wallet CREATE intent' };
        if (!sameRetainedScope(retained)) return { disposition: 'rejected', reason: 'retained wallet CREATE owner or Agreement scope changed' };
        try { return nativeResult(withProof(await readRetainedCreate(retained))); }
        catch (error) { await settleFailedAttempt(error, provesNotIssued(error)); return bridgeError(error); }
      },
      verifyAnchorReceipt: async ({ expectedWriter, ref, receipt }) => {
        const retained = retainedInput();
        if (!sameRetainedScope(retained) || expectedWriter !== writer || ref.anchor.locator !== logicalAddress || ref.contentHash !== agreementHash) return 'invalid';
        return walletBridgeForOperation.verifyReceipt({ receipt, logicalAddress, artifact: retained.artifact, expectedWriter: writer, artifactKind: 'Agreement' });
      },
    };
    const holder = { get: () => current, set: (next) => { current = next; } };
    // One gate for the stored proposal sent again and for the exchange's anchor.
    const proposalResultGate = proposalResultGateFor(holder);
    const seller = sellerFor(holder);
    const retained = !gate && joined(operation);
    if (gate) await gate.step(current, () => assertPurchaseOpen());
    if (gate || retained) {
      // The coordinator can ask to publish again after a slow seller state read.
      const propose = seller.propose;
      seller.propose = async (...args) => {
        if (retained) return { disposition: 'indeterminate', reason: 'The saved Agreement CREATE is readback-only.' };
        await gate.step(current, () => assertPurchaseOpen());
        return propose(...args);
      };
    }
    const replay = retained ? {} : await replayStoredProposal({ holder, seller, proposalResultGate });
    if (replay.pending) return note(current, 'agreement', 'indeterminate', `proposal: ${replay.pending}`, {}, { causeCode: seller.failureCause, dispatched: seller.failureDispatched });
    const progress = await exchangeAgreement({ plan: p.planned.plan, draft: p.planned.draft, buyerClaim: writer, buyerBundle: p.buyerBundle,
      agreementSignature: p.signatures.agreement, seller, anchorAdapter, commitOnSignature, proposalResultGate, twoSided: isTwoSided(current),
      retainTransportIdentity: (identity) => { current = keepTransportIdentity(current, identity); } });
    if (anchorRefusal) throw anchorRefusal;
    // A claimed CREATE stays open on refusal until readback establishes its failure or that it was never signed.
    const { agreement: savedAgreement, walletAnchorReceipt } = current.state.protocol;
    const claimedRefusal = progress.disposition === 'rejected' && !savedAgreement && !walletAnchorReceipt && createClaim.claimOf(current) !== null;
    if (claimedRefusal && !provenUnsigned && !failedCreate) try { withProof(await createClaim.observe(createPath, current)); } catch { /* stays unknown */ }
    if (failedCreate) return createClaim.saveReceipt(current, failedCreate, {});
    // Close the purchase against the same host transaction that excludes a concurrent fetch.
    // The later retirement checks the exact request and the wallet again under the existing locks.
    if (claimedRefusal && stoppedBeforeRequest && readAgreementDelivery) {
      const rejected = transaction(db, () => {
        const claim = createClaim.soleClaimOf(current);
        if (!claim) return;
        try { if (assertRequestUnfetched(current, claim.requestHash, false, false) !== undefined) return; }
        catch { return; }
        return note(current, 'agreement', 'rejected', `${progress.stage}: ${progress.reason}`, { stage: 'agreement-rejected' }, { toStatus: 'agreement_rejected' });
      });
      if (rejected) return rejected;
    }
    const mayBeOut = claimedRefusal && !provenUnsigned;
    if (progress.disposition === 'rejected' && !mayBeOut) return note(current, 'agreement', 'rejected', `${progress.stage}: ${progress.reason}`, { stage: 'agreement-rejected' }, { toStatus: 'agreement_rejected' });
    if (progress.disposition !== 'anchored') {
      try { return createClaim.withHookCause(note(current, 'agreement', mayBeOut ? 'indeterminate' : progress.disposition, `${progress.stage}: ${progress.reason}`, {}, { causeCode: seller.failureCause, dispatched: seller.failureDispatched }), attemptError); }
      catch (cause) { throw told(cause); }
    }
    const agreement = plainJson(progress.result.agreement);
    if (boundTermsMismatch(current, agreement)) return note(current, 'agreement', 'rejected', 'native anchored Agreement differs from prepared terms', { stage: 'agreement-rejected' }, { toStatus: 'agreement_rejected' });
    // Both gates come from this order's saved marker. On a retained intent
    // the next call only reads the same CREATE, even after a restart.
    const checks = gate || retained;
    if (checks && await checks.agreementStored?.({ jobId, artifact: agreement, receipt: progress.result.anchorReceipt }) !== true) {
      return note(current, 'agreement', 'indeterminate', 'The Agreement write is waiting for a verified storage receipt.');
    }
    const anchored = note(current, 'agreement', 'anchored', null, { stage: 'agreement-anchored', agreement: { artifact: agreement, hash: progress.result.agreementHash,
      ref: plainJson(progress.result.agreementRef), anchorReceipt: plainJson(progress.result.anchorReceipt), terms: agreementTerms(agreement) } });
    return usesSellerSr2Commitment(anchored) ? continueSellerSr2Commitment(anchored) : anchored;
  }

  // Runs once the buyer's native SR-2 Agreement is anchored, for every purchase
  // whose terms use the seller SR-2 commitment; prepareTerms gives a protocol
  // purchase those terms only with native payment and a declared seller
  // transport. The seller reads the Agreement itself and commits; the buyer
  // trusts only its own readback of the finalized commitment. A verified
  // commitment records stage `seller-committed` and moves a native payment
  // purchase to awaiting_approval. An authenticated rejection moves it to
  // agreement_rejected. Any other answer records the attempt and leaves the
  // purchase where it was, with payment held.
  async function continueSellerSr2Commitment(operation) {
    let current = operation, commitAnswer;
    try {
      let signedProjection;
      if (current.terms.protocol.sellerAgreementProjection === SELLER_SR2_PUBLIC_PROJECTION) {
        const p = current.state.protocol;
        signedProjection = p.agreement.signedProjection;
        if (!signedProjection) {
          const receipt = p.agreement.anchorReceipt;
          const proof = decodeDemosAnchorReceiptProof(receipt);
          // The injected journal contains public bytes only. Select the exact
          // approved, verified CREATE named by the buyer's native receipt; never
          // export its plan, approval flags, wallet lane or signing capability.
          const records = (await walletConfig.journal.entries()).filter(([key, r]) => key.startsWith('sr2/adapter/')
            && r.stage === 'verified' && r.authorizationProfile === 'embedded-storage-anchor-create'
            && r.logicalAddress === receipt.logicalAddress && r.writer === receipt.writer
            && r.transactionHash === receipt.transactionRef.value && r.hash === p.agreement.hash);
          if (records.length !== 1) throw new OperationError('agreement_projection_unavailable', 'the exact public signed CREATE is unavailable; payment remains held');
          signedProjection = plainJson(records[0][1].authorizedTransaction);
          if (signedProjection.hash !== receipt.transactionRef.value || sha256Hex(JSON.stringify(signedProjection.content)) !== signedProjection.hash
            || demosSignedTransactionProofHash(signedProjection) !== proof.signedTransactionHash) throw new OperationError('agreement_projection_unavailable', 'the public signed CREATE differs from the native receipt; payment remains held');
          current = save(current, { agreement: { ...p.agreement, signedProjection } }, { event: 'protocol_agreement_public_projection_retained' });
        }
      }
      commitAnswer = await sellerFor({ get: () => current, set: (next) => { current = next; } }).commit(current.terms.protocol.jobId, signedProjection === undefined ? {} : { signedProjection });
    } catch (error) {
      if (error instanceof StaleProtocolCheck || error?.code === 'approval_renewal_required') throw error;
      current = note(current, 'commit-request', error instanceof SellerRefusedError ? 'refused' : 'unavailable', error.message, {}, sellerFailureAttempt(error));
      // A held commit request is settled only by a recheck's replay, whose committed answer carries the seller receipt Pay needs.
      // Reading the chain here could save the commitment without that receipt, and no later step would ask for it again.
      if (error?.code === 'seller_request_readback_required') return current;
    }
    const readback = await readCurrentCommitment(current, { answer: commitAnswer });
    if (readback.status === 'verified') {
      // Only the wire-verified ordinary answer this call obtained can carry the receipt; the chain readback never supplies one.
      const sellerReceipt = boundSellerReceipt(commitAnswer?.status === 'committed' ? commitAnswer.sellerReceipt : undefined, current.state.protocol.agreement.hash);
      return note(current, 'commitment', 'verified', null, {
        stage: 'seller-committed',
        ...(current.terms.protocol.partyCheck === 'two-sided' ? { session: 'settle-pending' } : {}),
        ...(sellerReceipt ? { sellerReceipt } : {}),
        commitment: { address: readback.address, ref: readback.ref, contentHash: readback.contentHash, signer: readback.signer, committedAt: readback.committedAt, verifiedAt: new Date(now()).toISOString(), substrate: 'source-native-one-node', ...anchoredTupleMembers(readback.anchored) },
        ...chainRetained(current, readback.chainSignedCreate ? { [readback.address]: readback.chainSignedCreate } : null),
      }, usesNativeAgreementPayment(current) ? { toStatus: 'awaiting_approval' } : {});
    }
    if (readback.status === 'rejected' && readback.authenticated === true) return note(current, 'commitment', 'rejected', readback.reason, { stage: 'agreement-rejected' }, { toStatus: 'agreement_rejected' });
    return note(current, 'commitment', readback.status === 'rejected' ? 'indeterminate' : readback.status, readback.reason ?? 'no finalized commitment at the canonical address yet', {},
      readback.sellerAnswerDiagnostic ? { data: { sellerAnswerDiagnostic: readback.sellerAnswerDiagnostic } } : {});
  }

  // Reuses a saved delegated commitment answer without sending its command again. An unanswered request may send its
  // stored body; a committed answer carries verified signed CREATEs as a pointer. A failure explains why no pointer was obtained.
  async function replayedCommitAnswer(operation) {
    const p = operation.state.protocol, projected = operation.terms.protocol.sellerAgreementProjection === SELLER_SR2_PUBLIC_PROJECTION;
    if (projected && !p.agreement?.signedProjection) return { reason: 'no kept Agreement signed CREATE to repeat the seller commit request unchanged' };
    try { return { answer: await sellerFor({ get: () => operation, set: (next) => { operation = next; } }).commit(operation.terms.protocol.jobId, projected ? { signedProjection: p.agreement.signedProjection } : {}) }; }
    catch (error) {
      if (error?.code === 'approval_renewal_required') throw error;
      return { reason: `the seller's commit answer could not be replayed (${error instanceof SellerRefusedError ? 'refused' : 'unavailable'}: ${String(error?.message ?? error).slice(0, 160)})` };
    }
  }

  function guardApprovalChanged() {
    // A program that neither sends its payments nor reads the relay that does usually lacks the proof a cancel needs (decideWalletRelease).
    const decides = signedLane !== undefined || typeof sourceCapability?.rpc === 'function';
    return new OperationError('approval_scope_changed', `The approved values differ or are missing. T${HANDED_OUT.slice(1)}. The purchase can continue only with the approved values. If they were not saved or the approval has ended, ${decides ? '' : 'start this program with the reader of the relay that sends its payments, then '}cancel the purchase. This ends the hold only when the wallet's records prove that nothing was sent.`);
  }
  // Until its wallet guard is issued, a delegated purchase goes on over another connection only with everything else as it was approved.
  function requireOrdinaryApproval(operation) {
    if (!operation.terms.protocol?.sellerTransport?.delegation) return;
    const saved = operation.state?.protocol?.sessionBegin?.approvalSnapshot;
    if (approvalDigest(admission.binding) === saved?.bindingDigest || approvedAsSaved(operation, saved, admission.binding, walletConfig?.journal, feeLimits)) return;
    if (operation.status === 'agreement_pending') throw new OperationError('approval_scope_changed', 'The approved values differ or are missing. No payment was started. This purchase can continue only with the approved values.');
    // A program that neither sends its payments nor reads the relay that does usually lacks the proof a cancel needs (decideWalletRelease).
    const decides = signedLane !== undefined || typeof sourceCapability?.rpc === 'function';
    if (operation.status === 'payment_handoff') throw new OperationError('approval_scope_changed', `The approved values differ or are missing. T${HANDED_OUT.slice(1)}. The purchase can continue only with the approved values. If they were not saved or the approval has ended, ${decides ? '' : 'start this program with the reader of the relay that sends its payments, then '}cancel the purchase. This ends the hold only when the wallet's records prove that nothing was sent.`);
    throw changedApproval();
  }

  async function requireApprovedValues(operation) {
    if (!twoSidedOrder(operation)) return requireOrdinaryApproval(operation);
    const { status } = operation, guard = status === 'payment_handoff' && !operation.state?.protocol?.nativePaymentLaneIssued;
    if (!(guard || ['agreement_pending', 'awaiting_approval', 'approved'].includes(status)) || !operation.terms.protocol?.sellerTransport?.delegation) return;
    if (!hasBeginRequest(operation.state?.protocol)) {
      if (guard) throw guardApprovalChanged();
      throw new OperationError('approval_scope_changed', 'the saved begin request for this approval is missing, so no payment was started; nothing was signed or sent. Cancel it and prepare a new purchase');
    }
    if (!guard && separateStart(operation)) requireHolder(operation);
    const saved = operation.state?.protocol?.sessionBegin?.approvalSnapshot;
    requireRangeValues(operation, saved, feeLimits);
    if (approvalDigest(admission.binding) === saved?.bindingDigest || approvedAsSaved(operation, saved, admission.binding, walletConfig?.journal, feeLimits)) return;
    const delegation = operation.state.protocol.sessionDelegation;
    if (validPair(delegation) && saved?.signedRev === approvalDigest(delegation)
      && approvedUnderProfile(operation, saved, admission.binding, walletConfig?.journal, feeLimits, delegation.payload.profile)) {
      // Of a payment that was handed out, requireTimeToPay says that its time is over.
      checkSessionWindow(operation, approvalBaseline(operation.state.protocol), now(), operation.state.protocol.sessionBegin.scope, guard);
      await withinSellerDeadline(verifySellerSessionDelegation(Buffer.from(JSON.stringify(delegation)),
        { ...delegationScope(operation), profile: operation.terms.protocol.wireProfile }));
      return;
    }
    if (status === 'agreement_pending') throw new OperationError('approval_scope_changed', 'The approved values differ or are missing. No payment was started. This purchase can continue only with the approved values.');
    if (guard) throw guardApprovalChanged();
    throw changedApproval();
  }

  // Only approval can reuse recent chain proofs for the Agreement and commitment. An Agreement cache hit
  // reuses the authenticated transaction and block proof and reads the current program state again.
  async function recheckCommitment(operation, { reuseVerified = false } = {}) {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
    assertAgreementPaymentHeld(operation);
    if (!available) throw unavailable(operation);
    // After ordinary guard issue the wallet lane itself refuses a second delivery.
    const guard = operation.status === 'payment_handoff' && !operation.state?.protocol?.nativePaymentLaneIssued;
    if (twoSidedOrder(operation) || guard || ['awaiting_approval', 'approved'].includes(operation.status)) await requireApprovedValues(operation);
    const p = operation.state?.protocol;
    if (!p?.commitment || (!ACCEPTED.has(p.stage) && !(usesNativeAgreementPaymentProfile(operation) && ['seller-committed', 'payment-observed'].includes(p.stage)))) throw new OperationError('commitment_required', `the seller's finalized commitment has not been read back; ${paymentSoFar(operation)}`);
    requireTimeToPay(operation);
    if (usesNativeAgreementPaymentProfile(operation)) {
      if (!nativePayment) throw unavailable(operation);
      await nativePayment.verifyAgreement(operation, { reuseVerified });
    }
    // chain readback with no kept commitment bytes (the row
    // verified while the switch was off): the seller's replayed commit answer
    // is the only pointer, authenticated exactly as a fresh one and then kept.
    const address = finalityCommitmentAddress(operation.terms.protocol.jobId);
    const replay = chainReadback && operation.terms.protocol.sellerCommitment === DEVNET_NATIVE_COMMITMENT_MARKER && p.chainReadback?.[address] === undefined
      ? await replayedCommitAnswer(operation) : null;
    const readback = await readCurrentCommitment(operation, { fresh: !reuseVerified, answer: replay?.answer });
    if (!matchesCommitmentSummary(readback, p.commitment)) {
      const why = [readback.reason, replay?.reason].filter(Boolean).join('; ');
      const error = new OperationError('commitment_unverified', `the seller's finalized commitment did not verify on re-read (${readback.status}${why ? `: ${why}` : ''}); ${paymentSoFar(operation)}`);
      if (['verified', 'rejected', 'indeterminate'].includes(readback.status)) {
        Object.assign(error, { readbackDisposition: readback.status === 'verified' ? 'rejected' : readback.status,
          readbackAuthenticated: readback.status === 'verified' || readback.authenticated === true });
      }
      throw error;
    }
    if (replay && readback.chainSignedCreate) keepChainPointers(operation, { [address]: readback.chainSignedCreate });
    const terms = p.agreement.terms;
    if (terms.payee !== operation.terms.seller.payee || terms.price.amountOs !== operation.terms.price.amountOs) {
      throw new OperationError('agreement_terms_mismatch', `the committed Agreement does not bind the prepared payee and amount; ${paymentSoFar(operation)}`);
    }
    requireTimeToPay(operation); // the time can run out during the reads above
    return readback;
  }

  // Native purchases use advanceNativeEvidence; DACS-5 is held in this profile.
  const completionHeld = () => { throw new OperationError('native_completion_held', 'completed bundle exchange is not enabled in the native purchase profile'); };
  const countersignRequest = completionHeld;
  const countersign = completionHeld;
  const checkDelivery = completionHeld;

  const RETAINED_ANSWER_SOURCE = 'retained; the seller was not asked';
  // The authenticated seller answer that led a delegated purchase to verified
  // delivery. It is only a pointer to exact native records: readback-only
  // rechecks re-read and re-verify them without a seller request or session
  // signature. Rows verified before it was retained derive the same pointer
  // from their verified delivery (derive), but only once their key is gone:
  // while it exists the seller is asked, as on main, and a full answer is
  // retained. Anything else has no seller-free readback.
  function retainedSellerAnswer(operation, { derive = true } = {}) {
    const p = operation.state.protocol;
    if (!p.sessionDelegation) return null;
    if (p.sellerAnswer) return p.sellerAnswer;
    if (!derive) return null;
    const d = p.delivery, n = p.nativeEvidence;
    if (!d?.deliverableRef?.anchor?.locator || !d.report?.settlementId) return null;
    return { status: n?.sellerStatus, settlementId: d.report.settlementId, evidenceAddress: n?.evidenceAddress ?? null, evidenceHash: n?.evidenceHash ?? null,
      anchorAttempt: n?.anchorAttempt ?? null, delivery: { status: d.status, fulfilmentId: d.fulfilmentId, logicalAddress: d.deliverableRef.anchor.locator,
        contentHash: d.payloadHash, evidenceHash: d.evidenceHash, anchorReceipt: d.anchorReceipt } };
  }

  // verify_deal / portal re-check entry point: drive whatever is pending.
  // retained: readback only, from retainedSellerAnswer; the seller is not asked.
  // Chain readback: pointerAsk, this recheck asked the seller
  // only for chain pointers a final row lacks (counted in chainPointerAsks);
  // sellerProblem, why the seller's own answer was not used; sellerGone, the
  // seller session key is retired, so no later ask can obtain a pointer.
  async function advanceNativeEvidence(operation, coords, { retained = null, pointerAsk = false, sellerProblem = null, sellerGone = false, txHash } = {}) {
    // A failed recheck downgrades a prior delivery but keeps an initial hold.
    const pending = isTwoSided(operation) && operation.state.protocol.deliveredPending;
    if (pending && now() >= pending.retryAt - pending.retryMs && now() < pending.retryAt) return operation;
    const unavailableStage = () => operation.state.protocol.delivery
      ? (operation.state.protocol.paymentEvidence ? 'payment-evidenced' : 'native-payment-evidence-held')
      : operation.state.protocol.stage;
    // Every outcome keeps the newest retained answer. This recheck's snapshot
    // can predate a concurrent one that retained it (after which the sweep may
    // have deleted the key), so the stored answer is read in the same
    // transaction as the write. Only fresh, an answer this recheck just got
    // from the seller and checked against its own verified receipt and
    // delivery (replacementAnswerProblem), replaces it; a retained or derived
    // pointer never does. A derived pointer is written only where nothing is
    // stored, with every outcome of its readback, so a failed read (which
    // clears the delivery) never loses the way back. A check that is not saved
    // (stale, or the purchase changed) has logged only its event; that event
    // commits with this transaction and the error is thrown after it.
    const asks = pointerAsk ? { chainPointerAsks: { count: (operation.state.protocol.chainPointerAsks?.count ?? 0) + 1, at: new Date(now()).toISOString() } } : {};
    const settle = (step, outcome, reason, patch, fresh = null, data) => {
      if (pending && !patch.delivery) {
        patch = pendingDeliveryPatch(pending, now(), reason === 'payment_evidence_differs');
        fresh = null;
        outcome = 'held';
      }
      const result = transaction(db, () => {
        const pointer = fresh ?? ops.get(operation.accountId, operation.id)?.state?.protocol?.sellerAnswer ?? (retained ? plainJson(retained) : undefined);
        try {
          if (!joined(operation)) return { saved: note(operation, step, outcome, reason, { ...patch, ...asks, ...(pointer ? { sellerAnswer: pointer } : {}) }, { data, causeCode: data?.causeCode, dispatched: data?.dispatched }) };
          const prior = operation.state.protocol.delivery;
          const readback = step === 'delivery' && prior?.status === 'delivered' && patch.stage === 'delivered' && prior.payloadHash === patch.delivery?.payloadHash;
          const version = admission.binding.profile.revision, already = readback && Boolean(db.prepare("SELECT 1 FROM operation_events WHERE operation_id = ? AND type = 'protocol_delivery_readback' AND json_extract(data, '$.profileRevision') = ?").get(operation.id, version));
          if (already && !fresh && !pointerAsk) return { saved: ops.get(operation.accountId, operation.id) };
          return { saved: note(operation, step, outcome, reason, { ...patch, ...asks, ...(pointer ? { sellerAnswer: pointer } : {}) },
            { data: readback ? { ...data, profileRevision: version } : data, causeCode: data?.causeCode, dispatched: data?.dispatched, txHash, ...(readback ? { event: already ? 'protocol_chain_pointer_kept' : 'protocol_delivery_readback' } : {}) }) };
        } catch (error) {
          if (error instanceof StaleProtocolCheck || (error instanceof OperationError && error.code === 'invalid_state')) return { error };
          throw error;
        }
      });
      if (result.error) throw result.error;
      return result.saved;
    };
    // Readback-only exits before a new summary is built still mark the seller
    // fields they leave visible.
    const marked = retained ? { nativeEvidence: { ...operation.state.protocol.nativeEvidence, sellerAnswerSource: RETAINED_ANSWER_SOURCE } } : {};
    // chain readback, once this purchase holds a verified
    // delivery: a fresh read that is not a definite, authenticated
    // contradiction changes nothing. That covers an unavailable, refusing or
    // malformed seller answer, and a payment, Deliverable or delivery-evidence
    // read that is indeterminate, has no pointer or fails. Status, stage,
    // delivery and payment evidence stay; any pointer that did authenticate is
    // kept; the attempt is chain-readback / indeterminate and names why. Nothing
    // is refunded, faulted, resent or advanced. Only a rejected read (a definite
    // contradiction) lowers or rejects the row, exactly as with the switch off,
    // and only when it rejects what this purchase already holds: signed CREATE
    // bytes it authenticated and kept (the retained answer's payment projection
    // is bound to the verified receipt), or bytes that authenticated on chain in
    // this read and read back otherwise. A rejection of what the seller offers
    // (bytes that did not authenticate, or a fresh answer whose pointer is not
    // the verified delivery) is the seller's problem: withoutSeller reads again
    // from the retained answer (sellerRejection). The adapter's `invalid` is a
    // contradiction only when marked (the source change); unmarked it reads indeterminate and
    // keeps its code, and on bytes a fresh answer offered it is still the
    // seller's problem.
    const holding = Boolean(operation.state.protocol.delivery);
    const keepVerified = (why, creates = null) => {
      const p = operation.state.protocol, kept = chainRetained(operation, creates);
      // Held for the operator once nothing can obtain a missing pointer.
      const missing = deliveryEvidenceIsFinal(p) ? missingChainPointers({ ...operation, state: { ...operation.state, protocol: { ...p, ...kept } } }) : [];
      const spent = sellerGone || (asks.chainPointerAsks?.count ?? p.chainPointerAsks?.count ?? 0) >= CHAIN_POINTER_ASK_LIMIT;
      const held = missing.length && spent && !p.chainReadbackHeld
        ? heldForOperator(missing, sellerGone ? 'the seller session key is retired' : `the ${CHAIN_POINTER_ASK_LIMIT} seller asks for chain pointers are spent`) : null;
      return settle('chain-readback', 'indeterminate', `${why}${sellerProblem ? `; ${sellerProblem}` : ''}; the verified ${p.stage} result is kept and the next recheck reads again`,
        { ...marked, ...kept, ...(held ? { chainReadbackHeld: held } : {}) }, null, held ? { operatorAction: held.action, missing: held.missing } : undefined);
    };
    // A seller answer that cannot be used: the retained answer still gives a
    // seller-free fresh read, and only without one is nothing read (creates:
    // pointers that did authenticate, kept then).
    const withoutSeller = (problem, creates = null) => {
      const fallback = retained ? null : retainedSellerAnswer(operation);
      return fallback ? advanceNativeEvidence(operation, coords, { retained: fallback, pointerAsk, sellerProblem: problem, txHash }) : keepVerified(problem, creates);
    };
    // Why a rejected Deliverable or delivery evidence read of a holding row
    // rejects only what the seller offered, or null. fresh: the answer this
    // recheck just got from the seller (a retained one is bound to the verified
    // delivery already).
    const sellerRejection = (delivered, verified, fresh) => {
      const kept = operation.state.protocol.chainReadback ?? {}, jobId = operation.terms.protocol.jobId;
      const offered = (address, authenticated) => kept[address] === undefined && !authenticated;
      const why = (reason) => String(reason ?? 'no reason given').slice(0, 120);
      const refused = (disposition, code) => disposition === 'rejected' || Boolean(fresh && code === 'invalid');
      if (refused(delivered.disposition, delivered.code)) {
        const differs = fresh && deliveryPointerDiffers(verified, fresh);
        if (differs) return `the seller answer's ${differs} differs from the verified delivery`;
        if (offered(deliverableAddress(jobId), delivered.authenticated)) return `the seller answer's Deliverable signed CREATE did not authenticate (${why(delivered.reason)})`;
      }
      const evidenceHold = delivered.delivery?.evidenceHold;
      if (evidenceHold && refused(evidenceHold.status, delivered.evidenceCode)) {
        const differs = fresh && deliveryPointerDiffers(verified, fresh, { evidence: true });
        if (differs) return `the seller answer's ${differs} differs from the verified delivery`;
        if (offered(deliveryEvidenceAddress(jobId), delivered.evidenceAuthenticated)) return `the seller answer's delivery evidence signed CREATE did not authenticate (${why(evidenceHold.reason)})`;
      }
      return null;
    };
    if (!nativeEvidence) {
      if (holding) return keepVerified('the prepared consumer capability is unavailable');
      return settle('native-evidence', 'held', paidHeldText('this program has no reader for the payment evidence of the seller'), { stage: unavailableStage(), delivery: null, ...marked });
    }
    let answer, asking = false;
    try {
      const seller = retained ? null : sellerFor({ get: () => operation, set: (next) => { operation = next; } });
      // After payment: the purchase's own verified proof may be reused.
      await nativePayment.verifyAgreement(operation, { reuseVerified: true });
      asking = !retained;
      answer = retained ?? await seller.submitPayment({ jobId: operation.terms.protocol.jobId, txHash: coords.reportedTxHash,
        payerPayingKey: buyerClaim(operation), nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    } catch (error) {
      if (error instanceof StaleRequestRecords) throw error;
      // A deleted or lost session key never ends the readback: re-read the retained
      // pointer instead, so delivery stays current only on a fresh read.
      const pointer = !retained && error?.code === 'seller_session_retired' ? retainedSellerAnswer(operation) : null;
      if (pointer) return advanceNativeEvidence(operation, coords, { retained: pointer, ...({ pointerAsk, sellerProblem: 'the seller session key is retired', sellerGone: true }) });
      // The seller's own words stay out of the text of a paid order: its refusal is told by status and code.
      // A paid order is not said to be one that may have been sent.
      const status = error instanceof OperationError ? error.details?.status : undefined, why = status === undefined ? String(approvalRefusal(operation, error)?.message ?? error).replace(`; ${HANDED_OUT}`, '') : `the seller answered ${status} ${error.code}; ask again later`;
      if (isTwoSided(operation) && asking && status !== undefined) txHash = coords.reportedTxHash;
      // A verified delivery is kept whatever the time of the payment's block, so this text never says that the payment is held.
      if (holding && asking) return withoutSeller(`the seller ${error instanceof SellerRefusedError ? 'refused' : 'could not be asked'} (${paidText({}, why).slice(0, 120)})`);
      // An Agreement readback that is not a definite rejection is indeterminate.
      if (holding && !(error?.code === 'agreement_unverified' && error.readbackDisposition === 'rejected' && error.readbackAuthenticated === true)) return keepVerified(`the Agreement did not read back (${why.slice(0, 120)})`);
      // Only the plugin's own codes are recorded (e.g. agreement_unverified); a seller refusal's code is seller-chosen.
      const recorded = error instanceof OperationError ? { code: error.code, ...(error.retryLateReport ? { retryLateReport: error.retryLateReport } : {}) } : sellerFailureCause(error.causeCode) ? sellerFailureAttempt(error) : undefined;
      return settle('native-evidence', 'held', asking ? paidText(operation.state.protocol, why) : paidHeldText(why), { stage: unavailableStage(), delivery: null, ...marked }, null, recorded);
    }
    if (!holding && heldPaymentEvidence(operation, answer)) {
      const goods = pending ?? await readPendingDelivery({ txHash: coords.reportedTxHash, answer, anchors, nativeDemDelivery,
        ...agreementRef(operation), listing: operation.state.protocol.listing,
        seller: operation.terms.seller.claim, chainReadback }).catch(() => null);
      return settle('native-evidence', 'held', answer.reason, goods ? pendingDeliveryPatch(goods, now(), answer.reason === 'payment_evidence_differs') :
        { stage: 'native-payment-evidence-held', nativeEvidence: { status: 'held', reason: answer.reason } });
    }
    if (pending && (answer?.status !== 'payment-evidenced' || !DELIVERY_READY.has(answer.delivery?.status))) {
      return settle('native-evidence', 'held', 'payment_evidence_pending', {});
    }
    if (holding && !['delivery-ready', 'delivered'].includes(answer?.delivery?.status)) return asking ? withoutSeller('the seller answer carries no delivery-ready pointer') : keepVerified('the retained answer carries no delivery-ready pointer');
    // An HTTP status/signature is never an anchor verdict. Read the exact
    // canonical native evidence through the read-only adapter + SDK verifier.
    // With chain readback, bytes this purchase already authenticated come first.
    const paymentTerms = hasRfqPaymentTerms(operation) ? retainedDeal(operation)?.terms : agreementTerms(operation.state.protocol.agreement.artifact);
    const ownPayment = paymentTerms ? signedCreateFor(paymentEvidenceAddress(operation.terms.protocol.jobId, paymentTerms.rail, paymentTerms.paymentPhaseIndex), { retained: operation.state.protocol.chainReadback }) : undefined;
    const signedProjection = ownPayment ?? answer.signedProjection;
    let read;
    const paymentRetained = (more) => read?.disposition === 'present' && read.signedProjection ? { [read.ref.anchor.locator]: signedCreateBytes(read.signedProjection), ...more } : more;
    try {
      read = await nativeEvidence.readEvidence({ ...agreementRef(operation), writer: operation.terms.seller.claim,
        txHash: coords.reportedTxHash, blockNumber: coords.observation.observation.blockNumber, committedAt: operation.state.protocol.commitment.committedAt,
        ...(signedProjection ? { signedProjection, projectionAttribution: ownPayment ? 'retained-payment-projection' : 'seller-answer' } : {}) });
    } catch (error) {
      if (holding) return keepVerified(`the payment evidence read failed (${String(error?.message ?? error).slice(0, 120)})`);
      return settle('native-evidence', 'held', paidHeldText(`the payment evidence could not be read: ${error.message}`), { stage: unavailableStage(), delivery: null, ...marked });
    }
    if (pending && read.disposition === 'rejected' && read.authenticated) return settle('native-evidence', 'held', 'payment_evidence_differs', {});
    if (read.nativeReadStatus === 'public-projection-missing' && operation.state.protocol.paymentEvidence) return keepVerified('neither this purchase nor the seller answer holds the payment evidence signed CREATE');
    if (holding && asking && (read.disposition === 'rejected' || read.code === 'invalid') && !ownPayment && !read.authenticated) // the source change: an unmarked invalid reads indeterminate
      return withoutSeller(`the seller answer's payment evidence signed CREATE did not authenticate (${String(read.reason ?? 'no reason given').slice(0, 120)})`);
    if (holding && read.disposition !== 'present' && !(read.disposition === 'rejected' && read.authenticated === true)) return keepVerified(`the payment evidence read is ${read.disposition} (${String(read.reason ?? 'no reason given').slice(0, 120)})`);
    // On a readback-only recheck the seller fields come from the retained
    // answer, not from a seller reply.
    const summary = { status: read.disposition === 'present' ? 'native-evidence-read-back' : 'held', sellerStatus: answer.status,
      reason: answer.reason ?? read.reason ?? 'delivery-held', evidenceAddress: answer.evidenceAddress ?? null, evidenceHash: answer.evidenceHash ?? null,
      nativeReadback: read.disposition, ...(read.nativeReadStatus ? { nativeReadStatus:read.nativeReadStatus } : {}), ...(read.code ? { nativeReadCode:read.code } : {}),
      nativeReadReason:read.reason ?? null, ...(answer.anchorError ? { anchorError:answer.anchorError } : {}), ...(answer.anchorRefusal ? { anchorRefusal:answer.anchorRefusal } : {}), anchorAttempt: answer.anchorAttempt ?? null,
      delivery: answer.delivery?.status ?? 'pending', finality: 'source-pinned-one-node-view-not-independent', ...(retained ? { sellerAnswerSource: RETAINED_ANSWER_SOURCE } : {}) };
    if (read.disposition === 'present' && ['delivery-ready','delivered'].includes(answer.delivery?.status)) {
      const retainedSignedCreates = pending ? { ...operation.state.protocol.chainReadback,
        [deliverableAddress(operation.terms.protocol.jobId)]: JSON.parse(pending.signedCreateText) } : operation.state.protocol.chainReadback;
      const delivered = await readDemDeliveryReady({ anchors, nativeDemDelivery, ...agreementRef(operation),
        listing: operation.state.protocol.listing, seller: operation.terms.seller.claim, answer, ...(chainReadback ? { chainReadback, retainedSignedCreates } : {}) });
      if (pending && (delivered.disposition !== 'present' || !matchesPendingDelivery(pending, answer, read, delivered.delivery))) {
        const conflict = delivered.disposition === 'present' || delivered.disposition === 'rejected' || read.ref?.contentHash !== pending.evidenceHash;
        return settle('delivery', 'held', conflict ? 'payment_evidence_differs' : 'payment_evidence_pending', {});
      }
      summary.deliveryReadback={disposition:delivered.disposition,...(delivered.reason?{reason:delivered.reason}:{})};
      const verifiedBefore = operation.state.protocol.delivery;
      const sellerFault = holding ? sellerRejection(delivered, verifiedBefore, asking ? answer : null) : null;
      if (sellerFault) return withoutSeller(sellerFault, paymentRetained(delivered.chainSignedCreates ?? null));
      if (holding && delivered.disposition !== 'present' && !(delivered.disposition === 'rejected' && delivered.authenticated === true))
        return keepVerified(delivered.pointer === POINTER_MISSING ? 'neither this purchase nor the seller answer holds the Deliverable signed CREATE'
          : `the Deliverable read is ${delivered.disposition} (${String(delivered.reason ?? 'no reason given').slice(0, 120)})`, paymentRetained(null));
      // Delivered before: evidence that does not read back now, short of a
      // definite rejection, keeps delivered.
      const evidenceHold = delivered.delivery?.evidenceHold;
      const keepDeferred = evidenceHold?.status === 'pending' && !evidenceHold.receiptRequired && !evidenceHold.sellerWritesNone && deliveredWithoutReceipt(operation);
      if (holding && (verifiedBefore.evidenceRef || keepDeferred) && delivered.disposition === 'present' && !delivered.delivery.evidenceRef && !(evidenceHold?.status === 'rejected' && delivered.evidenceAuthenticated === true) && delivered.delivery.payloadHash === verifiedBefore.payloadHash)
        return keepVerified(delivered.evidencePointer === POINTER_MISSING ? 'neither this purchase nor the seller answer holds the delivery evidence signed CREATE'
          : `the delivery evidence read is indeterminate (${String(evidenceHold?.reason ?? 'no reason given').slice(0, 120)})`, paymentRetained(delivered.chainSignedCreates));
      if (delivered.disposition === 'rejected') return settle('delivery', 'rejected', delivered.reason, { stage: 'delivery-rejected', nativeEvidence: summary, delivery: null });
      if (delivered.disposition === 'present') {
        const patch = { stage: delivered.delivery.status, nativeEvidence: summary, ...(pending ? { deliveredPending: undefined } : {}),
          paymentEvidence: { ref: read.ref, anchorReceipt: read.receipt, txHash: coords.reportedTxHash, blockNumber: coords.observation.observation.blockNumber },
          delivery: plainJson(delivered.delivery), ...chainRetained(operation, paymentRetained(delivered.chainSignedCreates)) };
        // A held purchase whose readback now keeps every pointer is no longer held.
        if (operation.state.protocol.chainReadbackHeld && !missingChainPointers({ ...operation, state: { ...operation.state, protocol: { ...operation.state.protocol, ...patch } } }).length) patch.chainReadbackHeld = undefined;
        // A seller answer that cannot authenticate this readback is not
        // retained; whatever is stored stays, and the summary says why.
        const fresh = !retained && operation.state.protocol.sessionDelegation ? plainJson(answer) : null;
        let refused = null;
        if (fresh) {
          const domain = await readSignatureDomainForAnswer();
          refused = domain === null
            ? 'the node signature domain could not be read'
            : replacementAnswerProblem(operation, { ...operation.state.protocol, ...patch, sellerAnswer: fresh }, { domain });
        }
        if (refused) summary.sellerAnswerNotRetained = refused;
        return settle('delivery', 'verified', null, patch, refused ? null : fresh);
      }
    }
    if (read.disposition === 'present') return settle('native-evidence', 'verified-source-native-read', null,
      { stage: 'payment-evidenced', nativeEvidence: summary, paymentEvidence: { ref: read.ref, anchorReceipt: read.receipt, txHash: coords.reportedTxHash, blockNumber: coords.observation.observation.blockNumber }, delivery: null,
        ...chainRetained(operation, paymentRetained(null)) });
    return settle('native-evidence', 'held', summary.reason, { stage: 'native-payment-evidence-held', nativeEvidence: summary, delivery: null });
  }

  // The retained-CREATE scope for the explicit resume of a CREATE the seller withheld on `path`: one signed Agreement state read under
  // the proposal identity kept on the `stored` row, whose authenticated `resumeHint` must be exactly `{path, operationId, lane, hash}`
  // for that route. The hint only names what the seller retained; the buyer's explicit action is what asks for the resume. Refuses
  // with explicit_resume_unavailable, or the state read's own error (StaleProtocolCheck when `holder`'s row is not the stored one),
  // before the suspension is cleared, so nothing is cleared or sent. A delegated purchase's read passes `stateRead`, the adapter's
  // `{resumeSuspensionId, room}`.
  async function withheldResumeScope(holder, stored, path, stateRead) {
    const plan = stored.state.protocol.planned?.plan, identity = stored.state.protocol.agreementTransportIdentity;
    const expected = { jobId: stored.terms.protocol.jobId, planHash: plan?.planHash, agreementHash: plan?.agreementHash, buyer: buyerClaim(stored), seller: stored.terms.seller.claim };
    if (!hasExactly(identity, TRANSPORT_IDENTITY_NAMES) || !AGREEMENT_HASH_TEXT.test(identity.proposalHash) || Object.entries(expected).some(([name, value]) => identity[name] !== value)) {
      throw withheldResumeRefusal('the purchase holds no Agreement proposal identity of its own');
    }
    let hint;
    try { hint = (await sellerFor(holder).agreementState(identity, stateRead)).resumeHint; }
    catch (error) {
      if (isTwoSided(stored) && error instanceof OperationError && error.details?.status !== undefined) {
        const txHash = coordinates.get(stored.id)?.reportedTxHash;
        if (txHash) error.details = { ...error.details, txHash };
      }
      throw error;
    }
    if (!hasExactly(hint, RESUME_HINT_NAMES) || hint.path !== path || !EFFECT_ROUTE_PATHS.has(path) || typeof hint.operationId !== 'string' || !hint.operationId
      || typeof hint.lane !== 'string' || !hint.lane || !AGREEMENT_HASH_TEXT.test(hint.hash)) throw withheldResumeRefusal('the seller reports no retained CREATE for this route');
    return Object.freeze({ operationId: hint.operationId, lane: hint.lane, hash: hint.hash });
  }

  // The resume window of a delegated payment the seller withheld: the life of the seller capability saved on `row`.
  const resumeWindowClosed = (row) => !(row.state.protocol.sessionCommandCapability?.expiresAt > now());
  // With no suspension stored, writes back the one a resume chain head stands for when no act is sending it; true when it did.
  function restoreResumeSuspension(holder) {
    const suspension = suspensionToRestore(holder.get(), now());
    if (suspension) holder.set(save(holder.get(), { sellerSuspension: suspension }, { event: 'protocol_seller_resume_restored', data: { id: suspension.id } }));
    return suspension !== null;
  }
  // Reads an unanswered resume chain head that no act is sending back from the chain; when it was broadcast, one save records
  // `resumeReadback: 'included'` on it and writes its suspension back if none is stored. It is never read again after that.
  async function readBackResume(holder) {
    const [requestId, head] = resumeHead(holder.get().state.protocol) ?? [];
    if (!head || !unanswered(head) || head.lateReported || head.resumeReadback || sendingAt(head, now()) || await readResumeOutcome({ sourceCapability, now }, holder.get(), head) !== 'included') return;
    // The read awaited: another call or process may have saved this first, and then its row stands and nothing is written. A row that
    // moved on without that (a restore, say) while the entry stays unanswered and unsent is saved over, once more if that save loses its race too.
    for (let tries = 0; ; tries++) {
      const stored = ops.get(holder.get().accountId, holder.get().id), entry = stored?.state.protocol.delegatedCommandHandoffs?.[requestId];
      if (resumeHead(stored?.state.protocol)?.[0] !== requestId || entry?.lateReported) throw new StaleProtocolCheck(holder.get());
      if (entry?.resumeReadback === 'included') return void holder.set(stored);
      if (!entry || stored.status !== holder.get().status || !unanswered(entry) || entry.resumeReadback || sendingAt(entry, now())) throw new StaleProtocolCheck(holder.get());
      try {
        const p = stored.state.protocol;
        return void holder.set(saveHandoffEntry(stored, requestId, { ...entry, resumeReadback: 'included' }, { sellerSuspension: p.sellerSuspension ?? entry.resumeSuspension }, 'protocol_seller_resume_included'));
      } catch (error) { if (!(error instanceof StaleProtocolCheck) || tries) throw error; }
    }
  }
  // The buyer names a suspension or a pending report. A fresh signed state read must name the retained CREATE
  // before the latter can admit a resume. A lost answer restores a separate suspension for the next explicit act.
  async function resumeWithheldPayment(holder, records, suspension, resume, pendingId) {
    await readBackResume(holder);
    const p = holder.get().state.protocol, [headId, head] = resumeHead(p) ?? [];
    if (head && unanswered(head) && head.resumeReadback === 'included') return void records.resume(suspension.id);
    if (resumeWindowClosed(holder.get())) throw closedResumeWindow(head);
    const act = randomUUID(), inFlight = { act, until: now() + RESUME_IN_FLIGHT_MS };
    if (head && unanswered(head)) {
      records.resume(suspension.id, { mark: { requestId: headId, inFlight } });
      return Object.assign(resume, { path: DACS_SELLER_HTTP_PATHS.payments, scope: head.explicitResumeScope, act });
    }
    const [withheldId, withheld] = pendingId ? [pendingId, p.delegatedCommandHandoffs[pendingId]] : withheldEntry(p);
    const body = delegatedCommandBody(p, randomUUID(), DACS_SELLER_HTTP_PATHS.payments, savedCommandBody(withheld).body.payload);
    let scope;
    try {
      scope = await withheldResumeScope(holder, holder.get(), suspension.path,
        { resumeSuspensionId: suspension.id, room: (stateBody) => paymentCommandRoom(holder.get().state.protocol, body, stateBody) });
    } catch (error) {
      // The window can close while the state read is in flight, and the seller then refuses it unsigned: the buyer is told the window closed.
      if (!(error instanceof StaleProtocolCheck) && resumeWindowClosed(holder.get())) throw closedResumeWindow(head);
      throw error;
    }
    records.resume(pendingId ?? suspension.id, { path: DACS_SELLER_SESSION_PATHS.commands, body, entry: (row) => ({ ...pendingHandoffEntry(row.state.protocol, body), resumeOf: withheldId,
      explicitResumeScope: scope, resumeSuspension: suspension, ...(head ? { retryOf: headId } : {}), inFlight }) });
    Object.assign(resume, { path: DACS_SELLER_HTTP_PATHS.payments, scope, act });
  }

  // The first step of a paid order: its verified transfer is saved once.
  const keepTransfer = (operation, coords) => operation.state?.protocol?.stage === 'seller-committed'
    ? save(operation, { stage: 'payment-observed', transfer: { txHash: coords.reportedTxHash, blockNumber: coords.observation.observation.blockNumber,
      ...(Number.isSafeInteger(coords.observation.observation.includedAt) ? { includedAt: coords.observation.observation.includedAt } : {}) } }, { event: 'protocol_native_transfer_observed' }) : operation;
  // The payment report and the readers of a paid price talk order, for its lead only (host/rfq-paid-order.mjs). They are the ones the
  // ordinary paid order uses. The saved command of the same payment answers again, so a repeat is no second report.
  const paidOrder = nativePayment && nativeEvidence && nativeDemDelivery && chainReadback ? { keepTransfer, evidence: nativeEvidence, nativeDemDelivery, chainReadback,
    async report(operation, body) {
      assertPurchaseOpen();
      assertBuyerAccess(operation.terms.buyer.wallet, operation);
      const [, head] = resumeHead(operation.state.protocol) ?? [];
      if (operation.state.protocol.sellerSuspension || (head && sendingAt(head, now()))) throw withheldPaymentError();
      await nativePayment.verifyAgreement(operation, { reuseVerified: true });
      return sellerFor({ get: () => operation, set: (row) => { operation = row; } }).submitPayment(body);
    } } : undefined;

  // A suspended purchase continues only on an explicit request naming its suspension, after admission and buyer access are checked again.
  // A saved seller command answer is reused as it is; only a command with no saved answer is sent.
  function recheck(operation, coords, options = {}) {
    const resume = options.resumeSuspensionId ? { path: null, scope: null } : null;
    return explicitResumeScope.run(resume, () => recheckOnce(operation, coords, options, resume).catch((error) => { throw approvalRefusal(operation, error); }));
  }
  async function recheckOnce(operation, coords, { resumeSuspensionId } = {}, resume = null) {
    assertPurchaseOpen();
    try{assertBuyerAccess(operation.terms.buyer.wallet, operation);}
    catch(error){
      if(error.code==='buyer_access_closed'&&!error.details?.buyerAccessMissing&&sourceCapability){
        const read=await readIssuedArtifacts({sourceCapability,writer:buyerClaim(operation),jobId:operation.terms.protocol.jobId,unknownOnly:operation.status!=='settled_verified'});
        if(read)return operation;
      }
      throw error;
    }
    const readBack = await readBackOnly(operation);
    if (readBack) return readBack;
    // A sent resume of a withheld delegated payment is read back before a recheck that names no suspension, and the suspension it
    // stands for is written back before anything else runs.
    const holder = { get: () => operation, set: (row) => { operation = row; } };
    if (!resumeSuspensionId) await readBackResume(holder);
    restoreResumeSuspension(holder);
    const late = lateResume(operation.state.protocol, now());
    if (resumeSuspensionId && !(late && late[1].resumeSuspension.id === resumeSuspensionId)) {
      const stored = ops.get(operation.accountId, operation.id), suspension = stored?.state?.protocol?.sellerSuspension;
      const proofSigned = !isKeylessBoundary(sellerTransport?.effectBoundary);
      const pending = proofSigned && !suspension && pendingPaymentId(stored, now()) === resumeSuspensionId && isDelegated(stored);
      const withheld = proofSigned && suspension?.id === resumeSuspensionId && [EXPLICIT_RESUME_REQUIRED, OPERATION_SUSPENDED].includes(suspension.cause);
      const records = createSellerRequestRecords({ db, ops, transaction, holder, now, hostStop });
      if (pending) await resumeWithheldPayment(holder, records, { id: randomUUID(), path: DACS_SELLER_HTTP_PATHS.payments, cause: EXPLICIT_RESUME_REQUIRED, at: new Date(now()).toISOString() }, resume, resumeSuspensionId);
      else if (withheld && isDelegated(stored) && suspension.path === DACS_SELLER_HTTP_PATHS.payments && withheldEntry(stored.state.protocol)) await resumeWithheldPayment(holder, records, suspension, resume);
      else {
        const scope = withheld ? await withheldResumeScope(holder, stored, suspension.path) : null;
        records.resume(resumeSuspensionId);
        if (scope) Object.assign(resume, { path: suspension.path, scope });
      }
    } else {
      // While an act is sending a resume no other recheck acts on the purchase.
      const stored = ops.get(operation.accountId, operation.id), [, head] = resumeHead(stored?.state?.protocol) ?? [];
      if ((stored?.state?.protocol?.sellerSuspension && !lateResume(stored.state.protocol, now())) || (head && sendingAt(head, now()))) return stored;
    }
    if (!available) return operation;
    const stage = operation.state?.protocol?.stage;
    if (isOfflineWalletAgreement(operation)) {
      if (usesNativeAgreementPaymentProfile(operation) && operation.status === 'settled_verified' && coords?.verifiedAt) {
        const current = keepTransfer(operation, coords);
        if (!usesNativePaymentEvidence(current)) return current;
        // Final delegated delivery with a retained answer needs nothing more
        // from the seller (its session key may be retired), but stays current
        // only on a fresh read. A legacy row asks the seller while its key exists.
        // With chain readback, a final row still missing a chain
        // pointer asks the seller (as a legacy row does) until it keeps them,
        // within its ask budget (chainPointerAskDue); otherwise it reads back
        // from its retained answer only.
        const final = deliveryEvidenceIsFinal(current.state.protocol), kept = final ? retainedSellerAnswer(current, { derive: false }) : null;
        const pointerAsk = Boolean(kept && missingChainPointers(current).length && chainPointerAskDue(current.state.protocol, now()));
        return advanceNativeEvidence(current, coords, { retained: pointerAsk ? null : kept, ...(pointerAsk ? { pointerAsk } : {}) });
      }
      if (operation.status === 'agreement_pending' && ['agreement-signing', 'agreement-anchored'].includes(stage) && operation.state.protocol.signatures) return submitAgreement(operation);
      if (operation.status === 'agreement_pending' && stage === 'identity') return readBackAgreementContext(operation);
      return operation;
    }
    return operation;
  }

  // Asks `read`, one of the source's payment readers, over the purchase's own rows as they are now. A payer nonce it saw used is
  // kept on the purchase, so an older answer of the node later never makes the payment look unsent again.
  const askSource = async (read, operation, { keepsUsed = () => true, markStore = false, ...options } = {}) => {
    const readStore = markStore ? storeCall : (run) => run();
    try {
      return await read({ sourceCapability, signedLane, operation, coordinates: readStore(() => coordinates.get(operation.id)), events: readStore(() => ops.history(operation.id)), ...options });
    } catch (error) {
      if (error.details?.usedNonce !== undefined && keepsUsed()) readStore(() => ops.record(operation.id, 'payment_nonce_used', { nonce: error.details.usedNonce }));
      throw error;
    }
  };

  function retainedLaneProof({ id, accountId }) {
    const sourcePins = { network: sourceCapability.pins.network, chainIdentity: sourceCapability.pins.chainIdentity, transportBinding: sourceCapability.transportBinding };
    return readRetainedNativeLaneProof({ approvalFor: (purchaseId) => db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(purchaseId),
      ops, coordinates, assertBuyerAccess, accountId, id, sourcePins });
  }
  const purchases = {
    available,
    actionsAdmitted: false,
    nativePaymentReadbackAvailable: Boolean(nativePayment),
    agreementContextConfigured: Boolean(agreementContext),
    agreementContextCapabilityAvailable: Boolean(agreementContext || demDeliveryContext),
    // Chain readback: the buyer's own chain reader, for the
    // operator's buyer driver; the operator-action hold, for its key sweep.
    ...(chainReadback ? { chainReadback } : {}),
    ...({ holdChainReadback }),
    readAlternateDelivery: (operation, coords, alternate) => (available && nativePayment
      ? readAlternateDeliveryRecords({
        db, ops, transaction, operation, alternate, sourceCapability,
        nativeEvidence, nativeDemDelivery, chainReadback, anchors,
        sellerFor: (holder) => sellerFor(holder, ALT_HANDOFFS), buyerClaim, verifyAgreement: (op, opts) => nativePayment.verifyAgreement(op, opts),
        agreementTerms, paymentEvidenceAddress, nativeEvidenceSource: NATIVE_PAYMENT_EVIDENCE,
        readDemDeliveryReady, signedCreateFor, plainJson,
      })
      : Promise.resolve(operation)),
    readSignatureDomain: () => readSignatureDomainForAnswer(),
    readIssuedPayment:async(operation,hash)=>{
      if(!sourceCapability)return null;
      if(!buyerAccess)assertBuyerAccess(operation.terms.buyer.wallet,operation);
      return readIssuedWallet({sourceCapability,address:operation.terms.buyer.wallet,hash,nativeOnly:true});
    },
    // The transfer the wallet issued for a payment handoff, read from the source's journal and, for one that was only signed, the
    // node (findIssuedNativeTransfer): what the recovery step of protocolRecheck attaches. Refuses dacs_protocol_unavailable
    // without a native payment and source, and payment_recovery_uncertain for evidence it cannot trust.
    readIssuedPaymentForHandoff:async(operation, { expectedHash, recoverWithheld = false } = {})=>{
      if(!nativePayment||!sourceCapability)throw unavailable(operation);
      if(!buyerAccess)assertBuyerAccess(operation.terms.buyer.wallet,operation);
      return askSource(findIssuedNativeTransfer, operation, { expectedHash, recoverWithheld });
    },
    // A refused buyer's reported pointer, observed without any journal write.
    observeReportedPayment:(hash)=>sourceCapability?observeTransferReadOnly({sourceCapability,hash}):null,
    assertSellerReceiptReservation,
    readIssued:async(operation,{forPayment=false}={})=>{
      if(forPayment===true)return readForPayment(purchases,operation);
      if(!sourceCapability)return null;
      if(!buyerAccess)assertBuyerAccess(operation.terms.buyer.wallet,operation);
      return readIssuedArtifacts({sourceCapability,writer:buyerClaim(operation),jobId:operation.terms.protocol.jobId,unknownOnly:operation.status!=='settled_verified'});
    },
    // The purchase's own executed and included CREATE, or null. No wallet, seller or writes.
    readClaimedCreate: async (operation, { signal } = {}) => {
      if (!sourceCapability || !isOfflineWalletAgreement(operation)) return null;
      if (!buyerAccess) assertBuyerAccess(operation.terms.buyer.wallet, operation);
      const claim = createClaim.readbackClaimOf(operation), { terms, state: { protocol } } = operation, { pins } = sourceCapability;
      if (!claim || !intentFits(operation, protocol.walletAnchor) || !sourceTerms(operation) || terms.network !== pins.network
        || terms.domain?.mode !== 'public-chain-read' || terms.domain.chainIdentity !== pins.chainIdentity) return null;
      const { walletAnchor: intent, agreement, commitment, walletAnchorReceipt } = protocol;
      if ((agreement && agreement.hash !== intent.receiptContentHash) || (commitment && (!agreement || commitment.signer !== terms.seller.claim))) return null;
      const found = await readClaimedAgreementCreate(walletConfig, intent, claim, { signal, now });
      return found && [agreement?.anchorReceipt, walletAnchorReceipt].every((receipt) => !receipt || receipt.transactionRef?.value === found.txHash) ? found : null;
    },
    assertBuyerAccess: assertWalletAccess,
    supportsMode,
    prepareTerms,
    ...(twoSided ? { twoSidedStep: twoSided.step, refreshCredentials: twoSided.refreshCredentials, usePaymentClock: twoSided.usePaymentClock,
      vetClientFor(operation) {
        assertVetAccess(operation);
        const pending = order => order?.status === 'agreement_pending' && order.state?.protocol?.session === 'vet-pending';
        const current = ops.get(operation.accountId, operation.id);
        if (!pending(operation) || !pending(current) || canonicalize(current.terms) !== canonicalize(operation.terms)) {
          throw new OperationError('purchase_not_open', 'The buyer check is no longer pending.');
        }
        return delegatedSessionClient(holderOf(current));
      },
      async vetStep(operation, signature) {
        assertVetAccess(operation);
        const writer = buyerClaim(operation);
        await releaseEndedChecks(writer, id => id !== operation.id).catch(() => undefined);
        try { return await twoSided.signature(operation, signature); }
        catch (error) {
          const text = error?.code === 'wallet-fenced' && await heldCheckOf(writer).catch(() => null);
          if (!text) throw error;
          throw new OperationError('vet_not_passed', text, undefined, { cause: error });
        } finally {
          // The record of a check that did not pass can still be written after its order ended.
          await releaseEndedChecks(writer, (id, plan) => id === operation.id && plan.artifact.overallDecision === 'pass').catch(() => undefined);
        }
      },
    } : {}),
    sessionBeginRequest,
    sessionBeginAccept,
    identityRequest,
    agreementDelegation,
    sessionIdentityAccept,
    sessionContextAccept,
    planRequest,
    runningPlan,
    planRunning,
    planFlightsRunning,
    signRequest,
    submitAgreement: endIfStale(submitAgreement),
    retireUnsentAgreementPlan, retryRejectedAgreement, freeEndedPlans,
    recheckCommitment,
    // Whether the operator's source, in any process, has claimed a transfer
    // with this handoff's settlement terms (devnet-native-transport.mjs
    // nativeTransferClaimed), with no network read; null when it has not.
    nativePaymentClaimed: (operation, coords) => (usesNativeAgreementPaymentProfile(operation) && sourceCapability ? sourceCapability.nativeTransferClaimed(operation.terms.buyer.wallet, coords.payload) : null),
    // Whether the operator's source keeps a cancelled payment with this
    // payment's settlement terms (devnet-native-transport.mjs
    // nativeTransferCancelled), so it refuses the transfer at every gate: a
    // read of its journal, with no network read and no write; false with no
    // source.
    nativePaymentTermsCancelled: async (operation, payload) => (usesNativeAgreementPaymentProfile(operation) && sourceCapability ? sourceCapability.nativeTransferCancelled(operation.terms.buyer.wallet, payload) : false),
    refreshUnpaidDomain: (operation, seen) => sourceCapability ? refreshUnpaidDomain(sourceCapability, walletConfig?.journal, { wallet: operation.terms.buyer.wallet, claimsKey: evidence.claimsKey(operation.terms.buyer.wallet), now: now(), seen }) : Promise.resolve(true),
    // Whether the operator's source refuses this handoff's transfer for a
    // cancelled payment's terms, under the same workflow/lane locks as the
    // cancellations that write its records (devnet-native-transport.mjs
    // nativeTransferRefused): it keeps such a cancellation, or it refused this
    // exact transfer for one, which outlives that record. Either way this
    // handoff sent nothing through the source. With consumer, also what used
    // the handoff's nonce, as the source reads it back (nativeNonceConsumer),
    // if this purchase is bound to the source's chain. null when the source
    // does not refuse it, or with no source.
    nativePaymentRefused: (operation, coords, { consumer = false, confirm, finish } = {}) => {
      requireRangeCheck(operation);
      if (!nativePayment || !sourceCapability || !usesNativeAgreementPaymentProfile(operation)) return null;
      const payer = operation.terms.buyer.wallet;
      return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => {
        const refused = await sourceCapability.nativeTransferRefused(payer, coords.payload);
        if (!refused || !consumer) return refused;
        const bound = sourceTerms(operation) && operation.terms.domain?.mode === 'public-chain-read' && operation.terms.domain.chainIdentity === sourceCapability.pins.chainIdentity && operation.terms.network === sourceCapability.pins.network;
        const readConsumer = () => bound ? sourceCapability.nativeNonceConsumer(payer, coords.payload) : null;
        if (consumer !== true || closePayment !== null || operation.terms.protocol?.partyCheck !== 'two-sided') return { ...refused, consumer: await readConsumer() };
        let by = 'pending', unsigned = false, finishing = false;
        try {
          by = await readConsumer();
          const { refusedPaymentProof } = await import('../devnet-demo/issued-readback.mjs');
          if (bound && sourceCapability.isWalletIdle(payer) && (!confirm || (by?.hash && by.sameTerms === false
            && confirm(by.hash, await sourceCapability.chainReader().observePassiveTransfer(by.hash)) === true))) {
            const events = ops.history(operation.id).map(e => e.data && ['payment_nonce_used', 'cancel_deferred', 'payment_uncertain'].includes(e.type)
              ? { ...e, data: { ...e.data, nonce: undefined } } : e);
            const proof = await refusedPaymentProof({ sourceCapability, signedLane, operation, coordinates: coords, events,
              onUnsigned() {
                if (!sourceCapability.isWalletIdle(payer)) return false;
                if (confirm && finish) { finishing = true; finish(by.hash); }
              } });
            unsigned = proof?.proof === 'nothing-signed';
          }
        } catch (error) { if (finishing) throw error; }
        return { ...refused, consumer: by, unsigned };
      }));
    },
    // Cancelling a native payment that never left the wallet's process: once
    // before the locks and once more under them, decideWalletRelease must
    // prove it from the purchase's own rows, the source and payerNonce, the
    // payer nonce the caller read. Cancelling then runs under the same
    // workflow/lane locks, and under the payer's source lane lock as well
    // (devnet-native-transport.mjs cancelNativeTransfer), so cancelling and
    // sending this handoff's transfer exclude each other: { cancelled, claimed }.
    // The source records the transfer's normalized settlement terms (payer
    // lane, nonce, payee, amount; the prepared payload's digest only as
    // evidence) and the purchase, and refuses any transfer that could settle
    // the cancelled purchase, however it was re-signed. Another purchase's
    // payment with the same terms (approved out of order) is such a transfer:
    // its handoff refuses it before signing (nativePaymentTermsCancelled), and
    // it recovers by being cancelled and prepared again, at a new nonce.
    // For BUYER_CANCEL over a host with closePayment, a payment its relay began is decided too: when both passes name the same payment, the
    // host closes it between the second pass and the source's record, and the result, { cancelled: true, claimed: null, proof }, still needs
    // finishPaymentClose. Any doubt there, unless the reader was asked and answered only `unsigned`, is { cancelled: false, claimed: null,
    // unresolved: true }. A payer nonce used by then is a doubt too, but for a payment the relay never took the result names it as
    // `usedNonce`, saves nothing, and lets finishPaymentClose ask the reader again: the caller decides on it. A plain cancellation for this
    // caller needs finishPaymentClose too.
    // A negotiated payment is cancelled here only while its key was never called. Signed bytes of it end by the proof for their own hash.
    cancelNativePayment: async (operation, coords, payerNonce = null, caller = null) => {
      requireRangeCheck(operation);
      const closing = caller === BUYER_CANCEL && closePayment !== null;
      const negotiated = hasRfqPaymentTerms(operation);
      const uncalled = async ({ proof }) => !negotiated || (proof !== 'signed-never-released'
        && (await sourceCapability.journal.get(paymentLane(sourceCapability, coords.payload.content).key))?.stage !== 'key-called');
      const readStore = closing ? storeCall : (run) => run();
      let neverBegun = null, question = null; // neverBegun: every read of the relay so far answered `unsigned`; null before the first
      const readLane = (query) => { const before = neverBegun; neverBegun = false; const answer = signedLane(query); neverBegun = before !== false && answer === 'unsigned'; return answer; };
      const kept = (held) => (closing && (!neverBegun || payerNonce !== coords.nonceFence) ? { cancelled: false, claimed: null, unresolved: true } : held);
      if (!nativePayment || !sourceCapability || !usesNativeAgreementPaymentProfile(operation) || !Number.isSafeInteger(coords?.expectedNonce)) return kept({ cancelled: false, claimed: null });
      const saved = () => ({ approval: readStore(() => db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(operation.id)), original: coords,
        report: rejectedPaymentReport({ db, ops, coordinates, assertBuyerAccess, operation, coords }) });
      const closingOptions = () => ({ operation: readStore(() => ops.get(operation.accountId, operation.id)), signedLane: readLane, closing: saved(), markStore: closing });
      const decide = (earlier) => askSource(decideWalletRelease, operation, { payerNonce, earlier, ...(closing ? { ...closingOptions(), keepsUsed: () => !neverBegun } : {}) })
        .catch(paymentRecoveryDoubt);
      // Confirms, in the transaction that ends the purchase, that the relay still never took this payment.
      const neverTaken = ({ operation: { status }, coordinates: rows }) => {
        Promise.resolve(readLane({ operationId: operation.id, kind: 'native' })).catch(() => {}); // a promise is no answer
        if (!neverBegun || status !== operation.status || canonicalize(rows) !== canonicalize(coords)) throw new OperationError('payment_recovery_uncertain', 'the payment is not the one the relay never took any more', { operationId: operation.id });
      };
      let earlier = await decide();
      // A called key without a signed record ends only by the proof for its own bytes. The first cancel saves its closing block, a later one ends it.
      if (!negotiated && earlier.doubt?.keyCalled && await endPaymentKey(sourceCapability, coords, async () => !await noPaymentCopy(sourceCapability, coords))) earlier = await decide();
      if (closing && neverBegun && earlier.doubt?.usedNonce !== undefined) {
        const held = { cancelled: false, claimed: null, usedNonce: earlier.doubt.usedNonce };
        closedPayments.set(held, neverTaken);
        return held;
      }
      // A node that gave no answer decides nothing: the purchase keeps its status and a later cancel asks again.
      if (closing && earlier.doubt?.nodeUnread) return { cancelled: false, claimed: null, unresolved: true };
      if (earlier.doubt) return kept({ cancelled: false, claimed: earlier.doubt.claimed ?? null });
      if (!await uncalled(earlier)) return { cancelled: false, claimed: null };
      const toClose = earlier.proof === CLOSE_REQUIRED, unchanged = (now) => canonicalize(now) === canonicalize(earlier);
      const unissued = async (records) => {
        const now = await decide(earlier);
        if (now.doubt || (toClose && !unchanged(now)) || !await uncalled(now)) return false;
        if (toClose) askClose('close', question = { ...now.identity, ...records }, 'closed');
        return true;
      };
      const held = await nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, () => sourceCapability.cancelNativeTransfer({ address: operation.terms.buyer.wallet, operationId: operation.id, payload: coords.payload, unissued, ...(toClose ? { closing: true } : {}) })));
      if (!toClose) {
        if (closing && held.cancelled) closedPayments.set(held, neverTaken);
        return held.cancelled ? held : kept(held);
      }
      if (!question || held.cancelled !== true || held.proof !== CLOSED_BEFORE_SIGNING) return kept({ cancelled: false, claimed: null });
      closedPayments.set(held, (rows) => {
        if (!unchanged(paymentToClose({ sourceCapability, ...rows, ...saved() }))) throw new OperationError('payment_recovery_uncertain', 'the closed payment is not the purchase\'s own any more', { operationId: operation.id });
        askClose('finish', question, 'checked');
      });
      return held;
    },
    // Cancelling a native payment whose reported transfer failed: once the
    // source proves that this exact hash failed for good (releasing its
    // lane), the source keeps this payment's settlement terms as cancelled, as
    // cancelNativePayment does, so it never confirms or sends a transfer with
    // them again, however it was re-signed. A source that has claimed such a
    // transfer meanwhile (a signature lease naming it, in any process) is not
    // cancelled. The payer nonce is no part of it, and without a source nothing proves the
    // failure, so the answer is false.
    nativePaymentFailed: (operation, coords, why) => {
      requireRangeCheck(operation);
      if (!nativePayment || !usesNativeAgreementPaymentProfile(operation) || coords?.observation?.txStatus !== 'failed' || coords.observation.txHash !== coords.reportedTxHash) return false;
      return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => {
        if (!sourceCapability) return false;
        const payer = operation.terms.buyer.wallet;
        // Supplying keepUsed itself selects a held read. Require this purchase's own proof handoff first.
        const held = operation.status === 'payment_uncertain' && operation.terms.protocol?.partyCheck === 'two-sided'
          && storeCall(() => failedPaymentHeld(sourceCapability, payer, coords.expectedNonce, coords.reportedTxHash)
            && ops.history(operation.id).some(e => e.type === 'payment_handoff' && Object.hasOwn(e.data ?? {}, 'proofStart')));
        const keepUsed = usedNonce => storeCall(() => transaction(db, () => {
          if (!(usedNonce > coords.nonceFence) || ops.history(operation.id).some(({ data }) =>
            [data?.nonce, data?.usedNonce].some(n => Number.isSafeInteger(n) && n >= usedNonce))) return;
          ops.appendEvent(operation.id, 'cancel_deferred', { reason: 'the payer nonce is used and nothing is decided about it yet', usedNonce });
        }));
        const proof = await readFailedPaymentEnd(sourceCapability, payer, coords, why, ...(held ? [{ keepUsed }] : []));
        if (!proof) return false;
        const cancelled = await sourceCapability.cancelNativeTransfer({ address: payer, operationId: operation.id, payload: coords.payload,
          unissued: () => unissuedAfterPaymentEnd(sourceCapability, operation, coords, proof) });
        if (cancelled.cancelled !== true) return false;
        // Whether the proof also says what used the payer number: this failed payment itself, or another transaction proven not to pay.
        if (why && isTwoSided(operation)) why.numberExplained = proof.usedByFailure === true || proof.provenConsumer !== undefined
          || (await sourceCapability.journal.get(`devnet/native-transfer/${coords.reportedTxHash}`))?.failure?.usedByFailure === true;
        return true;
      }));
    },
    // Read each retained transfer at the reserved number against its own hash.
    nativePaymentSuperseded: (operation, coords) => {
      requireRangeCheck(operation);
      const consumed = coords?.observation?.supersededBy || (coords?.observation?.slotConsumed === true && coords.observation.txHash === coords.reportedTxHash);
      if (!nativePayment || !usesNativeAgreementPaymentProfile(operation) || !consumed || !Number.isSafeInteger(coords.expectedNonce)) return false;
      return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => {
        if (!sourceCapability) return true;
        if (!sourceTerms(operation) || operation.terms.domain?.mode !== 'public-chain-read' || operation.terms.domain.chainIdentity !== sourceCapability.pins.chainIdentity || operation.terms.network !== sourceCapability.pins.network) return false;
        if (!sourceCapability.isWalletIdle?.(operation.terms.buyer.wallet)) return false;
        const records = new Map(), lanes = new Map();
        for (const [key, r] of await sourceCapability.journal.entries()) {
          if (key.startsWith('devnet/native-') && r?.signedTransaction?.content?.type === 'native' && r.signedTransaction.content.from === operation.terms.buyer.wallet
            && r.networkBinding?.network === sourceCapability.pins.network && r.networkBinding.chainIdentity === sourceCapability.pins.chainIdentity
            && r.nonce === coords.expectedNonce && r.hash !== coords.observation.txHash) {
            if (key.startsWith('devnet/native-transfer/')) records.set(r.hash, r);
            else if (key.startsWith('devnet/native-wallet/')) lanes.set(r.hash, r);
          }
        }
        // The retained intent is authoritative if its lane write was interrupted.
        for (const [hash, r] of lanes) if (!records.has(hash)) records.set(hash, r);
        for (const [hash, r] of records) {
          const held = lanes.has(hash) && !['observed', 'failed'].includes(lanes.get(hash).stage);
          if (r.stage === 'observed') { if (held) return false; continue; }
          // The source ends it only on the proof for its own hash; the transaction at this nonce is no part of that.
          const result = await sourceCapability.binding({ phase: 'readback', address: operation.terms.buyer.wallet, hash, consumedByHash: coords.observation.txHash });
          if (result?.hash !== hash || result.disposition !== 'failed' || result.resolved !== true || result.consumedByHash !== undefined
            || (result.neverExecuted !== true && result.usedByFailure !== true)) return false;
        }
        return sourceCapability.isWalletIdle(operation.terms.buyer.wallet);
      }));
    },
    // The hashes of the signed payments the source keeps for this purchase's
    // own handoff, once it proves of each that it can never run
    // (endedKeptPayments). The transaction `coords.observation` names holds the
    // handoff's nonce and proves nothing about them. null while none is known,
    // while one is not proven, or with no source bound to this purchase.
    nativeIntentsSupersededBy: (operation, coords) => {
      if (!nativePayment || !sourceCapability || !sourceTerms(operation) || !usesNativeAgreementPaymentProfile(operation) || !Number.isSafeInteger(coords?.expectedNonce)
        || operation.terms.domain?.chainIdentity !== sourceCapability.pins.chainIdentity || operation.terms.network !== sourceCapability.pins.network) return null;
      const idle = () => sourceCapability.isWalletIdle?.(operation.terms.buyer.wallet); // no signature is being made
      return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => {
        const ended = idle() ? await endedKeptPayments({ sourceCapability, operation, coordinates: coords, other: coords.observation?.txHash }).catch((error) => { paymentRecoveryDoubt(error); throw error; }) : null;
        return idle() ? ended : null;
      }));
    },
    withNativePaymentLane: (operation, work) => {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
      if (!nativePayment) throw unavailable(operation);
      return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => { await nativePayment.assertReady(operation).catch(error => paidOrders.laneRefusal(operation, error)); return work(); }));
    },
    readNativePaymentLane: (operation, key, payLeft, held = null) => {
    assertPurchaseOpen();
    assertBuyerAccess(operation.terms.buyer.wallet, operation);
      if (!nativePayment || !usesNativeAgreementPayment(operation)) throw unavailable(operation);
      const locked = work => (held === PAYER_HELD ? work() : nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, work)));
      return locked(async () => {
        const current = ops.get(operation.accountId, operation.id);
        requireRangeCheck(current);
        const request = paymentLaneRequest(current, coordinates, sourceCapability);
        const timed = request !== null, coords = timed && await request;
        if (timed) await requireApprovedValues(current);
        else requireOrdinaryApproval(current);
        if (isRange(operation) || isRange(current)) {
          return issueRfqPaymentGuard({ operation, current, key, screen: rfqPaymentScreen, nativePayment, chain, feeLimits,
            db, ops, coordinates, transaction, save, paidOrders, readProof: () => retainedLaneProof(current),
            assertOpen: () => {
              assertPurchaseOpen();
              const saved = current.state.protocol.sessionBegin?.approvalSnapshot;
              requireRangeValues(current, saved, feeLimits);
              if (approvalDigest(admission.binding) !== saved?.bindingDigest &&
                  !approvedAsSaved(current, saved, admission.binding, walletConfig?.journal, feeLimits)) throw guardApprovalChanged();
            },
            assertReservation: assertSellerReceiptReservation, now,
            end: Math.min(approvalEnd(current), current.state.protocol.agreement.terms.deadline) });
        }
        // The fee is read now, so the debit the wallet is about to sign is held within the receipt and the host's ceiling.
        const fee = await assertWriteWithinFeeCeiling(feeCeilingOs, chain);
        assertWithinFeeCeiling(feeCeilingOs, retainedCreateChargeOs(current) + fee);
        assertSellerReceiptReservation(current, fee);
        const record = await nativePayment.readLane(current, key).catch(error => paidOrders.laneRefusal(current, error));
        const startTime = timed && await nativePayment.paymentTime(current, coords.payload, payLeft);
        const payment = await nativePayment.armPayment?.(current).catch(error => paidOrders.laneRefusal(current, error));
        paidOrders.check(current);
        // The last step before the wallet: the approval can end during the reads above.
        assertPurchaseOpen();
        if (timed) { await requireApprovedValues(ops.get(current.accountId, current.id)); assertPurchaseOpen(); }
        else requireOrdinaryApproval(current);
        const time = now(), { agreement, sessionBegin } = current.state.protocol, saved = sessionBegin?.approvalSnapshot;
        requireTimeToPay(current, time);
        const ends = [approvalEnd(current), agreement.terms?.deadline, agreement.artifact?.terms?.deadline].filter(end => end !== undefined);
        if (saved) ends.push(saved.originalDeadline, saved.currentDeadline, saved.expiresAt);
        if (![time, ...ends].every(value => Number.isSafeInteger(value) && value > 0)) throw unreadable();
        const earliestEnd = Math.min(...ends);
        if (time >= earliestEnd) throw new OperationError('payment_window_elapsed', `The payment window has ended. T${HANDED_OUT.slice(1)}.`);
        if (earliestEnd - time < PAYMENT_SIGN_MIN_LEFT_MS) throw new OperationError('payment_time_too_short', `${paymentSignTooShortMessage()} T${HANDED_OUT.slice(1)}.`);
        const left = timed && payLeft?.();
        if (timed && (!Number.isSafeInteger(left) || left <= 0)) throw new OperationError('pay_time_over', 'The time to sign this payment is over. The purchase stays open for readback.');
        // Consume before returning the guard. A lost response or an uncertain wallet result never grants another send.
        save(current, { nativePaymentLaneIssued: true, ...payment }, { event: 'protocol_native_wallet_guard_issued', data: { createHash: record.hash, createNonce: record.nonce } });
        if (timed) startTime();
        return record;
      });
    },
    // Check the stored proof and pins around the lane and refusal reads. The refusal check takes the payer and key locks.
    readRetainedNativePaymentLane: async (operation, key) => {
      if (!nativePayment || !sourceCapability) throw unavailable(operation);
      const read = () => retainedLaneProof(operation);
      const before = read();
      if (canonicalize(before.operation) !== canonicalize(operation)) throw new OperationError('native_payment_lane_unverified', 'the purchase given differs from the stored purchase; nothing was read');
      const record = await nativePayment.readRetainedLane(before.operation, key, () => ops.history(operation.id));
      assertRetainedProofUnchanged(read, before);
      return record;
    },
    checkDelivery: endIfStale(checkDelivery),
    recheck: endIfStale(recheck),
    countersignRequest,
    countersign: endIfStale(countersign),
  };
  function restartHolder(row, closing = false) {
    const saved = approvalBaseline(row.state.protocol), journal = walletConfig?.journal;
    const { holder, holderState } = journalHolders.get(journal) ?? {};
    if (!holder || typeof holderState !== 'function' || !approvedAsSaved(row, saved, admission.binding, journal, feeLimits) || !saved.holder?.instance
      || saved.purchaseId !== row.id || saved.buyer !== buyerClaim(row)) throw approvalError('approval_scope_changed');
    const state = holderState(saved.holder);
    if (!['refused', 'unproven', 'ended'].includes(state)) throw unreadable(state);
    if (row.status === 'cancelled') return 'closed';
    checkSessionWindow(row, saved, approvalTime(row, db, now), row.state.protocol.sessionBegin.scope, closing);
    if (holder.instance === saved.holder.instance && approvalDigest(admission.binding) === saved.bindingDigest) return 'own';
    return state;
  }
  function requireHolder(row) {
    if (!['agreement_pending', 'awaiting_approval', 'approved'].includes(row.status)
      || !['own', 'ended'].includes(restartHolder(row))) throw new OperationError('invalid_state', restartHelp);
  }
  function unissued(row, history) {
    const { walletAnchor: intent, planned } = row.state.protocol, { logicalAddress, receiptContentHash } = intent ?? {};
    const last = history.findLast(e => e.type === ANCHOR_INTENT || e.type === ANCHOR_NOT_ISSUED);
    if (row.status !== 'agreement_pending' || !nonempty(intent?.jobId) || !intentFits(row, intent) || planned?.anchorAddress !== logicalAddress
      || last?.type !== ANCHOR_INTENT || last.data.logicalAddress !== logicalAddress || last.data.agreementHash !== receiptContentHash) return false;
    // A prepared plan precedes the claim. Issuance and every later stage require it.
    const { usage } = journalHolders.get(walletConfig.journal), prepared = new Set();
    if (usage !== walletConfig.journal.usage) return false;
    let damaged = null;
    const { rows } = usage((key, value) => {
      if (key.startsWith('sr2/adapter/')) {
        if (!value.logicalAddress || !value.writer || !value.stage) return false;
        if (value.logicalAddress !== logicalAddress && value.hash !== receiptContentHash) return true;
        prepared.add(value.nativeAddress);
        return nonempty(value.nativeAddress) && value.logicalAddress === logicalAddress && value.writer === intent.writer && value.hash === receiptContentHash
          && value.stage === 'prepared' && value.handoffMark === 1 && !('authorizationProfile' in value || 'authorizedTransaction' in value || 'transactionHash' in value);
      }
      let tx = value.signedTransaction;
      if (key.startsWith('eb/') && value.state === 'signed' && value.kind !== 'native') {
        try { tx = JSON.parse(Buffer.from(value.bytes, 'base64').toString('utf8')); } catch { tx = null; }
        if (!isRecord(tx)) { damaged ??= key; return false; }
      }
      if (value.approved?.logicalAddress === logicalAddress || (tx && (!tx.content || tx.content.data?.[1]?.metadata?.logicalAddress === logicalAddress))) return false;
      return tx?.content?.to ?? walletLaneTarget(key);
    });
    // A damaged record can be this order's CREATE. The order stays held and the refusal names the record.
    if (damaged !== null) throw new OperationError('wallet_store_unreadable', 'A saved wallet record cannot be read.', { record: damaged });
    return rows.every(({ facts }) => facts !== false && !prepared.has(facts));
  }
  // An unmatched payment cannot advance. A saved approval can still explain why its terms differ.
  function holdChangedApproval(row, coords) {
    const p = row.state?.protocol, saved = p?.sessionBegin?.approvalSnapshot;
    if (row.status !== 'settled_verified' || p?.stage !== 'payment-observed' || !coords?.verifiedAt
      || !p.transfer?.txHash || p.transfer.txHash !== coords.reportedTxHash || saved?.purchaseId !== row.id
      || !digestString(saved?.valuesDigest) || valuesDigest(row, feeLimits) === saved.valuesDigest) return row;
    assertPurchaseOpen();
    const code = 'approval_scope_changed';
    return note(row, 'native-evidence', 'held', approvalHoldText(code), {}, { data: { code } });
  }
  const restart = Object.freeze({ holder: restartHolder, requireHolder, unissued, holdChangedApproval, dropUnissuedIntent: createClaim.dropUnissuedIntent,
    observe: row => createClaim.observe(createPathOf(bridgeOf(row)), row),
    commitment: row => readCurrentCommitment(row, { fresh: true }) });
  projectPurchaseResults(purchases);
  bindIssuanceLane(purchases, sourceCapability, db, passiveOnly, Boolean(vet));
  registerIssuanceReader(purchases, { db, ops, coordinates, assertBuyerAccess, walletConfig, nativePayment, sourceTerms, intentFits,
    createClaim, signedLane, paymentHandedOut, assertSellerReceiptReservation, approvalEnd, readAnchorReservedWriteId, now });
  registerAgreementSettlement(purchases, { walletConfig, nativePayment, withAgreementLock, createClaim, note, now });
  const verifyDelegation = (row, more) => withinSellerDeadline(verifySellerSessionDelegation(
    Buffer.from(JSON.stringify(row.state.protocol.sessionDelegation)), { ...delegationScope(row), ...more }));
  const buyerChecks = { step: twoSided?.step, session: async row => { assertEntryAllowed(row, row.terms.protocol.jobId, true); await verifyDelegation(row); } };
  let adoption;
  function checkBuyer(row, at = now(), goesOn = false) {
    assertPurchaseOpen();
    assertBuyerAccess(row.terms.buyer.wallet, row);
    if (!assertSellerDeclaration(row)?.delegation) throw approvalError('approval_scope_changed');
    const { approval } = checkedDelegatedEndpoint(row);
    assertApprovalReader({ approval });
    const answer = readApproval(approval.read, row.id, APPROVAL_FIELDS);
    return checkApproval(row, answer, admission.binding, at, false, walletConfig?.journal, false, feeLimits, undefined, goesOn);
  }
  // The payment of a talked price goes on in another program under the rule of a fixed price (requireApprovedValues): the seller's
  // commitment is saved, everything but the connection is as approved, and nothing was handed out or this program itself saved the
  // handoff (handedOut). A payment that another program handed out is only read back. A purchase that asks for the proof that the
  // older program ended (separateStart) never goes on this way.
  const payingHere = new Set();
  function checkPayer(row) {
    const p = row.state.protocol, saved = approvalBaseline(p);
    if (row.status === 'payment_handoff' && !payingHere.has(row.id)) throw approvalError('approval_scope_changed');
    if (approvalDigest(admission.binding) === saved.bindingDigest) return checkBuyer(row);
    const unpaid = ['awaiting_approval', 'approved'].includes(row.status) && p.paymentRequest === NO_PAYMENT_REQUEST && !coordinates.get(row.id);
    if (separateStart(row) || !p.commitment || !(unpaid || row.status === 'payment_handoff')
      || !approvedAsSaved(row, saved, admission.binding, walletConfig?.journal, feeLimits)) throw approvalError('approval_scope_changed');
    return checkBuyer(row, now(), true);
  }
  const buyerAdoption = () => (adoption ??= createBuyerAdoption({ db, ops, transaction, now, feeLimits,
    verify: (row, deadline) => verifyDelegation(row, { deadline }),
    check: checkBuyer,
  }));
  // The saved commands of a price talk's purchase, for its purchase host only (host/buyer-talk-purchase.mjs). Each function is the
  // one the ordinary purchase uses. A withdrawn purchase reads as none.
  const buyerCommands = { feeLimits, binding: admission?.binding, sourceCapability, chainReadback, admitCommand, runCommand, sameProgress,
    check: checkBuyer, checkPayer, handedOut: id => { payingHere.add(id); },
    read: (accountId, id) => {
      const saved = db.prepare('SELECT withdrawn_at FROM operations WHERE account_id = ? AND id = ?').get(accountId, id);
      const row = saved && ops.get(accountId, id);
      return row && (saved.withdrawn_at === null || row.status === 'settled_verified') ? row : null;
    },
    save: (row, patch, toStatus) => save(row, patch, { event: 'protocol_range_commitment_verified', toStatus }),
    withCommands: ({ accountId, id }, work) => withAgreementLock(id, () => {
      const row = ops.get(accountId, id), holder = holderOf(row);
      assertSellerDeclaration(row);
      const { client, requestRecords } = delegatedClientOf(holder, checkedDelegatedEndpoint(row));
      return work({ holder, client, requestRecords, failures: commandFailures() });
    }) };
  const payerOf = address => ({ terms: { network: sourceCapability.pins.network, buyer: { wallet: address } } });
  const rfqPaymentLane = nativePayment && { source: sourceCapability, feeLimits, screen: rfqPaymentScreen, ready: row => nativePayment.assertReady(row),
    withPayer: (address, work) => nativePayment.withWorkflow(payerOf(address), () => nativePayment.withPaymentLane(payerOf(address), work)),
    issueGuard: row => purchases.readNativePaymentLane(row, walletLane({ ...sourceCapability.pins, address: row.terms.buyer.wallet }), undefined, PAYER_HELD) };
  flightReaders.set(purchases, { journal: evidence.journal, provenUnpaid, restart, planRunning, approvalRenewal, continuation, checkedRenewal, closesPayments: closePayment !== null, checksBothSides: vet !== undefined,
    // Without the check the steps refuse with `two_sided_check_off`.
    requirePolicy: () => { if (vet !== undefined) requireApprovedPolicy(vet, true); },
    settlementRule: async ({ terms: { domain } }, seen, options) => {
      const reply = seen ? null : await sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }, options);
      const info = seen ?? (reply?.result === 200 ? reply.response : null), forks = info?.forks, fork = forks?.l2psSettlement;
      // Before the signature the height the node names stands for the signed one, which is never lower.
      const height = Number.isSafeInteger(fork?.currentHeight) ? fork.currentHeight : 0;
      const other = [sourceCapability.pins.chainIdentity, info?.genesisHash ?? domain?.chainIdentity].some(genesis => genesis !== domain?.chainIdentity);
      if (!other && closingForks(info, height)) return 'active';
      return isRecord(forks) && (other || !Object.hasOwn(forks, 'l2psSettlement') || fork?.activated === false
        || (height > 0 && closingForks(info, Number.MAX_SAFE_INTEGER))) ? 'missing' : 'unread';
    },
    earlierHandoff: (operation) => (nativePayment && sourceCapability ? readEarlierHandoff(sourceCapability, walletConfig.journal, operation) : null),
    // With a relay reader the signature is made elsewhere, so the key row alone proves nothing.
    closeUncalled: (operation, handedHash) => nativePayment && sourceCapability && signedLane === undefined && closeUncalledPayment(sourceCapability, walletConfig.journal, operation, handedHash),
    ...((!admitPurchase || buyerTalk) && { buyerAdoption, buyerChecks, buyerCommands, negotiationEntry, buyerTalk, rfqPaymentLane, paidOrder }) });
  return bindHostStop(purchases, stopped);
}

export function holdCompletedBundle(protocol) {
  const later = protocol.deliveryDeadline?.laterDelivery;
  return later?.deliveredAtSource === 'chain-authenticated inclusion block timestamp'
    && later.deliveredAt > protocol.deliveryDeadline.overdue.deadline;
}
