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
    (!("listedHash" in value) || digestText(value.listedHash)) &&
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
    resume(first: number, closing: number, _build: string, head: number) {
      const saved = record.proofProgress;
      if (saved === undefined) return;
      if (!checkedPrefix(saved, closing)) throw new DacsError("The saved block range cannot be read");
      const { binding, ...prefix } = saved;
      if (binding !== digest(prefix) || prefix.head > head ||
          prefix.number < first || (prefix.listed !== null && prefix.listed < first)) {
        throw new DacsError("The saved block range cannot be verified for this write and node");
      }
      // The reader must recheck the entire prefix under changed fork rules.
      // Keep its boundary and listing as constraints on that fresh read.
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

/** A separate cache row, never a disposition of the write or its account number. */
export interface BlockProgressJournal {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
}

/** An unavailable cache can only cost a rescan. Bind every field, including a
 * possible listing, to the write, node rules, chain and closing block. */
export async function blockProgress(
  journal: BlockProgressJournal, key: string, scope: string,
): Promise<ReturnType<typeof writeProgress> & { reset(): Promise<void> }> {
  const digest = (prefix: Prefix) => sha256Hex(canonicalize({ scope, prefix }));
  let saved: unknown;
  try {
    const row = await journal.get(key);
    if (isRecord(row)) saved = row.checked;
  } catch { /* start at the signed reference */ }
  return {
    async reset() {
      // Replace the entire cache row under the caller's lock. The journal
      // also holds transport writes, which must never be changed here.
      await journal.put(key, {});
      saved = undefined;
    },
    resume(first, closing, build, head) {
      try {
        if (!checkedPrefix(saved, closing)) return;
        const { binding, ...prefix } = saved;
        if (binding !== digest(prefix) || prefix.build !== build || prefix.head > head ||
            prefix.number < first || (prefix.listed !== null && (prefix.listed < first ||
              !("listedHash" in prefix) || !digestText(prefix.listedHash)))) return;
        return prefix;
      } catch { return; }
    },
    async save(prefix) {
      // A top-level hash identifies a transport write in the seller wallet.
      try { await journal.put(key, { checked: { ...prefix, binding: digest(prefix) } }); }
      catch { /* a failed cache write cannot replace any read in this proof */ }
    },
  };
}
