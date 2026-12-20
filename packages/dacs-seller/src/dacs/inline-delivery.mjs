import { canonicalize } from '@kynesyslabs/dacs';
import { MAX_STORAGE_ARTIFACT_BYTES } from './wallet-transactions.mjs';

/** The native profile needs a producible inline payload before Vet or Agreement effects. */
export function inlineDeliverySizeProblem(listing) {
  const inlineSize = listing?.offering?.deliverable?.expectedSizeBytes;
  const minimumReportSize = Buffer.byteLength(canonicalize({ jobId: '0'.repeat(26), agreementHash: '0'.repeat(64), settlementId: `demos:${'0'.repeat(64)}` }));
  // An extra JSON member costs at least five bytes (,"":0); the four
  // lengths immediately above the binding-only object cannot be produced.
  return (!Number.isSafeInteger(inlineSize) || inlineSize < minimumReportSize || inlineSize > MAX_STORAGE_ARTIFACT_BYTES ||
    (inlineSize > minimumReportSize && inlineSize < minimumReportSize + 5))
    ? `unsupported Listing: inline storage delivery requires expectedSizeBytes equal to ${minimumReportSize} or between ${minimumReportSize + 5} and ${MAX_STORAGE_ARTIFACT_BYTES}` : null;
}
