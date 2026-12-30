import { normalizeDemosAddress } from './read-only-address.mjs';

export function confirmedPayment(operation, coords) {
  try {
    const t = operation.terms, hash = coords.reportedTxHash, obs = coords.observation, seen = obs.observation;
    const transfer = operation.state?.protocol?.transfer, payer = normalizeDemosAddress(t.buyer.wallet), payee = normalizeDemosAddress(t.seller.payee);
    return operation.status === 'settled_verified' && typeof coords.verifiedAt === 'string' && coords.verifiedAt.length > 0
      && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) && obs.txHash === hash && seen.txHash === hash
      && obs.chainMode === 'public-chain-read' && obs.txStatus === 'confirmed' && obs.slotConsumed === true
      && Array.isArray(obs.mismatches) && obs.mismatches.length === 0 && seen.status === 'included'
      && (!Object.hasOwn(seen, 'sourceDisposition') || seen.sourceDisposition === 'included')
      && Number.isSafeInteger(seen.blockNumber) && seen.blockNumber >= 0
      && Number.isSafeInteger(obs.txNonce) && obs.txNonce > 0 && obs.txNonce === coords.expectedNonce && coords.nonceFence === obs.txNonce - 1
      && typeof coords.network === 'string' && coords.network === t.network && typeof coords.amountOs === 'string' && coords.amountOs === t.price.amountOs && seen.amountOs === coords.amountOs
      && normalizeDemosAddress(coords.from) === payer && normalizeDemosAddress(seen.payer) === payer
      && normalizeDemosAddress(coords.target) === payee && normalizeDemosAddress(seen.payee) === payee
      && (transfer === undefined || (transfer.txHash === hash && transfer.blockNumber === seen.blockNumber));
  } catch { return false; }
}

// The payment receipts a verified native protocol purchase shows in its public status, read from what is stored: the
// operation, its saved coordinates and its event history. A receipt is shown only when the verified pointer, its observation,
// the saved transfer and a stored source event all name the same transaction; otherwise none is shown.

export const PURCHASE_TERMINAL_STATUSES = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);

/** The sources of a stored payment pointer that give a `payment` receipt: the portal's report, the portal's report with a wallet error, verify_deal, the source readback and the retained native journal. */
export const PAYMENT_SOURCES = Object.freeze(['portal', 'portal-wallet-error', 'verify_deal', 'source-readback', 'retained-native-journal']);
/** The sources that also give a `paymentRecovery` receipt: the pointer came from the wallet's own answer or its retained journal. */
export const RECOVERY_SOURCES = Object.freeze(['portal', 'portal-wallet-error', 'retained-native-journal']);

const SOURCE_EVENTS = new Set(['broadcast_reported', 'reported_hash_replaced']);

const checkpoint = (role, artifactKind) => Object.freeze({ role, artifactKind });
const BUYER_VERIFICATION = checkpoint('buyer-verification', 'CompositeVerificationRecord');
const SELLER_VERIFICATION = checkpoint('seller-verification', 'CompositeVerificationRecord');
const AGREEMENT = checkpoint('agreement', 'Agreement');
const FINALITY_COMMITMENT = checkpoint('finality-commitment', 'FinalityCommitmentRecord');

/**
 * The chain CREATEs a testnet protocol purchase has made at two stages, by named role, each role once per stage. At
 * `delivery-ready` (a verified Deliverable): six records of five kinds. At `post-issue-pre-observation` (the payment is
 * issued and the seller has not yet observed it, so no payment evidence or Deliverable exists): four records of three
 * kinds. Descriptive data for matching observed CREATEs by role; it never authorizes anything. Deeply frozen.
 */
export const PURCHASE_CREATE_CHECKPOINTS = Object.freeze({
  'delivery-ready': Object.freeze([BUYER_VERIFICATION, SELLER_VERIFICATION, AGREEMENT, FINALITY_COMMITMENT,
    checkpoint('payment-settlement', 'SettlementEvidence'), checkpoint('deliverable', 'Deliverable')]),
  'post-issue-pre-observation': Object.freeze([BUYER_VERIFICATION, SELLER_VERIFICATION, AGREEMENT, FINALITY_COMMITMENT]),
});

/**
 * attachSource(history, hash) returns the source of the first `broadcast_reported` or `reported_hash_replaced` event of
 * `history` that names `hash` with a source in PAYMENT_SOURCES, or null. The first attach is the pointer's provenance: a
 * later attach of the same hash does not change it.
 */
