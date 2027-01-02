import { beforePayment, lookAgain, restartReview, restartReadback, separateStart } from './dacs/restart-stop.mjs';
import { PAYMENT_OPEN } from './dacs/seller-session-lifecycle.mjs';
import { paymentClock, paymentOrderKind, twoSidedOrder } from './host/purchase-ops.mjs';
import { createPaymentProofs, paymentChecks, startAtHandoff } from './dacs/payment-proof-lookups.mjs';
import { nativePayloadDigest } from './wallet/payload-helpers.mjs';
import { ONE_NODE, PAYMENT_NODE_ONLY, PROOF_START_UNKNOWN, handoffStart, knownBlock, paymentReader } from './dacs/payment-inclusion.mjs';
import { checkBuyerStart } from './dacs/buyer-start.mjs';
// Fixed-price DEM testnet purchases.
//
// Consent model: the model can only *prepare* exact terms. Approval exists only
// as a consumed wallet-signed challenge whose binding is re-derived from the
// stored terms (owner account, buyer wallet, seller, payee, listing id/version
// and content hash, amount, network domain, rail, operation id, terms hash and
// the purchase commitment). A model argument such as approved:true, a txHash
// or a "done" flag is never consent and never finality.
//
// Network domain: a purchase is bound at prepare time to the configured RPC's
// chain identity (src/dacs/chain.mjs networkIdentity; source-pinned for any
// non-simulated chain) and every later step re-checks it: approval challenge,
// wallet handoff and readback. A mismatched or unpinned chain is refused.
//
// What readback establishes, and what it does not: the configured RPC node
// reports an included native DEM transfer matching the approved payer, payee,
// amount and the pre-saved nonce slot. That is one node's view (not finality),
// and the match is tuple-only: Demos native transfers carry neither a chain
// identity nor a purchase commitment in their signed bytes (SDK 4.0.16
// TransactionContent / INativeSend; the pinned DACS observer requires exactly
// args [to, amount]), so the commitment below is bound only in the
// wallet-signed approval. Nothing here triggers service fulfillment.
//
// DACS protocol purchases (terms.protocol) wrap
// the same payment in src/dacs/protocol-purchases.mjs: they start in
// agreement_pending, reach awaiting_approval only after the seller's
// finalized commitment is read back, re-read it before approval and before
// handoff, and continue after settled_verified with the seller's payment
// claim, DACS-4 evidence, delivery and DACS-5 copies (operation.state.protocol).
// prepare refuses a purchase without the Agreement mode, and a stored purchase
// that is not a native Agreement purchase is never approved or handed out; one
// whose payment was already handed out is only read back.
// The separate negotiated payment service stays private to the buyer host.
// All approval and payment handoffs are held while the package's
// purchase-action admission is held.
import { readPaymentForCancel } from './dacs/payment-failure-read.mjs';
import { createPaidOrderCheck } from './dacs/open-paid-orders.mjs';
import { isPurchaseStoreFailure, storeCall, storeTransaction } from './dacs/purchase-store-failure.mjs';
import { duringPaymentClose } from './dacs/payment-close-journal.mjs';
import { createPortalCapability, pendingDeliveryStage } from './portal-capability.mjs';
import { OS_DENOMINATION_REQUIRED } from './dacs/os-denomination.mjs';
import { canonicalize, contentHash } from './dacs/listing.mjs';
import { createApprovalSteps } from './dacs/approval-steps.mjs';
import { CONTINUE_PURPOSE, continueBinding } from './dacs/continue-request.mjs';
import { addressForClaim } from './dacs/read-only-address.mjs';
import { negotiatedPurchase } from './dacs/rfq-purchase-checks.mjs';
import { negotiatedPayments } from './dacs/rfq-pay.mjs';
import { isRange, preparedEnd, rangeSelection, saveTalkEnd, sessionEnd, verifiedRangeListing } from './dacs/rfq-window.mjs';
import { isLocalPurchaseAccount } from './host/local-account.mjs';
import { openRfqPaymentHost, withPaymentApproval } from './host/rfq-payment-host.mjs';
import { leadPaidOrder } from './host/rfq-paid-order.mjs';
import { openRfqPaymentSend } from './host/rfq-payment-send.mjs';
import { walletPurposes } from './seams/wallet-actions-not-wired.mjs';
import { verifyTransactionSignature } from './dacs/transaction-signature-domain.mjs';
import { generateCanonicalJobId, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { readNativeSendAmount } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { NotWiredError, OperationError, requestHashOf } from './client-errors.mjs';
import { registerPaymentClock } from './wallet/payment-time.mjs';
import { CANCELLED_FAILED } from './wallet/payment-proof-lane.mjs';
import { walletLane } from './wallet/wallet-lane.mjs';
import { validStart } from './dacs/payment-inclusion.mjs';
import { buildNativeTransferPayload, payloadHash } from './dacs/wallet-transactions.mjs';
import { purchaseStore } from './seams/purchase-store-not-wired.mjs';
import { isPurchaseOperationId, newId } from './util/ids.mjs';
import { projectPurchaseResults } from './util/public-purchase.mjs';
import { OutboundError } from './util/http.mjs';
import { isDeepStrictEqual } from 'node:util';
import { observedTransaction } from './dacs/transfer-record.mjs';
import { ADDITIONAL_FEE_UNSUPPORTED, isRecord, nodeProjectedNonce, OS_INTEGER, OS_DIGITS_MAX } from './dacs/chain.mjs';
import { normalizeDemosAddress } from './signatures.mjs';
import { projectDiagnostic, projectDiagnosticOperation, DIAGNOSTIC_LIMITS } from './diagnostic-projection.mjs';
import { buyerTalkService } from './dacs/rfq-adoption.mjs';
import { StaleProtocolCheck, purchaseTimes, approvalDate, approvalEnds, PAYMENT_START_MIN_LEFT_MS, OFFLINE_AGREEMENT_MODE, assertAgreementPaymentHeld, buildAnchorWrite, protocolApprovalFields, protocolStageHelp, protocolView, diagnosticProtocolView, planRunningOf, unpaidProofOf, checksBothSides, requirePurchasePolicy, settlementRuleOf, requirePaymentTime, approvalRenewalOf, continuationOf, checkedRenewalOf, restartReaderOf, paymentSoFar, createSellerRequestRecords, BUYER_CANCEL, closesPayments, closeUncalledOf, earlierHandoffOf, finishPaymentClose } from './dacs/protocol-purchases.mjs';
import { buyerAdoptionOf, buyerChecksOf, buyerCommandsOf, buyerEntryOf, buyerTalkOf, rfqPaymentLaneOf, paidOrderOf, paymentPossibleUntil } from './dacs/protocol-purchases.mjs';
import { hasRfqPaymentTerms } from './dacs/rfq-payment-record.mjs';
import { usesNativeAgreementPayment, usesNativeAgreementPaymentProfile } from './dacs/native-agreement-payment-consumer.mjs';
import { HANDED_TO_WALLET, paymentFacts, requireUnpaid, savedNoDeal, savedUnpaid, unmarkedApprovalHeld as heldWithoutMark } from './dacs/unpaid-closing.mjs';
import { attachSource, confirmedPayment, paymentReceipts, paymentRecoveryStep, RECOVERY_REFUSALS } from './dacs/purchase-completion.mjs';
import { alternateHashUsedElsewhere, alternatePaymentFields, alternatePaymentMessage, alternatePaymentOf, withAlternatePaymentState } from './dacs/alternate-payment.mjs';
import { PAYMENT_UNCERTAIN_REASON as PURCHASE_HELD, UNAVAILABLE_DISPLAY, displayNetwork, moneyFacts, projectPurchaseDisplay } from './dacs/purchase-display.mjs';
import { readCheck, readDisplayFacts, readHeld } from './dacs/purchase-display-facts.mjs';
import { unconfirmedPayment } from './dacs/delivery-deadline-watch.mjs';
import { assertRetainedProofUnchanged, purchaseCommitment, readRetainedNativeLaneProof, sellerCommitmentWitness } from './dacs/retained-native-lane-proof.mjs';
import { PURCHASE_LIMITS } from './purchase-limits.mjs';
import { openPaymentHelp, PURCHASE_STATUS_HELP, PURCHASE_TERMINAL_STATUSES as TERMINAL } from './purchase-status.mjs';
import { buyerFundingError } from './buyer-funding.mjs';
import { assertPurchaseActionsAdmitted } from './dacs/action-admission.mjs';
import { buyerAdmission, assertPublicPurchase, purchaseActionsAdmitted, assertWithinFeeCeiling, assertWriteWithinFeeCeiling, expectedPurchaseChargeOs, paymentFeeCeilingOs } from './public-admission.mjs';
import { createHostStop, hostStopSourceOf, isHostStopRefusal } from './host-stop.mjs';
import { readHandoffNonce } from './purchase/handoff-nonce.mjs';
import { approvalWindowElapsed, expiryClock } from './host/purchase-ops.mjs';
import { retainedPaymentWindow, settleAgreement, settlementRequest } from './dacs/retained-agreement.mjs';
import { createReadbackDue } from './dacs/agreement-create-claim.mjs';
import { resumeReadbackDue } from './dacs/delegated-payment-resume.mjs';
import { purchaseShowsPayment, usedOnRecord } from './dacs/payment-history.mjs';
import { checkPurchaseInput, verifyNewListing } from './util/purchase-text.mjs';
// A wrapped protocol call that refuses admission never ran its original: it is no
// protocol outcome, so the catches below neither record nor convert it.
const admissionRefused = (error) => error?.code === 'profile_not_admitted';

export const PURCHASE_PROFILE = 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1';
export const PURCHASE_RAIL = 'demos-native:DEM';
export const PURCHASE_APPROVAL_TTL_MS = 30 * 60 * 1000;
const MAX_OBSERVATION_REASON_LENGTH = 240;
const JOB_ID_ATTEMPTS = 3; // fresh ids tried when the unique job_id index refuses one.

const MAX_TRANSFER_IDENTIFIER_LENGTH = 66; // 32-byte hex, optionally prefixed with 0x.
const MAX_CHAIN_READ_TIMEOUT_MS = 60000;
const PASSIVE_STAGES = new Set(['anchor', 'payment']);
const PASSIVE_REQUEST_KEYS = new Set(['accountId', 'operationId', 'stage', 'signal', 'timeoutMs']);
function errorText(error) {
  let text = 'chain reader failed';
  try {
    const message = typeof error === 'string' ? error : Object.getOwnPropertyDescriptor(error, 'message')?.value;
    // An empty or blank message explains nothing, so it keeps the fixed text too.
    if (typeof message === 'string' && message.slice(0, MAX_OBSERVATION_REASON_LENGTH).trim()) text = message;
  } catch { /* An unreadable message retains the fixed fallback. */ }
  return text.slice(0, MAX_OBSERVATION_REASON_LENGTH);
}
// Diagnostic reads run host-supplied readers that may never settle, so the
// deadline is raced: it aborts the reader's signal and rejects without waiting
// for the reader. (The transport's own passive read honours its signal and
// settles; util/http.mjs observeWithDeadline waits for it and races nothing.)
async function raceWithDeadline(read, { timeoutMs, signal } = {}) {
  const controller = new AbortController();
  const cancellation = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let timer, abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(cancellation.reason);
        cancellation.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => controller.abort(new OutboundError('timeout', 'host chain read timed out')), timeoutMs);
        if (cancellation.aborted) abort();
      }),
      Promise.resolve().then(() => { cancellation.throwIfAborted(); return read({ signal: cancellation }); }),
    ]);
  } finally {
    clearTimeout(timer);
    cancellation.removeEventListener('abort', abort);
    controller.abort();
  }
}
export { COMMITMENT_DOMAIN, purchaseCommitment } from './dacs/retained-native-lane-proof.mjs';
export { PURCHASE_STATUS_HELP };
// Recorded with every payment observation so no reader mistakes it for more.
export const OBSERVATION_LIMITS = Object.freeze({
  observationScope: 'single-rpc',
  finality: 'not-established',
  attribution: 'tuple-only',
  fulfillment: 'not-triggered',
});
// Unknown payment outcomes block new purchases from the wallet; an open
// publication handoff blocks too because it holds the same nonce slot.
const RELEASE_AMOUNT_OS = '1000000000'; // 1 DEM: the self-transfer that takes a handed-off payment's nonce slot.
export const BLOCKS_PURCHASE = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'publication_handoff'];
// The statuses of a payment handed out and not yet settled. protocolRecheck and settleRetainedPayment recover a native one from them,
// with the source they record for a pointer they attach; a purchase of any other kind is only read back in them.
const RECOVERABLE = PAYMENT_OPEN;
const RECOVERED_SOURCE = 'retained-native-journal';
// Enabling this alone would run normal seller continuation. A claim needs its own limits first.
export const SEND_FOUND_PAYMENT_CLAIM = false;
// Statuses of an approved payment whose coordinates an older copy of the database can lack.
const HANDED_OUT = new Set(['approved', 'payment_handoff', 'payment_uncertain']);
const HANDED_DETAILS_LOST = 'Not cancelled: this payment was already handed to your wallet and its saved details are missing, so nothing shows that it was never sent. Do not pay again. The order stays held until it is proven that the payment was never signed.';
const recoveryUncertain = (message) => new OperationError('payment_recovery_uncertain', `the wallet's payment cannot be recovered: ${message}; this step wrote and sent nothing, and the payment may have been sent: do not pay again`);
const UNPROVEN_MISMATCH_REASON = 'another transfer used the approved nonce slot, which does not show that the approved payment can never land';
const CANCELLABLE = new Set(['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'payment_uncertain']);
export const PURCHASE_TERMINAL_STATUSES = TERMINAL;
export const isPurchaseInProgress = (status) => typeof status === 'string' && !TERMINAL.has(status);
// Only these statuses have a user action in the portal; other statuses never
// receive an approval link, so nothing invites a duplicate payment. A DACS
// purchase after settled_verified keeps its link only for the counter-signature.
export const ACTIONABLE = new Set(['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff']);
// A transaction hash exactly as written, without surrounding text.
const HASH_TEXT = /^(?:0x)?([0-9a-fA-F]{64})$/;
const linkable = (operation, held) => (ACTIONABLE.has(operation.status) && !held) || (operation.status === 'settled_verified' && operation.state?.protocol?.stage === 'awaiting-countersignature');
const PAID_STATUSES = new Set([...PAYMENT_OPEN, 'settled_verified']);
const SETTLEMENT_REFUSALS = { missing: 'This network does not show the settlement rule this purchase needs, so no payment was handed out. Nothing was signed or sent, and the purchase stays as it is.',
  unread: 'The node gave no clear answer about the settlement rule this purchase needs, so no payment was handed out. Nothing was signed or sent. Try again shortly.' };
const isTwoSided = operation => operation?.terms?.protocol?.partyCheck === 'two-sided';
const unmarkedApprovalHeld = (operation, proof, db) => isTwoSided(operation) && heldWithoutMark(operation, proof, db);
export { PURCHASE_HELD };
export const CREDENTIAL_TIME_UNKNOWN = "The time limit of a check that you require can't be read right now, so nothing can be handed out. This purchase stays open until its deadline.";
export const OWN_LIST_UNREADABLE = "Your own list of sellers can't be read right now, so nothing can be approved. This purchase stays open until its deadline.";
export const TWO_SIDED_CHECK_OFF = "The check of both parties is switched off here, so this purchase can't be approved. Your wallet was not asked.";
const ADMISSION_ENDED = 'this seller is no longer on your own list for this version; nothing was signed or sent';
const CREDENTIAL_ENDED = 'the time limit of a check that you require ran out; nothing was signed or sent';
function admissionText(code) {
  if (typeof code !== 'string' || !code.startsWith('PROFILE-')) return OWN_LIST_UNREADABLE;
  let reason = "The purchase profile couldn't be verified.";
  if (code === 'PROFILE-LOCAL-MISSING') reason = "The buyer's profile or its policy digest is missing from this purchase.";
  else if (code === 'PROFILE-JOB-POLICY-CHANGED') reason = "The saved policy doesn't match the buyer's current policy.";
  else if (code === 'PROFILE-CANDIDATE-NOT-ENABLED') reason = "This purchase profile isn't enabled.";
  else if (code === 'PROFILE-PEER-MISSING') reason = "The seller's signed profile is missing from this purchase.";
  else if (code.startsWith('PROFILE-PEER-')) reason = "The seller's signed profile couldn't be verified for this purchase.";
  return reason + ' No payment was handed to your wallet. This purchase stays open until its deadline.';
}
const PAY_REFUSALS = new Map([
  ['two_sided_check_off', TWO_SIDED_CHECK_OFF],
  ['purchase_not_open', 'this purchase has ended; nothing was signed or sent'],
  ['purchase_deadline_passed', "the purchase's deadline has passed or cannot be told; nothing was signed or sent"],
  ['admission_unknown', OWN_LIST_UNREADABLE],
  ['admission_ended', ADMISSION_ENDED],
  ['admission-ended', ADMISSION_ENDED],
  ['credential_state_unknown', CREDENTIAL_TIME_UNKNOWN],
  ['credential_out_of_date', CREDENTIAL_ENDED],
  ['credential-ended', CREDENTIAL_ENDED],
  ['vet_not_passed', 'both checks have not passed; nothing was signed or sent'],
]);
export const createRfqPayment = host => negotiatedPayments(host, paymentPossibleUntil, PURCHASE_APPROVAL_TTL_MS);

function requireFixedPay(operation) {
  if (hasRfqPaymentTerms(operation)) throw new OperationError('invalid_state', operation.terms.price ? 'Use the negotiated payment approval.' : 'Payment requires an agreed price.');
}

// Approval and handout need a native Agreement purchase; any other stored purchase is refused, whatever its status.
function assertNativeAgreement(operation) {
  if (!usesNativeAgreementPaymentProfile(operation)) throw new OperationError('agreement_required', 'this purchase was not prepared with the DACS Agreement mode, so it is not approved or paid; cancel it if it was never handed to a wallet, and prepare a new one with the Agreement mode');
}
// A matching signed timestamp identifies the handout. Otherwise use the block clock's whole-second precision.
function handoutTiming(handout, content, observation) {
  if (!handout || observation.status !== 'included') return 'unchecked';
  if (handout.signedAt > 0 && nodeProjectedNonce(content.timestamp) === handout.signedAt) return 'matched';
  if (!validIncludedAt(observation.includedAt)) return 'unknown';
  return observation.includedAt < Math.floor(handout.at / 1000) * 1000 ? 'early' : 'matched';
}

const validIncludedAt = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const demAmount = (os) => {
  const fraction = (os % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${os / 1_000_000_000n}${fraction ? `.${fraction}` : ''}`;
};

// The next step once the wallet's report left a purchase at payment_handoff: its one handoff is used, so nothing is left to confirm.
const HANDOFF_NOT_ISSUED_HELP = 'Your wallet did not make this payment, and no payment was sent. This purchase blocks your wallet\'s next purchase until it is cancelled (cancel_wallet_handoff). If you still want it, prepare a new purchase after that.';

// The same for a talked price. Without the proof that a cancel needs, the check at the end of its time still frees the wallet.
const TALK_NOT_ISSUED_HELP = 'Your wallet did not make this payment, and no payment was sent. This purchase does not ask your wallet again. It blocks your wallet\'s next purchase until it is cancelled (cancel_wallet_handoff). If that is refused, check it once more and cancel it again when its time is over. After cancellation, if the wallet key was never called, you can agree the same price again. The new purchase needs a new approval.';

// A fixed-price payment with the settlement terms of a cancelled purchase's payment
// is never offered for signing (prepareHandoffCore); the portal shows this.
export const PAYMENT_TERMS_CANCELLED = 'This payment would carry the same terms as a cancelled purchase\'s payment (this wallet, its nonce, the payee and the amount), so it was not offered to your wallet for signing and nothing was sent. Cancel this purchase (cancel_wallet_handoff) and prepare it again: the new purchase pays at a new nonce.';

// A listing recheck without a clear answer is asked again: this many reads, this far apart, and no new one after this long.
const RECHECK_READS = 3;
const RECHECK_GAP_MS = 1000;
const RECHECK_WINDOW_MS = 10_000;

// What a recheck of the listing says about the agreed terms: 'same', 'changed' or 'unanswered'. Only the listing as the chain
// holds it can show a change: other content, price, payee or owner, or a final verdict on it (its validity ended, it was
// revoked). "Not found", an incomplete answer and an open verdict show nothing.
function recheckOutcome(recheck, operation) {
  const { terms } = operation;
  if (!recheck.transactable && recheck.chainAnswered !== true) return 'unanswered';
  if (recheck.contentHash !== terms.listing.contentHash) return 'changed';
  // The real check calls no price range transactable. A fresh one gives the verified Listing apart, without a price.
  const range = isRange(operation) && (recheck.transactable ? recheck : { listing: verifiedRangeListing(recheck) });
  if (range && (recheck.transactable || range.listing)) {
    if (!range.listing || recheck.payee !== terms.seller.payee || contentHash(range.listing) !== terms.listing.contentHash
      || canonicalize(range.listing) !== canonicalize(operation.state.protocol.listing)) return 'changed';
    const agreed = operation.state.protocol.agreement?.terms?.price;
    const unpriced = recheck.transactable ? !Object.hasOwn(recheck, 'price') : (recheck.price ?? null) === null;
    if (!Object.hasOwn(terms, 'price')) return !agreed && unpriced ? 'same' : 'changed';
    return agreed && canonicalize(agreed) === canonicalize(terms.price)
      && (unpriced || recheck.price?.amountOs === agreed.amountOs) ? 'same' : 'changed';
  }
  if (recheck.transactable) return recheck.price?.amountOs === terms.price.amountOs && recheck.payee === terms.seller.payee ? 'same' : 'changed';
  const otherOwner = recheck.checks.some((check) => check.name === 'chain-anchor-owner-is-seller' && !check.ok);
  if (terms.protocol?.partyCheck === 'two-sided' && !otherOwner && recheck.disposition === 'rejected' && ['listing-signature-invalid', 'signer-not-in-identity', 'signer-control-invalid'].includes(recheck.standardReaderReason)) return 'unanswered';
  return otherOwner || ['rejected', 'revoked'].includes(recheck.disposition) ? 'changed' : 'unanswered';
}

// Never let fixture evidence read as live chain settlement.
export function purchaseHelp(status, chainMode) {

  return PURCHASE_STATUS_HELP[status];
}

// Own only the read transaction we start. An existing transaction belongs to the caller.
export function displaySnapshot(db, read) {
  try { db.exec('BEGIN DEFERRED'); } catch { return UNAVAILABLE_DISPLAY; }
  let open = true;
  try {
    const value = read();
    try { db.exec('COMMIT'); } catch { return UNAVAILABLE_DISPLAY; }
    open = false;
    return value;
  } finally {
    if (open) try { db.exec('ROLLBACK'); } catch { /* connection closed */ }
  }
}

// The next step for a purchase: a DACS purchase's protocol stage explains the
// statuses the protocol owns; payment statuses keep their own help.
export function purchaseNext(operation, chainMode, guidance = null) {
  if (isTwoSided(operation) && typeof guidance?.next === 'string' && guidance.next.length > 0) return guidance.next;
  return (isTwoSided(operation) && alternatePaymentMessage(operation)) || nextAt(operation, chainMode);
}

function nextAt(operation, chainMode, now, held) {
  if ((held === true && isTwoSided(operation)) || (held !== false && unmarkedApprovalHeld(operation))) return PURCHASE_HELD;
  const open = openPaymentHelp(operation);
  if (open) return open;
  if (operation?.terms?.protocol && (['agreement_pending', 'agreement_rejected', 'settled_verified'].includes(operation.status)
    || (operation.status === 'expired' && operation.state?.protocol?.sessionBegin))) {
    const stage = operation.state?.protocol?.stage;
    const view = operation.status === 'settled_verified' && stage === 'committed' ? { state: { protocol: { stage: 'awaiting-claim' } } } : operation;
    return protocolStageHelp(view, { now }) ?? purchaseHelp(operation.status, chainMode);
  }
  if (isTwoSided(operation) && operation.status === 'expired' && !['agreement-signing', 'agreement-rejected'].includes(operation.state?.protocol?.stage)) {
    return 'The time to approve or to pay ran out before a payment was handed to your wallet. Prepare a new purchase if you still want it.';
  }
  return operation?.terms?.protocol && ['cancelled', 'expired', 'terms_changed'].includes(operation.status) && ['agreement-signing', 'agreement-rejected'].includes(operation.state?.protocol?.stage) ? protocolStageHelp(operation) ?? purchaseHelp(operation.status, chainMode) : purchaseHelp(operation.status, chainMode);
}

const DIAGNOSTIC_HELP = 'Stored purchase state is historical. Purchase actions are held; verify_deal can only diagnose the recorded transaction and cannot establish settlement or delivery.';
export const DIAGNOSTIC_PURCHASE_STATUS_HELP = Object.freeze(Object.fromEntries(Object.keys(PURCHASE_STATUS_HELP).map(status => [status, DIAGNOSTIC_HELP])));
export const diagnosticPurchaseNext = () => DIAGNOSTIC_HELP;

// The chain identity a purchase is bound to, as the wallet approval shows it.
export function networkIdentityLabel(domain) {
  if (!domain) return 'unbound';
  return `genesis ${domain.chainIdentity}`;
}

const sameDomain = (a, b) => Boolean(a && b) && a.network === b.network && a.rail === b.rail && a.mode === b.mode && a.chainIdentity === b.chainIdentity;

export function approvalBinding(operation) {
  const t = operation.terms;
  return {
    operation: operation.id,
    'terms-hash': operation.termsHash,
    network: t.network,
    'network-identity': networkIdentityLabel(t.domain),
    rail: t.rail,
    seller: t.seller.claim,
    payee: t.seller.payee,
    listing: `${t.listing.listingId}@v${t.listing.version}`,
    'listing-hash': t.listing.contentHash,
    ...(isRange(operation) ? { 'dacs-job': t.protocol.jobId } : {}),
    ...(isRange(operation) && !Object.hasOwn(t, 'price') ? {} : { amount: `${t.price.amount} DEM`, 'amount-os': t.price.amountOs }),
    commitment: purchaseCommitment(operation),
    account: operation.accountId,
    ...protocolApprovalFields(operation),
  };
}

// Installed hosts have no qualified settlement authority in this candidate.
// CORE §11.1.2(3): profile admission is held while the one constant says so;
// readback chooses its projection on each call. Host diagnostics are not
// artifact verification or the archival path described in §11.1.2(4).
// `passiveOnly: true` keeps every reader on the diagnostic projection after the hold lifts; the native lane readback has none, and the passive stage read answers unavailable.
// verifyDeal accepts an optional signal to cancel its passive chain reads.
export function createPublicPurchaseService({ passiveOnly, ...options }) {
  return createPurchaseService(options, () => passiveOnly === true || !purchaseActionsAdmitted(), passiveOnly === true, passiveOnly ? assertPublicPurchase : buyerAdmission(buyerTalkOf(options.protocol)), false);
}

// Schema rows as plain objects with numbers, whatever the host's connection
// defaults for bigint and array rows are.
function schemaRows(db, sql, ...parameters) {
  const statement = db.prepare(sql);
  statement.setReturnArrays?.(false);
  statement.setReadBigInts(false);
  return statement.all(...parameters);
}

// True when a unique index on operations covers exactly the job_id column.
function hasUniqueJobIdIndex(db) {
  return schemaRows(db, 'PRAGMA index_list(operations)')
    .filter(index => index.unique === 1 && index.partial === 0)
    .some(index => {
      const columns = schemaRows(db, 'SELECT name FROM pragma_index_info(?)', index.name);
      return columns.length === 1 && columns[0].name === 'job_id';
    });
}

// Retained source integration; not exported by the package entry point.
// D11: `store` is the host's PurchaseStore (purchaseStore admits only the
// package's concrete SQLite adapter); `purposes` holds the host's
// APPROVE_PURCHASE wallet-challenge purpose. Both are checked before any
// statement is prepared. Every action that prepares, approves, hands off or
// signs refuses first while purchase actions are held.
// `stopped` is the host's synchronous stop check (host-stop.mjs): those actions also refuse while it answers stopped.
// A service given a `protocol` must carry the function that protocol was built with; a service with none may carry its own.
// `feeCeilingOs` is the host's ceiling for each write and the purchase total: each payment handoff is checked against it
// before it is saved or offered, and a missing or malformed ceiling refuses that write.
// An active two-sided protocol requires the host's purchaseChecks for approval and handout.
// refreshCredentials(operation, { signal }) must fulfill with exactly true, including when there is nothing to refresh.
// It and twoSidedStep(operation, save, { signal }) must check signal.aborted inside their own write transaction
// before writing. Once aborted they must save nothing.
// `withTalkEnd` is false for the public service: setTalkEnd stays inside the package.
export function createPurchaseService({ db, config, ops, coordinates, accounts, verifier, chain, challenges, protocol = null, now = () => Date.now(), logger = null, store, purposes, chainReadTimeoutMs = 8000, generateJobId = generateCanonicalJobId, stopped, feeCeilingOs, paymentInclusionMarginMs, purchaseChecks = null, networkName }, diagnostic = () => false, passive = false, admitPurchase = null, withTalkEnd = true) {
  if (!passive && protocol?.vetStep) checkBuyerStart(db, { protocol }, now);
  const hostStop = createHostStop(stopped);
  if (protocol !== null && hostStopSourceOf(protocol) !== hostStop.source) throw new TypeError('stop_seam_mismatch');
  // A protocol that can only read has no vetStep, so ask it whether it was built with the two-sided check.
  const twoSided = typeof protocol?.vetStep === 'function' || (passive && checksBothSides(protocol));
  const checks = paymentChecks(twoSided, purchaseChecks, passive);
  // Check saved orders before expiry, cancellation or any other change on restart.
  function requireRangeCheck(operation) {
    if (!twoSided || !isTwoSided(operation)) assertPublicPurchase(operation);
  }
  const assertPurchaseOpen = () => { assertPurchaseActionsAdmitted(); hostStop.assert(); };
  const { transaction, isUniqueViolation } = purchaseStore(store);
  const PURPOSES = walletPurposes(purposes);
  if (!Number.isSafeInteger(chainReadTimeoutMs) || chainReadTimeoutMs < 1 || chainReadTimeoutMs > MAX_CHAIN_READ_TIMEOUT_MS) {
    throw new OperationError('invalid_configuration', 'chainReadTimeoutMs must be an integer from 1 to 60000');
  }
  const approvalTtlMs = PURCHASE_APPROVAL_TTL_MS;
  const operationColumns = schemaRows(db, 'PRAGMA table_info(operations)');
  if (!operationColumns.some(column => column.name === 'handoff_expires_at')) {
    throw new OperationError('schema_migration_required', 'Migrate operations to include handoff_expires_at and provision explicit portal lifetimes before constructing the purchase service.');
  }
  if (!operationColumns.some(column => column.name === 'job_id') || !hasUniqueJobIdIndex(db)) {
    throw new OperationError('schema_migration_required', 'Migrate operations to include job_id with its unique index before constructing the purchase service.');
  }
  if (!operationColumns.some(column => column.name === 'withdrawn_at')) {
    throw new OperationError('schema_migration_required', 'operations has no withdrawn_at column; construct the purchase service over a database created with the current PURCHASE_STATE_SCHEMA.');
  }
  if (twoSided && !operationColumns.some(column => column.name === 'vet_operation_id')) {
    throw new OperationError('schema_migration_required', 'operations has no vet_operation_id column; migrate operations with ALTER TABLE operations ADD COLUMN vet_operation_id TEXT before constructing the two-sided purchase service.');
  }
  const paidOrders = createPaidOrderCheck({ db, ops, chain });
  const readHandoff = createPortalCapability({ db, ops, now });
  const handoffPurchase = (id, token, scope) => {
    const access = readHandoff(id, token, scope);
    requireRangeCheck(access.operation);
    admitPurchase?.(access.operation);
    return access;
  };
  const insertApproval = db.prepare(`INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const approvalFor = db.prepare('SELECT * FROM approvals WHERE operation_id = ?');
  const provenUnpaid = unpaidProofOf(protocol) ?? purchaseChecks?.provenUnpaid;
  const payClock = () => paymentClock(db, now);
  // A start that fails here runs again at the next step, which reports the failure to its caller.
  if (twoSided && !passive) Promise.resolve(protocol.usePaymentClock(payClock)).catch(() => {});
  const withdrawnAt = db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?');
  const limits = config.purchaseLimits ?? PURCHASE_LIMITS;
  // Another transaction at a purchase's nonce slot never proves that its payment cannot land, whatever `nonceSlotProof` says.
  // Only pre-payment open states (ACTIONABLE) hold an unpaid slot; any other
  // status, including one added later, frees it. payment_mismatch frees the
  // slot (owner decision 2026-10-08). broadcast_reported and payment_uncertain
  // free the account slot but still block their own wallet through
  // assertNoUnresolved (BLOCKS_PURCHASE), which is unchanged.
  // Keep the phase 0 age rule for ordinary rows. Include also rows with
  // parts of the two-sided check but not its marker, so that twoSidedOrder can refuse them before reuse.
  const openPurchases = `SELECT id, account_id,
    (CASE WHEN json_valid(terms) THEN json_extract(terms, '$.protocol.partyCheck') IS 'two-sided'
      OR json_type(terms, '$.protocol.requirementHash') IS NOT NULL
      OR json_type(terms, '$.protocol.credentialLimits') IS NOT NULL ELSE 0 END
      OR CASE WHEN json_valid(state) THEN json_type(state, '$.protocol.vet') IS NOT NULL ELSE 0 END) AS checked
    FROM operations WHERE kind = 'purchase' AND id != ?
    AND status IN (${[...ACTIONABLE].map((status) => `'${status}'`).join(', ')})
    AND (checked OR NOT (status IN ('awaiting_approval', 'agreement_pending') AND expires_at <= ?))`;
  const unpaidAccount = db.prepare(`${openPurchases} AND account_id = ?`);
  const unpaidWalletRecords = `SELECT from_address AS raw FROM write_coordinates WHERE operation_id = operations.id
    UNION ALL SELECT signer_address AS raw FROM approvals WHERE operation_id = operations.id
    UNION ALL SELECT from_address AS raw FROM wallet_nonce_consumptions WHERE operation_id = operations.id`;
  const validWalletAddress = `typeof(raw) = 'text' AND length(lower(trim(raw))) = 66
    AND substr(lower(trim(raw)), 1, 2) = '0x' AND substr(lower(trim(raw)), 3) NOT GLOB '*[^0-9a-f]*'`;
  const unpaidWallet = db.prepare(`${openPurchases}
    AND lower(CASE WHEN json_valid(terms) THEN json_extract(terms, '$.buyer.wallet')
      WHEN (SELECT count(*) > 0 AND min(CASE WHEN ${validWalletAddress} THEN 1 ELSE 0 END) = 1
          AND min(lower(trim(raw))) = max(lower(trim(raw))) FROM (${unpaidWalletRecords}))
      THEN (SELECT trim(raw) FROM (${unpaidWalletRecords}) LIMIT 1)
      ELSE json_extract(terms, '$.buyer.wallet') END) = lower(?)`);
  // Whether another operation of this store names the transaction, as its reported hash or in any of its events, and may own it: its saved
  // coordinates are gone, or they are those of the same transfer. One that saved another transfer named it by mistake.
  const namedElsewhere = db.prepare(`WITH named (id) AS (SELECT operation_id FROM write_coordinates WHERE reported_tx_hash = @hash
      UNION SELECT operation_id FROM operation_events WHERE json_extract(data, '$.txHash') = @hash)
    SELECT 1 FROM named LEFT JOIN write_coordinates other ON other.operation_id = named.id LEFT JOIN write_coordinates own ON own.operation_id = @id
    WHERE named.id != @id AND (other.operation_id IS NULL OR own.operation_id IS NULL OR (other.network = own.network AND other.expected_nonce = own.expected_nonce
      AND lower(other.from_address) = lower(own.from_address) AND lower(other.target) = lower(own.target) AND other.amount_os IS own.amount_os)) LIMIT 1`);
  // Any match holds the payment window open. Journal recovery checks each candidate's handoff below.
  const sameTransferElsewhere = db.prepare(`SELECT others.id, other.operation_id AS saved FROM write_coordinates own JOIN operations mine ON mine.id = own.operation_id
    JOIN operations others ON others.id != mine.id LEFT JOIN write_coordinates other ON other.operation_id = others.id
    WHERE own.operation_id = ? AND CASE WHEN other.operation_id IS NOT NULL THEN other.network = own.network AND other.expected_nonce = own.expected_nonce
        AND replace(lower(other.from_address), '0x', '') = replace(lower(own.from_address), '0x', '')
        AND replace(lower(other.target), '0x', '') = replace(lower(own.target), '0x', '') AND other.amount_os IS own.amount_os
      ELSE others.kind = 'purchase' AND EXISTS (SELECT 1 FROM operation_events WHERE operation_id = others.id AND type = 'payment_handoff'
          AND coalesce(json_extract(data, '$.expectedNonce'), own.expected_nonce) = own.expected_nonce)
        AND replace(lower(json_extract(others.terms, '$.buyer.wallet')), '0x', '') = replace(lower(json_extract(mine.terms, '$.buyer.wallet')), '0x', '')
        AND replace(lower(json_extract(others.terms, '$.seller.payee')), '0x', '') = replace(lower(json_extract(mine.terms, '$.seller.payee')), '0x', '')
        AND json_extract(others.terms, '$.price.amountOs') IS json_extract(mine.terms, '$.price.amountOs') END`);
  const starts = db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase' AND account_id = ? AND created_at > ?");

  // Only the final limit check, in the same transaction as the next purchase,
  // can save an expiry. A refusal rolls both changes back.
  function unpaidCount(rows, saveExpired) {
    let count = 0;
    for (const row of rows) {
      if (!row.checked) { count++; continue; }
      const operation = ops.get(row.account_id, row.id);
      if (!twoSidedOrder(operation) || !approvalElapsed(operation)) count++;
      else if (saveExpired) expire(operation);
    }
    return count;
  }

  function assertPurchaseLimits(accountId, wallet, exceptId = '', starting = false, saveExpired = false) {
    const at = new Date(expiryClock(now)).toISOString();
    if (unpaidCount(unpaidAccount.all(exceptId, at, accountId), saveExpired) >= limits.maxUnpaidPerAccount) {
      throw new OperationError('unpaid_purchase_account_limit', `This account already has ${limits.maxUnpaidPerAccount} unpaid purchase(s) open. Pay or cancel an open purchase before starting another; no seller write or wallet approval was requested.`);
    }
    if (unpaidCount(paidOrders.readStore(() => unpaidWallet.all(exceptId, at, wallet)), saveExpired) >= limits.maxUnpaidPerWallet) {
      throw new OperationError('unpaid_purchase_wallet_limit', `This buyer wallet already has ${limits.maxUnpaidPerWallet} unpaid purchase(s) open. Pay or cancel an open purchase before starting another; no seller write or wallet approval was requested.`);
    }
    if (starting && starts.get(accountId, new Date(now() - 60 * 60 * 1000).toISOString()).n >= limits.maxStartsPerHour) {
      throw new OperationError('purchase_start_limit', `This account has reached ${limits.maxStartsPerHour} purchase starts in the past hour. Wait until an earlier start leaves the one-hour window; no seller write or wallet approval was requested.`);
    }
  }

  // Returns the network fee it read.
  async function assertBuyerFunds(wallet, price) {
    // Schedule both reads even if one reader throws before returning a promise.
    const [funds, fees] = await Promise.allSettled([
      Promise.resolve().then(() => chain.getAddressBalance(wallet, { encoding: config.demAmountEncoding })),
      Promise.resolve().then(() => chain.getTransactionFees({ refuseAdditionalFee: true })),
    ]);
    const balance = funds.value, fee = fees.value;
    if (typeof balance !== 'bigint' || balance < 0n || typeof fee !== 'bigint' || fee < 0n) {
      const refused = fees.status === 'rejected' && fees.reason?.code === ADDITIONAL_FEE_UNSUPPORTED;
      // A rejected read keeps the reader's own code, including its absence.
      // Local validation has no reader error code to report.
      const error = refused ? fees.reason : funds.status === 'rejected' ? funds.reason
        : fees.status === 'rejected' ? fees.reason : null;
      const scrub = (text) => text.replace(/0x[0-9a-f]{8,}/gi, '0x…');
      logger?.warn('buyer_funds_read_failed', {
        kind: typeof error?.kind === 'string' ? scrub(error.kind) : null,
        errorCode: typeof error?.code === 'string' ? scrub(error.code) : null,
        message: scrub(typeof error?.message === 'string' ? error.message : 'invalid funds read'),
      });
      if (refused) throw new OperationError(ADDITIONAL_FEE_UNSUPPORTED, 'The network asks for an additional fee, which the buyer wallet does not pay. The purchase cannot start while it does; no seller write or wallet approval was requested.');
      throw buyerFundingError(new OperationError('buyer_balance_unavailable', 'The buyer balance or buyer fees could not be read exactly from the bound chain. Try again after the chain read is available; no seller write or wallet approval was requested.'), { wallet, price, config, network: chain.network });
    }
    // The native wallet bounds CREATE artifacts at 24 KiB, charged per 10 KiB.
    // Reserve all three chunks before Vet supplies the Agreement's exact bytes.
    const buyerFees = expectedPurchaseChargeOs(fee);
    const required = BigInt(price.amountOs) + buyerFees;
    if (balance < required) throw buyerFundingError(new OperationError('buyer_balance_insufficient', `The buyer balance does not cover the purchase price plus buyer fees. Required ${demAmount(required)} DEM (${price.amount} DEM price + ${demAmount(buyerFees)} DEM buyer fee reserve); available ${demAmount(balance)} DEM. Fund the buyer wallet before continuing; no seller write or wallet approval was requested.`, { balanceOs: balance.toString(), priceOs: price.amountOs, buyerFeesOs: buyerFees.toString(), requiredOs: required.toString() }), { wallet, price, config, network: chain.network });
    return fee;
  }

  function portalUrl(operation, token) {
    return `${config.publicOrigin}/portal/purchase/${operation.id}#t=${token}`;
  }

  // The link of a stored purchase, or null when the stored portal capability is invalid or expired, for example because its lifetime is missing or past.
  function usablePortalUrl(operation, held) {
    if (!linkable(operation, held)) return null;
    const token = ops.handoffTokenFor(operation.id);
    try { handoffPurchase(operation.id, token); }
    catch (error) { if (error instanceof OperationError && error.code === 'not_found') return null; throw error; }
    return portalUrl(operation, token);
  }

  // We trust the host, and a restart cannot recover times the purchase never saved.
  const readPaymentTime = (operation, check, clock) => {
    const row = ops.get(operation.accountId, operation.id), time = clock();
    return check(row, ...purchaseTimes(db, ops, row, time));
  };
  const withPaymentTime = (operation, check, clock = payClock) => transaction(db, () => readPaymentTime(operation, check, clock));
  const paymentStartTime = operation => withPaymentTime(operation, (row, time) => { requirePaymentTime(row, time); return payClock(); });
  const refusalData = (operation, reason) => isTwoSided(operation) && reason === 'payment_time_too_short' ? { reason, paymentTime: payClock() } : { reason };
  function payLeft(operation, time = payClock()) {
    const approval = approvalFor.get(operation.id);
    if (!approval || !Number.isSafeInteger(time)) return 0;
    try {
      const start = approvalDate(approval.approved_at);
      const end = approvalDate(operation.expiresAt);
      return start > time ? 0 : Math.max(0, (isTwoSided(operation) ? Math.min(start + 900_000, end) : end) - time);
    } catch { return 0; }
  }
  const marginMeasured = Number.isSafeInteger(paymentInclusionMarginMs) && paymentInclusionMarginMs > 0 && paymentInclusionMarginMs < PAYMENT_START_MIN_LEFT_MS;
  const needsMargin = operation => isTwoSided(operation);
  function requireInclusionMargin(operation) {
    if (operation.terms.protocol && needsMargin(operation) && !marginMeasured) throw new OperationError('payment_margin_unmeasured', 'this service has no measured value for how long a payment takes to get into a block on this network, so this request started no payment');
  }
  function signLeft(operation) {
    if (!operation.terms.protocol) return payLeft(operation);
    const ends = approvalEnds(operation);
    if ((needsMargin(operation) && !marginMeasured) || !ends.length || !ends.every(Number.isSafeInteger)) return 0;
    const time = payClock();
    return Math.max(0, Math.min(payLeft(operation, time), Math.min(...ends) - (paymentInclusionMarginMs ?? 0) - time));
  }
  if (!passive) registerPaymentClock(db, ({ id, account_id: accountId, payload }, transfer) => transaction(db, () => {
    assertPurchaseOpen();
    const { operation } = readRetainedNativeLaneProof({ approvalFor: key => approvalFor.get(key), ops, coordinates,
      assertBuyerAccess: (address, row) => protocol.assertBuyerAccess(address, row), accountId, id });
    const saved = coordinates.get(id), approval = approvalFor.get(id), events = ops.history(id);
    const one = type => events.filter(e => e.type === type).length === 1 && events.find(e => e.type === type);
    const approved = one('approved'), handoff = one('payment_handoff'), guard = one('protocol_native_wallet_guard_issued');
    if (!isTwoSided(operation) || !validStart(handoff?.data?.proofStart) || !guard || !approved
      || approved.data.challengeId !== approval.challenge_id || approvalDate(approval.approved_at) > approvalDate(handoff.at)
      || approvalDate(handoff.at) > approvalDate(guard.at) || approvalDate(guard.at) > payClock()
      || saved.reportedTxHash || saved.verifiedAt || saved.handoffs !== 1 || saved.expectedNonce !== transfer.nonce
      || !same(saved.target, transfer.to) || saved.amountOs !== transfer.amountOs || !isDeepStrictEqual(saved.payload, JSON.parse(payload))) return 0;
    return isRange(operation) && rfqPayment?.signLeft ? Math.min(signLeft(operation), rfqPayment.signLeft(operation)) : signLeft(operation);
  }));
  function paymentHeld(operation) {
    if (unmarkedApprovalHeld(operation, provenUnpaid)) return true;
    if (!isTwoSided(operation) || !ACTIONABLE.has(operation.status) || PAID_STATUSES.has(operation.status)) return false;
    // Without the check's own readers the protocol's proof still decides, as in status.
    try { return coordinates.get(operation.id) !== null || readHeld(operation, purchaseChecks ?? { provenUnpaid }); }
    catch { return true; }
  }
  function approvalElapsed(operation, held, clock = payClock) {
    if (!twoSidedOrder(operation)) return approvalWindowElapsed(operation, now);
    if (operation.status === 'agreement_pending' && operation.state?.protocol?.walletAnchor) return false;
    const approved = operation.status === 'approved';
    if (!approved && !['awaiting_approval', 'agreement_pending'].includes(operation.status)) return false;
    if (approved) {
      let left;
      // The display brings its own time and already reads inside one snapshot, where no second transaction can start.
      const read = clock === payClock ? withPaymentTime : readPaymentTime;
      try { left = read(operation, (row, time, since) => approvalFor.get(row.id) ? Math.min(payLeft(row, since), approvalDate(row.expiresAt) - time) : 1, clock); }
      catch { return false; }
      if (left > 0) return false;
    } else if (Date.parse(operation.expiresAt) > expiryClock(clock)) return false;
    const unpaid = !(held ?? paymentHeld(operation));
    return unpaid && (approved || approvalWindowElapsed(operation, clock, unpaid));
  }
  function expire(operation) {
    if (isTwoSided(operation)) requireUnpaid(provenUnpaid, operation);
    const reason = operation.status === 'approved' ? 'payment time over' : 'approval window elapsed';
    return ops.transition(operation.id, operation.status, 'expired', { data: { reason } });
  }
  function expireIfNeeded(operation) {
    requireRangeCheck(operation);
    admitPurchase?.(operation);
    if (!approvalElapsed(operation)) return operation;
    return transaction(db, () => {
      const current = ops.get(operation.accountId, operation.id);
      return approvalElapsed(current) ? expire(current) : current;
    });
  }

  // Read-side projection: reads show an elapsed approval as expired without
  // saving the transition. Actions use the same check through expireIfNeeded.
  function projectExpiry(operation, held, clock = payClock) {
    return approvalElapsed(operation, held, clock)
      ? { ...operation, status: 'expired' } : operation;
  }

  function selectWallet(accountId, requested) {
    const wallets = accounts.listWallets(accountId).map((w) => w.address);
    if (wallets.length === 0) throw new OperationError('wallet_required', 'link a wallet to your account before purchasing (start_wallet_link)');
    if (requested) {
      if (!wallets.includes(requested)) throw new OperationError('wallet_not_linked', 'that wallet is not linked to your account');
      return requested;
    }
    if (wallets.length > 1) throw new OperationError('wallet_ambiguous', 'several wallets are linked; specify walletAddress');
    return wallets[0];
  }

  // What a refusal says about the payment: saved coordinates show a handoff in every status, also after a cancel.
  const paidSoFar = (operation, before, markStore = false) => paymentSoFar(operation && (markStore ? storeCall(() => coordinates.get(operation.id)) : coordinates.get(operation.id)) ? { status: 'payment_handoff' } : operation, before);

  // The payment domain of the configured RPC now: a simulated loopback fixture
  // (no real chain identity), or a chain reporting the source-pinned genesis
  // identity. Unpinned or mismatched chains are refused; an unreachable RPC
  // propagates as unavailable. `operation` is the purchase it is read for, if there is one.
  async function currentDomain(options, operation, markStore = false) {
    const soFar = paidSoFar(operation, 'nothing was prepared, signed or sent', markStore);
    let observed;
    try {
      observed = await chain.networkIdentity(options);
    } catch (error) {
      if (error instanceof OutboundError && error.kind === 'invalid') {
        throw new OperationError('network_identity_unverified', `the configured Demos RPC did not report a chain identity; ${soFar}`);
      }
      throw error;
    }
    if (observed.mode === 'simulated-fixture') throw new OperationError('network_identity_mismatch', 'simulated purchase profiles are not supported');
    if (!chain.pinnedIdentity) {
      throw new OperationError('network_identity_unpinned', `no chain identity is pinned for network "${chain.network}" in this build, so payments on it are held; ${soFar}`, { network: chain.network });
    }
    if (observed.identity !== chain.pinnedIdentity) {
      throw new OperationError('network_identity_mismatch', `the configured Demos RPC reports a different chain than the one pinned for this network; ${soFar}`, { network: chain.network, pinned: chain.pinnedIdentity, observed: observed.identity });
    }
    return { network: chain.network, rail: PURCHASE_RAIL, mode: 'public-chain-read', chainIdentity: observed.identity };
  }

  // The configured RPC must still be the domain this purchase was bound to.
  async function assertBoundDomain(operation, options, markStore = false) {
    const current = await currentDomain(options, operation, markStore);
    if (!sameDomain(operation.terms.domain, current)) {
      throw new OperationError('network_identity_mismatch', `the configured Demos RPC is not the network this purchase is bound to; ${paidSoFar(operation, undefined, markStore)}`, { bound: operation.terms.domain ?? null, current });
    }
    return current;
  }

  // Rechecks the listing of a purchase and asks again while there is no clear answer.
  async function recheckListing(operation, options) {
    const { id, terms } = operation;
    const { listing: { listingId, version }, seller: { claim: seller } } = terms, until = performance.now() + RECHECK_WINDOW_MS;
    for (let reads = 1; ; reads += 1) {
      const recheck = await verifier.verify({ listingId, version, seller, purchaseId: id, ...(terms.protocol?.partyCheck === 'two-sided' && { partyCheck: 'two-sided' }), ...options });
      assertPurchaseOpen();
      const outcome = recheckOutcome(recheck, operation);
      if (outcome !== 'unanswered' || reads === RECHECK_READS || performance.now() >= until) return { outcome, recheck };
      await new Promise((resolve) => setTimeout(resolve, RECHECK_GAP_MS));
      assertPurchaseOpen();
    }
  }

  // Any unresolved wallet handoff (purchase or publication) from this sender
  // blocks a new one: they share the wallet's nonce space.
  const closingText = row => readCheck(() => purchaseChecks.closingText(row.state?.protocol))?.trim?.();
  function assertNoUnresolved(operation) {
    const { id: exceptOperationId, terms: { buyer: { wallet } } } = operation;
    const blocking = paidOrders.readStore(() => [...coordinates.unresolvedForSender(wallet, exceptOperationId ?? '', BLOCKS_PURCHASE, true)]);
    requireProofLane(wallet, exceptOperationId, blocking);
    if (blocking.length) paidOrders.laneRefusal(operation, new OperationError('unresolved_payment', 'another wallet operation from this wallet has an unresolved outcome; resolve it before starting a new one', { operationId: blocking[0].operationId, status: blocking[0].status }));
  }
  function blockers(wallet, exceptOperationId) {
    const blocking = paidOrders.readStore(() => [...coordinates.unresolvedForSender(wallet, exceptOperationId ?? '', BLOCKS_PURCHASE, true)]);
    return blocking;
  }
  const { proofMissing, lookForProof, afterProof, askForMissingProofs, assertNoUnresolved: requireProofLane, requireCompletionProof } =
    createPaymentProofs({ db, ops, coordinates, transaction, protocol, checks, read: paymentReader(chain) ?? paymentReader(protocol), hostStop, logger, blockers, assertPurchaseOpen });

  // The job id is reserved by the host's unique job_id index in the insert that
  // stores the terms: no lookup grants it. Only the host's
  // job_id_collision is retried with a new id; any other error propagates. Each
  // refused insert rolls back its own savepoint, so a failure writes nothing.
  function createReservingJobId(createWith) {
    let lastCollision;
    for (let attempt = 0; attempt < JOB_ID_ATTEMPTS; attempt += 1) {
      const jobId = generateJobId();
      if (!isCanonicalJobId(jobId)) throw new OperationError('invalid_job_id', 'the job id generator returned a value that is not a canonical job id; nothing was prepared');
      try { return createWith(jobId); }
      catch (error) {
        if (error?.code !== 'job_id_collision') throw error;
        lastCollision = error;
      }
    }
    throw new OperationError('job_id_unavailable', `no unused job id was found in ${JOB_ID_ATTEMPTS} attempts; nothing was prepared`, undefined, { cause: lastCollision });
  }

  // The buyer's account nonce read at prepare for the anchor write record. A failed read, or an answer that is not a
  // non-negative safe integer with a safe successor, refuses anchor_nonce_unavailable before anything is created.
  async function readAnchorNonceFence(wallet) {
    const message = 'the buyer wallet\'s account nonce could not be read exactly from the bound chain; nothing was prepared';
    let nonce;
    try { nonce = await chain.getAddressNonce(wallet); }
    catch (error) { throw new OperationError('anchor_nonce_unavailable', message, undefined, { cause: error }); }
    if (!Number.isSafeInteger(nonce) || nonce < 0 || !Number.isSafeInteger(nonce + 1)) throw new OperationError('anchor_nonce_unavailable', message);
    return nonce;
  }

  async function prepare({ accountId, listingId, version, seller, idempotencyKey, walletAddress, protocol: mode }) {
    assertPurchaseOpen();
    if (!twoSided && mode === undefined) throw new OperationError('agreement_required', `a purchase needs the DACS Agreement mode: call prepare with protocol '${OFFLINE_AGREEMENT_MODE}'; nothing was prepared`);
    const wallet = selectWallet(accountId, walletAddress);
    protocol?.assertBuyerAccess?.(wallet);
    const request = { listingId, version, seller, wallet, protocol: mode };
    // Idempotent replay first: the same key and request return the same
    // operation without re-verifying or being blocked by its own state.
    const replay = () => {
      const existing = paidOrders.readStore(() => ops.findByKey(accountId, 'purchase', idempotencyKey));
      checkPurchaseInput(request, accountId, idempotencyKey, existing);
      if (!existing) return null;
      if (existing.requestHash !== requestHashOf(request)) throw new OperationError('idempotency_conflict', 'this idempotency key was already used for a different request');
      const openPaidOrders = paidOrders.list(existing);
      const operation = expireIfNeeded(existing);
      return { operation, openPaidOrders, created: false, approvalUrl: usablePortalUrl(operation, unmarkedApprovalHeld(operation, provenUnpaid)), verification: null };
    };
    const existing = replay();
    if (existing) {
      const { operation } = existing;
      if (twoSidedOrder(operation) && beforePayment.includes(operation.status) && !coordinates.get(operation.id)) {
        await askForMissingProofs(wallet, operation.id);
      }
      return existing;
    }
    if (mode !== OFFLINE_AGREEMENT_MODE) throw new OperationError('invalid_protocol', `unknown purchase protocol ${mode}`);
    if (!protocol?.supportsMode(mode)) throw new OperationError('dacs_protocol_unavailable', 'DACS protocol purchases are not configured on this server; nothing was prepared');
    const scope = { accountId, terms: { buyer: { wallet }, seller: { claim: seller }, listing: { listingId } } };
    await askForMissingProofs(wallet);
    assertNoUnresolved(scope);
    assertPurchaseLimits(accountId, wallet, '', true);
    const talkHost = host && accountId === host.accountId;
    const verification = await verifyNewListing(verifier, { listingId, version, seller, ...(twoSided && { partyCheck: 'two-sided' }), ...(talkHost ? { fresh: true } : {}) });
    const rangeListing = talkHost ? verifiedRangeListing(verification) : null;
    if (!verification.transactable && !rangeListing) {
      throw new OperationError('listing_not_transactable', 'the listing did not pass independent verification for a v0.1 purchase', { checks: verification.checks, disposition: verification.disposition });
    }
    if (verification.payee === wallet) throw new OperationError('self_purchase', 'the buyer wallet is the seller wallet');
    admitPurchase?.(null, verification, accountId);
    if (!twoSided) assertPublicPurchase(null, verification);
    const listing = rangeListing ?? verification.listing;
    const rfq = listing?.pricing?.kind === 'negotiable';
    if (rfq) {
      rangeSelection(listing, { listingId, version, contentHash: verification.contentHash });
      if ((!rangeListing && Object.hasOwn(verification, 'price')) || listing.seller.identity.presentedBy !== seller
        || addressForClaim(seller) !== verification.payee) throw new OperationError('changed', 'Check the saved job.');
    }
    const domain = await currentDomain();
    const dacs = await protocol.prepareTerms({ verification, domain, mode, accountId });
    if (rfq && dacs.terms?.partyCheck !== 'two-sided') assertPublicPurchase(null, verification);
    if (!rfq) await assertBuyerFunds(wallet, verification.price);
    const nonceFence = rfq ? undefined : await readAnchorNonceFence(wallet).catch(error => paidOrders.laneRefusal(scope, error));
    const start = now(), preparedAt = new Date(start).toISOString();
    const approvalExpiresAt = new Date(rfq ? preparedEnd(listing, start) : (dacs.terms?.partyCheck === 'two-sided' ? payClock() : now()) + approvalTtlMs).toISOString();
    const terms = {
      profile: PURCHASE_PROFILE,
      operation: 'purchase',
      network: domain.network,
      rail: domain.rail,
      domain,
      buyer: { accountId, wallet },
      seller: { claim: seller, payee: verification.payee },
      listing: { listingId, version, contentHash: verification.contentHash, anchor: verification.anchor },
      ...(rfq ? {} : { price: verification.price }),
      preparedAt,
      approvalExpiresAt,
    };
    // The protocol state starts with the anchor write record, built for the job id of each insert attempt. A price range has none.
    const protocolState = (jobId) => ({
      ...dacs.state, ...dacs.forJob?.(jobId),
      ...(rfq ? {} : { anchorWrite: buildAnchorWrite({ network: domain.network, from: wallet, nonceFence, jobId }) }),
    });
    const createWith = (jobId) => {
      const stored = { ...terms, protocol: { ...dacs.terms, jobId } };
      assertPurchaseOpen();
      return ops.createIdempotent({
        accountId,
        kind: 'purchase',
        idempotencyKey,
        request,
        status: 'agreement_pending',
        subjectId: `${seller}/${listingId}/v${version}`,
        terms: stored,
        termsHash: contentHash(stored),
        jobId,
        expiresAt: approvalExpiresAt,
        state: { ...(config.sellerIdentities === 'on' ? { sellerDisplayName: listing.seller.displayName?.slice(0, 200) } : {}), preparedVerification: { checks: verification.checks, evidence: verification.evidence }, protocol: protocolState(jobId) },
      });
    };
    return transaction(db, () => {
      const repeated = replay();
      if (repeated) return repeated;
      assertNoUnresolved(scope);
      assertPurchaseLimits(accountId, wallet, '', true, true);
      if (rfq && host && unpaidCount(unpaidWallet.all('', new Date(expiryClock(now)).toISOString(), wallet), false)) {
        throw new OperationError('busy', 'Finish the open purchase for this wallet first.');
      }
      const openPaidOrders = paidOrders.list(scope, true);
      const { operation, created, handoffToken } = createReservingJobId(createWith);
      return { operation: expireIfNeeded(operation), created, openPaidOrders, approvalUrl: portalUrl(operation, handoffToken), verification };
    });
  }

  async function acknowledgePaidOrders({ operationId, token, operationIds }, reviewedOrders) {
    assertPurchaseOpen();
    const result = transaction(db, () => {
      const operation = portalOperation(operationId, token);
      assertPurchaseOpen();
      return paidOrders.acknowledge(operation, operationIds, reviewedOrders, assertNativeAgreement, assertNoUnresolved);
    });
    if (result instanceof OperationError) throw result;
    return result;
  }

  function ownedPurchase(accountId, operationId, token, get = ops.get, scope = 'readback') {
    const found = readOwnedPurchase(accountId, operationId, token, get, scope);
    admitPurchase?.(found);
    return found;
  }

  function readOwnedPurchase(accountId, operationId, token, get = ops.get, scope = 'readback') {
    if (typeof accountId !== 'string' || !accountId || typeof operationId !== 'string' || !operationId || !operationId.isWellFormed()) {
      throw new OperationError('not_found', 'purchase not found for this account');
    }
    // Public account labels do not authenticate a reader. Reuse the stored,
    // operation-scoped capability before consulting account-scoped host data.
    const access = diagnostic() ? handoffPurchase(operationId, token, scope) : null;
    const admitted = access?.operation;
    if (admitted && admitted.accountId !== accountId) {
      throw new OperationError('not_found', 'purchase not found for this account');
    }
    const found = get(accountId, operationId);
    if (!found || found.kind !== 'purchase' || found.accountId !== accountId || found.id !== operationId
      || (admitted && (found.status !== admitted.status || found.terms?.buyer?.wallet !== admitted.terms.buyer.wallet))
      || (access?.elapsed && admitted.status === 'settled_verified' && pendingDeliveryStage(found) !== pendingDeliveryStage(admitted))) {
      throw new OperationError('not_found', 'purchase not found for this account');
    }
    requireRangeCheck(found);
    return found;
  }

  // A saved handoff takes precedence even if an earlier purchase status is being projected.
  const paymentHold = (operation, coords) => proofMissing(operation) ? PAYMENT_NODE_ONLY : coords && operation.state?.protocol?.sessionBegin
    && ['agreement_pending', 'awaiting_approval', 'expired'].includes(operation.status) ? paymentSoFar({ status: 'payment_handoff' }) : null;
  const CANCELLED_UNISSUED = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';
  const CANCELLED_BEFORE_SIGNATURE = 'native payment closed before signing; the source refuses this transfer';
  const CANCELLED_REFUSED = 'native payment refused by the operator source (a cancelled payment\'s terms), and its own signed payment is proven never executed';
  // Older handoffs could be cancelled without a final result for the payment itself.
  const finalCancellations = new Set([
    CANCELLED_UNISSUED, CANCELLED_BEFORE_SIGNATURE, CANCELLED_FAILED, CANCELLED_REFUSED, 'payment proven never executed',
  ]);
  const nextFor = (operation, coords, held) => {
    if (diagnostic()) return diagnosticPurchaseNext(operation);
    if (operation.status === 'cancelled' && coords) {
      const reason = ops.history(operation.id).findLast(event => event.type === 'cancelled')?.data?.reason;
      if (!finalCancellations.has(reason))
        return 'This purchase was cancelled under older rules. A late payment can still settle it. Check the original payment before paying again.';
    }
    if (operation.status === 'superseded' && coords?.observation?.supersededBy) return `${PURCHASE_STATUS_HELP.superseded} Settled operation ${coords.observation.supersededBy}.`;
    // A saved transfer contradicts a rejected Agreement's "Nothing was paid".
    if (coords && isTwoSided(operation) && operation.status === 'agreement_rejected') return PURCHASE_HELD;
    // An earlier tab's failed attempt cannot rule out a later send. A price talk never asks the wallet again, so there it can.
    const talked = isRange(operation);
    const neverPaid = (talked || !isTwoSided(operation)) && operation.status === 'payment_handoff' && ops.history(operation.id).some((event) => event.type === 'handoff_not_issued');
    return neverPaid ? talked ? TALK_NOT_ISSUED_HELP : HANDOFF_NOT_ISSUED_HELP : paymentHold(operation, coords) ?? nextAt(operation, coords?.observation?.chainMode, now, held);
  };
  function missingPayment(operation, coords) {
    if (coords || !RECOVERABLE.has(operation.status)) return null;
    return {
      reasonCode: 'payment_details_missing',
      next: `Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: ${operation.id}.`,
    };
  }
  const missingError = ({ next, reasonCode }) => new OperationError('invalid_state', next, { reasonCode });
  const guidanceFor = (operation, coords, held) => {
    const missing = !diagnostic() && missingPayment(operation, coords);
    if (missing) return { ...(held ? { held: true, actionable: false } : {}), ...missing };
    if (held) return { held: true, actionable: false, next: nextFor(operation, null, held) };
    const alternate = !diagnostic() && alternatePaymentMessage(operation, coords?.reportedTxHash);
    if (alternate) return { next: alternate };
    const payment = !diagnostic() && unconfirmedPayment(operation, coords, now);
    const window = !diagnostic() && broadcastWindow.guidance(operation, coords, payment);
    return window || (payment ? { next: payment.message, unconfirmedPayment: payment } : { next: nextFor(operation, coords, held) });
  };
  const protocolFor = (operation, coords, held) => {
    const view = (diagnostic() ? diagnosticProtocolView : protocolView)(operation, { now, approvalHeld: held, enabled: config.deliveryDeadlineWatch === 'on' });
    const missing = view && !diagnostic() && missingPayment(operation, coords);
    if (missing) return { ...view, ...missing };
    const hold = !diagnostic() && paymentHold(operation, coords);
    return view && hold ? { ...view, next: hold } : view;
  };

  const transferDiagnosticFields = ['status', 'txHash', 'payer', 'payee', 'amountOs', 'blockNumber', 'includedAt', 'sourceDisposition', 'reason'];
  function diagnosticFields(value, fields) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const key of fields) {
      const field = value[key];
      if (field === null || typeof field === 'boolean' || (typeof field === 'number' && Number.isFinite(field))
        || (typeof field === 'string' && field.length <= (key === 'reason' ? 240 : 1024))) result[key] = field;
    }
    return result;
  }
  function diagnosticCoordinates(coords) {
    if (!coords) return null;
    const record = diagnosticFields(coords, ['operationId', 'kind', 'network', 'from', 'nonceFence', 'expectedNonce', 'target', 'amountOs', 'payloadHash', 'savedAt', 'handoffs', 'reportedTxHash', 'reportedAt', 'verifiedAt']);
    const observation = coords.observation;
    record.observation = observation ? {
      ...diagnosticFields(observation, [...transferDiagnosticFields, 'outcome', 'chainMode', 'observer', 'observedAt', 'nativeNonceResolved', 'nativeLaneResolved', 'supersededBy', 'slotConsumed', 'slotConsumedCarried', 'signedByAlternateKey']),
      ...(observation.observation ? { observation: diagnosticFields(observation.observation, transferDiagnosticFields) } : {}),
    } : null;
    return record;
  }

  function displayView(operation) {
    const { stage, delivery, bundle } = operation.state?.protocol ?? {};
    try { return protocolView({ status: operation.status, terms: operation.terms, state: { protocol: { stage, delivery, bundle } } }); }
    catch { return null; }
  }

  function buildDisplayInput(found) {
    // The explicit display selector never returns a raw account view or borrows another order's checks.
    const twoSided = twoSidedOrder(found);
    if (!twoSided) return null;
    const coords = coordinates.get(found.id), history = ops.history(found.id), nowMs = twoSided && ACTIONABLE.has(found.status) ? payClock() : now();
    const { handoff } = paymentFacts(db, found.id, null);
    const paymentHeld = readHeld(found, purchaseChecks ?? { provenUnpaid });
    const operation = paymentHeld || coords || handoff !== 'none' ? found : projectExpiry(found, paymentHeld, () => nowMs);
    const t = operation.terms, view = displayView(operation);
    const receipts = paymentReceipts({ operation, coordinates: coords, history });
    const continuation = twoSided && isTwoSided(operation) && operation.status === 'agreement_pending' ? readCheck(() => continuationOf(protocol, operation)) : null;
    const facts = readDisplayFacts({ db, operation, coords, history, receipts, handoff, paymentHeld, view, nowMs, networkName, feeCeilingOs, purchaseChecks, approvalBinding, continuation });
    // A matching observation opens delivery. Only the saved basis decides the payment label.
    const { money, ownHash, closed } = moneyFacts({ operation, coords, history, receipts, handoff, held: paymentHeld, final: facts.paymentFinal, paymentBasis: facts.paymentBasis,
      approval: approvalFor.get(found.id) ?? null, nonceConsumption: db.prepare('SELECT 1 FROM wallet_nonce_consumptions WHERE operation_id = ? LIMIT 1').get(found.id) ?? null });
    const revision = history.at(-1)?.seq ?? 0;
    const row = db.prepare('SELECT job_id, (SELECT COALESCE(MAX(seq), 0) FROM operation_events WHERE operation_id = operations.id) AS revision FROM operations WHERE id = ? AND account_id = ?').get(operation.id, operation.accountId);
    if (!isCanonicalJobId(t.protocol.jobId) || row?.job_id !== t.protocol.jobId || row.revision !== revision || (coords && coords.operationId !== operation.id)) return null;
    return {
      twoSided, paymentBasis: facts.paymentBasis, now: new Date(nowMs).toISOString(),
      job: {
        operationId: operation.id, jobId: t.protocol.jobId, revision, listingId: t.listing.listingId, listingVersion: t.listing.version,
        buyer: facts.buyer, seller: t.seller.claim, account: operation.accountId, network: displayNetwork(t.network, networkName), chain: t.domain.chainIdentity,
        profile: facts.profile, commitmentSigner: facts.commitmentSigner, status: operation.status, stage: view?.stage ?? null,
        delivery: facts.delivery, payloadHash: facts.payloadHash, audit: facts.audit, problem: facts.problem,
      },
      version: facts.version, credentials: facts.credentials, required: facts.required, directions: facts.directions,
      amounts: { payer: t.buyer.wallet, recipient: t.seller.payee, asset: 'DEM', principalOs: t.price.amountOs, feeCapOs: facts.feeCapOs, maximumDebitOs: facts.maximumDebitOs },
      ownHash, money, closed,
      mode: !purchaseActionsAdmitted() ? 'diagnostic' : facts.profileKnown === false ? 'incompatible' : passive || stopRefusal() ? 'stopped' : 'active',
      expired: operation.status === 'expired', eligible: facts.eligible, blocked: facts.blocked,
    };
  }

  function statusDisplay(accountId, operationId, token, mode, count) {
    const refuse = () => { throw new OperationError('not_found', 'purchase not found for this account'); };
    if (count !== 4 || mode !== 'display') refuse();
    if (typeof accountId !== 'string' || !accountId || accountId.length > 256 || !accountId.isWellFormed() || accountId.trim() !== accountId) refuse();
    if (!isPurchaseOperationId(operationId)) refuse();
    if (token === undefined ? diagnostic() : typeof token !== 'string' || !token || !token.isWellFormed() || token.trim() !== token) refuse();
    return displaySnapshot(db, () => {
      let found, elapsed = false;
      try {
        found = ownedPurchase(accountId, operationId, token, undefined, 'display');
        const buyer = found.terms?.buyer;
        if (buyer?.accountId !== accountId || !buyer.wallet) refuse();
        if (token !== undefined) {
          const { operation: portal, elapsed: ended } = authorizedPortalPurchase(operationId, token, found.terms.protocol?.partyCheck === 'two-sided' ? 'display' : 'readback');
          elapsed = ended;
          if (portal.id !== found.id || portal.accountId !== found.accountId || portal.terms.buyer.wallet !== buyer.wallet || portal.terms.buyer.accountId !== accountId) refuse();
        }
        if (!accounts.listWallets(accountId).some(w => w.address === buyer.wallet)) refuse();
      } catch (error) {
        if (error instanceof NotWiredError) throw error;
        if (error instanceof OperationError) refuse();
        return UNAVAILABLE_DISPLAY;
      }
      try {
        if (found.state?.protocol?.notSaved) return UNAVAILABLE_DISPLAY;
        const input = buildDisplayInput(found);
        // An ended link shows the order but offers no review: every approving step still needs a live link.
        return projectPurchaseDisplay(elapsed && input ? { ...input, eligible: null } : input, (_row, mode, guidance) => purchaseNext(found, mode, guidance));
      } catch (error) {
        if (error instanceof NotWiredError) throw error;
        return UNAVAILABLE_DISPLAY;
      }
    });
  }

  // Read-only: an elapsed approval window is reported as expired without
  // persisting the transition (mutating paths persist it).
  const restart = restartReaderOf(protocol);
  function requireApprovalHolder(operation) {
    if (!separateStart(operation)) return;
    if (!restart?.requireHolder) throw new OperationError('approval_scope_changed', 'The approved values cannot be checked. Restore the approved connection to continue.');
    restart.requireHolder(operation);
  }
  const reviewsRestart = op => separateStart(op) && (beforePayment.includes(op.status) || op.status === 'cancelled');
  function restartView(operation, read) {
    if (diagnostic() || !reviewsRestart(operation)) return read();
    let result, guidance;
    try {
      result = read();
      if (result.stoppedAfterRestart) return result;
      ({ guidance } = restartReview(operation, result.history ? result.coordinates : coordinates.get(operation.id), result.history ?? ops.history(operation.id), restart));
    } catch { guidance = lookAgain; }
    if (!guidance || result?.reasonCode === 'payment_details_missing') return result;
    return { ...result, ...guidance, ...(result?.protocol && { protocol: { ...result.protocol, next: guidance.next } }),
      ...(result?.operation ? { approvalUrl: null } : { actionable: false }) };
  }

  function status(accountId, operationId, token) {
    if (arguments.length >= 4) return statusDisplay(accountId, operationId, token, arguments[3], arguments.length);
    const found = ownedPurchase(accountId, operationId, token);
    const held = paymentHeld(found);
    const operation = projectExpiry(found, isTwoSided(found) || held ? held : undefined);
    return restartView(operation, () => readStatus(operation, held));
  }
  function readStatus(operation, held) {
    let failed = false;
    const read = get => { try { return get(); } catch (error) { if (diagnostic() || !reviewsRestart(operation)) throw error; failed = true; } };
    const coords = read(() => coordinates.get(operation.id));
    const approval = read(() => approvalFor.get(operation.id));
    const history = read(() => ops.history(operation.id));
    const result = {
      operation: diagnostic() ? projectDiagnosticOperation(operation) : operation,
      approval: approval ? { signer: approval.signer_address, approvedAt: approval.approved_at, termsHash: approval.terms_hash } : null,
      coordinates: diagnostic() ? diagnosticCoordinates(coords) : coords,
    };
    if (!failed) read(() => Object.assign(result, {
      approvalUrl: diagnostic() ? null : usablePortalUrl(operation, held),
      ...guidanceFor(operation, coords, held),
      ...(!diagnostic() ? alternatePaymentFields(operation, coords?.reportedTxHash) : null),
      ...(operation.terms.protocol ? { protocol: protocolStatus(operation, coords, history, held) } : {}),
    }));
    if (failed) Object.assign(result, lookAgain, { approvalUrl: null });
    result.history = diagnostic() ? history.slice(-DIAGNOSTIC_LIMITS.collectionItems) : history;
    return diagnostic() ? projectDiagnostic(result) : result;
  }

  // The protocol view with the payment receipts of the stored rows (purchase-completion.mjs), outside diagnostic mode.
  function protocolStatus(operation, coords, history, held) {
    const view = protocolFor(operation, coords, held);
    return view === null || diagnostic() ? view : { ...view, ...paymentReceipts({ operation, coordinates: coords, history }) };
  }

  // ---- portal (browser) side; every call carries the handoff token ----

  function authorizedPortalPurchase(operationId, token, scope) {
    const access = handoffPurchase(operationId, token, scope);
    const found = access.operation;
    protocol?.assertBuyerAccess?.(found.terms.buyer.wallet, found);
    return access;
  }

  // Entry for the portal's approval and payment actions, which save expiry.
  // The public diagnostic service projects it without saving, and so does a call while the host is stopped.
  function portalOperation(operationId, token, scope) {
    const { operation: found, elapsed } = authorizedPortalPurchase(operationId, token, scope);
    if (diagnostic()) return projectDiagnosticOperation(projectExpiry(found));
    return elapsed || stopRefusal() ? projectExpiry(found) : expireIfNeeded(found);
  }

  // The host stop's refusal while it answers stopped (a failed or invalid check counts as stopped), otherwise undefined.
  function stopRefusal() {
    try { hostStop.assert(); } catch (refusal) { return refusal; }
    return undefined;
  }

  // Evidence the portal may show, taken only from what was recorded: the
  // listing verification made at prepare time and any chain observation of
  // the payment. Never inferred from the configured network or RPC URL.
  function portalEvidence(operationId, token) {
    const { operation: found, elapsed } = authorizedPortalPurchase(operationId, token, 'readback');
    const held = paymentHeld(found);
    const operation = projectExpiry(found, isTwoSided(found) || held ? held : undefined);
    return restartView(operation, () => readEvidence(operation, held, elapsed));
  }
  function readEvidence(operation, held, elapsed) {
    const coords = coordinates.get(operation.id);
    const listingMode = operation.state?.preparedVerification?.evidence?.chainMode ?? null;
    const directoryMode = operation.state?.preparedVerification?.evidence?.directoryMode ?? null;
    const observation = coords?.observation ?? null;
    const settled = coords?.verifiedAt && operation.status === 'settled_verified';
    const modes = [listingMode, directoryMode, observation?.chainMode].filter(Boolean);
    const evidence = {
      listingMode,
      directoryMode,
      paymentMode: observation?.chainMode ?? null,
      simulated: modes.includes('simulated-fixture'),
      reportedTxHash: coords?.reportedTxHash ?? null,
      networkIdentity: networkIdentityLabel(operation.terms.domain),
      commitment: purchaseCommitment(operation),
      receipt: settled
        ? {
            ...(diagnostic() ? { historical: true } : {}),
            txHash: observation.observation?.txHash ?? coords.reportedTxHash,
            blockNumber: observation.observation?.blockNumber ?? null,
            includedAt: validIncludedAt(observation.observation?.includedAt) ? new Date(observation.observation.includedAt).toISOString() : null,
            amountOs: observation.observation?.amountOs ?? null,
            chainMode: observation.chainMode,
            verifiedAt: coords.verifiedAt,
            // What this is not, recorded with the observation itself.
            ...OBSERVATION_LIMITS,
            rpcOrigin: observation.rpcOrigin ?? null,
            commitmentOnChain: false,
          }
        : null,
      ...guidanceFor(operation, coords, held),
      actionable: !elapsed && !diagnostic() && linkable(operation, held) && !(isRange(operation) && coords && beforePayment.includes(operation.status)),
      ...(operation.terms.protocol ? { protocol: protocolFor(operation, coords, held) } : {}),
    };
    return diagnostic() ? projectDiagnostic(evidence) : evidence;
  }

  async function issueApprovalChallenge({ operationId, token, address }) {
    assertPurchaseOpen();
    let operation = portalOperation(operationId, token);
    if (unmarkedApprovalHeld(operation, provenUnpaid, db)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
    requireApprovalHolder(operation);
    requireInclusionMargin(operation);
    assertAgreementPaymentHeld(operation);
    assertNativeAgreement(operation);
    // A renewal is the fresh approval a program needs to go on before the seller committed. It opens no payment.
    let renewal = isTwoSided(operation) || operation.status !== 'agreement_pending' ? null : await checkedRenewalOf(protocol, operation);
    if (!renewal) requireFixedPay(operation);
    const open = renewal ? 'agreement_pending' : 'awaiting_approval';
    if (operation.status !== open) throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (isTwoSided(operation)) requirePurchasePolicy(protocol);
    if (address !== operation.terms.buyer.wallet) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase');
    assertNoUnresolved(operation);
    // Preflight: never ask for a signature on terms the listing no longer
    // offers. Handoff re-verification below remains the authoritative check.
    const { outcome, recheck } = await recheckListing(operation);
    if (outcome === 'unanswered') throw new OperationError('listing_recheck_unavailable', 'the listing could not be re-checked. Try again shortly.');
    if (outcome === 'changed') {
      operation = move(operation, 'terms_changed', { stage: 'pre-approval', checks: recheck.checks });
      throw new OperationError('terms_changed', 'the listing changed or no longer verifies. Prepare a new purchase to see the current terms.', { status: operation.status });
    }
    // Never ask for an approval on a network other than the bound one.
    try {
      await assertBoundDomain(operation);
    } catch (error) {
      // Only another network ends the purchase. A node that names none leaves it as it is.
      if (error?.code !== 'network_identity_mismatch') throw error;
      operation = move(operation, 'terms_changed', { stage: 'pre-approval', reason: error.code, details: error.details ?? null });
      throw new OperationError(error.code, `${error.message}. Prepare a new purchase on the configured network.`, { status: operation.status });
    }
    // Approval requires a finalized commitment read independently of the seller. It can reuse this purchase's verified
    // proofs within their short TTL. Handoff reads again before payment. With DACS_READBACK_CACHE=1 the Agreement
    // read checks current program state and reuses the authenticated transaction and block.
    if (!renewal) {
      // The listing and domain reads can outlast the approval window.
      operation = portalOperation(operationId, token);
      if (operation.status !== open) throw new OperationError('invalid_state', `purchase is ${operation.status}`);
      await protocolGate(operation, 'pre-approval');
    }
    // The reads above can take a while: an approval that ended meanwhile is not asked for.
    operation = portalOperation(operationId, token);
    if (operation.status !== open) throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (renewal) {
      renewal = approvalRenewalOf(protocol, operation);
      if (!renewal) throw new OperationError('invalid_state', 'this purchase no longer needs approval renewal');
    }
    paidOrders.check(operation);
    assertPurchaseOpen();
    if (isTwoSided(operation)) {
      if (!twoSided) throw new OperationError('two_sided_check_off', TWO_SIDED_CHECK_OFF);
      const held = new OperationError('payment_state_unknown', PURCHASE_HELD);
      const refreshed = await paymentRead(operation, options => protocol.refreshCredentials(operation, options)).catch(() => { throw held; });
      if (refreshed !== true) throw held;
      let status = null, saved;
      const issued = await paymentRead(operation, ({ signal }) => protocol.twoSidedStep(operation, () => {
        if (signal.aborted || saved !== undefined) return null;
        saved = null;
        assertPurchaseOpen();
        const current = ops.get(operation.accountId, operation.id);
        const at = Number.isFinite(readCheck(now)) ? readCheck(payClock) : null;
        if (!Number.isFinite(at)) throw held;
        if (current?.status === 'awaiting_approval' && !Number.isFinite(Date.parse(current.expiresAt))) throw held;
        if (current?.status !== 'awaiting_approval' || !(Date.parse(current.expiresAt) > at)) {
          status = current?.status ?? 'missing';
          return null;
        }
        // Replace an outstanding Pay challenge in the same transaction. Verification requires its stored id.
        db.prepare(`DELETE FROM challenges WHERE purpose = ? AND account_id = ? AND consumed_at IS NULL
          AND json_extract(binding, '$.operation') = ?`).run(PURPOSES.APPROVE_PURCHASE, current.accountId, current.id);
        saved = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address, accountId: current.accountId, binding: approvalBinding(current) });
        return saved;
      }, { signal })).catch(error => {
        const code = readCheck(() => error instanceof OperationError && error.code);
        const message = PAY_REFUSALS.get(code);
        if (message) throw new OperationError(code, message);
        throw held;
      });
      if (status !== null) throw new OperationError('invalid_state', `purchase is ${status}`);
      if (saved == null || issued !== saved) throw held;
      return issued;
    }
    return challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address, accountId: operation.accountId, binding: { ...approvalBinding(operation), ...renewal } });
  }

  // Phase 1 only: a two-sided purchase goes on after a restart by a request of its own. It is never an approval to pay:
  // it saves no approval row, hands out no payment and moves no deadline, and Pay still asks for its own approval.
  function continuing(operationId, token) {
    assertPurchaseOpen();
    const current = portalOperation(operationId, token);
    const missing = RECOVERABLE.has(current.status) && missingPayment(current, coordinates.get(current.id));
    if (missing) throw missingError(missing);
    if (!isTwoSided(current) || current.status !== 'agreement_pending') throw new OperationError('invalid_state', `purchase is ${current.status}`);
    if (paymentHeld(current)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
    const next = continuationOf(protocol, current);
    if (!next) throw new OperationError('invalid_state', 'this purchase needs no request to go on');
    if (typeof challenges?.continuation?.issue !== 'function') throw new OperationError('continue_request_unavailable', 'this service cannot ask to go on after a restart; nothing was signed or paid');
    return { current, until: next.until, binding: continueBinding(current, next.connection) };
  }

  async function issueContinueChallenge({ operationId, token, address }) {
    assertPurchaseOpen();
    portalOperation(operationId, token); // Saves an elapsed window, which a refusal below would undo.
    return transaction(db, () => {
      const { current, until, binding } = continuing(operationId, token);
      if (address !== current.terms.buyer.wallet) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase');
      db.prepare(`DELETE FROM challenges WHERE purpose = ? AND account_id = ? AND consumed_at IS NULL
        AND json_extract(binding, '$.operation') = ?`).run(CONTINUE_PURPOSE, current.accountId, current.id);
      return challenges.continuation.issue({ address, accountId: current.accountId, binding, until });
    });
  }

  async function continuePurchase({ operationId, token, challengeId, signature }) {
    assertPurchaseOpen();
    portalOperation(operationId, token);
    transaction(db, () => {
      const { current, binding } = continuing(operationId, token);
      const consumed = challenges.continuation.verifyAndConsume({ challengeId, purpose: CONTINUE_PURPOSE,
        expectedBinding: { ...binding, address: current.terms.buyer.wallet }, signature, consumedBy: current.id });
      continuationOf(protocol, current, consumed.challengeId);
    });
    return { operation: portalOperation(operationId, token), payload: null };
  }

  const protocolUnavailable = (operation) => new OperationError('dacs_protocol_unavailable', `DACS protocol purchases are not configured on this server; ${paidSoFar(operation)}`);
  async function protocolGate(operation, stage) {
    if (!protocol?.available) throw protocolUnavailable(operation);
    try {
      await protocol.recheckCommitment(operation, { reuseVerified: stage === 'pre-approval' });
      if (stage === 'pre-approval' && isTwoSided(operation)) paymentStartTime(operation);
    } catch (error) {
      if (admissionRefused(error) || isHostStopRefusal(error)) throw error;
      assertPurchaseOpen();
      if (error instanceof OperationError) ops.record(operation.id, 'commitment_recheck_refused', { stage, ...refusalData(operation, error.code) });
      throw error;
    }
  }

  async function approve({ operationId, token, challengeId, signature }) {
    assertPurchaseOpen();
    // Refuse an expired link before opening the SQLite write lease. Reauthenticate inside it.
    const { operation } = handoffPurchase(operationId, token);
    if (unmarkedApprovalHeld(operation, provenUnpaid, db)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
    const delegated = isTwoSided(operation) && operation.terms.protocol?.sellerTransport?.delegation;
    const checked = delegated && canonicalize(operation.state.protocol);
    if (hasRfqPaymentTerms(operation) && (isTwoSided(operation) || !approvalRenewalOf(protocol, operation))) requireFixedPay(operation);
    let result;
    try {
      result = transaction(db, () => {
        assertPurchaseOpen();
        const current = portalOperation(operationId, token);
        if (delegated && (current.status !== operation.status || canonicalize(current.state.protocol) !== checked)) {
          return new OperationError('approval_scope_changed', 'The purchase changed during the approval check. Check the approved values again.');
        }
        requireApprovalHolder(current);
        requireInclusionMargin(current);
        assertAgreementPaymentHeld(current);
        assertNativeAgreement(current);
        if (unmarkedApprovalHeld(current, provenUnpaid, db)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
        const renewal = isTwoSided(current) ? null : approvalRenewalOf(protocol, current);
        if (!renewal) requireFixedPay(current);
        if (current.status !== 'awaiting_approval' && !renewal) return new OperationError('invalid_state', `purchase is ${current.status}`);
        if (isTwoSided(current)) requirePurchasePolicy(protocol);
        if (isTwoSided(current) && approvalRenewalOf(protocol, current) !== null) {
          throw new OperationError('approval_scope_changed', 'The approved connection changed. Check the approved values again.');
        }
        assertNoUnresolved(current);
        paidOrders.check(current);
        if (isTwoSided(current)) {
          if (paymentHeld(current)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
          const end = Date.parse(current.expiresAt), at = Number.isFinite(readCheck(now)) ? readCheck(payClock) : null;
          if (!Number.isFinite(at) || !Number.isFinite(end)) throw new OperationError('payment_state_unknown', PURCHASE_HELD);
          if (at >= end) {
            expire(current);
            return new OperationError('invalid_state', 'purchase is expired');
          }
        }
        const expected = { ...approvalBinding(current), ...renewal, address: current.terms.buyer.wallet };
        if (!renewal && isTwoSided(current)) paymentStartTime(current);
        const consumed = challenges.verifyAndConsume({ challengeId, purpose: PURPOSES.APPROVE_PURCHASE, expectedBinding: expected, signature, consumedBy: current.id });
        if (renewal) return approvalRenewalOf(protocol, current, consumed.challengeId);
        const approvedAt = isTwoSided(current) ? paymentStartTime(current) : now();
        insertApproval.run(newId('apv'), current.id, consumed.challengeId, consumed.address, current.termsHash, signature, new Date(approvedAt).toISOString());
        ops.transition(current.id, 'awaiting_approval', 'approved', { data: { signer: consumed.address, challengeId: consumed.challengeId } });
      });
    } catch (error) {
      if (error?.code !== 'payment_time_too_short') throw error;
      return refusedToHandOut(operation, error);
    }
    if (result instanceof OperationError) throw result;
    if (result) return { operation: portalOperation(operationId, token), payload: null };
    return prepareHandoff({ operationId, token });
  }

  // A payment is handed out once and then only read back: its payload is never returned again, whatever the wallet's nonce says.
  function readbackOnly(operation) {
    assertPurchaseOpen();
    const saved = coordinates.get(operation.id);
    const missing = missingPayment(operation, saved);
    if (missing) {
      const result = isTwoSided(operation) ? unknownHandoff(operation) : { operation, payload: null, refused: 'native_payment_already_issued' };
      return { ...result, refusal: missing.next, reasonCode: missing.reasonCode };
    }
    if (!saved && isTwoSided(operation)) return unknownHandoff(operation);
    ops.record(operation.id, 'handoff_readback_only', { reason: 'native payment delivery already issued', payloadHash: saved?.payloadHash ?? null });
    return { operation, payload: null, refused: 'native_payment_already_issued' };
  }

  // An older copy of this database can lack a payment that the wallet's own store still names (readEarlierHandoff). Null when it names none.
  // Otherwise the order is only read back: its exact original payment is saved again, once, so that the ordinary readback settles or ends it.
  // A payment the records cannot give, or that differs from the saved handoff, leaves the order as it is, and the caller holds it.
  // A two-sided order is never paid or cancelled without provenUnpaid, which reads the wallet's own store itself.
  async function earlierHandoff(operation, statuses = HANDED_OUT) {
    if (isTwoSided(operation) || !statuses.has(operation.status) || !usesNativeAgreementPayment(operation) || coordinates.get(operation.id)) return null;
    let found;
    try { found = await earlierHandoffOf(protocol, operation); }
    catch (error) {
      const missing = error?.code === 'paid_approval_used' && missingPayment(operation, coordinates.get(operation.id));
      if (!missing) throw error;
      throw new OperationError(error.code, missing.next, { ...error.details, reasonCode: missing.reasonCode }, { cause: error });
    }
    if (!found) return null;
    const { payload, requestHash } = found, { id, accountId, terms: t } = operation;
    return transaction(db, () => {
      const current = ops.get(accountId, id), { protocol: p, preparedVerification } = current.state;
      const handoff = ops.history(id).find((event) => event.type === 'payment_handoff')?.data;
      if (!payload || coordinates.get(id) || !HANDED_OUT.has(current.status) || (handoff ? handoff.payloadHash !== payloadHash(payload) : current.status !== 'approved')) return { operation: current };
      const expectedNonce = payload.content.nonce, nonceFence = expectedNonce - 1;
      const saved = coordinates.save({ operationId: id, kind: 'dem-transfer', network: t.network, from: t.buyer.wallet, nonceFence, expectedNonce, target: t.seller.payee, amountOs: t.price.amountOs, payload });
      ops.record(id, 'handoff_restored', { source: RECOVERED_SOURCE, payloadHash: saved.payloadHash });
      if (handoff) return { operation: current };
      return { operation: ops.transition(id, 'approved', 'payment_handoff', {
        state: { protocol: { ...p, nativePaymentLaneIssued: true, ...(requestHash ? { nativePaymentRequestHash: requestHash } : {}) } },
        data: { nonceFence, expectedNonce, payloadHash: saved.payloadHash, recheck: preparedVerification?.evidence?.chainMode, commitment: purchaseCommitment(current), sellerCommitmentWitness: sellerCommitmentWitness(p.commitment) },
      }) };
    });
  }

  // No payment is handed out now, and the purchase stays approved, so the same step can be asked again.
  function heldHandoff(operation, reason) {
    assertPurchaseOpen();
    ops.record(operation.id, 'handoff_refused', { reason });
    return { operation, payload: null, refused: reason };
  }

  // Re-verify the listing and the bound network, fence the buyer nonce, and
  // save coordinates BEFORE the payload leaves the server, once per purchase.
  async function prepareHandoff({ operationId, token }) {
    assertPurchaseOpen();
    const operation = portalOperation(operationId, token);
    // A payment that was handed out already is only read back, so nothing is asked for it.
    if (isTwoSided(operation) && operation.status === 'approved') requirePurchasePolicy(protocol);
    requireInclusionMargin(operation);
    assertAgreementPaymentHeld(operation);
    if (unmarkedApprovalHeld(operation, provenUnpaid, db)) return unknownHandoff(operation);
    if (!usesNativeAgreementPaymentProfile(operation) && RECOVERABLE.has(operation.status)) return readbackOnly(operation);
    assertNativeAgreement(operation);
    requireFixedPay(operation);
    try {
      if (operation.status === 'approved') {
        await askForMissingProofs(operation.terms.buyer.wallet, operation.id);
        requireProofLane(operation.terms.buyer.wallet, operation.id);
      }
      return await protocol.withNativePaymentLane(operation, () => prepareHandoffCore({ operationId, token }));
    } catch (error) {
      if (!isTwoSided(operation) || isHostStopRefusal(error) || ['invalid_state', 'payment_margin_unmeasured'].includes(error?.code)) throw error;
      return unknownHandoff(ops.get(operation.accountId, operation.id));
    }
  }
  // Nothing was handed out: the purchase stays as it is. The refusals that only a new purchase gets past have a text for the buyer.
  function refusedToHandOut(operation, { code, message }) {
    assertPurchaseOpen();
    ops.record(operation.id, 'handoff_refused', refusalData(operation, code));
    return { operation, payload: null, refused: code, ...(['payment_time_too_short', 'approval_scope_changed'].includes(code) ? { refusal: message } : {}) };
  }
  const paymentUnknown = { code: 'payment_state_unknown', text: PURCHASE_HELD };
  const unknownHandoff = row => ({ ...heldHandoff(row, paymentUnknown.code), refusal: PURCHASE_HELD });
  function checksInTx(current) {
    if (paymentHeld(current) || !twoSided) return paymentUnknown;
    const admission = readCheck(() => purchaseChecks.admission(current));
    if (admission?.status !== 'ok' && admission?.status !== 'ended') return { code: 'admission_unknown', text: admissionText(admission?.code) };
    let why = 'admission-ended', code = 'admission_ended';
    if (admission.status === 'ok') {
      const required = readCheck(() => purchaseChecks.requiredCredentials(current, payClock()));
      if (required === 'current') return null;
      if (required !== 'ended') return { code: 'credential_state_unknown', text: CREDENTIAL_TIME_UNKNOWN };
      why = 'credential-ended';
      code = 'credential_out_of_date';
    }
    const wallet = readCheck(() => purchaseChecks.walletFactsSync(current));
    if (wallet?.signed !== 'none' || wallet.claim !== 'none') return paymentUnknown;
    const result = readCheck(() => purchaseChecks.closeUnpaid({ accountId: current.accountId, id: current.id, why, holds: () => true, wallet }));
    const latest = ops.get(current.accountId, current.id);
    if (result?.closed === false && latest.status === current.status) return { code, text: PURCHASE_HELD };
    const text = result?.closed === true && latest.status === 'cancelled' && closingText(latest);
    if (!text) throw paymentUnknown;
    return { code, text };
  }
  const paymentRead = (row, read) => isTwoSided(row) ? raceWithDeadline(read, { timeoutMs: chainReadTimeoutMs }) : Promise.resolve(read());
  async function prepareHandoffCore({ operationId, token }) {
    let operation = portalOperation(operationId, token);
    if (separateStart(operation) && operation.status === 'approved') restart.requireHolder(operation);
    const t = operation.terms;
    // Under the payer's lane lock, before a number is read or coordinates are saved.
    const earlier = await earlierHandoff(operation);
    if (earlier) return readbackOnly(earlier.operation);
    const missing = RECOVERABLE.has(operation.status) && missingPayment(operation, coordinates.get(operation.id));
    if (missing && operation.status !== 'payment_handoff') throw missingError(missing);
    if (operation.status === 'payment_handoff') return readbackOnly(operation);
    if (operation.status !== 'approved') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (config.demAmountEncoding !== 'os-string') {
      throw new OperationError(OS_DENOMINATION_REQUIRED, 'DACS_DEM_AMOUNT_ENCODING=dem-number is for reading only; preparing a payment for signing requires os-string');
    }
    // A network fee over the host's ceiling saves, moves and offers nothing.
    // The seller receipt is checked against this same fee read below.
    const networkFeeOs = await assertWriteWithinFeeCeiling(feeCeilingOs, chain);
    const limit = paymentFeeCeilingOs(operation, feeCeilingOs);
    assertWithinFeeCeiling(limit, networkFeeOs);
    const refuseListing = ({ outcome, recheck }) => outcome === 'unanswered'
      ? heldHandoff(operation, 'listing_recheck_unavailable')
      : { operation: move(operation, 'terms_changed', { checks: recheck.checks }), payload: null };
    const initial = await recheckListing(operation, { fresh: true });
    if (initial.outcome !== 'same') return refuseListing(initial);
    try {
      await assertBoundDomain(operation);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      if (error.code !== 'network_identity_mismatch') return heldHandoff(operation, error.code);
      operation = move(operation, 'terms_changed', { reason: error.code, details: error.details ?? null });
      return { operation, payload: null };
    }
    // No handoff before a fresh independent commitment readback; the payload
    // below pays exactly the committed payee and amount (checked equal to the
    // prepared terms by the readback). Nothing was sent, so it stays approved.
    try {
      await protocolGate(operation, 'handoff');
    } catch (error) {
      if (admissionRefused(error) || isHostStopRefusal(error) || !(error instanceof OperationError)) throw error;
      return refusedToHandOut(operation, error);
    }
    // The payment opens only on the seller's signed receipt: it covers this Pay's debit and is within the buyer's ceilings and cap.
    const checkReceipt = row => {
      const result = protocol.assertSellerReceiptReservation(row, networkFeeOs);
      if (isTwoSided(row) && readCheck(() => result) !== undefined) throw paymentUnknown;
    };
    try {
      checkReceipt(operation);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      return refusedToHandOut(operation, error);
    }
    const nonceFence = await paidOrders.handoffFence(operation);
    const expectedNonce = nonceFence + 1;
    const payload = buildNativeTransferPayload({
      from: t.buyer.wallet,
      to: t.seller.payee,
      amountOs: t.price.amountOs,
      nonce: expectedNonce,
      timestamp: now(),
      encoding: config.demAmountEncoding,
    });
    // Approved out of order (another purchase's Agreement CREATE landed
    // between this purchase's CREATE and its approval), a native payment can
    // carry the settlement terms of a cancelled purchase's payment. The
    // operator's source refuses that transfer, and sent it would also settle
    // the cancelled purchase, so it is not offered for signing: the purchase
    // stays approved, to be cancelled and prepared again. The source's records
    // are read under this payer's workflow and payment-lane locks, which every
    // cancellation that writes them also holds.
    const cancelled = await paymentRead(operation, () => protocol.nativePaymentTermsCancelled(operation, payload));
    if (isTwoSided(operation) && typeof cancelled !== 'boolean') throw paymentUnknown;
    if (cancelled) {
      assertPurchaseOpen();
      ops.record(operation.id, 'handoff_refused', { reason: 'payment_terms_cancelled', expectedNonce });
      return { operation, payload: null, refused: 'payment_terms_cancelled', refusal: PAYMENT_TERMS_CANCELLED };
    }
    let networkInfo;
    if (twoSidedOrder(operation) && paymentFacts(db, operation.id, { signed: 'none', claim: 'none' }).handoff === 'none' && await paymentRead(operation, () => protocol.refreshUnpaidDomain?.(operation, info => { networkInfo = info; })) === false) return unknownHandoff(operation);
    const final = await recheckListing(operation, { fresh: true });
    if (final.outcome !== 'same') return refuseListing(final);
    // Asked last. Refused here, the order stays approved: no number, amount or coordinates are saved or freed.
    const rule = isTwoSided(operation) ? await paymentRead(operation, options => settlementRuleOf(protocol, operation, networkInfo, options)).catch(() => 'unread') : 'active';
    if (rule !== 'active') return { ...heldHandoff(operation, 'network_identity_unverified'), refusal: SETTLEMENT_REFUSALS[rule] };
    let issued = false, coords, payLeftMs, approvalRefusal = null;
    try { coords = transaction(db, () => {
      authorizedPortalPurchase(operationId, token);
      // A concurrent handoff may have saved first; its coordinates win.
      const existing = coordinates.get(operation.id);
      const current = ops.get(operation.accountId, operation.id);
      if (existing && current?.status === 'payment_handoff') return existing;
      if (existing && !PAID_STATUSES.has(current?.status)) {
        approvalRefusal = paymentUnknown;
        return null;
      }
      if (current?.status !== 'approved') throw new OperationError('invalid_state', `purchase is ${current?.status ?? 'missing'}`);
      // The host may have stopped during the reads above.
      assertPurchaseOpen();
      const paired = paymentOrderKind(current);
      if (paired) {
        approvalRefusal = checksInTx(current);
        if (approvalRefusal !== null) return null;
      }
      // The row this transaction writes, not the snapshot checked above, must still carry a usable receipt.
      checkReceipt(current);
      assertNoUnresolved(operation);
      const consumed = recordedNumberUse(operation, expectedNonce);
      if (consumed) throw new OperationError('nonce_readback_unavailable', 'a verified payment consumed this nonce while handoff was being prepared; retry the handoff to read the current nonce', { operationId: consumed.operationId });
      paidOrders.check(operation);
      requireApprovalHolder(current);
      if (paired) {
        requireUnpaid(provenUnpaid, current);
        payLeftMs = withPaymentTime(current, (row, time, since) => Math.max(0, Math.min(payLeft(row, since), approvalDate(row.expiresAt) - time)));
        if (!payLeftMs) {
          approvalRefusal = paymentUnknown;
          if (approvalFor.get(current.id) && !paymentHeld(current)) {
            expire(current);
            approvalRefusal = { code: 'pay_time_over', text: 'The time to pay for this approval is over, so no payment was handed to your wallet by this request. Check the purchase status before trying again.' };
          }
          return null;
        }
        payLeftMs = Math.min(payLeftMs, signLeft(current));
        if (!payLeftMs) { approvalRefusal = paymentUnknown; return null; }
        paymentStartTime(current);
      }
      const proofStart = startAtHandoff(ops.get(operation.accountId, operation.id), checks);
      if (proofStart === null) return null;
      const saved = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: t.network, from: t.buyer.wallet, nonceFence, expectedNonce, target: t.seller.payee, amountOs: t.price.amountOs, payload });
      issued = true;
      // The handoff also binds the seller commitment it was verified against, as saved, for later readback.
      const witness = sellerCommitmentWitness(ops.get(operation.accountId, operation.id).state.protocol.commitment);
      ops.transition(operation.id, 'approved', 'payment_handoff', {
        ...(paired && { state: { protocol: { ...current.state.protocol, paymentRequest: HANDED_TO_WALLET } } }),
        data: { nonceFence, expectedNonce, payloadHash: saved.payloadHash, recheck: final.recheck.evidence.chainMode, commitment: purchaseCommitment(operation), sellerCommitmentWitness: witness, ...(proofStart === undefined ? {} : { proofStart }) } });
      return saved;
    }); } catch (error) {
      if (error?.code !== 'payment_time_too_short') throw error;
      return refusedToHandOut(operation, error); // the time ran out during the reads above
    }
    if (approvalRefusal) {
      const latest = ops.get(operation.accountId, operation.id);
      if (latest.status === 'approved') ops.record(latest.id, 'handoff_refused', { reason: approvalRefusal.code });
      return { operation: latest, payload: null, refused: approvalRefusal.code, refusal: approvalRefusal.text };
    }
    if (coords === null) return { operation: ops.get(operation.accountId, operation.id), payload: null, refused: 'proof_start_unknown', refusal: PROOF_START_UNKNOWN };
    return { operation: ops.get(operation.accountId, operation.id), payload: issued ? coords.payload : null, expectedNonce,
      ...(issued ? { paymentFeeCeilingOs: limit, ...(isTwoSided(operation) && { payLeftMs }) } : {}) };
  }

  // Whether the recovery lookup protocolRecheck uses proves that this handoff's signed bytes never left (decideWalletRelease).
  async function noPaymentIssued(operation) {
    try { return (await protocol.readIssuedPaymentForHandoff(operation)).status === 'none'; } catch { return false; }
  }

  // The one guard of a talked price for the wallet of the page. The payment step makes all its comparisons again under its locks.
  async function talkedPaymentLane(operation, key) {
    const { accountId, id, terms: { network, domain, buyer } } = operation;
    const once = () => {
      if (ops.get(accountId, id).state.protocol.nativePaymentLaneIssued) throw new OperationError('native_payment_already_issued', 'the wallet guard was delivered once; readback only, never resend');
    };
    once();
    if (key !== walletLane({ network, chainIdentity: domain.chainIdentity, address: buyer.wallet })) throw new OperationError('native_payment_lane_held', 'The wallet asked for another payment. Nothing was signed.');
    const result = await rfqPayments.guard(operation);
    if (result.ok) return result.value;
    once();
    if (result.code === 'expired') throw new OperationError('pay_time_over', 'The time to sign this payment is over. The purchase stays open for readback.');
    throw new OperationError('native_payment_lane_held', 'The agreed payment could not be confirmed again, so your wallet was not asked to sign. The purchase stays open for readback.', { reason: result.code });
  }
  // A talked price takes the wallet's answer only if the wallet's own signed copy of that hash is exactly the saved transfer.
  // Another answer pays nothing here. It keeps the payment open, and the saved records still find the real one.
  async function talkedAnswerDiffers(operation, txHash) {
    if (!isRange(operation) || !RECOVERABLE.has(operation.status)) return false;
    const coords = coordinates.get(operation.id);
    if (!coords) return false;
    const hash = canonicalHash(txHash);
    if (coords.reportedTxHash === hash || await savedPaymentHash(operation, coords, hash) === hash) return false;
    ops.record(operation.id, 'wallet_answer_refused', { hashNamed: true, named: hash });
    return true;
  }

  // Wallet result from the portal. A hash is only a pointer for verification.
  async function nativePaymentLane({ operationId, token, key }) {
    assertPurchaseOpen();
    const operation = portalOperation(operationId, token);
    requireInclusionMargin(operation);
    const approval = approvalFor.get(operation.id);
    const talked = isRange(operation);
    if ((talked && !rfqPayment?.handOver) || !usesNativeAgreementPayment(operation) || operation.status !== 'payment_handoff' || !coordinates.get(operation.id)
      || !approval || approval.terms_hash !== operation.termsHash || approval.signer_address !== operation.terms.buyer.wallet) throw new OperationError('native_payment_lane_held', 'a normal approved, one-time native handoff is required; CREATE authority is not payment authority');
    if (talked) return { record: await talkedPaymentLane(operation, key) };
    await assertBoundDomain(operation); await protocolGate(operation, 'wallet-native-lane-read');
    authorizedPortalPurchase(operationId, token);
    return { record: await protocol.readNativePaymentLane(operation, key, paymentOrderKind(operation) ? () => signLeft(operation) : undefined) };
  }
  // Passive readback of a native purchase's wallet lane after its one-time guard was issued, also while held or stopped:
  // the handoff token, the retained proof, the configured chain against the declared binding and the live chain identity
  // are checked before reading the wallet records. The stored proof and history are checked again afterwards.
  async function nativePaymentLaneRead({ operationId, token, key }) {
    const { operation: found } = authorizedPortalPurchase(operationId, token);
    if (!protocol?.available) throw protocolUnavailable(found);
    const read = () => readRetainedNativeLaneProof({ approvalFor: (id) => approvalFor.get(id), ops, coordinates, assertBuyerAccess: protocol.assertBuyerAccess,
      accountId: found.accountId, id: found.id });
    const before = read(), t = before.operation.terms, binding = t.protocol.transportBinding;
    if (t.network !== chain.network || t.domain.chainIdentity !== chain.pinnedIdentity || binding.network !== chain.network || binding.chainIdentity !== chain.pinnedIdentity) {
      throw new OperationError('native_payment_lane_unverified', 'the purchase\'s declared transport binding is not the configured chain; nothing was read');
    }
    await assertBoundDomain(before.operation);
    const record = await protocol.readRetainedNativePaymentLane(before.operation, key);
    assertRetainedProofUnchanged(read, before);
    return { record };
  }
  async function reportWalletResult({ operationId, token, txHash, walletError, walletErrorCode }) {
    if (diagnostic()) assertPurchaseActionsAdmitted();
    const access = authorizedPortalPurchase(operationId, token, 'report');
    let operation = access.elapsed || stopRefusal() ? projectExpiry(access.operation) : expireIfNeeded(access.operation);
    assertAgreementPaymentHeld(operation);
    operation = (await earlierHandoff(operation))?.operation ?? operation;
    const report = async source => {
      const current = authorizedPortalPurchase(operationId, token, 'report');
      const elapsed = access.elapsed || current.elapsed;
      if (await talkedAnswerDiffers(current.operation, txHash)) return { operation: ops.get(operation.accountId, operation.id), verification: { outcome: 'not_matched_yet' } };
      const result = await attachHashAndVerify(current.operation, txHash, source, { attachOnly: elapsed });
      if (!result) throw new OperationError('hash_conflict', 'a different transaction already occupies this purchase');
      // The recover step of a talked price ends its payment record and then leads the order on.
      if (elapsed || isRange(result.operation)) return result;
      // Verification can outlast the link. Return only an authorized readback
      // and leave delivery pending when settlement used the last live moment.
      if (continuesProtocol(result.operation) && authorizedPortalPurchase(operationId, token, 'readback').elapsed) return result;
      return continueProtocol(result);
    };
    if (walletError) {
      // The wallet's error code (portal.js) is the page's word: recorded, and
      // never trusted alone.
      const code = typeof walletErrorCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(walletErrorCode) ? walletErrorCode : null;
      ops.record(operation.id, 'wallet_error', { message: String(walletError).slice(0, 200), ...(code ? { code } : {}), ...(txHash ? { hashNamed: true, txHash: typeof txHash === 'string' ? namedHash(txHash) : undefined } : {}) });
      if (usesNativeAgreementPaymentProfile(operation)) {
        // A cancellation with this handoff's settlement terms appeared after
        // the handoff (one before it is refused there): the operator's source
        // refuses every transfer with those terms at every gate, keeps no such
        // cancellation once it has claimed or sent one, and keeps each
        // refusal of this handoff's exact transfer apart from that record, so
        // a later cancellation that prunes the record does not erase it
        // (nativePaymentRefused). This attempt sent nothing. With no hash
        // reported the purchase stays payment_handoff, so cancelling it ends
        // it, also once its nonce has been used (refusedHandoff).
        if (operation.status === 'payment_handoff' && !txHash) {
          const refused = await protocol.nativePaymentRefused(operation, coordinates.get(operation.id));
          operation = portalOperation(operationId, token, 'report');
          if (refused) {
            ops.record(operation.id, 'handoff_refused', { reason: 'payment_terms_cancelled', gate: refused.refusal?.gate ?? null });
            return { operation, verification: null };
          }
          // The buyer declined, or the payment stopped before its signed bytes were used: the purchase stays payment_handoff.
          // That frees nothing: cancel decides again under the payer's lane lock, and the source then refuses the transfer for
          // good. A purchase that moved on during the lookup, as when its hash arrived, is answered as it is now.
          const neverLeft = await noPaymentIssued(operation);
          operation = portalOperation(operationId, token, 'report');
          if (neverLeft && operation.status === 'payment_handoff') {
            ops.record(operation.id, 'handoff_not_issued', { ...(code ? { code } : {}) });
            return { operation, verification: { outcome: 'no_transaction_reported' } };
          }
        }
        // A talked price stays as handed out: its own proof decides, and only from there.
        if (operation.status === 'payment_handoff' && !isRange(operation)) operation = move(operation, 'payment_uncertain', { reason: 'one-time native wallet delivery returned an error; readback only' });
        if (txHash) return report('portal-wallet-error');
      }
      return { operation, verification: null };
    }
    // The page says the wallet sent the payment, so a hash nobody can read still counts as one that was named (purchaseShowsPayment).
    try { canonicalHash(txHash); } catch (error) {
      if (txHash) ops.record(operation.id, 'wallet_hash_unreadable', { hashNamed: true });
      throw error;
    }
    return report('portal');
  }

  // After a verified transfer observation, a DACS purchase drives its seller
  // claim, evidence and delivery checks. Every retry re-claims the same
  // observed transaction; no step here can send or re-send a payment.
  // A recorded suspension stops the continuation: the readback stands, and only an explicit request naming it resumes.
  // A re-hold or a host stop seen by the continuation suspends the purchase, whether or not work is queued; a binding
  // failure while admitted is not a re-hold.
  // While the host is stopped a call that names no suspension suspends the purchase, returns the readback and starts nothing;
  // one that names a suspension is refused and leaves that suspension, with its id, as it was.
  async function continueAlternateDelivery(result) {
    const alt = alternatePaymentOf(result.operation);
    if (!alt?.eligible || alt.delivery || typeof protocol?.readAlternateDelivery !== 'function') return result;
    if (alternateHashUsedElsewhere({ db, operationId: result.operation.id, txHash: alt.txHash })) return result;
    if (stopRefusal()) return result;
    const next = await protocol.readAlternateDelivery(result.operation, coordinates.get(result.operation.id), alt);
    if (next === result.operation) return result;
    const fields = alternatePaymentFields(next, coordinates.get(next.id)?.reportedTxHash);
    return { ...result, operation: next, ...(result.verification ? { verification: { ...result.verification, ...(fields ?? {}) } } : {}) };
  }

  async function continueProtocol(result, resumeSuspensionId) {
    if (result.verification?.reason === 'payment_result_unproven') return result;
    const operation = result.operation;
    if (isTwoSided(operation) && operation.status === 'settled_verified' && usesNativeAgreementPayment(operation)) {
      const coords = coordinates.get(operation.id);
      if (!confirmedPayment(operation, coords)) {
        const held = !restart || !purchaseActionsAdmitted() || stopRefusal() ? operation : transaction(db, () => {
          // A suspension can change without advancing the progress generation checked by the save.
          const stored = ops.get(operation.accountId, operation.id);
          const suspension = stored?.state?.protocol?.sellerSuspension;
          if (suspension && (!resumeSuspensionId || suspension.id !== resumeSuspensionId)) return stored;
          try { return restart.holdChangedApproval(operation, coords); } catch (error) {
            if (error instanceof StaleProtocolCheck) return ops.get(operation.accountId, operation.id);
            if (isHostStopRefusal(error) || (error?.code === 'profile_not_admitted' && !purchaseActionsAdmitted())) return stored;
            throw error;
          }
        });
        return { ...result, operation: held, verification: { outcome: 'not_matched_yet' } };
      }
    }
    // A closed purchase continues nothing, but the Agreement CREATE it claimed may still need its one readback.
    if (!continuesProtocol(operation)) {
      if (alternatePaymentOf(operation)?.eligible && !alternatePaymentOf(operation)?.delivery) return continueAlternateDelivery(result);
      return protocol?.available && createReadbackDue(operation) ? { ...result, operation: await protocol.recheck(operation, coordinates.get(operation.id)) } : result;
    }
    const stored = ops.get(operation.accountId, operation.id);
    // A suspended purchase whose sent resume has no answer goes on to the protocol, which reads that resume back from the chain. So does
    // a withdrawn one whose claimed Agreement CREATE is not read back yet; that read resumes nothing.
    if (stored?.state?.protocol?.sellerSuspension && !resumeSuspensionId && !resumeReadbackDue(stored, now())
      && !createReadbackDue(stored, withdrawnAt.get(stored.id).withdrawn_at !== null)) return { ...result, operation: stored };
    try { hostStop.assert(); } catch (refusal) {
      if (resumeSuspensionId) throw refusal;
      suspendPurchase(stored, refusal);
      return { ...result, operation: ops.get(operation.accountId, operation.id) ?? operation };
    }
    let advanced;
    try { advanced = await protocol.recheck(operation, coordinates.get(operation.id), { resumeSuspensionId }); } catch (error) {
      if ((error?.code === 'profile_not_admitted' && !purchaseActionsAdmitted()) || isHostStopRefusal(error)) suspendPurchase(stored, error);
      throw error;
    }
    return { ...result, operation: advanced };
  }

  // Whether continueProtocol has work for `operation`: a protocol purchase at agreement_pending or settled_verified.
  function continuesProtocol(operation) {
    return Boolean(operation.terms.protocol && protocol?.available)
      && (operation.status === 'settled_verified' || operation.status === 'agreement_pending');
  }

  // verifyDeal while the host is stopped: where the continuation would run it records the purchase's suspension, then
  // returns the stored row with expiry projected, unsaved. A failed suspension write rejects with the stop's refusal,
  // which carries the write's error as details.suspensionWriteError, and returns no readback.
  function stoppedReadback(found, refusal) {
    if (continuesProtocol(projectExpiry(found))) suspendPurchase(ops.get(found.accountId, found.id), refusal);
    if (refusal.details?.suspensionWriteError) throw refusal;
    const stored = ops.get(found.accountId, found.id) ?? found;
    return { operation: projectExpiry(stored), verification: { outcome: 'readback_only', reason: refusal.code } };
  }

  // Records a refusal as the stored purchase's suspension; a purchase already suspended keeps its own. A failed write does
  // not replace the refusal: its error is kept as `refusal.details.suspensionWriteError`, and the refusal's own cause is left as it was.
  function suspendPurchase(stored, refusal) {
    if (!stored?.state?.protocol) return;
    try { createSellerRequestRecords({ db, ops, transaction, holder: { get: () => stored, set() {} }, now, hostStop }).suspend(refusal.code); } catch (cause) {
      refusal.details = { ...refusal.details, suspensionWriteError: cause };
    }
  }

  // Only a live link can resume seller work, so only a live link can record a suspension.
  // Cancel authenticates by account. Other actions name no stored purchase.
  function requestedPurchase(action, request) {
    if (TOKEN_ACTIONS.has(action)) return handoffPurchase(request?.operationId, request?.token).operation;
    if (action === 'cancel') return ownedPurchase(request?.accountId, request?.operationId);
    return undefined;
  }

  // A host stop that refuses a service action suspends the purchase its request names, whether or not work is queued,
  // as the continuation does, so only protocolRecheck with resumeSuspensionId continues it. A request that does not
  // authenticate for that action records nothing, and a purchase already suspended keeps its suspension and id.
  function suspendOnStopRefusal(action, request, refusal) {
    let stored;
    try {
      const found = requestedPurchase(action, request);
      if (!found) return;
      stored = ops.get(found.accountId, found.id);
    } catch { return; }
    if (stored?.terms?.protocol && !stored.state?.protocol?.sellerSuspension) suspendPurchase(stored, refusal);
  }
  const namedHash = value => HASH_TEXT.exec(String(value ?? '').trim())?.[1].toLowerCase();
  function canonicalHash(value) {
    const hash = namedHash(value);
    if (!hash) throw new OperationError('invalid_tx_hash', 'transaction hash must be 32-byte hex');
    return hash;
  }

  const getRow = (accountId, id) => ops.get(accountId, id);
  const getForCancel = (accountId, id) => storeCall(() => getRow(accountId, id));
  const coordsForCancel = id => storeCall(() => coordinates.get(id));

  // CAS transition that tolerates a concurrent caller having already moved
  // the operation (returns the current state instead of throwing).
  function move(operation, toStatus, data, get = getRow) {
    if (isTwoSided(operation) && (toStatus === 'terms_changed' || toStatus === 'cancelled') && !PAID_STATUSES.has(operation.status)) {
      return transaction(db, () => {
        const current = get(operation.accountId, operation.id);
        if (current.status !== operation.status || paymentHeld(current)) return current;
        requireUnpaid(provenUnpaid, current);
        return ops.transition(current.id, current.status, toStatus, { data });
      });
    }
    if (operation.status === toStatus) return get(operation.accountId, operation.id);
    if (toStatus === 'terms_changed') assertPurchaseOpen();
    try {
      return ops.transition(operation.id, operation.status, toStatus, { data });
    } catch (error) {
      if (error instanceof OperationError && error.code === 'invalid_state') return get(operation.accountId, operation.id);
      throw error;
    }
  }

  async function inspectSavedPayment(operation, coords, expectedHash) {
    const payloadIntact = payloadHash(coords.payload) === coords.payloadHash;
    try {
      const issued = await protocol.readIssuedPaymentForHandoff(operation, { expectedHash });
      const tx = issued?.signedTransaction;
      if (issued?.status === 'issued' && tx.hash === issued.hash && payloadIntact
        && await nativePayloadDigest(tx.content) === await nativePayloadDigest(coords.payload.content)) {
        return { issuedHash: canonicalHash(tx.hash), savedMismatch: false };
      }
      return { issuedHash: null, savedMismatch: !payloadIntact || issued?.status === 'issued' };
    } catch {
      return { issuedHash: null, savedMismatch: !payloadIntact };
    }
  }
  const savedPaymentHash = async (operation, coords, expectedHash) => (await inspectSavedPayment(operation, coords, expectedHash)).issuedHash;

  const replacementConflict = () => new OperationError('hash_conflict', 'The saved payment is not verified for this replacement. Keep the purchase open and check again.');
  const settledElsewhere = () => new OperationError('hash_conflict', 'this transaction already settled another operation');
  function requireOwnHash({ id }, hash, firstReport = false) {
    const owner = coordinates.verifiedOwnerOf(hash);
    const named = namedElsewhere.get({ id, hash });
    // A first report of an already settled transfer can be read as a mismatch. It can never replace a pointer or settle here.
    if (owner && owner !== id) {
      if (firstReport) return;
      throw settledElsewhere();
    }
    if (named) throw replacementConflict();
  }
  function hashTransaction(operation, hash, write, firstReport = false) {
    try {
      return transaction(db, () => {
        if (isTwoSided(operation)) requireOwnHash(operation, hash, firstReport);
        return write();
      });
    } catch (error) {
      if (isTwoSided(operation) && isUniqueViolation(error)) throw settledElsewhere();
      throw error;
    }
  }
  // Runs only inside the transaction that also decides the settlement (verifySettlement).
  function replaceReport(operation, { hash, pointer, source, unplaced }) {
    hashTransaction(operation, hash, () => {
      const current = ops.get(operation.accountId, operation.id);
      if (!isDeepStrictEqual(current, operation) || !isDeepStrictEqual(coordinates.get(operation.id), pointer)) throw replacementConflict();
      if (!coordinates.replaceUnobservedHash(operation.id, hash)
        && !(unplaced && coordinates.replaceUnplacedHash(operation.id, hash))) throw replacementConflict();
      ops.record(operation.id, 'reported_hash_replaced', { txHash: hash, previous: pointer.reportedTxHash, source });
      if (['payment_handoff', 'payment_uncertain'].includes(current.status)) move(current, 'broadcast_reported', { txHash: hash, source });
    });
  }
  // attachOnly (the portal's automatic report): the hash is attached only
  // where none is recorded, atomically; a recorded pointer is never replaced
  // and null is returned so the caller reads that pointer back instead.
  async function attachHashAndVerify(operation, rawHash, source, { attachOnly = false, handout } = {}) {
    const hash = canonicalHash(rawHash);
    if (operation.status === 'settled_verified') {
      const coords = coordinates.get(operation.id);
      if (coords.reportedTxHash !== hash && attachOnly) return null;
      if (coords.reportedTxHash !== hash) throw new OperationError('hash_conflict', 'this purchase already settled with a different transaction');
      return verifySettlement(operation, false, handout);
    }
    if (!['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'cancelled'].includes(operation.status)) {
      throw new OperationError('invalid_state', `purchase is ${operation.status}; there is no transaction to verify`);
    }
    const pointer = coordinates.get(operation.id);
    const missing = missingPayment(operation, pointer);
    if (missing) throw missingError(missing);
    if (!pointer) throw new OperationError('invalid_state', 'nothing was handed to the wallet for this purchase');
    const previous = pointer.reportedTxHash ?? pointer.observation?.txHash;
    if (isTwoSided(operation) && pointer.reportedTxHash !== hash) {
      if (attachOnly && pointer.reportedTxHash) return null;
      if (pointer.verifiedAt !== null || (previous && previous !== hash && await savedPaymentHash(operation, pointer, hash) !== hash)) throw replacementConflict();
      // Keep the reported hash during readback. A signed but unconfirmed payment cannot displace it.
      if (pointer.reportedTxHash) {
        if (!['portal', 'portal-wallet-error', 'verify_deal'].includes(source)) throw replacementConflict();
        const { buyer, seller, price } = operation.terms;
        const paid = await paymentRead(operation, async ({ signal }) => {
          await assertBoundDomain(operation, { signal });
          return passiveSlotTransfer(hash, { wallet: buyer.wallet, nonce: pointer.expectedNonce, signal });
        }).catch(error => {
          if (admissionRefused(error) || isHostStopRefusal(error)) throw error;
          return null;
        });
        if (paid?.sourceDisposition !== 'included' || !same(paid.payee, seller.payee) || paid.amountOs !== price.amountOs) throw replacementConflict();
      }
      const unplaced = pointer.reportedTxHash && pointer.observation?.slotConsumed && await readsAsOwnTransfer(operation, hash);
      if (pointer.reportedTxHash) return verifySettlement(operation, false, handout, { hash, pointer, source, unplaced });
      hashTransaction(operation, hash, () => {
        if (!isDeepStrictEqual(ops.get(operation.accountId, operation.id), operation)
          || !isDeepStrictEqual(coordinates.get(operation.id), pointer)
          || !coordinates.reportHash(operation.id, hash)) throw replacementConflict();
      }, !previous && !attachOnly);
    } else if (!coordinates.reportHash(operation.id, hash)) {
      if (attachOnly) return null;
      if (isTwoSided(operation)) throw replacementConflict();
      if (!coordinates.replaceUnobservedHash(operation.id, hash)
        && !(await readsAsOwnTransfer(operation, hash) && coordinates.replaceUnplacedHash(operation.id, hash))) {
        throw new OperationError('hash_conflict', 'a different transaction already occupies or settled this purchase');
      }
      ops.record(operation.id, 'reported_hash_replaced', { txHash: hash, source });
    }
    let current = operation;
    if (current.status === 'payment_handoff' || current.status === 'payment_uncertain') {
      current = move(current, 'broadcast_reported', { txHash: hash, source });
    }
    return verifySettlement(current, false, handout);
  }

  const same = (observed, expected) => {
    try {
      return normalizeDemosAddress(observed) === normalizeDemosAddress(expected);
    } catch {
      return false;
    }
  };
  // The purchase through which a transaction of this buyer's wallet at `nonce` was recorded on this purchase's network, if any.
  const recordedNumberUse = (operation, nonce) => coordinates.walletConsumedSenderNonce(operation.terms.buyer.wallet, operation.terms.network, nonce)
    .find(({ operationId }) => sameDomain(ops.get(operation.accountId, operationId)?.terms.domain, operation.terms.domain));

  // True only when the body names the block its observation names: a missing or different number places the transaction nowhere.
  const blockAgrees = (body, seen) => Number.isSafeInteger(body?.blockNumber) && body.blockNumber === seen.blockNumber;
  // True only when the canonical body read back for a nonce slot is that slot's own confirmed transaction: its hash is the slot's hash,
  // its block is the observed one, its payer (settlement's reading: the account address) is the wallet and the observed payer, and its
  // nonce is the slot's. An observation that is not of a transfer (invalid) names no payer.
  function slotBodyAgrees(body, seen, { hash, wallet, nonce }) {
    let bodyHash = null;
    try {
      if (typeof body?.hash === 'string') bodyHash = canonicalHash(body.hash);
    } catch {
      return false;
    }
    const content = body?.content ?? {};
    return bodyHash === hash && body.status === 'confirmed' && blockAgrees(body, seen) && same(content.from_ed25519_address, wallet)
      && (seen.status === 'invalid' || (seen.execution === 'executed' && seen.nonce === nonce && same(seen.payer, wallet))) && nodeProjectedNonce(content.nonce) === nonce;
  }
  const readableAddress = (value) => {
    try {
      normalizeDemosAddress(value);
      return true;
    } catch {
      return false;
    }
  };

  // A reported hash is a pointer. It can only close the purchase (settled,
  // mismatched or failed) once the configured RPC, still reporting the bound
  // network, shows that transaction occupies this purchase's nonce slot: sent
  // by the approved buyer wallet with the pre-saved expected nonce. Any other
  // transaction is rejected as a pointer and the purchase stays unresolved, so
  // a wrong hash can never enable a re-payment. A match is tuple-only and one
  // node's view (OBSERVATION_LIMITS), recorded as such.
  function recordObservation(...args) {
    if (!coordinates.recordObservation(...args)) throw new OperationError('stale_readback', 'the retained purchase pointer changed; observation was not saved');
  }

  const nativeResolutionAvailable = () => protocol?.nativePaymentReadbackAvailable !== false && typeof protocol?.nativePaymentSuperseded === 'function';
  const nativeResolutionHelp = nextStep => nativeResolutionAvailable() ? { nextStep } : {
    nativeReadback: 'unavailable',
    nextStep: 'Native source reconciliation is unavailable in this host. Reconcile the retained journal in the original qualified host.',
  };

  async function resolveNativeSupersession(operation) {
    if (!usesNativeAgreementPaymentProfile(operation) || operation.status !== 'superseded') return true;
    const coords = coordinates.get(operation.id);
    if (coords?.observation?.nativeLaneResolved === true) return true;
    if (!nativeResolutionAvailable()) return false;
    const owner = ops.get(operation.accountId, coords?.observation?.supersededBy);
    const settled = owner && coordinates.get(owner.id);
    try {
      if (owner?.status !== 'settled_verified' || !settled?.verifiedAt || settled.reportedTxHash !== coords.observation.txHash
        || settled.from !== coords.from || settled.network !== coords.network || settled.expectedNonce !== coords.expectedNonce || !sameDomain(owner.terms.domain, operation.terms.domain)) {
        throw new OperationError('invalid_state', 'native supersession lacks the matching settled nonce owner');
      }
      if (!await keptPaymentsEnded(operation, coords, coords.observation)
        || !await protocol?.nativePaymentSuperseded?.(operation, coords)) throw new OperationError('native_lane_unresolved', 'the source intent could not be resolved');
      transaction(db, () => {
        const saved = coordinates.get(operation.id);
        const current = ops.get(operation.accountId, operation.id);
        const currentOwner = ops.get(operation.accountId, owner.id);
        const currentSettled = coordinates.get(owner.id);
        if (current?.status !== 'superseded' || saved?.reportedTxHash !== coords.reportedTxHash
          || saved?.observation?.supersededBy !== owner.id || saved.observation.txHash !== coords.observation.txHash
          || currentOwner?.status !== 'settled_verified' || !currentSettled?.verifiedAt
          || currentSettled.reportedTxHash !== saved.observation.txHash
          || currentSettled.from !== saved.from || currentSettled.network !== saved.network
          || currentSettled.expectedNonce !== saved.expectedNonce || !sameDomain(currentOwner.terms.domain, current.terms.domain)) {
          throw new OperationError('native_lane_unresolved', 'the retained pointer or settled nonce owner changed during source reconciliation');
        }
        if (saved.observation.nativeLaneResolved === true) return;
        recordObservation(operation.id, { ...saved.observation, nativeLaneResolved: true }, false, saved.reportedTxHash);
        ops.record(operation.id, 'native_supersession_resolved', { supersededBy: owner.id, txHash: saved.observation.txHash });
      });
      return true;
    } catch (error) {
      if (admissionRefused(error)) throw error;
      transaction(db, () => {
        const pending = ops.history(operation.id).findLast((event) => event.type === 'native_supersession_pending');
        if (pending?.data.reason !== error.message) ops.record(operation.id, 'native_supersession_pending', { reason: error.message });
      });
      return false;
    }
  }

  // Native purchases still reserving a settled purchase's nonce: a
  // settlement leaves them open (verifySettlement).
  const nativeNonceCompetitors = (operation, coords) => operation.status !== 'settled_verified' ? [] : coordinates.unresolvedForSender(coords.from, operation.id, BLOCKS_PURCHASE).flatMap((pending) => {
    const other = ops.get(operation.accountId, pending.operationId), reservation = coordinates.get(pending.operationId);
    return other?.kind === 'purchase' && usesNativeAgreementPaymentProfile(other) && BLOCKS_PURCHASE.includes(other.status) && reservation.from === coords.from && reservation.network === coords.network
      && reservation.expectedNonce === coords.expectedNonce && sameDomain(other.terms.domain, operation.terms.domain) ? [{ other, reservation }] : [];
  });

  // The source must prove its kept payments over. A reported hash needs coverage too.
  const keptPaymentEnds = (operation, coords, seen) => protocol?.nativeIntentsSupersededBy?.(operation, { ...coords, observation: seen });
  const coversReport = (ends, coords, seen) => Array.isArray(ends) && ends.length > 0
    && (coords.reportedTxHash === null || coords.reportedTxHash === seen.txHash || ends.includes(coords.reportedTxHash));
  const keptPaymentsEnded = async (operation, coords, seen) => coversReport(await keptPaymentEnds(operation, coords, seen), coords, seen);
  async function resolveNativeNonceConsumption(operation) {
    const coords = coordinates.get(operation.id), resolved = coords?.observation?.nativeNonceResolved === true;
    if (resolved && nativeNonceCompetitors(operation, coords).length === 0) return true;
    if (!nativeResolutionAvailable()) return resolved;
    try {
      if (!['settled_verified', 'payment_mismatch'].includes(operation.status) || coords?.observation?.slotConsumed !== true || coords.observation.txHash !== coords.reportedTxHash) {
        throw new OperationError('invalid_state', 'native nonce reconciliation lacks this purchase\'s confirmed slot');
      }
      // A replacement settles from a passive read. The wallet's journal records the payment here, also after a restart.
      if (!resolved && coords.observation.replacedTxHash) {
        const { observation: seen } = await readTransfer(operation, coords.reportedTxHash);
        if (seen.status !== 'included' || seen.sourceDisposition === 'failed') throw new OperationError('native_lane_unresolved', 'the settled payment could not be read back');
      }
      if (!await protocol?.nativePaymentSuperseded?.(operation, coords)) throw new OperationError('native_lane_unresolved', 'the source intent could not be resolved');
      const ended = new Map();
      for (const { other, reservation } of nativeNonceCompetitors(operation, coords)) {
        const hashes = await keptPaymentEnds(other, reservation, coords.observation);
        if (coversReport(hashes, reservation, coords.observation)) ended.set(other.id, hashes);
      }
      transaction(db, () => {
        for (const { other, reservation } of nativeNonceCompetitors(operation, coords)) {
          if (!coversReport(ended.get(other.id), reservation, coords.observation)) continue;
          recordObservation(other.id, { ...coords.observation, supersededBy: operation.id, nativeLaneResolved: true }, false, reservation.reportedTxHash);
          ops.transition(other.id, other.status, 'superseded', { data: { supersededBy: operation.id, txHash: coords.reportedTxHash } });
          ops.record(other.id, 'native_supersession_resolved', { supersededBy: operation.id, txHash: coords.reportedTxHash });
        }
        if (coordinates.get(operation.id).observation.nativeNonceResolved === true) return;
        coordinates.markNativeNonceResolved(operation.id);
        ops.record(operation.id, 'native_nonce_resolved', { txHash: coords.reportedTxHash });
      });
      return true;
    } catch (error) {
      if (resolved) return true;
      if (admissionRefused(error)) throw error;
      transaction(db, () => {
        const pending = ops.history(operation.id).findLast((event) => event.type === 'native_nonce_pending');
        if (pending?.data.reason !== error.message) ops.record(operation.id, 'native_nonce_pending', { reason: error.message });
      });
      return false;
    }
  }

  async function withNativeNonceResolution(result) {
    if (!usesNativeAgreementPaymentProfile(result.operation)) return result;
    const resolved = await resolveNativeNonceConsumption(result.operation);
    return { ...result, verification: { ...result.verification, nativeNonceResolved: resolved, ...(!resolved ? nativeResolutionHelp('Retry verify_deal on this purchase to finish releasing other retained native source intents at its nonce.') : {}) } };
  }

  async function finishNativeSupersessions(operation) {
    for (const pending of coordinates.unresolvedForSender(operation.terms.buyer.wallet, operation.id, ['superseded'])) {
      const evidence = coordinates.get(pending.operationId).observation;
      if (evidence?.supersededBy !== operation.id || evidence.nativeLaneResolved === true) continue;
      const other = ops.get(operation.accountId, pending.operationId);
      if (other) await resolveNativeSupersession(other);
    }
  }

  // Project only own data fields: never enumerate host data or invoke its hooks.
  // The same bounded, frozen record supplies both the decision and retention.
  function transferObservationRecord(value, hash) {
    const invalid = reason => Object.freeze({ status: 'malformed', reason });
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('chain observation must be an object');
    const fields = {};
    try {
      for (const name of ['status', 'reason', 'txHash', 'payer', 'payee', 'amountOs', 'blockNumber', 'includedAt', 'sourceDisposition', 'execution', 'nonce', 'totalDebitOs']) {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor) continue;
        if (!Object.hasOwn(descriptor, 'value')) return invalid(`chain observation ${name} must be a data field`);
        const field = descriptor.value;
        if (field !== undefined && !['string', 'number'].includes(typeof field)) return invalid(`chain observation ${name} must be primitive text or a number`);
        fields[name] = field;
      }
    } catch { return invalid('chain observation fields are unreadable'); }
    const { status, reason, txHash, payer, payee, amountOs, blockNumber, includedAt, sourceDisposition } = fields;
    if (!['included', 'pending', 'not-found', 'failed', 'invalid', 'unavailable'].includes(status)) return invalid('chain observation status is unsupported');
    if (Object.hasOwn(fields, 'reason') && typeof reason !== 'string') return invalid('chain observation reason must be text');
    if (Object.hasOwn(fields, 'sourceDisposition') && !['included', 'failed'].includes(sourceDisposition)) return invalid('chain observation sourceDisposition must be included or failed');
    const record = { status, ...(reason === undefined ? {} : { reason: reason.slice(0, MAX_OBSERVATION_REASON_LENGTH) }) };
    if (status === 'included') {
      if (typeof amountOs !== 'string' || amountOs.length > OS_DIGITS_MAX || !OS_INTEGER.test(amountOs)) return invalid('included amountOs must be canonical decimal OS text');
      if ([payer, payee].some(address => typeof address !== 'string' || address.length > MAX_TRANSFER_IDENTIFIER_LENGTH || !readableAddress(address))) return invalid('included payer and payee must be readable Demos addresses');
      if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) return invalid('included blockNumber must be a nonnegative safe integer');
      if (Object.hasOwn(fields, 'includedAt') && !validIncludedAt(includedAt)) return invalid('included includedAt must be valid nonnegative integer epoch milliseconds');
      if (typeof txHash !== 'string' || txHash.length > MAX_TRANSFER_IDENTIFIER_LENGTH || !HASH_TEXT.test(txHash)) return invalid('included txHash must be a transaction hash');
      if (canonicalHash(txHash) !== hash) return invalid('included txHash differs from the requested hash');
      if (fields.execution !== undefined) {
        if (fields.execution !== 'executed' || !Number.isSafeInteger(fields.nonce) || nodeProjectedNonce(fields.nonce) === null) return invalid('execution requires a validated nonce');
        Object.assign(record, { execution: fields.execution, nonce: fields.nonce });
      }
      if (fields.totalDebitOs !== undefined) {
        if (typeof fields.totalDebitOs !== 'string' || !OS_INTEGER.test(fields.totalDebitOs)) return invalid('totalDebitOs must be canonical decimal OS text');
        record.totalDebitOs = fields.totalDebitOs;
      }
      Object.assign(record, { txHash, payer, payee, amountOs, blockNumber },
        Object.hasOwn(fields, 'includedAt') ? { includedAt } : {},
        Object.hasOwn(fields, 'sourceDisposition') ? { sourceDisposition } : {});
    } else if (status === 'invalid' && Number.isSafeInteger(blockNumber) && blockNumber >= 0) record.blockNumber = blockNumber;
    return Object.freeze(record);
  }

  async function diagnosticReadback(operation, rawHash, signal) {
    operation = projectExpiry(operation);
    const hash = coordinates.get(operation.id)?.reportedTxHash;
    if (rawHash != null && canonicalHash(rawHash) !== hash) {
      throw new OperationError('invalid_state', 'diagnostic readback only accepts the recorded transaction hash',
        hash == null ? { reason: 'no_recorded_payment_hash' } : undefined);
    }
    let observation = null;
    if (hash) {
      try {
        observation = await raceWithDeadline(async options => {
          // The reader first: a chain without one is a configuration fault, which an unreachable node must not hide.
          const observe = chain.observePassiveTransfer;
          if (typeof observe !== 'function') throw new OperationError('passive_reader_unavailable', 'diagnostics require a passive chain reader');
          await assertBoundDomain(operation, options);
          options.signal.throwIfAborted();
          const value = await observe.call(chain, hash, { ...options, allowUnretained: !usesNativeAgreementPaymentProfile(operation) });
          options.signal.throwIfAborted();
          // Retain only bounded primitive contract fields. Never traverse or
          // serialize arbitrary host extension objects or collections.
          if (!value || typeof value !== 'object' || Array.isArray(value)) return transferObservationRecord(value, hash);
          const projected = {};
          for (const key of transferDiagnosticFields) {
            const field = value[key];
            if (field === undefined) continue;
            if ((!['string', 'number', 'boolean'].includes(typeof field) && field !== null)
              || (typeof field === 'string' && key !== 'reason' && field.length > 1024)) {
              return { status: 'malformed', reason: 'host observation field exceeds its bounded primitive contract' };
            }
            projected[key] = key === 'reason' && typeof field === 'string' ? field.slice(0, 240) : field;
          }
          return transferObservationRecord(projected, hash);
        }, { timeoutMs: chainReadTimeoutMs, signal });
      } catch (error) {
        observation = { status: 'unavailable', reason: String(error?.message ?? error).slice(0, 240),
          ...(typeof error?.kind === 'string' && error.kind.length <= 64 ? { kind: error.kind } : {}),
          ...(typeof error?.code === 'string' && error.code.length <= 64 ? { code: error.code } : {}) };
      }
    }
    return projectDiagnostic({ operation: projectDiagnosticOperation(operation), verification: { outcome: 'readback_only', authority: 'unqualified_host',
      observation, termsMatch: observation?.status === 'included'
        && (!Object.hasOwn(observation, 'sourceDisposition') || observation.sourceDisposition === 'included')
        ? same(observation.payer, operation.terms.buyer.wallet) && same(observation.payee, operation.terms.seller.payee) && observation.amountOs === operation.terms.price.amountOs
        : null, ...OBSERVATION_LIMITS } });
  }

  const passiveNotFound = () => new OperationError('not_found', 'purchase not found for this account');
  // A request with only `keys` as members, then its two ids, then its signal. The answer is its `timeoutMs`, which counts only as
  // an own enumerable value.
  function assertPassiveRequest(request, keys) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some((key) => !keys.has(key))) throw new TypeError('passive_request_invalid');
    const timeoutMs = Object.getOwnPropertyDescriptor(request, 'timeoutMs');
    if (timeoutMs ? (!Object.hasOwn(timeoutMs, 'value') || !timeoutMs.enumerable) : 'timeoutMs' in request) throw new TypeError('passive_request_invalid');
    const { accountId, operationId, signal } = request;
    if (typeof accountId !== 'string' || !accountId || typeof operationId !== 'string' || !operationId) throw passiveNotFound();
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('passive_request_invalid');
    return timeoutMs?.value;
  }
  // The purchase a passive stage read answers for, with no chain read: `accounts` is this package's local account for `accountId`, whose
  // one wallet is the purchase's buyer wallet, and the protocol's buyer access holds (its refusal propagates). Else not_found.
  function passiveOwner(accountId, operationId) {
    if (!isLocalPurchaseAccount(accounts) || accounts.accountId !== accountId) throw passiveNotFound();
    const operation = ops.get(accountId, operationId);
    if (!operation || operation.kind !== 'purchase' || operation.accountId !== accountId || operation.id !== operationId) throw passiveNotFound();
    const wallets = accounts.listWallets(accountId);
    if (wallets.length !== 1 || wallets[0].address !== operation.terms.buyer.wallet) throw passiveNotFound();
    requireRangeCheck(operation);
    protocol?.assertBuyerAccess?.(operation.terms.buyer.wallet, operation);
    return operation;
  }

  // True when the body names the observed OS amount: a native send by its own amount with content.amount (readNativeSendAmount), and a
  // body that carries no send arguments by content.amount alone, as OS text or an OS number.
  function slotBodyAmountAgrees(content, amountOs) {
    const projected = content?.amount;
    const args = content?.type === 'native' && Array.isArray(content.data) && content.data[0] === 'native' ? content.data[1]?.args : undefined;
    if (args === undefined) return projected === amountOs || (Number.isSafeInteger(projected) && String(projected) === amountOs);
    if (!Array.isArray(args) || args.length !== 2) return false;
    const amount = readNativeSendAmount(projected, args[1]);
    return amount.status === 'readable' && amount.amountOs === amountOs;
  }

  // A failed transaction is a purchase's own only when it sends the approved price to the seller's payee and no other operation names
  // its hash. A failed one uses no nonce, so payer and nonce fit the wallet's next payment too. null for content that cannot be read.
  function failedAsOwn({ id, terms }, hash, content, readStore) {
    const [label, call] = Array.isArray(content.data) ? content.data : [], { nativeOperation: name, args } = call ?? {};
    if (typeof content.type !== 'string') return null;
    if (content.type !== 'native') return false;
    if (label !== 'native' || typeof name !== 'string') return null;
    if (name !== 'send') return false;
    if (!Array.isArray(args) || args.length !== 2 || ![content.to, args[0]].every(readableAddress) || readNativeSendAmount(content.amount, args[1]).status !== 'readable') return null;
    return same(content.to, terms.seller.payee) && same(args[0], terms.seller.payee) && slotBodyAmountAgrees(content, terms.price.amountOs)
      && !readStore(() => namedElsewhere.get({ hash, id }));
  }

  // The included transfer `hash`, read passively or given as `observation`, when its canonical body is the wallet's confirmed
  // transaction at `nonce`, in the observed block, paying the observed payee and amount; null otherwise.
  async function passiveSlotTransfer(hash, { wallet, nonce, allowUnretained, signal, observation }) {
    signal.throwIfAborted();
    observation ??= await chain.observePassiveTransfer(hash, { signal, allowUnretained });
    const seen = transferObservationRecord(observation, hash);
    if (seen.status !== 'included') return null;
    signal.throwIfAborted();
    const body = observedTransaction(observation);
    // Corroborate a retained transfer before reporting its hash, just as at settlement.
    if (body && !allowUnretained && !isDeepStrictEqual(await chain.getTransaction(hash, { signal }), body)) return null;
    return slotBodyAgrees(body, seen, { hash, wallet, nonce }) && same(body.content.to, seen.payee) && slotBodyAmountAgrees(body.content, seen.amountOs) ? seen : null;
  }

  const broadcastWindow = retainedPaymentWindow(protocol, { retainedRows, coordinates, ops, namedElsewhere, sameTransferElsewhere, move,
    atomic: work => transaction(db, work) });
  function retainedRows(accountId, operationId) {
    let proof = null;
    try {
      proof = readRetainedNativeLaneProof({ approvalFor: (id) => approvalFor.get(id), ops, coordinates, assertBuyerAccess: protocol?.assertBuyerAccess, accountId, id: operationId, statuses: [...RECOVERABLE] }).snapshot;
    } catch { /* no approved handoff whose every record holds: there is no proof */ }
    return { proof, snapshot: canonicalize({ operation: ops.get(accountId, operationId) ?? null, coords: coordinates.get(operationId) ?? null, proof }) };
  }

  // The payment stage's decisive answer, or null. `verified` needs this purchase's own transfer: the exact signed one the wallet's journal
  // kept for its saved payload, or the reported one (a native payment also its retained signed transfer). The first needs the retained
  // `proof` or a settlement from that journal. It is never `unused`: another transaction at the reserved nonce does not show that.
  async function passivePaymentRead(operation, { signal }, proof) {
    const t = operation.terms, coords = coordinates.get(operation.id), wallet = t.buyer.wallet;
    if (!coords || !same(coords.from, wallet) || !same(coords.target, t.seller.payee) || coords.amountOs !== t.price.amountOs || coords.network !== t.network) return null;
    const { chainIdentity } = await assertBoundDomain(operation, { signal });
    signal.throwIfAborted();
    const nonce = coords.expectedNonce, pays = (seen) => same(seen.payee, t.seller.payee) && seen.amountOs === t.price.amountOs;
    const native = usesNativeAgreementPaymentProfile(operation), saved = coords.reportedTxHash ? canonicalHash(coords.reportedTxHash) : null;
    const recovered = native && saved !== null && attachSource(ops.history(operation.id), saved) === RECOVERED_SOURCE;
    const unsettled = operation.status !== 'settled_verified';
    // Asked by the saved payload, never by a hash: while the proof holds, or for the hash this purchase settled from the same journal.
    if (native && typeof chain.observeRetainedTransfer === 'function'
      && ((proof !== null && (saved === null || recovered)) || (!unsettled && Boolean(coords.verifiedAt) && recovered))) {
      let observation = null;
      try { observation = await chain.observeRetainedTransfer({ from: coords.from, payload: coords.payload }, { signal }); } catch { signal.throwIfAborted(); }
      if (observation?.status === 'included') {
        const hash = canonicalHash(observation.txHash);
        const seen = saved === null || saved === hash ? await passiveSlotTransfer(hash, { wallet, nonce, signal, observation }) : null;
        if (seen && pays(seen) && seen.sourceDisposition === 'included') return { status: 'verified', evidence: { txHash: hash, nonce, chainIdentity } };
      }
    }
    if (typeof chain.observePassiveTransfer !== 'function') return null;
    // An unsettled hash recovered from the journal counts only through the read above, which compares the whole saved payload.
    if (saved !== null && !(unsettled && recovered)) {
      const hash = saved;
      const seen = await passiveSlotTransfer(hash, { wallet, nonce, allowUnretained: !native, signal });
      const disposed = Object.hasOwn(seen ?? {}, 'sourceDisposition') ? seen.sourceDisposition === 'included' : !native;
      if (seen && pays(seen) && disposed) return { status: 'verified', evidence: { txHash: hash, nonce, chainIdentity } };
    }
    signal.throwIfAborted();
    return null;
  }

  // The anchor stage's `verified`, or null: the purchase's own claimed Agreement CREATE, executed and included on the bound chain. It is
  // never `unused`, and a purchase without a claim reads no chain.
  async function passiveAnchorRead(operation, { signal }) {
    const found = await protocol?.readClaimedCreate?.(operation, { signal });
    if (!found) return null;
    signal.throwIfAborted();
    const { chainIdentity } = await assertBoundDomain(operation, { signal });
    return { status: 'verified', found, evidence: { txHash: found.txHash, nonce: found.nonce, chainIdentity } };
  }

  // One stage of one purchase from authenticated rows and pinned passive reads under one deadline (`timeoutMs` for this call, or the
  // service's `chainReadTimeoutMs`); it writes and sends nothing. A held and a passive-only service answer unavailable after
  // authentication with no chain read; so does any read failure, deadline, abort, hold landing or retained row change during the reads.
  async function verifyDealPassive(request) {
    const timeoutMs = assertPassiveRequest(request, PASSIVE_REQUEST_KEYS);
    const { accountId, operationId, stage, signal } = request;
    if (!PASSIVE_STAGES.has(stage)
      || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CHAIN_READ_TIMEOUT_MS))) throw new TypeError('passive_request_invalid');
    const operation = passiveOwner(accountId, operationId);
    const unavailable = Object.freeze({ status: 'unavailable', stage, operationId });
    if (diagnostic()) return unavailable;
    const readRows = () => retainedRows(accountId, operationId);
    try {
      const before = readRows();
      const answer = await raceWithDeadline((options) => (stage === 'anchor' ? passiveAnchorRead(operation, options) : passivePaymentRead(operation, options, before.proof)), { timeoutMs: timeoutMs ?? chainReadTimeoutMs, signal });
      if (!answer || diagnostic()) return unavailable;
      assertRetainedProofUnchanged(readRows, before);
      return Object.freeze({ status: answer.status, stage, operationId, evidence: Object.freeze(answer.evidence) });
    } catch {
      return unavailable;
    }
  }

  const startSettlement = settlementRequest({ assertPurchaseOpen, assertPassiveRequest, passiveOwner, retainedRows, raceWithDeadline, chainReadTimeoutMs });
  const settleRetainedAgreement = async (request) => settleAgreement(protocol, startSettlement(request), passiveAnchorRead);

  // Save the passively verified hash under the payer's lane lock. Settlement checks it again, including after a restart.
  async function settleRetainedPayment(request) {
    const { operation, readRows, read, unavailable } = startSettlement(request);
    if (operation.status === 'settled_verified') return verifySettlement(operation);
    const { accountId, id: operationId } = operation, before = readRows();
    const answer = before.proof === null ? null : await read((row, options) => passivePaymentRead(row, options, before.proof));
    if (answer?.status !== 'verified') return unavailable;
    const { txHash } = answer.evidence;
    const reported = await protocol.withNativePaymentLane(operation, () => hashTransaction(operation, txHash, () => {
      assertPurchaseOpen();
      assertRetainedProofUnchanged(readRows, before);
      const current = ops.get(accountId, operationId);
      if (!coordinates.get(operationId).reportedTxHash && !coordinates.reportHash(operationId, txHash)) throw new OperationError('hash_conflict', 'a different transaction already occupies this purchase');
      return ['payment_handoff', 'payment_uncertain'].includes(current.status) ? move(current, 'broadcast_reported', { txHash, source: RECOVERED_SOURCE }) : current;
    }));
    return verifySettlement(reported);
  }

  // The final native read must corroborate the signed transaction. Only the authenticated body can prove a slot.
  async function readTransfer(operation, hash, passive = false) {
    const native = usesNativeAgreementPaymentProfile(operation);
    let answer;
    try { answer = await (passive ? chain.observePassiveTransfer(hash) : native && chain.observePurchaseTransfer ? chain.observePurchaseTransfer(hash) : chain.observeTransfer(hash)); }
    catch (error) { answer = { status: 'unavailable', reason: errorText(error) }; }
    const observation = transferObservationRecord(answer, hash), body = observedTransaction(answer);
    if (!native || !body) return { observation, body };
    let last;
    try { last = await chain.getTransaction(hash); }
    catch (error) { return { observation, body: null, bodyFailed: true, bodyReason: errorText(error) }; }
    if (last?.status === 'confirmed' && last.blockNumber !== body.blockNumber) {
      return { observation: { status: 'malformed', reason: 'the confirmed block must agree with the transfer observation' }, body: null };
    }
    return { observation, body: isDeepStrictEqual(last, body) ? body : null };
  }

  // Check a stored number without a block against the buyer's confirmed transfer.
  async function readsAsOwnTransfer(operation, hash) {
    const { expectedNonce, observation: stored } = coordinates.get(operation.id);
    if (stored?.slotConsumed !== true || Number.isSafeInteger(stored.slotBlockNumber)) return false;
    try { await assertBoundDomain(operation); } catch { return false; }
    const { observation, body } = await readTransfer(operation, hash);
    return observation.status === 'included' && observation.sourceDisposition !== 'failed'
      && slotBodyAgrees(body, observation, { hash, wallet: operation.terms.buyer.wallet, nonce: expectedNonce });
  }

  // The account search stops before seller continuation. Keep the same observed
  // transfer (including its deadline evidence) that the link would have saved.
  function settledProtocolState(current, txHash, observation) {
    const p = current.state?.protocol;
    if (!twoSidedOrder(current) || !usesNativeAgreementPayment(current) || p?.stage !== 'seller-committed' || p.transfer !== undefined) return;
    const { blockNumber, includedAt } = observation;
    const transfer = { txHash, blockNumber, ...(validIncludedAt(includedAt) ? { includedAt } : {}) };
    return { protocol: { ...p, stage: 'payment-observed', transfer, revision: (p.revision ?? 0) + 1,
      progressGeneration: (p.progressGeneration ?? p.revision ?? 0) + 1 } };
  }

  function saveSettledTransfer(operation, hash) {
    return transaction(db, () => {
      const current = ops.get(operation.accountId, operation.id), saved = coordinates.get(operation.id);
      if (saved?.reportedTxHash !== hash || !confirmedPayment(current, saved)) return current;
      const state = settledProtocolState(current, hash, saved.observation.observation);
      return state ? ops.transition(current.id, current.status, current.status, {
        state, event: 'protocol_native_transfer_observed', data: { stage: 'payment-observed' },
      }) : current;
    });
  }

  // `replacement` (attachHashAndVerify) reads its hash while the earlier report stays saved, then replaces it only together with the settlement.
  async function verifySettlement(operation, cancelling = false, handout, replacement) {
    if (diagnostic()) return diagnosticReadback(operation);
    const readStore = cancelling ? storeCall : (run) => run();
    const get = cancelling ? getForCancel : getRow;
    const currentRow = () => get(operation.accountId, operation.id);
    const savedCoords = () => cancelling ? coordsForCancel(operation.id) : coordinates.get(operation.id);
    const ownerOf = hash => cancelling ? storeCall(() => coordinates.verifiedOwnerOf(hash)) : coordinates.verifiedOwnerOf(hash);
    // Unverified readback cannot undo a nonce-proven cancellation.
    const moveUnverified = (toStatus, data) => operation.status === 'cancelled' ? currentRow() : move(operation, toStatus, data, get);
    // Keep source reconciliation and proven slot consumption with its signer on an unverified read.
    // The carried pointer stays attached. A detached mismatch cannot displace the approved payment.
    const recordUnverified = (observation) => {
      const stored = savedCoords()?.observation;
      const reconciled = usesNativeAgreementPaymentProfile(operation) && stored?.nativeNonceResolved === true && stored.txHash === observation.txHash;
      const consumed = observation.slotConsumed !== true && stored?.slotConsumed === true && stored.txHash === observation.txHash && !stored.mismatches?.length;
      // Remember the deadline in the same transaction as the pointer check and observation.
      const prior = stored?.txHash === observation.txHash && stored.paymentDeadlinePassed === true;
      const payment = unconfirmedPayment(operation, {
        reportedTxHash: observation.txHash, observation: { ...observation, paymentDeadlinePassed: prior },
      }, now);
      recordObservation(operation.id, {
        ...observation,
        ...(prior || payment ? { paymentDeadlinePassed: true } : {}),
        ...(reconciled ? { nativeNonceResolved: true } : {}),
        ...(consumed ? { slotConsumed: true, slotBlockNumber: stored.slotBlockNumber, slotConsumedCarried: true, signedByAlternateKey: stored.signedByAlternateKey } : {}),
      }, false);
      if (payment) observation.unconfirmedPayment = payment;
    };
    const coords = replacement?.pointer ?? savedCoords();
    const two = isTwoSided(operation), rule = two ? checks?.finalResultFrom : 'not-active';
    const savedHeight = coords?.observation?.observation?.blockNumber;
    const height = value => Number.isSafeInteger(value) && value >= 0;
    const held = { operation, verification: { outcome: 'transaction_unconfirmed', reason: 'payment_result_unproven' } };
    async function confirmed(txHash, blockNumber) {
      if (!height(blockNumber)) return false;
      if (rule === 'not-active') return true;
      if (!height(rule)) return false;
      if (blockNumber < rule) return true;
      if (typeof checks?.provePayment !== 'function') return false;
      const history = ops.history(operation.id), proofStart = handoffStart(history);
      if (!proofStart || (proofStart === ONE_NODE && !history.some(e => e.type === 'payment_handoff' && isRecord(e.data)))) return false;
      const usable = block => validStart(block, proofStart === ONE_NODE ? undefined : proofStart)
        && block.height < blockNumber && (proofStart === ONE_NODE || block.height > proofStart.height);
      const previous = history.findLast(e => e.type === 'payment_look_up_reached')?.data;
      const reached = usable(previous) ? previous : null;
      let last = reached;
      const onReached = block => {
        if (usable(block) && (!last || block.height > last.height)) last = block;
      };
      const proof = await checks.provePayment({ txHash, blockNumber, proofStart, reached, onReached });
      if (proof?.state === 'further') onReached(proof.last);
      if (last !== reached && savedCoords()?.reportedTxHash === coords.reportedTxHash) {
        ops.record(operation.id, 'payment_look_up_reached', last);
      }
      return proof?.state === 'listed' && proof.txHash === txHash && knownBlock(proof.block) && proof.block.height === blockNumber;
    }
    if (two && operation.status === 'settled_verified' && !coords?.verifiedAt) return held;
    if (operation.status === 'settled_verified' && coords?.verifiedAt) {
      if (two && !await confirmed(coords.reportedTxHash, savedHeight)) return held;
      if (handout) operation = saveSettledTransfer(operation, coords.reportedTxHash);
      await finishNativeSupersessions(operation);
      const verified = await withNativeNonceResolution({ operation, verification: { outcome: 'verified', ...OBSERVATION_LIMITS, ...coords.observation,
        verifiedAt: coords.verifiedAt, ...(isTwoSided(operation) && alternatePaymentFields(operation, coords.reportedTxHash)) } });
      if (two) lookForProof(operation);
      return verified;
    }
    if (operation.status === 'superseded' && coords?.observation?.supersededBy) {
      const native = usesNativeAgreementPaymentProfile(operation);
      const resolved = native ? await resolveNativeSupersession(operation) : true;
      return { operation, verification: { outcome: 'superseded', ...coords.observation, ...(native ? { nativeLaneResolved: resolved, ...(!resolved ? nativeResolutionHelp('Retry verify_deal on this purchase to finish releasing its retained native source lane.') : {}) } : {}) } };
    }
    if (!coords?.reportedTxHash) return { operation, verification: { outcome: operation.status === 'payment_uncertain' ? 'hash_required' : 'no_transaction_reported',
      ...(isTwoSided(operation) && alternatePaymentFields(operation)) } };
    const hash = replacement?.hash ?? coords.reportedTxHash;
    const t = operation.terms;
    const scope = { ...OBSERVATION_LIMITS, rpcOrigin: chain.rpcOrigin, domain: t.domain ?? null, purchaseCommitment: { value: purchaseCommitment(operation), carriedOnChain: false } };
    // An answer counts only for the hash its check was started with: once the purchase has another one, it is stale.
    const overtaken = (current, retained) => (current && retained?.reportedTxHash === hash ? null : {
      operation: current ?? operation,
      verification: { outcome: 'stale_readback', txHash: hash, retainedTxHash: retained?.reportedTxHash ?? null },
    });
    // Read back only from the network this purchase is bound to. Nothing was
    // observed when this check fails, so the stored observation (including
    // whether the nonce slot was already shown consumed) is left as it was.
    try {
      await assertBoundDomain(operation, undefined, cancelling);
    } catch (error) {
      if (cancelling && isPurchaseStoreFailure(error)) throw error;
      if (replacement) throw admissionRefused(error) || isHostStopRefusal(error) ? error : replacementConflict();
      return transaction(db, () => {
        const current = currentRow(), stale = overtaken(current, savedCoords());
        if (stale) return stale;
        const refused = { txHash: hash, observedAt: new Date(now()).toISOString(), chainMode: chain.evidenceMode, ...scope };
        if (!(error instanceof OperationError)) return { operation: current, verification: { outcome: 'chain_unavailable', reason: errorText(error), ...refused } };
        ops.record(operation.id, 'readback_refused', { txHash: hash, reason: error.code });
        return { operation: current, verification: { outcome: 'network_identity_mismatch', reason: error.code, mismatches: [error.message], ...refused } };
      });
    }
    const { observation, body, proof, bodyFailed, bodyReason, historyUnavailable } = await broadcastWindow.observe(operation, { ...coords, reportedTxHash: hash },
      replacement ? (row, id) => readTransfer(row, id, true) : readTransfer, readStore, replacement?.pointer.reportedTxHash);
    if (two && observation.status === 'included' && !await confirmed(hash, observation.blockNumber)) {
      if (replacement) throw replacementConflict();
      return held;
    }
    // Another purchase's transaction, or one with other terms, ends this purchase only with the proof for its own payment.
    const holder = ownerOf(hash), foreign = body && observation.status === 'included' && ((holder && holder !== operation.id)
      || !same(observation.payer, t.buyer.wallet) || !same(observation.payee, t.seller.payee) || observation.amountOs !== t.price.amountOs);
    const ownEnded = foreign && usesNativeAgreementPayment(operation) && await keptPaymentsEnded(operation, coords, { txHash: hash }).catch((error) => { if (admissionRefused(error)) throw error; return false; });
    const signed = isTwoSided(operation) && usesNativeAgreementPayment(operation) && observation.status === 'included' && body?.status === 'confirmed'
      ? await inspectSavedPayment(operation, coords, hash) : null;
    const signer = body?.content?.from;
    const signatureDomain = signed && readableAddress(signer) && !same(signer, t.buyer.wallet)
      ? await protocol?.readSignatureDomain?.() : null;
    const recordOwnNumber = () => coordinates.recordWalletNonceConsumption({ from: coords.from, network: coords.network, nonce: coords.expectedNonce, txHash: hash, operationId: operation.id });
    const decide = () => {
      // BEGIN IMMEDIATE serializes the pointer check with nonce consumption,
      // observation/status changes and every other purchase's lane update.
      const current = currentRow();
      const retained = savedCoords();
      const stale = overtaken(current, retained);
      if (stale) {
        // A confirmed transaction the wallet itself signed used its number whichever hash the purchase has now. After the checks a
        // current answer passes, only that number is recorded, and only while no transaction is recorded for it.
        if (current && observation.sourceDisposition !== 'failed' && same(body?.content?.from, t.buyer.wallet)
          && slotBodyAgrees(body, observation, { hash, wallet: t.buyer.wallet, nonce: coords.expectedNonce })
          && !recordedNumberUse(operation, coords.expectedNonce)) recordOwnNumber();
        return stale;
      }
      // An in-flight read of the same pointer can also predate a completed
      // decision. Keep its evidence and terminal state; cancellation alone
      // still allows the existing confirmed late-landing reconciliation.
      // An older copy of the status beside a saved settlement moves on to it.
      if (retained.verifiedAt || (TERMINAL.has(current.status) && current.status !== 'cancelled')) return {
        operation: retained.verifiedAt && RECOVERABLE.has(current.status) && !isTwoSided(current) ? ops.transition(current.id, current.status, 'settled_verified',
          { data: { txHash: hash, blockNumber: retained.observation?.observation?.blockNumber, chainMode: retained.observation?.chainMode } }) : current,
        verification: { ...OBSERVATION_LIMITS, ...retained.observation,
          outcome: retained.verifiedAt ? 'verified' : current.status === 'payment_mismatch' ? 'mismatch' : current.status,
          ...(retained.verifiedAt ? { verifiedAt: retained.verifiedAt } : {}) },
      };
      operation = current;
      const result = { txHash: hash, observedAt: new Date(now()).toISOString(), chainMode: chain.evidenceMode, observer: typeof chain.observer === 'string' && chain.observer.trim() ? chain.observer : 'host-supplied chain reader (observer not declared)', ...scope, observation, slotConsumed: false,
        ...(replacement && { replacedTxHash: coords.reportedTxHash }) };
      if (observation.status === 'malformed') {
        recordUnverified(result);
        return { operation, verification: { outcome: 'invalid_observation', ...result } };
      }
      if (cancelling && historyUnavailable) return { operation, verification: { outcome: 'history_unavailable' } };
      if (observation.status === 'unavailable' || bodyFailed) {
        if (bodyFailed) result.reason = 'transaction body unavailable';
        else if (cancelling && retained.observation?.txStatus === 'failed' && retained.observation.txHash === hash) return { operation, verification: { outcome: 'failure_proof_required' } };
        recordUnverified(result);
        return { operation, verification: { outcome: 'chain_unavailable', ...result,
          ...(bodyFailed ? { reason: result.reason + ': ' + bodyReason } : {}) } };
      }
      if (observation.status === 'pending' || observation.status === 'not-found') return broadcastWindow.decide(operation, result, proof, recordUnverified);
      if (!body) {
        recordUnverified(result);
        if (observation.status === 'failed') return { operation: moveUnverified('payment_uncertain', { reason: observation.reason }), verification: { outcome: 'failed_unconfirmed', ...result } };
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      let bodyHash = null;
      try {
        if (typeof body?.hash === 'string') bodyHash = canonicalHash(body.hash);
      } catch {
        bodyHash = null;
      }
      if (bodyHash !== hash) {
        result.rejectedReason = 'canonical transaction hash is missing, invalid or differs from the requested hash';
        recordUnverified(result);
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      const content = body?.content ?? {};
      // The node projects the integer nonce as decimal text on every path
      // (nodeProjectedNonce). A nonce or payer this check cannot read is node
      // data, not a contradiction: the hash, status and nonce slot stay as they
      // were. Only a readable, different payer or nonce rejects the pointer.
      result.txNonce = nodeProjectedNonce(content.nonce);
      const txPayer = content.from_ed25519_address;
      const walletSigned = same(content.from, t.buyer.wallet);
      const timing = handoutTiming(handout, content, observation);
      if (timing === 'unknown') {
        result.rejectedReason = "the time of the transfer's block is missing";
        recordUnverified(result);
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      const early = timing === 'early';
      if (result.txNonce === null || !readableAddress(txPayer)) {
        result.rejectedReason = result.txNonce === null ? 'canonical transaction nonce is missing or unreadable' : 'canonical transaction payer is missing or unreadable';
        recordUnverified(result);
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      // Check placement independently of the payer. A contradictory payer cannot prove a payment or a consumed slot.
      const payerConflict = observation.status === 'included' && !same(observation.payer, txPayer);
      const placed = signed && same(txPayer, t.buyer.wallet) && result.txNonce === coords.expectedNonce && !early;
      if ((observation.status === 'included' && (observation.execution !== 'executed' || observation.nonce !== result.txNonce
          || (payerConflict && !placed)))
          || (body.status === 'confirmed' && !blockAgrees(body, observation))) {
        result.rejectedReason = 'the confirmed transaction must agree with the transfer observation';
        recordUnverified(result);
        return { operation, verification: { outcome: 'invalid_observation', ...result } };
      }
      const samePayer = same(txPayer, t.buyer.wallet), sameNonce = result.txNonce === coords.expectedNonce;
      const failedOwn = !samePayer || !sameNonce || body?.status !== 'failed' || failedAsOwn(operation, hash, content, readStore);
      if (failedOwn === null) {
        result.rejectedReason = 'canonical transaction content is missing or unreadable';
        recordUnverified(result);
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      if (!samePayer || !sameNonce || !failedOwn || early) {
        result.rejectedReason = !samePayer ? 'payer is not the approved buyer wallet' : !sameNonce ? 'transaction nonce is not the pre-saved expected nonce'
          : early ? 'the transfer is from before the payment details were handed out'
          : 'the failed transaction is not shown to be this purchase\'s own payment';
        recordUnverified(result);
        coordinates.clearRejectedPointer(operation.id, hash);
        ops.record(operation.id, 'pointer_rejected', { txHash: hash, reason: result.rejectedReason });
        const next = operation.status === 'broadcast_reported' ? move(operation, 'payment_uncertain', { reason: result.rejectedReason }) : operation;
        return { operation: next, verification: { outcome: 'pointer_rejected', mismatches: [result.rejectedReason], ...result } };
      }
      // Only a confirmed execution proves a consumed slot.
      result.txStatus = body?.status ?? null;
      if (body?.status !== 'confirmed') {
        result.rejectedReason = body?.status === 'failed' ? 'canonical transaction execution failed' : 'canonical transaction status is not confirmed';
        recordUnverified(result);
        if (body?.status === 'failed') {
          if (usesNativeAgreementPaymentProfile(operation)) result.nextStep = 'Call cancel_wallet_handoff to resolve this failed payment. It ends only on proof that this exact transaction failed in a confirmed block and is never applied again; otherwise keep reading back the same hash.';
          const next = TERMINAL.has(operation.status) ? operation : move(operation, 'payment_uncertain', { reason: result.rejectedReason }, get);
          return { operation: next, verification: { outcome: 'execution_failed', ...result } };
        }
        return { operation, verification: { outcome: body?.status === 'pending' ? 'awaiting_inclusion' : 'transaction_unconfirmed', ...result } };
      }
      // A retained source intent must itself read back included in this same
      // verification; a confirmed body read never outranks its failed verdict.
      if (observation.status === 'included' && Object.hasOwn(observation, 'sourceDisposition') && observation.sourceDisposition !== 'included') {
        result.rejectedReason = 'source readback of the retained transfer disagrees with the confirmed canonical body';
        recordUnverified(result);
        return { operation, verification: { outcome: 'transaction_unconfirmed', ...result } };
      }
      if (payerConflict) {
        result.mismatches = ['payer is not the approved buyer wallet'];
        recordUnverified(result);
        coordinates.clearRejectedPointer(operation.id, hash);
        const next = moveUnverified('payment_uncertain', { reason: UNPROVEN_MISMATCH_REASON, mismatches: result.mismatches });
        return { operation: next, verification: { outcome: 'mismatch_unproven', ...result } };
      }
      Object.assign(result, { slotConsumed: true, slotBlockNumber: body.blockNumber });
      // An alternate signing key may leave the wallet's own nonce free.
      if (!walletSigned) result.signedByAlternateKey = true;
      // The wallet's own nonce is used whichever branch follows (settlement,
      // mismatch, an earlier owner or a cancelled purchase): record it durably,
      // apart from this pointer and observation, for the handoff race guard.
      else recordOwnNumber();
      // The slot holds a transaction that already settled a different operation
      // (e.g. a cancelled purchase's payload landed late). This purchase ends
      // once its own kept payment is proven over; until then it is an unproven
      // mismatch below, and the purchase stays open.
      const owner = ownerOf(hash), owned = Boolean(owner) && owner !== operation.id;
      if (owned && ownEnded) {
        recordUnverified({ ...result, supersededBy: owner });
        coordinates.clearRejectedPointer(operation.id, hash);
        const next = moveUnverified('superseded', { supersededBy: owner, txHash: hash });
        return { operation: next, verification: { outcome: 'superseded', supersededBy: owner, ...result } };
      }
      if (observation.status === 'included') {
        const mismatches = [];
        if (!same(observation.payer, t.buyer.wallet)) mismatches.push('payer is not the approved buyer wallet');
        if (!same(observation.payee, t.seller.payee)) mismatches.push('payee is not the listing seller');
        if (observation.amountOs !== t.price.amountOs) mismatches.push('amount differs from the approved price');
        if (owned) mismatches.push('transaction already settled another purchase');
        result.mismatches = mismatches;
        const eligible = mismatches.length === 0;
        const timestampDiffers = signed && nodeProjectedNonce(content.timestamp) !== null && nodeProjectedNonce(coords.payload?.content?.timestamp) !== null
          && nodeProjectedNonce(content.timestamp) !== nodeProjectedNonce(coords.payload.content.timestamp);
        const different = signed && (!walletSigned || signed.savedMismatch || retained.payloadHash !== coords.payloadHash
          || (signed.issuedHash !== null && signed.issuedHash !== hash) || timestampDiffers);
        if (signed && eligible && walletSigned && !signed.issuedHash) {
          result.rejectedReason = 'transaction is not proven to be the saved signed payment';
          recordUnverified(result);
          if (signed.savedMismatch || timestampDiffers) {
            const data = { txHash: hash, blockNumber: body.blockNumber, signerDiffers: false };
            const state = withAlternatePaymentState(current, { ...data, observedAt: result.observedAt, eligible: true });
            if (state) operation = ops.transition(current.id, current.status, current.status, { state, event: 'alternate_payment_observed', data });
          }
          return { operation, verification: { outcome: 'transaction_unconfirmed', ...result, ...alternatePaymentFields(operation) } };
        }
        if (different && eligible) mismatches.push('transaction is not the saved signed payment');
        if (mismatches.length === 0) {
          try {
            // Serialize evidence and status with cancellation. A cancelled
            // current state still accepts this confirmed transfer's late landing.
            const verified = transaction(db, () => {
              const current = currentRow();
              const saved = savedCoords();
              if (current.status === 'settled_verified' && saved?.verifiedAt) {
                return { operation: current, verification: { outcome: 'verified', ...saved.observation, verifiedAt: saved.verifiedAt } };
              }
              if (isTwoSided(current)) requireOwnHash(current, hash);
              recordObservation(operation.id, result, true);
              // A recheck can stop at this commit, before any seller continuation. A report saves its transfer in its own step.
              const state = handout !== undefined && settledProtocolState(current, hash, observation);
              const next = ops.transition(operation.id, current.status, 'settled_verified', {
                ...(state && { state }), data: { txHash: observation.txHash, blockNumber: observation.blockNumber, chainMode: result.chainMode },
              });
              // Another operation at the same number stays open: what settled here
              // shows nothing about its own transaction. A native purchase ends in
              // resolveNativeNonceConsumption once its own payment is proven over.
              const settled = savedCoords();
              return { operation: next, verification: { outcome: 'verified', ...settled.observation, verifiedAt: settled.verifiedAt } };
            });
            // SQLite commits the retry proof before touching the independent source journal.
            return verified;
          } catch (error) {
            if (isUniqueViolation(error)) throw settledElsewhere();
            throw error;
          }
        }
        recordUnverified(result);
        // A different transfer at the approved slot does not show that the approved payment can never land. The purchase stays open and
        // blocks the wallet, as cancel does, and the pointer is detached so the payment's own hash can still be reported.
        if (!ownEnded) {
          coordinates.clearRejectedPointer(operation.id, hash);
          const data = { reason: UNPROVEN_MISMATCH_REASON, mismatches };
          if (different && operation.status !== 'cancelled') {
            const signerDiffers = Boolean(signatureDomain && body.signature?.type === 'ed25519' && sha256Hex(JSON.stringify(content)) === hash
              && verifyTransactionSignature({ address: signer, hash, signature: body.signature.data, domain: signatureDomain, blockNumber: body.blockNumber }));
            const state = withAlternatePaymentState(operation, { txHash: hash, blockNumber: body.blockNumber, signerDiffers, observedAt: result.observedAt, eligible });
            const next = ops.transition(operation.id, operation.status, 'payment_uncertain', { state, data });
            return { operation: next, verification: { outcome: 'mismatch_unproven', ...result, ...alternatePaymentFields(next) } };
          }
          return { operation: moveUnverified('payment_uncertain', data), verification: { outcome: 'mismatch_unproven', ...result } };
        }
        // The source proves that the approved payment, kept by its own hash, can never run: final, flagged, never accepted.
        const next = moveUnverified('payment_mismatch', { mismatches });
        const mismatch = { operation: next, verification: { outcome: 'mismatch', ...result } };
        return mismatch;
      }
      recordUnverified(result);
      return { operation: moveUnverified('payment_uncertain', { reason: observation.reason }), verification: { outcome: 'invalid_observation', ...result } };
    };
    const decided = transaction(db, () => {
      if (!replacement) return decide();
      replaceReport(operation, replacement);
      const answer = decide();
      // Without a settlement the whole transaction rolls back, and the earlier report stays.
      if (answer.verification.outcome !== 'verified') throw replacementConflict();
      return answer;
    });
    // External journal reconciliation happens only after the current pointer's
    // decision commits. A stale read never enters these native followups.
    if (cancelling && decided.verification.outcome === 'never_executed') return { ...decided, closing: proof.closing };
    if (decided.verification.outcome === 'verified') {
      await finishNativeSupersessions(decided.operation);
      const verified = await withNativeNonceResolution(decided);
      if (isTwoSided(decided.operation)) Object.assign(verified.verification, alternatePaymentFields(decided.operation, verified.verification.txHash));
      if (twoSidedOrder(decided.operation)) lookForProof(decided.operation);
      return verified;
    }
    if (decided.verification.outcome === 'superseded' && usesNativeAgreementPaymentProfile(decided.operation)) {
      const resolved = await resolveNativeSupersession(decided.operation);
      return { ...decided, verification: { ...decided.verification, nativeLaneResolved: resolved,
        ...(!resolved ? nativeResolutionHelp('Retry verify_deal on this purchase to finish releasing its retained native source lane.') : {}) } };
    }
    return decided.operation.status === 'payment_mismatch' ? withNativeNonceResolution(decided) : decided;
  }

  // verify_deal: owner-scoped independent re-check; an optional hash is a pointer.
  // attachOnly: see attachHashAndVerify. Replacing a recorded pointer stays
  // the explicit verify_deal correction.
  // A re-hold while the continuation runs turns its profile_not_admitted
  // refusal into the diagnostic readback; any other refusal keeps its cause.
  async function verifyDeal(request) {
    try {
      return await verifyDealOnce(request);
    } catch (error) {
      if (error?.code !== 'profile_not_admitted' || !diagnostic()) throw error;
      return diagnosticReadback(ownedPurchase(request.accountId, request.operationId, request.token), request.txHash, request.signal);
    }
  }

  async function verifyDealOnce({ accountId, operationId, token, txHash, attachOnly = false, signal }) {
    const found = ownedPurchase(accountId, operationId, token);
    // The stop is read once, here; a stopped call saves nothing but the purchase's suspension.
    const stop = diagnostic() ? undefined : stopRefusal(), stopReason = stop ? { reason: stop.code } : {};
    try{protocol?.assertBuyerAccess?.(found.terms.buyer.wallet, found);}
    catch(error){
      if(error?.code!=='buyer_access_closed'||error?.details?.buyerAccessMissing)throw error;
      const coords=coordinates.get(found.id);
      if(!coords?.reportedTxHash||(txHash&&canonicalHash(txHash)!==coords.reportedTxHash))throw error;
      if(diagnostic())return diagnosticReadback(found,txHash,signal);
      const native=await protocol?.readIssuedPayment?.(found,coords.reportedTxHash);
      if(native)return {operation:found,verification:{outcome:'readback_only',...native,...stopReason,...OBSERVATION_LIMITS}};
      if(usesNativeAgreementPaymentProfile(found))throw error;
      let observation;
      try{await assertBoundDomain(found);observation=await protocol?.observeReportedPayment?.(coords.reportedTxHash)??await chain.observeTransfer(coords.reportedTxHash);}
      catch(readError){observation={status:'unavailable',reason:errorText(readError)};}
      observation=transferObservationRecord(observation,coords.reportedTxHash);
      return {operation:found,verification:{outcome:'readback_only',observation,...stopReason,...OBSERVATION_LIMITS}};
    }
    if (diagnostic()) return diagnosticReadback(found, txHash, signal);
    if (stop) {
      // A stopped call attaches no hash, but a malformed one is still refused, before any write.
      if (txHash) canonicalHash(txHash);
      return stoppedReadback(found, stop);
    }
    let operation = expireIfNeeded(found);
    try { operation = (await earlierHandoff(operation))?.operation ?? operation; }
    catch (error) {
      if (txHash || error?.details?.reasonCode !== 'payment_details_missing') throw error;
    }
    if (txHash) {
      assertAgreementPaymentHeld(operation);
      const attached = await attachHashAndVerify(operation, txHash, 'verify_deal', { attachOnly });
      if (attached) return continueProtocol(attached);
    }
    if (operation.status === 'agreement_pending') {
      const checked = await continueProtocol({ operation, verification: { outcome: 'agreement_pending' } });
      if (checked.operation.status === 'awaiting_approval' && !coordinates.get(operation.id)) {
        return { ...checked, verification: { outcome: 'no_transaction_reported' } };
      }
      return checked;
    }
    const coords = RECOVERABLE.has(operation.status) && coordinates.get(operation.id);
    const missing = missingPayment(operation, coords);
    if (missing) return { operation, verification: { outcome: 'chain_unavailable', reason: missing.next, reasonCode: missing.reasonCode } };
    if (operation.status === 'payment_handoff') {
      // A nonce read from another network proves nothing about this handoff.
      try {
        await assertBoundDomain(operation);
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        return { operation, verification: { outcome: 'network_identity_mismatch', reason: error.code, mismatches: [error.message] } };
      }
      const { nonce, reason } = await readHandoffNonce(chain, operation.terms.buyer.wallet, coords);
      if (reason) return { operation, verification: { outcome: 'chain_unavailable', reason } };
      if (nonce > coords.nonceFence) {
        if (closesPayments(protocol) && usesNativeAgreementPaymentProfile(operation)) noteUsed(operation, coords, nonce);
        // A transfer refused by the operator's source stays in payment_handoff.
        // Cancellation checks what used its nonce (refusedHandoff).
        if (usesNativeAgreementPaymentProfile(operation) && await protocol?.nativePaymentRefused?.(operation, coords)) {
          return { operation, verification: { outcome: 'not_broadcast', detail: 'the operator\'s source refused this handoff\'s transfer (it has a cancelled payment\'s terms), so it was not sent; the buyer nonce was used by another write. Cancel it (cancel_wallet_handoff).' } };
        }
        return { operation: move(operation, 'payment_uncertain', { reason: 'buyer nonce advanced; transaction hash unknown', nonce }), verification: { outcome: 'hash_required' } };
      }
      return { operation, verification: { outcome: 'not_broadcast', detail: 'the buyer nonce is unchanged since the handoff, so no payment has taken it yet; a payment that was sent may still be on its way: do not pay again' } };
    }
    return continueProtocol(await verifySettlement(operation));
  }

  // ---- DACS protocol steps in the portal (handoff token + bound wallet) ----
  function protocolOperation(operationId, token, scope) {
    return assertProtocolPurchase(portalOperation(operationId, token, scope));
  }
  function assertProtocolPurchase(operation) {
    if (!operation.terms.protocol) throw new OperationError('invalid_state', 'this purchase is not a DACS protocol purchase');
    if (!protocol?.available) throw new OperationError('dacs_protocol_unavailable', 'DACS protocol purchases are not configured on this server');
    return operation;
  }

  async function agreementIdentity({ operationId, token, address }) {
    assertPurchaseOpen();
    const operation = await admitProtocolStart(operationId, token);
    if (operation.status === 'agreement_pending' && operation.state.protocol.planned) {
      await assertBoundDomain(operation);
      authorizedPortalPurchase(operationId, token);
    }
    return protocol.identityRequest(operation, address);
  }

  /** Accepts the wallet's signature over the delegation message, asks the seller for its challenge, and returns the identity presentation message over the seller's nonce. */
  async function agreementDelegation({ operationId, token, delegationSignature }) {
    assertPurchaseOpen();
    return protocol.agreementDelegation(await admitProtocolStart(operationId, token), delegationSignature);
  }

  /** On a delegated purchase, returns the begin message the buyer's wallet signs first; the message is saved before it is returned. */
  async function agreementBeginRequest({ operationId, token, address }) {
    assertPurchaseOpen();
    return protocol.sessionBeginRequest(await admitProtocolStart(operationId, token), address);
  }

  /** Accepts the wallet's signature over the begin message, sends the begin request to the seller and saves the seller's session claim. */
  async function agreementBeginAccept({ operationId, token, buyerProofSignature }) {
    assertPurchaseOpen();
    return protocol.sessionBeginAccept(await admitProtocolStart(operationId, token), buyerProofSignature);
  }

  /** Accepts the wallet's signature over the identity message, sends the identity request and saves the seller's session capability. */
  async function agreementIdentityAccept({ operationId, token, presentationSignature }) {
    assertPurchaseOpen();
    return protocol.sessionIdentityAccept(await admitProtocolStart(operationId, token), presentationSignature);
  }

  async function vetStep({ operationId, token, signature }) {
    assertPurchaseOpen();
    const operation = protocolOperation(operationId, token);
    if (operation.terms.protocol.partyCheck !== 'two-sided' || !protocol.vetStep) throw new OperationError('two_sided_check_off', 'The two-sided check is switched off.');
    const result = await protocol.vetStep(operation, signature);
    if (talk && isRange(operation) && result.view?.buyerAboutSeller?.result === 'pass'
      && result.view.sellerAboutBuyer?.result === 'pass') {
      return { ...result, talk: await talk.talkStep({ operationId, token, jobId: operation.terms.protocol.jobId }) };
    }
    return result;
  }

  /** On a delegated purchase whose identity is accepted, sends the seller's context command and saves its authenticated answer for the plan step. */
  async function agreementContextAccept({ operationId, token }) {
    assertPurchaseOpen();
    const result = await protocol.sessionContextAccept(await admitProtocolStart(operationId, token));
    return talk ? talk.afterContext(result) : result;
  }

  async function admitProtocolStart(operationId, token) {
    const operation = protocolOperation(operationId, token);
    protocol.assertBuyerAccess?.(operation.terms.buyer.wallet);
    if (separateStart(operation) && operation.state.protocol.sessionBegin) restart.requireHolder(operation);
    if (operation.status === 'agreement_pending' && !operation.state.protocol.planned) {
      assertPurchaseLimits(operation.accountId, operation.terms.buyer.wallet, operation.id);
      await assertBoundDomain(operation);
      if (isRange(operation)) {
        if (!operation.state.protocol.sessionBegin) sessionEnd(ops, operation, expiryClock(now));
        await assertWriteWithinFeeCeiling(feeCeilingOs, { getTransactionFees: () => chain.getTransactionFees({ refuseAdditionalFee: true }) });
      } else {
        const fee = await assertBuyerFunds(operation.terms.buyer.wallet, operation.terms.price);
        // Both paid writes ahead, the Agreement CREATE and the payment, pay this network fee; it must fit the host's ceiling before the first is made.
        assertWithinFeeCeiling(feeCeilingOs, fee);
        assertWithinFeeCeiling(feeCeilingOs, expectedPurchaseChargeOs(fee));
      }
      const current = protocolOperation(operationId, token);
      if (current.status !== operation.status) throw new OperationError('invalid_state', `purchase is ${current.status}`);
      assertPurchaseLimits(current.accountId, current.terms.buyer.wallet, current.id);
      return current;
    }
    return operation;
  }

  // A plan step already running for this purchase answers before the domain,
  // balance and fee reads: its own signatures wait for it, others are told at once.
  async function agreementPlan({ operationId, token, signature, intentGeneratedAt }) {
    assertPurchaseOpen();
    const operation = protocolOperation(operationId, token);
    if (isRange(operation)) throw new OperationError('invalid_state', 'A price talk uses its own Agreement.');
    const running = await protocol.runningPlan?.(operation, signature, intentGeneratedAt);
    if (running) return running;
    return protocol.planRequest(await admitProtocolStart(operationId, token), signature, intentGeneratedAt);
  }
  // True while this process runs the purchase's plan step (none is saved yet).
  const planRunning = (operation) => operation.status === 'agreement_pending' && !operation.state?.protocol?.planned && planRunningOf(protocol, operation);

  async function agreementSubmit({ operationId, token, agreementSignature, anchorSignature }) {
    assertPurchaseOpen();
    const operation = protocolOperation(operationId, token);
    if (separateStart(operation)) restart.requireHolder(operation);
    if (operation.status === 'agreement_pending') {
      await assertBoundDomain(operation);
      authorizedPortalPurchase(operationId, token);
    }
    return { operation: await protocol.submitAgreement(operation, { agreementSignature, anchorSignature }) };
  }

  async function completionRequest({ operationId, token }) {
    assertPurchaseOpen();
    const operation = protocolOperation(operationId, token);
    if (operation.status !== 'settled_verified') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (isTwoSided(operation)) requireCompletionProof(operation, PAYMENT_NODE_ONLY);
    return { operation, request: await protocol.countersignRequest(operation) };
  }

  async function completionCountersign({ operationId, token, bundleSignature, anchorSignature }) {
    assertPurchaseOpen();
    const operation = protocolOperation(operationId, token);
    if (operation.status !== 'settled_verified') throw new OperationError('invalid_state', `purchase is ${operation.status}`);
    if (isTwoSided(operation)) requireCompletionProof(operation, PAYMENT_NODE_ONLY);
    return { operation: await protocol.countersign(operation, { bundleSignature, anchorSignature }) };
  }

  function recheckScope(request) {
    return request?.resume === undefined && request?.resumeSuspensionId === undefined ? 'readback' : 'live';
  }
  const accountMayLook = operation => usesNativeAgreementPayment(operation)
    && (RECOVERABLE.has(operation.status) || operation.status === 'settled_verified');

  function savedHandout(operation) {
    try {
      const coords = coordinates.get(operation.id), t = operation.terms, at = Date.parse(coords.savedAt);
      const own = same(coords.from, t.buyer.wallet) && same(coords.target, t.seller.payee)
        && coords.amountOs === t.price.amountOs && coords.network === t.network;
      const numbered = Number.isSafeInteger(coords.nonceFence) && coords.nonceFence >= 0
        && Number.isSafeInteger(coords.expectedNonce) && coords.expectedNonce === coords.nonceFence + 1;
      const signedAt = coords.payload.content.timestamp;
      return own && numbered && validIncludedAt(at) && validIncludedAt(signedAt) && payloadHash(coords.payload) === coords.payloadHash
        ? { at, signedAt } : null;
    } catch { return null; }
  }

  async function protocolRecheck(request) {
    if (diagnostic()) assertPurchaseActionsAdmitted();
    const { operationId, accountId, token, resumeSuspensionId } = request;
    const accountOrder = accountId !== undefined && !Object.hasOwn(request, 'token') ? ownedPurchase(accountId, operationId) : null;
    const byAccount = accountOrder !== null && twoSidedOrder(accountOrder);
    const scope = recheckScope(request);
    const { operation: found, elapsed } = byAccount ? { operation: accountOrder } : handoffPurchase(operationId, token, scope);
    try { protocol?.assertBuyerAccess?.(found.terms.buyer.wallet, found); } catch (error) {
      if (!elapsed && error.code === 'buyer_access_closed' && !error.details?.buyerAccessMissing && found.terms.protocol && await protocol?.readIssued?.(found)) {
        return { operation: projectExpiry(found), verification: { outcome: 'readback_only' } };
      }
      throw error;
    }
    if (byAccount && !accountMayLook(found)) return { operation: projectExpiry(found), verification: null };
    const current = () => byAccount ? assertProtocolPurchase(ownedPurchase(accountId, operationId)) : protocolOperation(operationId, token, elapsed ? scope : 'live');
    const operation = current();
    if (separateStart(operation) && beforePayment.includes(operation.status)) {
      const read = await reviewRestart(operation, false);
      if (read) return { ...read, verification: { outcome: 'readback_only' } };
    }
    const handout = byAccount ? savedHandout(operation) : undefined;
    if (handout === null) return { operation, verification: { outcome: 'not_matched_yet' } };
    const settledTwoSided = operation.status === 'settled_verified' && isTwoSided(operation);
    if (settledTwoSided && !coordinates.get(operation.id)?.verifiedAt) {
      return { operation, verification: { outcome: 'transaction_unconfirmed', reason: 'payment_result_unproven' } };
    }
    if (!settledTwoSided && proofMissing(operation)) lookForProof(operation);
    if (operation.status === 'agreement_rejected' && protocol.retryRejectedAgreement) {
      await protocol.retryRejectedAgreement(operation);
      authorizedPortalPurchase(operationId, token);
      return continueProtocol({ operation: ops.get(operation.accountId, operation.id), verification: null }, resumeSuspensionId);
    }
    let result;
    try {
      result = await recoverPayment(operation, current, handout ?? null)
        ?? (settledTwoSided || byAccount && operation.status === 'settled_verified' && coordinates.get(operation.id)?.verifiedAt
          ? await verifySettlement(operation, false, handout) : { operation, verification: null });
    } catch (error) {
      // Check the link again in the recorder in case it expired during recovery.
      if (!elapsed && ((error?.code === 'profile_not_admitted' && !purchaseActionsAdmitted()) || isHostStopRefusal(error))) {
        suspendOnStopRefusal('protocolRecheck', { operationId, token }, error);
      }
      throw error;
    }
    if (byAccount && !SEND_FOUND_PAYMENT_CLAIM) {
      // continueProtocol asks the same of a purchase opened by its link: a saved confirmation that no longer matches is not "verified".
      if (result.operation.status === 'settled_verified' && result.verification?.reason !== 'payment_result_unproven'
        && !confirmedPayment(result.operation, coordinates.get(operation.id))) return { ...result, verification: { outcome: 'not_matched_yet' } };
      const fields = alternatePaymentFields(result.operation, coordinates.get(operation.id)?.reportedTxHash);
      if (fields) result.verification = { ...result.verification, ...fields };
      return continueAlternateDelivery(result);
    }
    if (elapsed) return result;
    if (!byAccount && continuesProtocol(result.operation) && authorizedPortalPurchase(operationId, token, scope).elapsed) return result;
    return continueProtocol(result, resumeSuspensionId);
  }

  // A native protocol purchase whose payment is handed off, uncertain or reported and not yet verified: the payment the
  // buyer's own records prove is attached and verified, so a recheck completes a send whose answer was lost. It reads the
  // wallet's journal and the chain only; it never signs, sends or approves. Returns null when there is nothing to recover.
  async function recoverPayment(operation, current, handout) {
    const coords = coordinates.get(operation.id);
    if (!usesNativeAgreementPaymentProfile(operation) || !RECOVERABLE.has(operation.status) || !coords) return null;
    if (hasRfqPaymentTerms(operation) && !coords.verifiedAt && await broadcastWindow.closedUnsent(operation, coords)) return null;
    if (twoSidedOrder(operation)) {
      const savedHash = coords.reportedTxHash;
      const history = coords.verifiedAt ? [] : ops.history(operation.id);
      const facts = { verified: Boolean(coords.verifiedAt), savedHash, history };
      const first = paymentRecoveryStep(facts);
      if (first.step === 'nothing') return null;
      if (first.step === 'verify') return verifySettlement(operation, false, handout);
      if (first.step !== 'read-journal') throw recoveryUncertain(first.reason);
      const journal = await protocol.readIssuedPaymentForHandoff(operation, { recoverWithheld: !savedHash });
      operation = current();
      // A concurrent close wins over the lookup that began on an open payment, as for an ordinary order.
      if (!RECOVERABLE.has(operation.status)) return { operation, verification: null };
      assertApprovedHandoff(operation, journal);
      const choice = paymentRecoveryStep({ ...facts, journal,
        sameTransferElsewhere: journal?.status === 'issued' && anotherPossibleOwner(coords, history, journal.hash) });
      if (choice.step === 'refuse') throw choice.error ?? recoveryUncertain(choice.reason);
      if (choice.step === 'nothing') return { operation, verification: { outcome: 'no_transaction_reported' } };
      if (choice.step === 'complete-saved') return completeSavedPointer(operation, savedHash, journal, handout);
      if (choice.step !== 'attach') throw recoveryUncertain(RECOVERY_REFUSALS.unreadable);
      const attached = await attachHashAndVerify(operation, choice.txHash, RECOVERED_SOURCE, { attachOnly: true, handout });
      return attached ?? verifySettlement(ops.get(operation.accountId, operation.id), false, handout);
    }
    if (coords.verifiedAt) return null;
    return recoverFromRecords(operation, coords, current, handout);
  }

  // A handoff identifies the unsigned payload. When its coordinates remain, require the stored bytes and hash to
  // agree with the event and the native payload built for these terms. Wallet-added fields are outside this comparison.
  function handoffPayloadHash(own, saved, events) {
    const [handoff, ...more] = events.filter(event => event.type === 'payment_handoff');
    const data = handoff?.data, hash = data?.payloadHash;
    if (more.length || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)
      || data.expectedNonce !== own.expectedNonce || data.nonceFence !== own.expectedNonce - 1) return null;
    if (!saved) return hash;
    const timestamp = saved.payload?.content?.timestamp;
    if (saved.kind !== 'dem-transfer' || saved.nonceFence !== data.nonceFence || saved.payloadHash !== hash
      || !Number.isSafeInteger(timestamp) || timestamp < 0 || payloadHash(saved.payload) !== hash) return null;
    const expected = buildNativeTransferPayload({ from: own.from, to: own.target, amountOs: own.amountOs,
      nonce: own.expectedNonce, timestamp, encoding: config.demAmountEncoding });
    return payloadHash(expected) === hash ? hash : null;
  }

  function anotherPossibleOwner(own, history, hash) {
    const candidates = sameTransferElsewhere.all(own.operationId);
    if (!candidates.length) return false;
    try {
      const current = handoffPayloadHash(own, own, history);
      if (!current) return true;
      return candidates.some(({ id, saved }) => {
        const other = coordinates.get(id), events = ops.history(id);
        if (Boolean(saved) !== Boolean(other) || namedHash(other?.reportedTxHash) === hash
          || events.some(event => namedHash(event.data?.txHash) === hash)) return true;
        const candidate = handoffPayloadHash(own, other, events);
        return !candidate || candidate === current;
      });
    } catch (error) {
      if (isPurchaseStoreFailure(error)) throw error;
      return true;
    }
  }

  // A saved pointer with a stored source event is verified as it is. Otherwise the wallet's journal decides: with no saved
  // pointer its issued transfer is attached only where no pointer is recorded (a pointer saved meanwhile wins and is the one
  // verified); a hash the readback already rejected, or a transfer another purchase saved too, is never attached.
  async function recoverFromRecords(operation, coords, current, handout) {
    const history = ops.history(operation.id), saved = coords.reportedTxHash;
    if (saved && attachSource(history, saved) !== null) return verifySettlement(operation, false, handout);
    const found = await protocol.readIssuedPaymentForHandoff(operation, { recoverWithheld: !saved });
    operation = current();
    // A concurrent close wins over the lookup that began on an open payment.
    if (!RECOVERABLE.has(operation.status)) return { operation, verification: null };
    assertApprovedHandoff(operation, found);
    if (found.status !== 'none' && anotherPossibleOwner(coords, history, found.hash)) throw recoveryUncertain('another purchase of this wallet may own the same transfer, so the journal does not show whose payment it holds');
    if (saved) return completeSavedPointer(operation, saved, found, handout);
    if (found.status === 'none') return { operation, verification: { outcome: 'no_transaction_reported' } };
    if (history.some((event) => event.type === 'pointer_rejected' && event.data?.txHash === found.hash)) throw recoveryUncertain('the readback already rejected the transfer the journal holds');
    const attached = await attachHashAndVerify(operation, found.hash, RECOVERED_SOURCE, { attachOnly: true, handout });
    return attached ?? verifySettlement(ops.get(operation.accountId, operation.id), false, handout);
  }

  // Both kinds of purchase: a transfer that the node only confirmed is recovered under the approval of its handoff, or not at all.
  function assertApprovedHandoff(operation, journal) {
    if (journal?.journalStage === 'confirm-acknowledged' && !retainedRows(operation.accountId, operation.id).proof)
      throw recoveryUncertain('the confirmed transfer needs its approved handoff');
  }

  // A pointer saved with no source event (the process stopped between saving it and the status move): only the journal's
  // issued transfer of that same hash completes the move, once, under one transaction that re-reads the row and pointer.
  async function completeSavedPointer(operation, saved, found, handout) {
    if (found.status !== 'issued' || found.hash !== saved) throw recoveryUncertain('the journal holds no issued transfer for the saved pointer');
    const current = hashTransaction(operation, saved, () => {
      const stored = ops.get(operation.accountId, operation.id), pointer = coordinates.get(operation.id);
      if (pointer?.reportedTxHash !== saved || pointer.verifiedAt || !['payment_handoff', 'payment_uncertain'].includes(stored.status)) return stored;
      return move(stored, 'broadcast_reported', { txHash: saved, source: RECOVERED_SOURCE });
    });
    return verifySettlement(current, false, handout);
  }

  // Save the confirmed transaction with the handoff it accounts for, in the cancellation itself.
  const confirmedConsumer = ({ terms }, nonce, hash) => ({ consumedBy: hash, confirmedConsumption: {
    txHash: hash, nonce, payer: terms.buyer.wallet, network: terms.network, chainIdentity: terms.domain?.chainIdentity,
  } });
  const outsideSource = 'cancel refused: the buyer nonce was used outside the operator source; readback only';
  const pendingWrite = 'another retained write by this wallet is not read back yet, or its terms cannot be read';
  const pendingEnd = 'another write of this wallet used the nonce, and nothing proves that this payment can never run';
  const undecidedNonce = 'the payer nonce is used and nothing is decided about it yet';

  function sourceCancelProof({ payloadHash, nonceFence, expectedNonce }, chainNonce, consumedBy) {
    const kind = consumedBy ? 'operator-source-refused-consumed' : 'operator-source-cancelled';
    return { kind, payloadHash, nonceFence, expectedNonce, chainNonce, ...(consumedBy && { consumedBy }) };
  }

  // Ends an ordinary order only while its status and its saved payment, or their absence, are still what the cancel decided on.
  function cancelUnchangedOrdinary(operation, coords, data) {
    const snapshot = canonicalize(coords ?? null);
    const ended = transaction(db, () => {
      const current = getForCancel(operation.accountId, operation.id);
      // A report can change the payment without changing the purchase status.
      if (current.status !== operation.status || canonicalize(coordsForCancel(operation.id) ?? null) !== snapshot) return current;
      return move(operation, 'cancelled', data, getForCancel);
    });
    return { operation: ended, cancelled: ended.status === 'cancelled' };
  }

  function cancelUnchangedHandoff(operation, coords, data, kept) {
    const ended = storeCall(() => transaction(db, () => {
      const current = ops.get(operation.accountId, operation.id), saved = coordinates.get(operation.id);
      if (!isDeepStrictEqual(current, operation) || !isDeepStrictEqual(saved, coords) || !RECOVERABLE.has(current.status)
        || (isTwoSided(current) && !hasCompleteCoords(saved)) || kept(saved, ops.history(current.id))) return current;
      // As for an ordinary order: the next order's review reads this check, saved together with the cancellation.
      if (data.reason === CANCELLED_UNISSUED) recordClose(current.id, saved);
      return move(current, 'cancelled', data);
    }));
    return { operation: ended, cancelled: ended.status === 'cancelled' };
  }

  // A native handoff whose transfer the operator's source refuses for a
  // cancelled payment's terms sent nothing through the source
  // (nativePaymentRefused), so a cancel that cannot end it yet leaves it
  // payment_handoff, never readback-only for that alone. With its nonce
  // unchanged the source's proof refused it for another retained write not
  // yet read back. Once its nonce is used, the source's readback of the write
  // that used it decides: one with this payment's settlement terms is
  // verified like a reported hash (it may settle it); any other says nothing about this
  // payment, which ends only once its own kept signed payment is proven over
  // (keptPaymentsEnded) and stays payment_handoff until then; so does one not read back yet, or
  // with terms that cannot be read. A nonce used outside the source leaves it
  // readback-only. null when the source does not refuse this transfer.
  // Over a host that closes payments, `held` is the result for a payment its relay never took and whose nonce is used. Then only
  // a write the source names decides, and the end asks the relay again; without one the nonce is saved and the purchase kept.
  async function refusedHandoff(operation, coords, nonce, held = null) {
    const used = nonce > coords.nonceFence;
    const lastEvent = () => ops.history(operation.id).at(-1)?.seq;
    const twoSided = twoSidedOrder(operation);
    const beforeProof = twoSided && (held ? storeCall(lastEvent) : lastEvent());
    const record = (type, data) => (held ? storeCall(() => ops.record(operation.id, type, data)) : ops.record(operation.id, type, data));
    const history = !held && used && isTwoSided(operation) ? ops.history(operation.id) : null;
    const confirm = (hash, answer) => {
      const seen = transferObservationRecord(answer, hash), body = observedTransaction(answer);
      return seen.status === 'included' && seen.sourceDisposition === 'included' && same(body?.content?.from, coords.from)
        && slotBodyAgrees(body, seen, { hash, wallet: coords.from, nonce: coords.expectedNonce })
        && (!same(seen.payee, coords.target) || seen.amountOs !== coords.amountOs);
    };
    const refused = await Promise.resolve(duringPaymentClose(held, () => paymentRead(operation, () => protocol.nativePaymentRefused(operation, coords, { consumer: used, ...(history ? { confirm } : {}) })))).catch((error) => { if (held && !isPurchaseStoreFailure(error)) noteUsed(operation, coords, nonce, true); throw error; });
    const by = refused && (used ? refused.consumer : 'pending');
    if (held && by !== 'pending' && !by?.hash) {
      record('payment_nonce_used', { nonce });
      return stillHeld(operation);
    }
    if (!refused) return null;
    if (by?.hash && by.sameTerms) {
      record('handoff_nonce_consumed', { txHash: by.hash, sameTerms: true });
      return continueProtocol({ ...await attachHashAndVerify(operation, by.hash, 'source-readback'), cancelled: false });
    }
    if (by?.hash) {
      if (twoSided && by.sameTerms !== false) return stillHeld(operation);
      const seen = { txHash: by.hash }, ends = await duringPaymentClose(held, async () => keptPaymentEnds(operation, coords, seen))
        .catch(error => { if (!history || error?.code !== 'payment_recovery_uncertain') throw error; });
      const data = { reason: CANCELLED_REFUSED, ...confirmedConsumer(operation, coords.payload?.content?.nonce, by.hash), nonce, nonceFence: coords.nonceFence };
      if (!twoSided && coversReport(ends, coords, seen)) {
        if (held) return endClosed(operation, held, data);
        return cancelUnchangedOrdinary(operation, coords, data);
      }
      data.sourceCancelProof = sourceCancelProof(coords, nonce, by.hash);
      // Only a used number accounted for by this proof can be discounted. Keep hashes and other uncertainty reasons.
      const covered = (event, number) => event.seq <= beforeProof && Number.isSafeInteger(number) && number <= nonce;
      const deferred = (event, reason) => event.type === 'cancel_deferred' && event.data?.reason === reason;
      const kept = (saved, events) => {
        if (events.some(e => e.data?.usedNonce > saved.nonceFence && !(covered(e, e.data.usedNonce)
          && (deferred(e, undecidedNonce) || deferred(e, pendingWrite))))) return true;
        return purchaseShowsPayment(saved, events.map(event => {
          const note = event.type === 'payment_nonce_used' || deferred(event, pendingWrite) || deferred(event, pendingEnd)
            || (event.type === 'payment_uncertain' && event.data?.reason === outsideSource);
          return note && covered(event, event.data?.nonce) ? { ...event, data: { ...event.data, nonce: undefined } } : event;
        }));
      };
      if (!coversReport(ends, coords, seen)) {
        if (ends === null && history && refused.unsigned === true) {
          let ended;
          await protocol.nativePaymentRefused(operation, coords, { consumer: true, confirm, finish(hash) {
            if (hash === by.hash) ended = cancelUnchangedHandoff(operation, coords, data,
              (saved, events) => !isDeepStrictEqual(history, events) || kept(saved, events));
          } });
          if (ended?.cancelled) return ended;
        }
        if (held) noteUsed(operation, coords, nonce, true);
        else ops.record(operation.id, 'cancel_deferred', { reason: pendingEnd, consumedBy: by.hash, nonce });
        return { operation, cancelled: false, message: `Not cancelled: transaction ${by.hash} used this payment's wallet transaction number, which does not show that this payment can never run, and no hash of this payment is known or proven over. ${operation.id} stays open. If the payment landed, call verify_deal with its hash.` };
      }
      if (held) return endClosed(operation, held, data, null, kept);
      return cancelUnchangedHandoff(operation, coords, data, kept);
    }
    if (by === 'pending') {
      record('cancel_deferred', { reason: pendingWrite, ...(held ? { usedNonce: nonce } : { nonce }) });
      return { operation, cancelled: false, message: `Not cancelled yet: the operator's source refused this payment's transfer, so it was not sent, but another write by this wallet is not read back yet, or its terms cannot be read. ${operation.id} stays open; call cancel_wallet_handoff again shortly.` };
    }
    return { operation: move(operation, 'payment_uncertain', { reason: outsideSource, nonce }), cancelled: false };
  }

  // Keeps the highest payer nonce that was read as used while nothing could be decided about it.
  function noteUsed({ id }, coords, nonce, markStore = false) {
    const read = () => ops.history(id);
    if (!(nonce > highestRead(coords, markStore ? storeCall(read) : read()))) return;
    const write = () => ops.record(id, 'cancel_deferred', { reason: undecidedNonce, usedNonce: nonce });
    if (markStore) storeCall(write); else write();
  }

  // The highest payer nonce any check read, or the one saved at the handoff.
  const highestRead = ({ nonceFence }, events) => Math.max(nonceFence, ...events.flatMap(({ data }) => [data?.nonce, data?.usedNonce]).filter(Number.isSafeInteger));

  // Mark the store reads alone. Ownership and host checks keep their own refusals.
  const purchaseForCancel = (accountId, id) => ownedPurchase(accountId, id, undefined, getForCancel);

  // The answer of a cancel that could not close the payment its host's relay began. It writes nothing; a cancel that another process
  // finished meanwhile is told as it is stored.
  function stillHeld({ accountId, id }, message = 'This payment is still unresolved. The wallet remains held.') {
    const operation = purchaseForCancel(accountId, id);
    if (operation.status === 'cancelled') return { operation, cancelled: true };
    return { operation, cancelled: false, message };
  }
  const failureUnproven = (hash) => `Not cancelled: this payment, transaction ${hash}, failed on the chain, but either nothing proves that it is never applied again, or another `
    + 'write of this wallet is still open. The payment stays held and the wallet cannot start another purchase. No second payment is sent for this purchase.';


  const recordClose = (id, { payloadHash, nonceFence }) => ops.record(id, 'payment_close_checked', { payloadHash, nonceFence });

  // Ends a purchase whose payment is closed, or was never taken by its relay, and whose transfer the source refuses from now on (`held`, from
  // cancelNativePayment). One transaction reads its rows again, has that confirmed on them, and saves the `closed` check and the status, or nothing.
  function endClosed({ accountId, id }, held, data, closed = null, showsPayment = purchaseShowsPayment) {
    return storeTransaction(transaction, db, (check) => {
      const operation = check(() => purchaseForCancel(accountId, id));
      const saved = coordsForCancel(id), events = storeCall(() => ops.history(id));
      if (operation.status === 'cancelled') return { operation, cancelled: true }; // another cancel ended it meanwhile
      check(() => {
        if ((!closed && showsPayment(saved, events)) || (held.usedNonce === undefined && usedOnRecord(saved, events))) {
          throw new OperationError('payment_recovery_uncertain', 'the purchase\'s own records show a sign of a payment', { operationId: id });
        }
        finishPaymentClose(held, { operation, coordinates: saved, events });
      });
      if (closed || held.cancelled) storeCall(() => recordClose(id, closed ?? saved));
      const ended = storeCall(() => ops.transition(id, operation.status, 'cancelled', { data }));
      return { operation: ended, cancelled: true };
    });
  }

  // Ends a purchase whose reported transfer (`txHash`) is proven failed for good. One transaction reads its
  // rows again and, only while they still hold that failed observation, saves that check and the status, or nothing.
  // In a two-sided purchase a payer number that a check read as used needs a proof that explains it (`numberExplained`); without one it stays
  // held. The failure explains its own number only: a higher one was used by another transaction, so it stays held too.
  // An ordinary purchase ends on the proven failure alone: its cancel does not judge the payer number.
  // The wallet's lane reads the check and the reason saved here, so order and wallet are freed together (payment-proof-lane.mjs).
  function endFailed({ accountId, id }, txHash, { ended: snapshot, numberExplained }) {
    return transaction(db, () => {
      const operation = purchaseForCancel(accountId, id), saved = coordsForCancel(id), { reportedTxHash, observation, verifiedAt, nonceFence, expectedNonce } = saved;
      if (canonicalize(saved) !== snapshot || operation.status !== 'payment_uncertain' || verifiedAt || reportedTxHash !== txHash || observation?.txHash !== txHash || observation.txStatus !== 'failed' || storeCall(() => namedElsewhere.get({ hash: txHash, id }))) return stillHeld(operation);
      const highest = highestRead(saved, storeCall(() => ops.history(id))), used = highest > nonceFence;
      if (used && !(numberExplained && highest <= expectedNonce) && twoSidedOrder(operation)) return stillHeld(operation, failureUnproven(txHash));
      if (closesPayments(protocol) || isTwoSided(operation) || hasRfqPaymentTerms(operation)) ops.record(id, 'payment_failure_checked', { txHash, nonceFence, ...(used && numberExplained && { numberExplained: true }) });
      return { operation: ops.transition(id, operation.status, 'cancelled', { data: { reason: CANCELLED_FAILED, txHash, nonceFence } }), cancelled: true };
    });
  }

  // Retire only a stored, ended purchase's plan. An elapsed approval still needs cancel to save expiry.
  async function retireUnsentAgreementPlan(request) {
    assertPurchaseOpen();
    const operation = ownedPurchase(request?.accountId, request?.operationId);
    protocol?.assertBuyerAccess?.(operation.terms.buyer.wallet, operation);
    if (!protocol?.retireUnsentAgreementPlan) throw protocolUnavailable(operation);
    return protocol.retireUnsentAgreementPlan(operation);
  }

  // Cancel a purchase that was never handed to a wallet (no coordinates); a
  // native handoff is decided by the operator's source below; any other
  // handoff stays open unless its nonce slot shows this payment, which settles
  // it. The model may call this: cancelling never moves funds, and a
  // late landing of the old payload is still recorded by verify_deal.
  async function reviewRestart(row, closing) {
    const latest = () => ownedPurchase(row.accountId, row.id);
    const review = current => restartReview(current, coordinates.get(row.id), ops.history(row.id), { ...restart, holder: () => restart.holder(current, closing) });
    const held = (operation = latest()) => ({ operation, cancelled: operation.status === 'cancelled', ...lookAgain, message: 'Not known yet. The wallet remains held.' });
    try {
      if (row.status === 'cancelled') {
        const fresh = latest(), { guidance } = review(fresh);
        return { operation: fresh, cancelled: true, ...guidance, message: guidance?.next };
      }
      const initial = review(row);
      if (!closing && initial.holder === 'prepared') return { operation: row };
      if (!closing && initial.holder) return null;
      if (!initial.create && !initial.seller && !initial.cancellable && initial.guidance?.stoppedAfterRestart !== 'cancel') return held();
      const patch = await restartReadback(row, initial, restart);
      if (!patch) return held();
      const operation = transaction(db, () => {
        assertPurchaseOpen();
        let current = latest();
        protocol.assertBuyerAccess(current.terms.buyer.wallet, current);
        if (current.status !== row.status || approvalElapsed(current)
          || JSON.stringify(current.state) !== JSON.stringify(row.state)) return null;
        const checked = review(current);
        if (checked.holder !== initial.holder || checked.guidance?.stoppedAfterRestart !== initial.guidance?.stoppedAfterRestart
          || checked.create !== initial.create || checked.seller !== initial.seller) return null;
        if (initial.create || initial.seller) {
          const p = current.state.protocol, revision = (p.revision ?? 0) + 1;
          const state = { protocol: { ...p, ...patch, revision, progressGeneration: (p.progressGeneration ?? p.revision ?? 0) + 1 } };
          current = ops.transition(row.id, row.status, row.status, { state, event: 'protocol_restart_read_back' });
        }
        if (!closing) return current;
        const { guidance, cancellable } = review(current);
        if (Boolean(initial.holder) !== Boolean(cancellable) || (!cancellable && guidance?.stoppedAfterRestart !== 'cancel')) return null;
        requireUnpaid(provenUnpaid, current);
        if (checked.unclaimed) current = restart.dropUnissuedIntent(current, 'handoff-not-issued');
        const closed = move(current, 'cancelled', { reason: 'cancelled by account owner', nonceFence: null,
          ...(checked.holder !== 'prepared' && { stoppedAfterRestart: !cancellable }) });
        if (checked.unclaimed && (closed.status !== 'cancelled' || closed.state.protocol.walletAnchor !== null)) throw new OperationError('invalid_state', lookAgain.next);
        return closed;
      });
      if (!operation) return held();
      const fresh = latest(), { guidance } = review(fresh);
      if (initial.holder === 'prepared') return { operation: fresh, cancelled: fresh.status === 'cancelled' };
      return { operation: fresh, cancelled: fresh.status === 'cancelled', ...guidance, message: guidance?.next };
    } catch (error) {
      if (admissionRefused(error) || isHostStopRefusal(error)) throw error;
      logger?.warn('restart_review_held', { operationId: row.id, errorCode: error?.code ?? null, record: error?.details?.record ?? null });
      return held();
    }
  }

  const hasCompleteCoords = (coords) => Boolean(coords
    && typeof coords.network === 'string' && coords.network
    && typeof coords.from === 'string' && coords.from
    && typeof coords.payloadHash === 'string' && /^[0-9a-f]{64}$/.test(coords.payloadHash)
    && Number.isSafeInteger(coords.nonceFence) && coords.nonceFence >= 0
    && Number.isSafeInteger(coords.expectedNonce) && coords.expectedNonce > coords.nonceFence);

  // The closed wallet window of a page that was handed a negotiated payment. It ends by the proof of a fixed price, and only while the
  // saved rows and the wallet's journal show that the key was never called for it. The source then refuses this transfer for good.
  // Resolves null for every doubt: the payment stays handed out, and the check at the end of its time still decides.
  async function cancelUncalled(operation) {
    const { id, accountId } = operation, coords = coordsForCancel(id), closing = closesPayments(protocol);
    if (!rfqPayment?.handOver || operation.status !== 'payment_handoff' || !hasCompleteCoords(coords) || coords.verifiedAt
      || !usesNativeAgreementPayment(operation) || typeof protocol?.cancelNativePayment !== 'function') return null;
    const { payment } = rfqPayment.read(accountId, id);
    const shows = (saved, events) => purchaseShowsPayment(saved, events) || usedOnRecord(saved, events);
    if (payment.stage !== 'handed' || payment.signed || payment.used || shows(coords, storeCall(() => ops.history(id)))
      || await duringPaymentClose(closing, () => protocol.nativePaymentClaimed(operation, coords))) return null;
    const { nonce } = await readHandoffNonce(chain, operation.terms.buyer.wallet, coords);
    if (nonce === undefined) return null;
    const held = await duringPaymentClose(closing, () => protocol.cancelNativePayment(operation, coords, nonce, ...(closing ? [BUYER_CANCEL] : [])));
    const { payloadHash, nonceFence } = coords;
    if (nonce !== nonceFence) noteUsed(operation, coords, nonce);
    if (held.cancelled !== true) return null;
    if (held.proof) return endClosed(operation, held, { reason: CANCELLED_BEFORE_SIGNATURE, nonceFence }, { payloadHash, nonceFence });
    const data = { reason: CANCELLED_UNISSUED, nonceFence };
    const result = closing ? endClosed(operation, held, data) : cancelUnchangedHandoff(operation, coords, data, shows);
    return result.cancelled ? result : null;
  }

  async function cancel({ accountId, operationId }, unpaidOnly = false) {
    if (diagnostic()) assertPurchaseActionsAdmitted();
    const closing = closesPayments(protocol);
    const found = readOwnedPurchase(accountId, operationId, undefined, getForCancel);
    protocol?.assertBuyerAccess?.(found.terms.buyer.wallet, found);
    if (unpaidOnly && (!['agreement_pending', 'awaiting_approval', 'approved'].includes(found.status) ||
        found.state.protocol.transfer || coordsForCancel(operationId))) return { operation: found, cancelled: false };
    // A negotiated payment ends here only like a signed payment of a fixed price: by the proof for its own reported hash.
    // Bytes that were signed and never sent have no reported hash. They end by the same proof for the hash that the wallet kept.
    // A payment whose key was never called ends by the proof of a closed wallet window (cancelUncalled).
    // Without the proof the caller learns that cancellation was refused, and nothing is expired, reconciled or released.
    if (hasRfqPaymentTerms(found) && ['payment_handoff', 'payment_uncertain'].includes(found.status)
      && !(found.status === 'payment_uncertain' && coordsForCancel(found.id)?.reportedTxHash)) {
      let ended = null;
      for (const end of [cancelUncalled, broadcastWindow.cancelUnsent]) {
        if (ended) break;
        try {
          await assertBoundDomain(found, undefined, true);
          ended = await end(found);
        } catch (error) {
          if (admissionRefused(error) || isHostStopRefusal(error) || isPurchaseStoreFailure(error)) throw error;
          logger?.warn('payment_close_unresolved', { operationId: found.id, errorCode: error?.code ?? null });
        }
      }
      return ended ?? { operation: found, cancelled: false, message: 'This payment is still unresolved. The wallet remains held.' };
    }
    let operation = expireIfNeeded(found);
    if (reviewsRestart(operation)) return reviewRestart(operation, true);
    await protocol?.retryRejectedAgreement?.(operation);
    if (operation.status === 'broadcast_reported') {
      const missing = missingPayment(operation, coordsForCancel(operation.id));
      if (missing) throw missingError(missing);
    }
    if (!CANCELLABLE.has(operation.status)) throw new OperationError('invalid_state', `purchase is ${operation.status} and cannot be cancelled`);
    let coords = coordsForCancel(operation.id);
    if (!coords && !isTwoSided(operation)) {
      let earlier, closed = false;
      try {
        earlier = await earlierHandoff(operation, CANCELLABLE);
        // The closed key row is saved and read back before the order is cancelled below. A cancel stopped in between finds that row again.
        if (earlier && !coordsForCancel(operation.id)) {
          const events = storeCall(() => ops.history(operation.id)), handoff = events.find((event) => event.type === 'payment_handoff')?.data;
          closed = !(handoff && purchaseShowsPayment(handoff, events)) && await closeUncalledOf(protocol, earlier.operation, handoff?.payloadHash);
        }
      } catch (error) {
        if (isPurchaseStoreFailure(error)) throw error;
        logger?.warn('wallet_store_unreadable', { operationId: operation.id, errorCode: error?.code ?? null });
        const current = purchaseForCancel(accountId, operationId);
        const missing = missingPayment(current, coordsForCancel(operationId));
        if (missing) return { operation: current, cancelled: false, message: missing.next, reasonCode: missing.reasonCode };
        return stillHeld(current);
      }
      if (earlier) operation = earlier.operation;
      coords = coordsForCancel(operation.id);
      if (closed && !coords) {
        return cancelUnchangedOrdinary(operation, null, { reason: CANCELLED_BEFORE_SIGNATURE, nonceFence: null });
      }
      if (!coords && earlier && !RECOVERABLE.has(operation.status)) return stillHeld(operation, closing ? undefined : HANDED_DETAILS_LOST);
    }
    const missing = missingPayment(operation, coords);
    if (missing) return { operation, cancelled: false, message: missing.next, reasonCode: missing.reasonCode };
    const moveOnCancel = (status, data) => move(operation, status, data, getForCancel);
    if (isTwoSided(operation) && RECOVERABLE.has(operation.status) && !hasCompleteCoords(coords)) {
      return stillHeld(operation);
    }
    if (coords) {
      if (usesNativeAgreementPaymentProfile(operation)) {
        // Re-read the bound hash and nonce before releasing either wallet lane.
        if (operation.status === 'payment_uncertain' && coords.reportedTxHash) {
          let checked;
          try { checked = await readPaymentForCancel(operation, coords, { protocol, closing, coordinates, namedElsewhere, assertBoundDomain, verifySettlement }); }
          catch (error) {
            if (error?.code !== 'payment_recovery_uncertain' || coords.observation?.txStatus !== 'failed' || coords.observation.txHash !== coords.reportedTxHash) throw error;
            return stillHeld(operation, failureUnproven(coords.reportedTxHash));
          }
          if (checked.ended) return endFailed(checked.operation, coords.reportedTxHash, checked);
          if (checked.held) return stillHeld(checked.operation, checked.message ?? failureUnproven(coords.reportedTxHash));
          if (checked.verification.outcome === 'verified') return continueProtocol({ ...checked, cancelled: false });
          if (checked.verification.outcome === 'never_executed') {
            const result = await broadcastWindow.cancel(checked.operation, coords.reportedTxHash, checked.closing);
            if (result?.included) return continueProtocol({ ...await verifySettlement(checked.operation, true), cancelled: false });
            return result ?? stillHeld(checked.operation);
          }
        }
        // Cancellation needs proof before and under the payer's lane lock. A claim keeps the payment readback-only.
        // Ask about the claim before a network read because the signature lease holds the connection.
        // A purchase left uncertain by a wallet error or a cancel that met a
        // live claim is decided the same way; one with a saved hash is not.
        // Over a host that closes payments its relay began, any doubt but one about a payment that relay never took keeps the purchase.
        if (typeof protocol?.cancelNativePayment === 'function' && !coords.reportedTxHash) {
          let claimed, nonce, held;
          try {
            claimed = await duringPaymentClose(closing, () => paymentRead(operation, () => protocol.nativePaymentClaimed(operation, coords)));
            if (claimed === undefined && isTwoSided(operation)) return stillHeld(operation); // the source says null for "not claimed"
            if (!claimed) {
              await assertBoundDomain(operation, undefined, true);
              const read = await readHandoffNonce(chain, operation.terms.buyer.wallet, coords);
              if (read.reason) return stillHeld(operation, closing ? undefined : read.reason);
              nonce = read.nonce;
              held = await Promise.resolve(duringPaymentClose(closing, () => protocol.cancelNativePayment(operation, coords, nonce, ...(closing ? [BUYER_CANCEL] : [])))).catch((error) => { if (closing && !isPurchaseStoreFailure(error)) noteUsed(operation, coords, nonce, true); throw error; });
              if (held.unresolved || held.usedNonce !== undefined) noteUsed(operation, coords, nonce, closing); // saved before the source is asked about it
              const { payloadHash, nonceFence } = coords;
              const proof = isTwoSided(operation) ? { sourceCancelProof: sourceCancelProof(coords, nonce) } : {};
              if (held.proof) return endClosed(operation, held, { reason: CANCELLED_BEFORE_SIGNATURE, nonceFence, ...proof }, { payloadHash, nonceFence });
              if (held.usedNonce !== undefined) return await refusedHandoff(operation, coords, held.usedNonce, held);
              if (closing && held.cancelled) return endClosed(operation, held, { reason: CANCELLED_UNISSUED, nonceFence, ...proof });
            }
            if (closing && (claimed || held.unresolved)) return stillHeld(operation);
          } catch (error) {
            if (isTwoSided(operation) && error?.code === 'eb_history_unavailable') return stillHeld(operation);
            if (!closing || admissionRefused(error) || isHostStopRefusal(error) || isPurchaseStoreFailure(error)) throw error;
            logger?.warn('payment_close_unresolved', { operationId: operation.id, errorCode: error?.code ?? null });
            return stillHeld(operation);
          }
          if (!claimed) {
            if (held.cancelled) {
              // A hash reported, or a used number saved, while the source decided keeps the purchase open; the source refuses its own send of it either way.
              if (!twoSidedOrder(operation)) {
                const ended = transaction(db, () => {
                  const { id, status } = operation, current = getForCancel(operation.accountId, id);
                  const saved = coordsForCancel(id), events = storeCall(() => ops.history(id));
                  if (current.status !== status || canonicalize(saved ?? null) !== canonicalize(coords) || purchaseShowsPayment(saved, events) || usedOnRecord(saved, events)) return current;
                  recordClose(id, coords);
                  return ops.transition(id, status, 'cancelled', { data: { reason: CANCELLED_UNISSUED, nonceFence: coords.nonceFence } });
                });
                return { operation: ended, cancelled: ended.status === 'cancelled' };
              }
              // Only one clear answer for a number the chain has not used ends a two-sided purchase.
              const kept = (saved, events) => held.cancelled !== true || Boolean(held.claimed) || nonce !== saved.nonceFence
                || purchaseShowsPayment(saved, events) || usedOnRecord(saved, events);
              return cancelUnchangedHandoff(operation, coords, { reason: CANCELLED_UNISSUED, nonceFence: coords.nonceFence,
                sourceCancelProof: sourceCancelProof(coords, nonce) }, kept);
            }
            claimed = held.claimed;
            if (!claimed) {
              const refused = await refusedHandoff(operation, coords, nonce);
              if (refused) return refused;
            }
          }
          if (claimed) {
            return { operation: moveOnCancel('payment_uncertain', { reason: 'cancel refused: the operator source already claimed this native transfer; readback only', claimed }), cancelled: false,
              message: `Not cancelled: the wallet had already started sending this payment, so it may be on its way. ${operation.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.` };
          }
        }
        return { operation: moveOnCancel('payment_uncertain', { reason: 'issued native delivery cannot be cancelled/reissued; readback only' }), cancelled: false,
          message: `Not cancelled: nothing shows that this payment was never sent. ${operation.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.` };
      }
      // Negotiated payments require wallet evidence even when the saved profile is incomplete.
      if (hasRfqPaymentTerms(operation)) return stillHeld(operation);
      // Only a matching payment can settle this handoff. Otherwise it stays open.
      await assertBoundDomain(operation, undefined, true);
      const wallet = operation.terms.buyer.wallet;
      // The smallest transaction that takes this nonce is a 1 DEM self-transfer. When the wallet's
      // own other transaction already holds the slot (slotTx) a release would be refused, so the answer names that transaction instead.
      const open = (reason, slotTx = null) => ({
        operation: moveOnCancel('payment_uncertain', { reason, nonceFence: coords.nonceFence }), cancelled: false,
        ...(slotTx ? { slotTxHash: slotTx } : { release: buildNativeTransferPayload({ from: wallet, to: wallet, amountOs: RELEASE_AMOUNT_OS, nonce: coords.expectedNonce, timestamp: now(), encoding: config.demAmountEncoding }) }),
        message: slotTx ? `Not cancelled: ${operation.id} stays open and blocks this wallet's next purchase. Wallet transaction number ${coords.expectedNonce} is already ${slotTx}, so no release can be sent. On this network that transaction does not end the purchase; if the payment landed, call verify_deal with the payment's hash.`
          : `Not cancelled: nothing proves the payment was never sent, so ${operation.id} stays open and blocks this wallet's next purchase. Send the release transfer (wallet transaction number ${coords.expectedNonce}). Report its hash only after it has landed: on this network the landed release does not end the purchase by itself. If the payment landed instead, call verify_deal with the payment's hash.`,
      });
      // The release uses the payment nonce, so it replaces the payment in the total.
      // The release transfer is a paid write: over the host's ceiling cancel refuses with the purchase left as it was.
      const release = async (reason) => {
        if (config.demAmountEncoding !== 'os-string') {
          throw new OperationError(OS_DENOMINATION_REQUIRED, 'DACS_DEM_AMOUNT_ENCODING=dem-number is for reading only; preparing a release transfer for signing requires os-string');
        }
        await assertWriteWithinFeeCeiling(feeCeilingOs, chain);
        return open(reason);
      };
      const read = await readHandoffNonce(chain, wallet, coords);
      if (read.reason) return stillHeld(operation, read.reason);
      if (read.nonce < coords.expectedNonce) return release('cancel pending: the handed-off transfer may still land; waiting for its nonce slot to be used');
      const slot = typeof chain.findTransferAtNonce === 'function' ? await chain.findTransferAtNonce(wallet, coords.expectedNonce) : { status: 'unknown' };
      // Only the slot's own row, read back by hash, can settle the purchase. No page of the history shows a skipped slot: the node orders
      // it by signed timestamp, the payment carries this service's clock, so a page can drop the slot's row and keep rows on both sides.
      if (slot.status !== 'found') return release('cancel pending: the nonce slot is used but its transaction could not be found in the wallet history');
      // Read the same signed transfer and execution facts as settlement.
      let taken = null, unreadable = 'it is not an included transfer from this wallet at this nonce';
      try {
        const slotHash = canonicalHash(slot.hash);
        const observation = await chain.observeTransfer(slot.hash);
        const seen = transferObservationRecord(observation, slotHash);
        if (seen.status === 'included' && slotBodyAgrees(observedTransaction(observation), seen, { hash: slotHash, wallet, nonce: coords.expectedNonce })) taken = seen;
      } catch (error) { unreadable = String(error?.message ?? error); }
      if (!taken) return release(`cancel pending: the transaction that used the nonce slot could not be read back: ${unreadable}`);
      if (same(taken.payee, operation.terms.seller.payee) && taken.amountOs === operation.terms.price.amountOs) {
        return continueProtocol({ ...await attachHashAndVerify(operation, slot.hash, 'nonce-slot-readback'), cancelled: false });
      }
      return open('cancel pending: on this network another transaction at the nonce slot does not prove the payment can never land', slot.hash);
    }
    if (!isTwoSided(operation)) return cancelUnchangedOrdinary(operation, null, { reason: 'cancelled by account owner', nonceFence: null });
    const result = storeCall(() => transaction(db, () => {
      const current = ops.get(operation.accountId, operation.id);
      if (RECOVERABLE.has(current.status) || coordinates.get(current.id)) return stillHeld(current);
      if (PAID_STATUSES.has(current.status)) return null;
      if (current.status !== operation.status) return { operation: current, cancelled: current.status === 'cancelled' };
      if (provenUnpaid?.(current) !== true) return null;
      const next = move(current, 'cancelled', { reason: 'cancelled by account owner', nonceFence: null });
      return { operation: next, cancelled: next.status === 'cancelled' };
    }));
    if (result === null) requireUnpaid(null, operation); // refuses: the store was read, the payment is unknown
    return result;
  }

  // The payment record of a negotiated price follows its ended purchase. After a stop in between, the next recover saves it.
  async function cancelAndSettle(request, unpaidOnly) {
    const result = await cancel(request, unpaidOnly === true);
    if (result.cancelled && rfqPayments && hasRfqPaymentTerms(result.operation)) await rfqPayments.recover(result.operation);
    return result;
  }

  async function closeBeforePayment({ operationId, token }) {
    assertPurchaseOpen();
    return transaction(db, () => {
      const { operation } = authorizedPortalPurchase(operationId, token);
      if (coordinates.get(operation.id)) return { closed: false };
      if (!twoSidedOrder(operation)) return { closed: false }; // refuses an order with parts of the two-sided check but not its marker
      if (['awaiting_approval', 'approved'].includes(operation.status)) {
        if (separateStart(operation)) return { closed: false };
        requireUnpaid(provenUnpaid, operation);
        ops.transition(operation.id, operation.status, 'cancelled', { data: { reason: 'closed by the buyer before any payment was handed out' } });
      } else if (!['cancelled', 'expired', 'terms_changed', 'agreement_rejected'].includes(operation.status)) {
        throw new OperationError('invalid_state', `purchase is ${operation.status}`);
      }
      return { closed: true };
    });
  }

  // A pending result already spent its wait in continueProtocol. Diagnostics wait before projecting the row.
  const withFinalProof = action => async request => {
    const result = await action(request);
    if (!result.operation || !twoSidedOrder(result.operation)) return result;
    if (result.verification?.authority === 'unqualified_host' || result.verification?.reason === 'payment_result_unproven') return result;
    const saved = await afterProof(result);
    return proofMissing(saved.operation) && saved.verification?.outcome !== 'not_matched_yet'
      ? { ...saved, verification: { ...saved.verification, outcome: 'not-proven', reason: PAYMENT_NODE_ONLY } } : saved;
  };
  function setTalkEnd(operationId, jobId, end) {
    assertPurchaseOpen();
    return saveTalkEnd({ db, ops: { ...ops, get: ownedPurchase }, transaction, now: () => expiryClock(now) }, operationId, jobId, end);
  }

  let host = !passive && buyerTalkOf(protocol);
  // Open the talk here, so that its purchase host reaches negotiatedPurchase below.
  if (host?.openStore) host = { ...host, ...host.openStore({ checks: buyerChecksOf(protocol), commands: buyerCommandsOf(protocol) }), openStore: undefined };
  // The host's own admission throws its refusal. The payment host then saves nothing.
  const sellerRefusal = row => { admitPurchase?.(row); return checksInTx(row); };
  // The seller's Listing, credentials and admission for a negotiated payment, with the checks of a two-sided fixed price.
  // Then both check records are proven again, so nothing is approved or handed out on a proof that is out of reach.
  // Resolves null, 'ended' for a purchase that these checks closed, 'recheck' for a missing proof, 'withdrawn' for a check record that is
  // gone for good, or 'held' without a clear answer.
  async function recheckSeller({ accountId, id, status: before }) {
    let held = 'held';
    try {
      const row = ops.get(accountId, id), atHandoff = before === 'approved';
      const { outcome, recheck } = await recheckListing(row, { fresh: true });
      if (outcome === 'changed') move(row, 'terms_changed', { ...(atHandoff ? {} : { stage: 'pre-approval' }), checks: recheck.checks });
      else if (outcome === 'same' && (atHandoff || await paymentRead(row, options => protocol.refreshCredentials(row, options)) === true)) {
        const refusal = transaction(db, () => sellerRefusal(ops.get(accountId, id)));
        if (refusal === null) {
          await paymentRead(row, options => protocol.twoSidedStep(ops.get(accountId, id), () => true, options))
            .catch(error => { if (error?.code === 'withdrawn') held = 'withdrawn'; else if (error?.code === 'recheck' || !(error instanceof OperationError)) held = 'recheck'; throw error; });
          // The settlement rule of the fixed-price handoff. Refused here, the order stays approved.
          if (atHandoff && await paymentRead(row, options => settlementRuleOf(protocol, row, undefined, options)) !== 'active') return 'held';
          return null;
        }
        ops.record(id, 'handoff_refused', { reason: refusal.code });
      }
    } catch { /* No clear answer. Nothing is approved or handed out on it. */ }
    return ops.get(accountId, id).status === before ? held : 'ended';
  }
  const paymentLaneOfTalk = host && rfqPaymentLaneOf(protocol);
  const paymentPorts = host?.payment && { ...openRfqPaymentSend({ wallet: host.payment.wallet, lane: paymentLaneOfTalk, protocol, ops, coordinates, chain, now: payClock, marginMeasured }), ...host.payment };
  const rfqPayment = host && openRfqPaymentHost({ lane: paymentLaneOfTalk, ports: paymentPorts, db, ops, coordinates, transaction, chain, challenges, recheckSeller, sellerRefusal, recoverPayment,
    purpose: PURPOSES.APPROVE_PURCHASE, now: payClock, open: assertPurchaseOpen, paidOrders, assertNoUnresolved, assertBoundDomain,
    proofStart: row => startAtHandoff(row, checks), assertReceipt: protocol.assertSellerReceiptReservation, approvalBinding, paymentPossibleUntil });
  const rfqPayments = host && withPaymentApproval(rfqPayment, createRfqPayment(rfqPayment));
  const talk = host && buyerTalkService({ host,
    unpaid: { get: getRow, transaction: run => transaction(db, run), provenUnpaid,
      noDeal: (row, lifecycle) => savedNoDeal(row, savedUnpaid(db, row.id), lifecycle) },
    // `true` asks for the owner's own cancellation of an unpaid order. A row is ended inside the caller's transaction.
    cancel(request, current) {
      if (current === true) return cancelAndSettle(request, true);
      if (diagnostic()) assertPurchaseActionsAdmitted();
      protocol?.assertBuyerAccess?.(current.terms.buyer.wallet, current);
      return move(current, 'cancelled', { reason: 'cancelled by account owner', nonceFence: null });
    },
    entry: buyerEntryOf(protocol), checks: buyerChecksOf(protocol), setTalkEnd,
    purchase: negotiatedPurchase({ ...host.purchase, adoption: buyerAdoptionOf(protocol) }),
    payment: leadPaidOrder(rfqPayments, { lane: paidOrderOf(protocol), purchase: host.purchase, read: getRow, coordinates, continueOrder: continueProtocol }),
    read(id, token) { assertPurchaseOpen(); return authorizedPortalPurchase(id, token).operation; },
  });
  const service = {
    ...(talk && { startTalk: talk.startTalk, talkStep: talk.talkStep, closeTalks: talk.close }),
    ...(withTalkEnd && { setTalkEnd }),
    closeBeforePayment, acknowledgePaidOrders,
    prepare, status, issueApprovalChallenge, approve, prepareHandoff, nativePaymentLane, nativePaymentLaneRead, verifyDealPassive, settleRetainedAgreement, settleRetainedPayment, cancel: cancelAndSettle, retireUnsentAgreementPlan, portalOperation: (id, token) => portalOperation(id, token, 'readback'), portalEvidence,
    agreementBeginRequest, agreementBeginAccept, agreementIdentity, agreementDelegation, agreementIdentityAccept, agreementContextAccept, vetStep, agreementPlan,
    planRunning, agreementSubmit, completionRequest, completionCountersign,
    reportWalletResult: withFinalProof(reportWalletResult), verifyDeal: withFinalProof(verifyDeal),
    protocolRecheck: withFinalProof(protocolRecheck),
  };
  if (twoSided) Object.assign(service, { issueContinueChallenge, continuePurchase });
  if (!passive || twoSided) Object.assign(service, createApprovalSteps({
    db, ops, accounts, store, now: payClock, diagnostic, actionsAdmitted: purchaseActionsAdmitted,
    assertPurchaseOpen, ownedPurchase, authorizedPortalPurchase: (id, token) => authorizedPortalPurchase(id, token).operation, projectExpiry, purchaseNext, approvalBinding,
    requireInclusionMargin: operation => { requireInclusionMargin(operation); if (isTwoSided(operation)) paymentStartTime(operation); },
    display: () => typeof displaySnapshot === 'function' ? { displaySnapshot, buildDisplayInput, projectPurchaseDisplay } : null,
    publicService: () => publicServices.get(service), encoding: config.demAmountEncoding, origin: config.publicOrigin,
    continuationFor: operation => twoSided && isTwoSided(operation) ? continuationOf(protocol, operation) : null,
  }));
  projectPurchaseResults(service);
  stopRefusalRecorders.set(service, suspendOnStopRefusal);
  return service;
}

// The service actions that authenticate their request with the purchase's handoff token.
const TOKEN_ACTIONS = new Set(['startTalk', 'talkStep', 'closeBeforePayment', 'vetStep', 'acknowledgePaidOrders', 'issueApprovalChallenge', 'approve', 'issueContinueChallenge', 'continuePurchase', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult',
  'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck']);

// Each service's recorder for host stop refusals of its actions. Module-private.
const stopRefusalRecorders = new WeakMap();
const publicServices = new WeakMap();
export function bindPublicService(service, publicObject) { publicServices.set(service, publicObject); }

/** recordStopRefusal(service, action, args, refusal) records the suspension of the protocol purchase `args[0]` names, whether or not work is queued, when the host stop refused that call of the `service` action `action`, before or while it ran. Portal actions require a live link to record a suspension. Returns undefined; it never throws for an unknown object, action or request. */
export function recordStopRefusal(service, action, args, refusal) {
  stopRefusalRecorders.get(service)?.(action, args[0], refusal);
}
