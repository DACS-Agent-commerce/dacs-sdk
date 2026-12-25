import { logicalToStorageProgramName } from "../../canonical/addressing.js";
import { sha256Hex } from "../../canonical/hash.js";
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
  EvidenceReason,
  ExpectedWrite,
  ObservedWriteReceipt,
  StateCell,
  StateEvidenceEvaluationInput,
  SupportedEvidenceKind,
  TrustedStart,
} from "./contract.js";
import { nodeCanonicalJson } from "./nodeJson.js";
import { checkedBlocks, verifyStateEvidence } from "./state.js";
import type { RawStateProofBundle } from "./state.js";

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
  /** Height from which the node's final-result rule is active, from local policy. `null`: not stated. */
  readonly finalResultFrom: number | "not-active" | null;
}

export interface WriteEvidence {
  readonly input: Readonly<StateEvidenceEvaluationInput>;
  readonly raw: Readonly<RawStateProofBundle>;
  readonly trust: Readonly<TrustedStart>;
}

export type WriteStatement = Readonly<
  | { did: "unknown"; reason: EvidenceReason }
  | { did: "included"; ran: "failed" | "not-known"; block: number; reason: EvidenceReason }
  | { did: "done"; block: number; reason: EvidenceReason }
  | { did: "stored"; block: number }
>;

const say = (statement: WriteStatement): WriteStatement => deepFreeze(statement);

