// The read of a context row's own two Vet record addresses for that row's cleanup, and for nothing else. A row in cleanup names no
// buyer, so the artifact anchor's buyer check refuses every read of its job; here the row itself is asked instead. An anchor keeps its
// passive reads in this module under its own object, so no anchor, port, session or package export carries them: host.mjs opens the
// reader and hands it only to the evidence of its admission transaction.
import { sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';

const VET_KIND = 'CompositeVerificationRecord';
const kept = new WeakMap();

/**
 * Keeps `reads` for exactly the object `anchor`: a function that answers `{ writer, unsignedProof(authorize, input), readRetained(authorize,
 * input), verifyReceipt(authorize, input) }`, the anchor's own passive reads. `authorize(artifactKind, jobId)` is asked wherever the last two
 * ask the job's retained buyer, and by `unsignedProof`, which asks no buyer, before the address's lock and under it.
 */
export const keepVetCleanupReads = (anchor, reads) => { kept.set(anchor, reads); };

/** The reads kept for `anchor`, as its function answers them now. Throws `vet_cleanup_reads_missing` for an object that keeps none. */
export function keptVetCleanupReads(anchor) {
  if (!kept.has(anchor)) throw new OperationError('vet_cleanup_reads_missing', 'the bound artifact anchor keeps no reads for the cleanup of a closed order; nothing was read, signed or sent, and the order stays held');
  return kept.get(anchor)();
}

/**
 * The cleanup's reader over `anchor`, or null for an object that keeps no reads. `rowOf(jobId)` answers the job's admission row as it is
 * now. A check of the row throws `context_admission_closed` unless the row of the address's own job is in cleanup, belongs to the
 * anchor's writer and names that address as one of its two, and it reads the row again each time. `unsignedProof` checks before the
 * address's lock and under it. `readRetained` checks before the lock, and under it only when a record is kept for the address.
 * `verifyReceipt` checks before it asks for the receipt. Another writer than the anchor's is answered `rejected` or `invalid` unchecked.
 * `unsignedProof({ logicalAddress })` is the anchor's own proof from its journals and its approval ledger that nothing was signed for the
 * address, `readRetained({ logicalAddress, writer })` always the fresh, passive read with its proof of no intent, and `verifyReceipt({
 * logicalAddress, artifact, receipt, writer })` the fresh check of a receipt; any other member or option given is not used.
 */
export function vetCleanupReader(anchor, rowOf) {
  if (!kept.has(anchor)) return null;
  const authorizeFor = (logicalAddress, seller) => (artifactKind, jobId) => {
    const row = rowOf(jobId);
    if (artifactKind !== VET_KIND || row?.state !== 'compensating' || row.jobId !== jobId || !sameCanonicalClaimIdentity(row.seller, seller)
      || ![row.vetAddresses.buyer, row.vetAddresses.seller].includes(logicalAddress)) {
      throw new OperationError('context_admission_closed', 'no context row in cleanup names this Vet address; nothing was read, signed or sent');
    }
    return row.failedStart;
  };
  return Object.freeze({
    async unsignedProof({ logicalAddress }) {
      const reads = keptVetCleanupReads(anchor);
      return reads.unsignedProof(authorizeFor(logicalAddress, reads.writer), { logicalAddress, artifactKind: VET_KIND });
    },
    async readRetained({ logicalAddress, writer }) {
      const reads = keptVetCleanupReads(anchor);
      return reads.readRetained(authorizeFor(logicalAddress, reads.writer), { logicalAddress, writer, artifactKind: VET_KIND, fresh: true, proofOfNoIntent: true });
    },
    async verifyReceipt({ logicalAddress, artifact, receipt, writer }) {
      const reads = keptVetCleanupReads(anchor);
      return reads.verifyReceipt(authorizeFor(logicalAddress, reads.writer), { logicalAddress, artifact, receipt, writer, artifactKind: VET_KIND, fresh: true });
    },
  });
}
