import { PAYMENT_OPEN } from '../dacs/seller-session-lifecycle.mjs';
import { claimForAddress } from '../signatures.mjs';

// From handoff the transfer may have left the wallet. A verified settlement keeps the same seller for delivery.
const KEEP_SELLER = new Set([...PAYMENT_OPEN, 'settled_verified']);

function savedBuyerClaim(row) {
  try { return claimForAddress(row.terms.buyer?.wallet); } catch { return undefined; }
}

/** The peer of this wallet's saved purchase for the job, or null when the row identifies none: `claims` holds the seller its saved Listing
 * names, `useOwnProfile` says whether the row's status keeps that seller without an enrollment. */
export function purchasePeers(row, jobId, own) {
  if (row?.terms?.protocol?.jobId !== jobId || savedBuyerClaim(row) !== own) return null;
  const seller = row.state?.protocol?.listing?.seller?.identity?.presentedBy;
  return typeof seller === 'string' ? { claims: [seller], useOwnProfile: KEEP_SELLER.has(row.status) } : null;
}
