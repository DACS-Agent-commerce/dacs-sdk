import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import { normalizeAnchorOwner } from "../anchorResolution.js";
import {
  demosNonNegativeInteger,
  demosRowAnswer,
  demosStatusAnswer,
} from "../DemosAdapter.js";
import { demosSignedTransactionProofHash } from "../demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../demosWriteJournal.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  PHASE1_PROFILE_REVISION,
  evaluateWriteReceipt,
} from "./contract.js";
import type {
  EvidencePolicyLimits,
  EvidenceReason,
  ExpectedWrite,
  ObservedWriteReceipt,
  StateCell,
  StatePoint,
  SupportedEvidenceKind,
  TrustedClockReading,
  ValidatorEvidence,
} from "./contract.js";

/** Maximum age of a write proof (30 minutes, less than one 256-block walk). */
export const MAX_WRITE_PROOF_AGE_MS = 1_800_000;

/** A sent write. Its place in the block isn't known before it is included. */
export type SentWrite = Omit<ExpectedWrite, "expectedResultIndex">;

export interface WriteTerms {
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly kind: SupportedEvidenceKind;
}

export interface WriteFacts {
  readonly status: unknown;
  readonly row: unknown;
  /** The checked block that lists the write, with all its transactions in order. */
  readonly execution: Readonly<{ height: number; transactions: readonly string[] }> | null;
  readonly cell?: Readonly<StateCell>;
  readonly point?: Readonly<StatePoint>;
  readonly validators?: Readonly<ValidatorEvidence>;
  /** Height from which the node's final-result rule is active, from local policy. `null`: not stated. */
  readonly finalResultFrom: number | "not-active" | null;
  readonly limits: Readonly<EvidencePolicyLimits>;
  readonly clock?: Readonly<TrustedClockReading>;
}

export type WriteStatement = Readonly<
  | { did: "unknown"; reason: EvidenceReason }
  | { did: "included"; ran: "failed" | "not-known"; block: number; reason: EvidenceReason }
  | { did: "done"; block: number; reason: EvidenceReason }
  | { did: "stored"; block: number }
>;

const say = (statement: WriteStatement): WriteStatement => deepFreeze(statement);

function rowBelongsTo(write: Readonly<SentWrite>, row: Record<string, unknown>): boolean {
  if (write.signedTransactionHash !== undefined) {
    try {
      return demosSignedTransactionProofHash(row) === write.signedTransactionHash;
    } catch {
      return false;
    }
  }
  const content = row.content;
  if (!isRecord(content) || typeof content.from !== "string") return false;
  return (
    normalizeAnchorOwner(content.from) === normalizeAnchorOwner(write.writer) &&
    demosNonNegativeInteger(content.nonce) === write.nonce
  );
}

function observedReceipt(
  write: Readonly<SentWrite>,
  facts: Readonly<WriteFacts>,
  stage: "included" | "failed" | "final",
  index: number,
  executionBlockHeight: number,
  cell?: Readonly<StateCell>,
): ObservedWriteReceipt {
  const shared = {
    stage,
    chain: write.chain,
    logicalAddress: write.logicalAddress,
    operation: write.operation,
    nonce: write.nonce,
    transactionHash: write.transactionHash,
    ...(write.signedTransactionHash === undefined ? {} : { signedTransactionHash: write.signedTransactionHash }),
    executionBlockHeight,
    observedResultIndex: index,
    ...(facts.point === undefined ? {} : { point: facts.point }),
    ...(facts.validators === undefined ? {} : { validators: facts.validators }),
  };
  if (cell !== undefined) {
    return {
      ...shared,
      writer: cell.owner,
      nativeAddress: cell.nativeAddress,
      programName: cell.programName,
      contentHash: cell.valueHash,
      ...(cell.metadataHash === undefined ? {} : { metadataHash: cell.metadataHash }),
      ...(cell.createdByTx === undefined ? {} : { createdByTx: cell.createdByTx }),
      ...(cell.latestMutationTx === undefined ? {} : { latestMutationTx: cell.latestMutationTx }),
      visibility: cell.visibility,
    };
  }
  return {
    ...shared,
    writer: write.writer,
    nativeAddress: write.nativeAddress,
    programName: write.expectedProgramName,
    contentHash: write.contentHash,
    ...(write.metadataHash === undefined ? {} : { metadataHash: write.metadataHash }),
    visibility: "unknown",
  };
}

