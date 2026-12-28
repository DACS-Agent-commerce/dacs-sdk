import { canonicalize } from "../canonical/index.js";
import { isRecord } from "../internal/isRecord.js";
import { demosSignedMessage, withSignedReferenceBlock } from "./demosSignedContent.js";
import {
  demosSignedTransactionProofHash,
  demosTransactionContentDifferencePaths,
} from "./demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "./demosWriteJournal.js";

/** Result of comparing a node transaction row with a journalled write's kept signed bytes. */
export type SignedWriteComparison =
  | { readonly status: "matched"; readonly signedContent: Record<string, unknown> }
  | { readonly status: "unproved-reference-block" }
  | { readonly status: "uncomparable"; readonly reason: string }
  | {
      readonly status: "mismatch";
      readonly differences: readonly string[];
      readonly signedContent: Record<string, unknown> | undefined;
    };

/**
 * Compares a node transaction row against the kept signed bytes of a journalled
 * storage write. Shared by confirmed and failed storage write verification so
 * both enforce the same content and reference-block comparison.
 */
export async function compareTransactionWithKeptWrite(input: Readonly<{
  record: DemosWriteJournalRecord;
  transaction: Record<string, unknown>;
  readNetworkInfo: () => Promise<unknown>;
}>): Promise<SignedWriteComparison> {
  const { record, transaction, readNetworkInfo } = input;
  const txRef = record.txRef ?? "";
  if (!record.signedTransaction || !record.signedTransactionHash) {
    return {
      status: "uncomparable",
      reason: `journaled Demos transaction ${record.txRef} has an invalid signed envelope hash`,
    };
  }
  let signed: unknown;
  try {
    signed = JSON.parse(record.signedTransaction) as unknown;
    if (canonicalize(signed) !== record.signedTransaction) throw new Error();
  } catch {
    return {
      status: "uncomparable",
      reason: `journaled Demos transaction ${record.txRef} is not canonical JSON`,
    };
  }
  if (demosSignedTransactionProofHash(signed) !== record.signedTransactionHash) {
    return {
      status: "uncomparable",
      reason: `journaled Demos transaction ${record.txRef} has an invalid signed envelope hash`,
    };
  }
  if (!isRecord(signed) || signed.hash !== record.txRef) {
    return {
      status: "uncomparable",
      reason: `journaled Demos transaction does not bind hash ${record.txRef}`,
    };
  }
  const content = isRecord(signed.content) ? signed.content : undefined;
  const comparedContent = await withSignedReferenceBlock({
    hash: txRef,
    sender: record.owner,
    signedContent: content,
    content: transaction.content,
    transaction,
    signedMessage: async () =>
      demosSignedMessage(await readNetworkInfo(), txRef, transaction.blockNumber),
  });
  const canonicalContent = isRecord(comparedContent)
    ? comparedContent
    : undefined;
  const contentDifferences = content && canonicalContent
    ? demosTransactionContentDifferencePaths(content, canonicalContent, txRef)
    : ["content"];
  // An answer in which only the signed reference block is missing or different
  // does not prove that block and says nothing against the write.
  if (
    contentDifferences.length > 0 &&
    content?.reference_block !== undefined &&
    isRecord(transaction.content) &&
    demosTransactionContentDifferencePaths(
      content,
      { ...transaction.content, reference_block: content.reference_block },
      txRef,
    ).length === 0
  ) {
    return { status: "unproved-reference-block" };
  }
  if (content === undefined || contentDifferences.length > 0) {
    return { status: "mismatch", differences: contentDifferences, signedContent: content };
  }
  return { status: "matched", signedContent: content };
}

/**
 * Verifies that a failed transaction row proves failure of this exact kept
 * storage write. Returns `null` when it matches, or an unresolved reason
 * otherwise.
 */
export async function failedStorageWriteMismatchReason(input: Readonly<{
  txRef: string;
  record: DemosWriteJournalRecord | null;
  failedRow: Record<string, unknown> | undefined;
  readNetworkInfo: () => Promise<unknown>;
}>): Promise<string | null> {
  const { txRef, record, failedRow, readNetworkInfo } = input;
  if (failedRow === undefined) {
    return "the node reported failed without a failed transaction row";
  }
  if (failedRow.hash !== txRef) {
    return `the failed transaction row hash ${String(failedRow.hash)} does not match ${txRef}`;
  }
  if (!isRecord(failedRow.content)) {
    return "the failed transaction row has no content to compare with the kept signed bytes";
  }
  if (record === null || record.txRef !== txRef) {
    return "the kept signed bytes for this storage write are unavailable for comparison";
  }
  const comparison = await compareTransactionWithKeptWrite({
    record,
    transaction: failedRow,
    readNetworkInfo,
  });
  if (comparison.status === "matched") return null;
  if (comparison.status === "unproved-reference-block") {
    return "the node does not prove the signed reference block";
  }
  if (comparison.status === "uncomparable") return comparison.reason;
  return `the failed transaction row does not match the kept signed bytes at ${
    comparison.differences.join(", ")
  }`;
}