const sameChain = (
  expected: Readonly<ExpectedDemosChainIdentity>,
  seen: Readonly<ExpectedDemosChainIdentity>,
): boolean =>
  expected.genesisHash.toLowerCase() === seen.genesisHash.toLowerCase() &&
  (expected.chainId == null || seen.chainId === expected.chainId);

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
  evidence: Readonly<WriteEvidence>,
  stage: "included" | "failed" | "final",
  index: number,
  executionBlockHeight: number,
  cell?: Readonly<StateCell>,
): ObservedWriteReceipt {
  const { point, validators } = evidence.input.packet;
  const shared = {
    stage,
    chain: evidence.trust.chain,
    logicalAddress: write.logicalAddress,
    operation: write.operation,
    nonce: write.nonce,
    transactionHash: write.transactionHash,
    ...(write.signedTransactionHash === undefined ? {} : { signedTransactionHash: write.signedTransactionHash }),
    executionBlockHeight,
    observedResultIndex: index,
    ...(point === undefined ? {} : { point }),
    ...(validators === undefined ? {} : { validators }),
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

/** Builds the other party's expected create write from its signed record, stored record, and row; `null` when incomplete. */
export function expectedPeerWrite(
  peer: Readonly<{ writer: string; logicalAddress: string; record: Record<string, unknown> }>,
  cell: Readonly<StateCell>,
  row: unknown,
  terms: Readonly<WriteTerms>,
): Readonly<SentWrite> | null {
  if (!cell.createdByTx || cell.createdByTx !== cell.latestMutationTx) return null;
  const parsedRow = demosRowAnswer(row);
  if (parsedRow.status !== "confirmed" && parsedRow.status !== "failed") return null;
  const content = parsedRow.row.content;
  const nonce = isRecord(content) ? demosNonNegativeInteger(content.nonce) : undefined;
  if (nonce === undefined) return null;
  let contentHash: string;
  try {
    contentHash = sha256Hex(nodeCanonicalJson(peer.record));
  } catch {
    return null;
  }
  return deepFreeze({
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: PHASE1_PROFILE_REVISION ?? "",
    chain: { ...terms.chain },
    kind: terms.kind,
    operation: "create",
    writer: peer.writer,
    logicalAddress: peer.logicalAddress,
    nativeAddress: cell.nativeAddress,
    expectedProgramName: logicalToStorageProgramName(peer.logicalAddress),
    contentHash,
    ...(cell.metadataHash === undefined ? {} : { metadataHash: cell.metadataHash }),
    nonce,
    transactionHash: cell.createdByTx,
  });
}

/** True only when a record at the expected address is proven present and its owner or content differs from `write`. */
export async function provenOtherRecord(
  write: Readonly<SentWrite>,
  evidence: Readonly<WriteEvidence>,
): Promise<boolean> {
  const { input, raw, trust } = evidence;
  if (!sameChain(write.chain, trust.chain)) return false;
  if (input.packet.value.status !== "present" || input.packet.value.cells.length !== 1) return false;
  const cell = input.packet.value.cells[0]!;
  if (
    input.expect.logicalAddress !== write.logicalAddress ||
    cell.nativeAddress !== write.nativeAddress ||
    cell.programName !== write.expectedProgramName
  ) {
    return false;
  }
  const decision = await verifyStateEvidence(input, raw, trust);
  if (decision.verdict !== "present") return false;
  return (
    normalizeAnchorOwner(cell.owner) !== normalizeAnchorOwner(write.writer) ||
    cell.valueHash !== write.contentHash
  );
}

/** Compares an expected write with node answers and checked block/state proof evidence. */
export async function whatWriteDid(
  write: Readonly<SentWrite>,
  facts: Readonly<WriteFacts>,
  evidence: Readonly<WriteEvidence>,
): Promise<WriteStatement> {
  const status = demosStatusAnswer(facts.status);
  const row = demosRowAnswer(facts.row);
  const blocks = await checkedBlocks(evidence.raw, evidence.trust);
  if ("reason" in blocks) return say({ did: "unknown", reason: blocks.reason });

  const matches: { height: number; index: number }[] = [];
  for (const block of blocks) {
    if (block.transactions === null) continue;
    const firstIndex = block.transactions.indexOf(write.transactionHash);
    if (firstIndex === -1) continue;
    if (block.transactions.indexOf(write.transactionHash, firstIndex + 1) !== -1) {
      return say({ did: "unknown", reason: "evidence-contradictory" });
    }
    matches.push({ height: block.number, index: firstIndex });
  }
  if (matches.length === 0) return say({ did: "unknown", reason: "evidence-unavailable" });
  if (matches.length > 1) return say({ did: "unknown", reason: "evidence-contradictory" });
  const execution = matches[0]!;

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

  const { packet, limits, clock } = evidence.input;
  const cell =
    packet.value.status === "present" && packet.value.cells.length === 1
      ? packet.value.cells[0]
      : undefined;
  const touched =
    cell !== undefined &&
    (cell.latestMutationTx === write.transactionHash || cell.createdByTx === write.transactionHash);
  if (row.status === "failed" && touched) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }

  const expected: ExpectedWrite = { ...write, expectedResultIndex: execution.index };
  const initialStage = row.status === "failed" ? "failed" : "included";
  const initial = evaluateWriteReceipt({
    expected,
    observed: observedReceipt(write, evidence, initialStage, execution.index, execution.height),
    limits,
    ...(clock === undefined ? {} : { clock }),
  });
  if (
    initial.verdict !== "unknown" ||
    (initial.reason !== "execution-failed" && initial.reason !== "receipt-not-final")
  ) {
    return say({ did: "unknown", reason: initial.reason });
  }
  // `ran: "failed"` is the node's word alone and permits no new write.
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
  const named =
    cell !== undefined &&
    cell.latestMutationTx === write.transactionHash &&
    (write.operation !== "create" || cell.createdByTx === write.transactionHash);
  if (
    cell === undefined ||
    !named ||
    (packet.point !== undefined && packet.point.stateBlock.height < execution.height)
  ) {
    return say({ did: "done", block: execution.height, reason: "receipt-not-final" });
  }
  const finalCheck = evaluateWriteReceipt({
    expected,
    observed: observedReceipt(write, evidence, "final", execution.index, execution.height, cell),
    limits,
    ...(clock === undefined ? {} : { clock }),
  });
  if (finalCheck.verdict === "unknown") {
    if (finalCheck.reason !== "proof-unverified") {
      return say({ did: "done", block: execution.height, reason: finalCheck.reason });
    }
    if (evidence.input.expect.logicalAddress !== write.logicalAddress) {
      return say({ did: "unknown", reason: "address-invalid" });
    }
    const verified = await verifyStateEvidence(evidence.input, evidence.raw, evidence.trust);
    if (verified.verdict === "present") {
      return say({ did: "stored", block: execution.height });
    }
    if (verified.verdict === "unknown") {
      return say({ did: "done", block: execution.height, reason: verified.reason });
    }
    return say({
      did: "unknown",
      reason: verified.verdict === "absent" ? "evidence-contradictory" : verified.reason,
    });
  }
  return say({ did: "unknown", reason: finalCheck.reason });
}
