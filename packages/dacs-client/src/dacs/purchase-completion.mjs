// The payment receipts a verified native protocol purchase shows in its public status, read from what is stored: the
// operation, its saved coordinates and its event history. A receipt is shown only when the verified pointer, its observation,
// the saved transfer and a stored source event all name the same transaction; otherwise none is shown.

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

/**
 * paymentReceipts({ operation, coordinates, history }) returns `{ payment, paymentRecovery }`, `{ payment }` or `{}`.
 * Both need a `settled_verified` operation whose verified pointer (`coordinates.reportedTxHash` with `verifiedAt`) is the
 * hash of the stored observation and of the saved transfer (`operation.state.protocol.transfer`), and a stored source event
 * for it (attachSource). `payment` is the frozen `{ txHash, nonce, payer, payee, amount, blockNumber }` of the saved
 * handoff tuple; `paymentRecovery` is the frozen `{ txHash, nonce, source }`, only for a source in RECOVERY_SOURCES.
 */
export function paymentReceipts({ operation, coordinates, history }) {
  const txHash = coordinates?.reportedTxHash, transfer = operation.state?.protocol?.transfer;
  if (operation.status !== 'settled_verified' || !coordinates?.verifiedAt || !txHash || coordinates.observation?.txHash !== txHash || transfer?.txHash !== txHash) return {};
  const source = attachSource(history, txHash);
  if (source === null) return {};
  const nonce = coordinates.expectedNonce;
  const payment = Object.freeze({ txHash, nonce, payer: coordinates.from, payee: coordinates.target, amount: coordinates.amountOs, blockNumber: transfer.blockNumber });
  return RECOVERY_SOURCES.includes(source) ? { payment, paymentRecovery: Object.freeze({ txHash, nonce, source }) } : { payment };
}
