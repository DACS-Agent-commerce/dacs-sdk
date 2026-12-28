import { canonicalize, sha256Hex } from "../canonical/index.js";
import { DacsError } from "../errors.js";
import { isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";
import type { DemosWriteJournalLease, DemosWriteJournalRecord } from "./demosWriteJournal.js";

type Progress = NonNullable<DemosWriteJournalRecord["proofProgress"]>;
type Prefix = Omit<Progress, "binding">;

function digestText(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function block(value: unknown): value is Record<string, unknown> & { number: number; hash: string } {
  return isRecord(value) && isNonNegativeBlockNumber(value.number) && digestText(value.hash);
}

function checkedPrefix(value: unknown, closing: number): value is Progress {
  return isRecord(value) && block(value) && value.number < closing &&
    isNonNegativeBlockNumber(value.head) && value.head >= closing &&
    (value.listed === null || (isNonNegativeBlockNumber(value.listed) && value.listed <= value.number)) &&
    typeof value.build === "string" && value.build.length > 0 && digestText(value.binding);
}

/** Check the journal shape on read and write. Recovery verifies the bindings under the lease. */
export function validStorageProofFields(record: Record<string, unknown>): boolean {
  const { confirmedReference, closingBlock, closingBuild, proofProgress, failureProof } = record;
  if (record.kind === "native-transfer") {
    return confirmedReference === undefined && closingBlock === undefined && closingBuild === undefined &&
      proofProgress === undefined && failureProof === undefined;
  }
  if (confirmedReference != null && !isNonNegativeBlockNumber(confirmedReference)) return false;
  if (closingBlock !== undefined && !block(closingBlock)) return false;
  if (closingBuild !== undefined && (!closingBlock || typeof closingBuild !== "string" || !closingBuild)) return false;
  if (proofProgress !== undefined && (!closingBlock || !checkedPrefix(proofProgress, closingBlock.number))) return false;
  return failureProof === undefined || (isRecord(failureProof) && digestText(failureProof.binding) &&
    (failureProof.kind === "not-sent" || (failureProof.kind === "never-executed" && closingBlock !== undefined)));
}

/** A checked prefix can shorten a later read. Only the complete proof can settle the write. */
export function writeProgress(
  lease: DemosWriteJournalLease,
  record: DemosWriteJournalRecord,
  writeBinding: string,
) {
  const digest = (prefix: Prefix) => sha256Hex(canonicalize({ writeBinding, prefix }));
  return {
    resume(first: number, closing: number, build: string, head: number) {
      const saved = record.proofProgress;
      if (saved === undefined) return;
      if (!checkedPrefix(saved, closing)) throw new DacsError("The saved block range cannot be read");
      const { binding, ...prefix } = saved;
      if (binding !== digest(prefix) || prefix.build !== build || prefix.head > head ||
          prefix.number < first || (prefix.listed !== null && prefix.listed < first)) {
        throw new DacsError("The saved block range cannot be verified for this write and node");
      }
      return prefix;
    },
    async save(prefix: Prefix) {
      await lease.assertCurrent();
      const proofProgress = { ...prefix, binding: digest(prefix) };
      await lease.put({ ...record, proofProgress, updatedAt: Date.now() });
      const saved = lease.snapshot.records.find((row) => row.writeId === record.writeId);
      if (saved?.proofProgress?.binding !== proofProgress.binding) {
        throw new DacsError("The journal has no saved block range for this write");
      }
    },
  };
}
