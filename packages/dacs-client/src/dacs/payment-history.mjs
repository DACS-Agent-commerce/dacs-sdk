/**
 * Whether the purchase's own rows hold any sign of a payment since its handoff: a hash saved, observed, reported or named, also one
 * detached since, or a payer nonce once seen above the saved one, whatever the node answers later. `events` is its history.
 */
export function purchaseShowsPayment({ reportedTxHash, observation, nonceFence }, events) {
  const sinceHandoff = events.slice(events.findIndex((event) => event.type === 'payment_handoff') + 1);
  return Boolean(reportedTxHash || observation) || sinceHandoff.some(({ data }) => Boolean(data?.txHash) || data?.hashNamed === true || data?.nonce > nonceFence);
}

// A later, lower nonce reading cannot undo a saved observation of use.
export const usedOnRecord = ({ nonceFence }, events) => events.some(({ data }) => data?.usedNonce > nonceFence);
