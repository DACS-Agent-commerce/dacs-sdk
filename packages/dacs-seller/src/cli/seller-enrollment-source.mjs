// The enrollment source `dacs-seller start` gives the seller's wallet session: the verified enrollment reader over the seller's
// own node connection, pinned to the operator's enrollment attestation key. It passes the reader's answers on as they are.
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { openVerifiedEnrollmentReader } from '../devnet-demo/seller-enrollment-reader.mjs';

/**
 * Opens the seller's enrollment source. Options: the node connection's `endpoint`, `fetchImpl` and `transportAuthority`, the
 * seller's `claim`, its Listing's full `listingPin`, the operator's `trustedNode` pin (from `sellerEnrollmentTrustPin`) and
 * `clock` `{ now() }`, each passed to `openVerifiedEnrollmentReader` unchanged. Returns that reader's frozen
 * `{ entriesFor(claim, { sessionId, signal }), close() }` as it is: every entry the pinned node signed, revoked ones included,
 * in the reader's order, and its `enrollment_*` and `network_profile_mismatch` refusals. Throws KitOperationGuardError while the kit guard is off, before any
 * read, and the reader's own errors.
 */
export function createSellerEnrollmentSource({ endpoint, fetchImpl, transportAuthority, claim, listingPin, trustedNode, clock }) {
  assertKitOperationAdmitted('createSellerEnrollmentSource');
  return openVerifiedEnrollmentReader({ endpoint, transportAuthority, fetchImpl, claim, listingPin, trustedNode, clock });
}
