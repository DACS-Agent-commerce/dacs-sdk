import { PAYMENT_OPEN } from '../dacs/seller-session-lifecycle.mjs';
import { claimForAddress } from '../signatures.mjs';

// From handoff the transfer may have left the wallet. A verified settlement keeps the same seller for delivery.
const KEEP_SELLER = new Set([...PAYMENT_OPEN, 'settled_verified']);

function savedBuyerClaim(row) {
  try { return claimForAddress(row.terms.buyer?.wallet); } catch { return undefined; }
}

/** The seller named by this wallet's saved Listing for the job, or null when the row identifies no such peer. */
export function purchasePeers(row, jobId, own) {
  if (row?.terms?.protocol?.jobId !== jobId || savedBuyerClaim(row) !== own) return null;
  const seller = row.state?.protocol?.listing?.seller?.identity?.presentedBy;
  return typeof seller === 'string' ? { claims: [seller], useOwnProfile: KEEP_SELLER.has(row.status) } : null;
}
