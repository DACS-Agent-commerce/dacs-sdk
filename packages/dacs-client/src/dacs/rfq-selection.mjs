import { OperationError } from '../client-errors.mjs';

export const isRange = row => row.state?.protocol?.listing?.pricing?.kind === 'negotiable';

export function selection(classifyPurchase, listing, { listingId, version, contentHash }) {
  return classifyPurchase({ disposition: 'verified', listing, pin: { listingId, version, contentHash } });
}

export function checkedRange(classifyPurchase, listing, pin) {
  const selected = selection(classifyPurchase, listing, pin);
  if (selected.ok === false) throw new OperationError(selected.code, 'This talk is unavailable.');
  if (selected.kind !== 'rfq') throw new OperationError('changed', 'Check the saved job.');
  return selected;
}
