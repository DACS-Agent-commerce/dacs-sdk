import { canonicalize } from './listing.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from './wallet-transactions.mjs';

// The smallest JSON object carrying the three mandatory bindings, so the four sizes above it cannot hold any extra member (,"":0).
const MINIMUM_REPORT_SIZE = Buffer.byteLength(canonicalize({
  jobId: '0'.repeat(26),
  agreementHash: '0'.repeat(64),
  settlementId: `demos:${'0'.repeat(64)}`,
}));

/**
 * Why a Listing cannot use inline storage delivery on the native profile, or null when its `expectedSizeBytes` is usable.
 * Does not throw.
 */
export function inlineDeliverySizeProblem(listing) {
  const size = listing?.offering?.deliverable?.expectedSizeBytes;
  return !Number.isSafeInteger(size) || size < MINIMUM_REPORT_SIZE || size > MAX_STORAGE_ARTIFACT_BYTES
    || (size > MINIMUM_REPORT_SIZE && size < MINIMUM_REPORT_SIZE + 5)
    ? `unsupported Listing: inline storage delivery requires expectedSizeBytes equal to ${MINIMUM_REPORT_SIZE} or between ${MINIMUM_REPORT_SIZE + 5} and ${MAX_STORAGE_ARTIFACT_BYTES}`
    : null;
}