export function attachSource(history, hash) {
  const event = history.find(({ type, data }) => SOURCE_EVENTS.has(type) && data?.txHash === hash && PAYMENT_SOURCES.includes(data.source));
  return event ? event.data.source : null;
}

const RECOVERY_HASH = /^[0-9a-f]{64}$/;
export const RECOVERY_REFUSALS = Object.freeze({
  shared: 'another purchase of this wallet may own the same transfer, so the journal does not show whose payment it holds',
  mismatch: 'the journal holds no issued transfer for the saved pointer',
  rejected: 'the readback already rejected the transfer the journal holds',
  unreadable: 'the journal returned an unreadable recovery answer',
});

const refuseRecovery = (reason) => Object.freeze({ step: 'refuse', reason });

/** Choose from the stored facts first, then from the journal answer and the ownership check for an issued transfer. */
export function paymentRecoveryStep({ verified = false, savedHash, history = [], journal, sameTransferElsewhere } = {}) {
  if (typeof verified !== 'boolean' || !Array.isArray(history)) return refuseRecovery(RECOVERY_REFUSALS.unreadable);
  if (verified) return Object.freeze({ step: 'nothing', reason: 'already-verified' });
  if (savedHash && attachSource(history, savedHash) !== null) return Object.freeze({ step: 'verify', txHash: savedHash });
  if (journal === undefined) return Object.freeze({ step: 'read-journal' });
  if (journal?.status === 'uncertain') {
    const { error } = journal, reason = journal.reason ?? RECOVERY_REFUSALS.unreadable;
    return error === undefined ? refuseRecovery(reason) : Object.freeze({ step: 'refuse', reason, error });
  }
  if (journal?.status === 'issued') {
    if (typeof sameTransferElsewhere !== 'boolean') return refuseRecovery(RECOVERY_REFUSALS.unreadable);
    if (sameTransferElsewhere) return refuseRecovery(RECOVERY_REFUSALS.shared);
    if (typeof journal.hash !== 'string' || !RECOVERY_HASH.test(journal.hash)) return refuseRecovery(RECOVERY_REFUSALS.unreadable);
    if (savedHash && journal.hash === savedHash) return Object.freeze({ step: 'complete-saved', txHash: savedHash });
  } else if (journal?.status !== 'none') return refuseRecovery(RECOVERY_REFUSALS.unreadable);
  if (savedHash) return refuseRecovery(RECOVERY_REFUSALS.mismatch);
  if (journal.status === 'none') return Object.freeze({ step: 'nothing', reason: 'no-transaction-reported' });
  if (history.some((event) => event.type === 'pointer_rejected' && event.data?.txHash === journal.hash)) return refuseRecovery(RECOVERY_REFUSALS.rejected);
  return Object.freeze({ step: 'attach', txHash: journal.hash });
}

/**
 * paymentReceipts({ operation, coordinates, history }) returns `{ payment, paymentRecovery }`, `{ payment }` or `{}`.
 * Both need a `settled_verified` operation whose verified pointer (`coordinates.reportedTxHash` with `verifiedAt`) is the
 * hash of the stored observation and of the saved transfer (`operation.state.protocol.transfer`), and a stored source event
 * for it (attachSource). `payment` is the frozen `{ txHash, nonce, payer, payee, amount, blockNumber }` of the saved
 * handoff tuple; `paymentRecovery` is the frozen `{ txHash, nonce, source }`, only for a source in RECOVERY_SOURCES.
 */
export function paymentReceipts({ operation, coordinates, history }) {
  const txHash = coordinates?.reportedTxHash, transfer = operation.state?.protocol?.transfer;
  if (operation.terms?.protocol?.partyCheck === 'two-sided') {
    if (!transfer || !confirmedPayment(operation, coordinates)) return {};
  } else if (operation.status !== 'settled_verified' || !coordinates?.verifiedAt || !txHash || coordinates.observation?.txHash !== txHash || transfer?.txHash !== txHash) return {};
  const source = attachSource(history, txHash);
  if (source === null) return {};
  const nonce = coordinates.expectedNonce;
  const payment = Object.freeze({ txHash, nonce, payer: coordinates.from, payee: coordinates.target, amount: coordinates.amountOs, blockNumber: transfer.blockNumber });
  return RECOVERY_SOURCES.includes(source) ? { payment, paymentRecovery: Object.freeze({ txHash, nonce, source }) } : { payment };
}