/** Builds the expected write from a journal entry saved before sending; `null` for transfers or unsigned entries. */
export function expectedOwnWrite(
  entry: Readonly<DemosWriteJournalRecord>,
  terms: Readonly<WriteTerms>,
): Readonly<SentWrite> | null {
  if (entry.operation === "transfer" || !entry.txRef || !entry.signedTransactionHash) return null;
  return deepFreeze({
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: PHASE1_PROFILE_REVISION ?? "",
    chain: { ...terms.chain },
    kind: terms.kind,
    operation: entry.operation,
    writer: entry.owner,
    logicalAddress: entry.logicalName,
    nativeAddress: entry.nativeAddress,
    expectedProgramName: entry.programName,
    contentHash: entry.valueHash,
    ...(entry.metadataHash === undefined ? {} : { metadataHash: entry.metadataHash }),
    nonce: entry.nonce,
    transactionHash: entry.txRef,
    signedTransactionHash: entry.signedTransactionHash,
  });
}

/** Compares an expected write with node answers and optional state records. Strongest result before proof verification is `done`. */
export function whatWriteDid(
  write: Readonly<SentWrite>,
  facts: Readonly<WriteFacts>,
): WriteStatement {
  const status = demosStatusAnswer(facts.status);
  const row = demosRowAnswer(facts.row);
  const execution = facts.execution;
  if (execution === null) return say({ did: "unknown", reason: "evidence-unavailable" });
  const firstIndex = execution.transactions.indexOf(write.transactionHash);
  if (firstIndex === -1) return say({ did: "unknown", reason: "evidence-unavailable" });
  if (execution.transactions.indexOf(write.transactionHash, firstIndex + 1) !== -1) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }
  if (
    (status.state === "included" || (status.state === "failed" && status.blockNumber !== undefined)) &&
    status.blockNumber !== execution.height
  ) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }
  const hasRow = row.status === "confirmed" || row.status === "failed";
  if (
    hasRow &&
    (row.row.hash !== write.transactionHash ||
      row.blockNumber !== execution.height ||
      !rowBelongsTo(write, row.row))
  ) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }
  if (status.state === "failed" && row.status === "confirmed") {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }
  const cell = facts.cell;
  const named =
    cell !== undefined &&
    cell.latestMutationTx === write.transactionHash &&
    (write.operation !== "create" || cell.createdByTx === write.transactionHash);
  if (row.status === "failed" && named) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }

  const expected: ExpectedWrite = { ...write, expectedResultIndex: firstIndex };
  const initialStage = row.status === "failed" ? "failed" : "included";
  const initial = evaluateWriteReceipt({
    expected,
    observed: observedReceipt(write, facts, initialStage, firstIndex, execution.height),
    limits: facts.limits,
    ...(facts.clock === undefined ? {} : { clock: facts.clock }),
  });
  if (
    initial.verdict !== "unknown" ||
    (initial.reason !== "execution-failed" && initial.reason !== "receipt-not-final")
  ) {
    return say({ did: "unknown", reason: initial.reason });
  }
  if (row.status === "failed") {
    return say({ did: "included", ran: "failed", block: execution.height, reason: "execution-failed" });
  }
  if (row.status !== "confirmed") {
    return say({ did: "included", ran: "not-known", block: execution.height, reason: "receipt-not-final" });
  }
  const finalResultActive =
    facts.finalResultFrom !== "not-active" &&
    (typeof facts.finalResultFrom !== "number" ||
      !Number.isSafeInteger(facts.finalResultFrom) ||
      facts.finalResultFrom < 0 ||
      facts.finalResultFrom <= execution.height);
  if (finalResultActive) {
    return say({ did: "included", ran: "not-known", block: execution.height, reason: "receipt-not-final" });
  }
  if (
    cell === undefined ||
    !named ||
    (facts.point !== undefined && facts.point.stateBlock.height < execution.height)
  ) {
    return say({ did: "done", block: execution.height, reason: "receipt-not-final" });
  }
  const finalCheck = evaluateWriteReceipt({
    expected,
    observed: observedReceipt(write, facts, "final", firstIndex, execution.height, cell),
    limits: facts.limits,
    ...(facts.clock === undefined ? {} : { clock: facts.clock }),
  });
  if (finalCheck.verdict === "unknown") {
    return say({ did: "done", block: execution.height, reason: finalCheck.reason });
  }
  return say({ did: "unknown", reason: finalCheck.reason });
}
