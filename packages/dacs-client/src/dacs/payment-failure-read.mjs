import { canonicalize } from '@kynesyslabs/dacs';
import { duringPaymentClose } from './payment-close-journal.mjs';
import { storeCall } from './purchase-store-failure.mjs';

// A saved failure can select a hash for a fresh source check when the
// ordinary observer has no answer. Only the source can prove its end.
// A failed payer history read keeps this cancellation pending on this attempt.
export async function readPaymentForCancel(operation, coords, { protocol, closing, coordinates, namedElsewhere, assertBoundDomain, verifySettlement }) {
  const checked = await verifySettlement(operation, true);
  const { outcome } = checked.verification;
  if (outcome === 'history_unavailable') return { ...checked, held: true,
    message: 'The payment history could not be read. The wallet remains held. Retry cancellation when the history is available. Do not pay again.' };
  if (!['execution_failed', 'failure_proof_required'].includes(outcome) || checked.operation.status !== 'payment_uncertain') return checked;
  await assertBoundDomain(checked.operation, undefined, true);
  const { id, terms } = operation, hash = coords.reportedTxHash, saved = storeCall(() => coordinates.get(id));
  const own = saved?.reportedTxHash === hash && !saved.verifiedAt && saved.payloadHash === coords.payloadHash
    && saved.observation?.txHash === hash && saved.observation.txStatus === 'failed'
    && saved.observation.txNonce === saved.expectedNonce && saved.observation.slotConsumed === false
    && saved.from === terms.buyer.wallet && saved.target === terms.seller.payee
    && saved.amountOs === terms.price.amountOs && saved.network === terms.network
    && !storeCall(() => namedElsewhere.get({ id, hash }));
  if (!own) return { ...checked, held: true };
  const snapshot = canonicalize(saved);
  const why = {};
  const failed = await duringPaymentClose(closing, () => protocol?.nativePaymentFailed?.(checked.operation, saved, why));
  if (failed !== true) {
    if (!why.reason) return { ...checked, held: true };
    const message = `Not cancelled: this payment, transaction ${hash}, stays held because ${why.reason}. No second payment is sent for this purchase.`;
    return { ...checked, held: true, message };
  }
  return { operation: checked.operation, ended: snapshot, numberExplained: why.numberExplained === true };
}
