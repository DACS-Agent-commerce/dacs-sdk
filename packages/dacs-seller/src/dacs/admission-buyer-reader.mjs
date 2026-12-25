// Who the buyer of an admitted job is, read from the job's stored admission row.
import { canonicalize, sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { DemosClaimFormatError, addressForClaim } from './demos-claims.mjs';
import { pinValid } from './seller-transport-auth.mjs';

// The context states whose admission row names the job's buyer, beside a row settled with a successful context. A compensating row
// keeps its hold and slot but names no buyer.
const BUYER_NAMING_ADMISSION_STATES = Object.freeze(['admitted', 'running']);

/**
 * The lease's admission buyer reader. It reads the job's current admission row on every call and answers the buyer's address only
 * for a row of this job, this seller and this exact Listing pin, admitted, running or settled with a successful context. Any other
 * row, no row, or a buyer that is not a well-formed claim answers null.
 */
export function admissionBuyerReader({ admissionRecord, sellerClaim, sellerListingPin }) {
  const pinText = canonicalize(sellerListingPin);
  return (jobId) => {
    const row = admissionRecord(jobId);
    const namesBuyer = BUYER_NAMING_ADMISSION_STATES.includes(row?.state) || (row?.state === 'settled' && row.contextOutcome === 'success');
    if (!namesBuyer || row.jobId !== jobId || !sameCanonicalClaimIdentity(row.seller, sellerClaim) || !pinValid(row.listingPin)
      || canonicalize(row.listingPin) !== pinText) return null;
    try { return addressForClaim(row.buyer); } catch (error) {
      if (error instanceof DemosClaimFormatError) return null;
      throw error;
    }
  };
}
