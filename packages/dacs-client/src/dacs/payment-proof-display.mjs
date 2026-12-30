import { handoffStart, lacksProof, ONE_NODE, PAYMENT_NODE_ONLY } from './payment-inclusion.mjs';

// matchesPayment is the display's complete check of the stored observation, transfer and receipts.
export function paymentBasis(operation, coords, history, matchesPayment) {
  try {
    if (operation?.status !== 'settled_verified' || matchesPayment(operation, coords, history) !== true) return 'none';
    if (handoffStart(history) === ONE_NODE) return ONE_NODE;
    return lacksProof(operation, coords.reportedTxHash, history) ? 'node-only' : 'signed-block';
  } catch { return 'none'; }
}

export const finalBasis = (basis) => basis === 'signed-block' || basis === ONE_NODE;
export const deliveryOpen = (state, basis) => state === 'paid' || (state === 'possible' && basis === 'node-only');

export function paymentNext(input, payment, delivery, { withNumber, PROFILE_NEXT, PAYMENT_UNCERTAIN_NEXT }) {
  if (payment.state !== 'possible' || input?.paymentBasis !== 'node-only') return null;
  const incompatible = input.mode === 'incompatible';
  // Completion needs the signed block. Until then only a delivery that is already saved and checked can be read.
  const fetch = delivery === 'verified';
  return {
    actions: fetch ? ['check status', 'fetch delivery'] : ['check status'],
    reason: incompatible ? 'PROFILE-JOB-HELD' : PAYMENT_NODE_ONLY,
    next: withNumber(incompatible ? (fetch ? 'Read delivery.' : PROFILE_NEXT) : PAYMENT_UNCERTAIN_NEXT, input),
  };
}

export function paymentReason(reason, basis) {
  return !reason && basis === ONE_NODE ? 'Paid, according to one node.' : reason;
}
