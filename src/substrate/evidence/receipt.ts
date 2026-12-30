import { logicalToStorageProgramName } from "../../canonical/addressing.js";
import { sha256Hex } from "../../canonical/hash.js";
import { canonicalize } from "../../canonical/jcs.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import { demosNonNegativeInteger, demosRowAnswer, demosStatusAnswer } from "../demosNodeAnswers.js";
import { demosSignedTransactionProofHash } from "../demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../demosWriteJournal.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  PHASE1_PROFILE_REVISION,
  evaluateWriteReceipt,
  ownerHex,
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
import { verifyFinalResult } from "./finalResult.js";
import type { CheckedBlock } from "./history.js";
import { nodeCanonicalJson } from "./nodeJson.js";
import { checkedBlocks, verifyStateEvidence } from "./state.js";
import type { RawStateProofBundle } from "./state.js";

/** Maximum age of a write proof (30 minutes, less than one 256-block walk). */
export const MAX_WRITE_PROOF_AGE_MS = 1_800_000;

// A caller may require a newer proof. Leave malformed policies for the contract to refuse.
function writeInput(input: Readonly<StateEvidenceEvaluationInput>): Readonly<StateEvidenceEvaluationInput> {
  const age = input?.limits?.freshness?.maxAgeMs;
  if (!Number.isSafeInteger(age) || age <= MAX_WRITE_PROOF_AGE_MS) return input;
  const { limits } = input;
  return { ...input, limits: { ...limits, freshness: { ...limits.freshness, maxAgeMs: MAX_WRITE_PROOF_AGE_MS } } };
}

const CONTENT_HASH = /^[0-9a-f]{64}$/;

/** A sent write. Its place in the block isn't known before it is included. */
export type SentWrite = Omit<ExpectedWrite, "expectedResultIndex">;

export interface WriteTerms {
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly kind: SupportedEvidenceKind;
}

export interface WriteFacts {
  readonly status: unknown;
  readonly row: unknown;
  readonly result?: unknown;
  /** Height from which the node's final-result rule is active, from local policy. `null`: not stated. */
  readonly finalResultFrom: number | "not-active" | null;
}

export interface WriteEvidence {
  readonly input: Readonly<StateEvidenceEvaluationInput>;
  readonly raw: Readonly<RawStateProofBundle>;
  readonly trust: Readonly<TrustedStart>;
}

/** No statement permits a new write or payment; `ran: "failed"` and `done` are the node's word alone. */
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

/** The stored records that an answer shows, none when it shows no record, or `null` when it can't be read. */
function shownCells(input: unknown): readonly Readonly<StateCell>[] | null {
  if (!isRecord(input) || !isRecord(input.packet) || !isRecord(input.packet.value)) return null;
  const { status, cells } = input.packet.value;
  if (status === "absent" || status === "unavailable") return [];
  return status === "present" && Array.isArray(cells) && Array.from(cells).every(isRecord) ? cells : null;
}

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
  const from = ownerHex(content.from);
  const writer = ownerHex(write.writer);
  return (
    from !== null &&
    writer !== null &&
    from === writer &&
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

/**
 * Builds the other party's expected create write from its signed record, the stored record and the row; `null` when
 * one of them is incomplete or the row is of another transaction. The number of the write is the row's word: it isn't
 * proven, also when the write is `stored`, and nobody passes it on as proven. The caller fills `expect.expectedOwner`
 * with the other side's own account, never from the served record.
 */
export function expectedPeerWrite(
  peer: Readonly<{ writer: string; logicalAddress: string; record: Record<string, unknown> }>,
  cell: Readonly<StateCell>,
  row: unknown,
  terms: Readonly<WriteTerms>,
): Readonly<SentWrite> | null {
  if (!isRecord(cell) || !cell.createdByTx || cell.createdByTx !== cell.latestMutationTx) return null;
  const parsedRow = demosRowAnswer(row);
  if (parsedRow.status !== "confirmed" && parsedRow.status !== "failed") return null;
  if (parsedRow.row.hash !== cell.createdByTx) return null;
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

/**
 * True when the record stands as it stood before the block that lists the write: that block lies at or below the
 * proven state, and from it on no block lists the record's creator or its last change. The write itself is one of
 * those listed, so a record that names it never passes. A block without a readable list leaves it open.
 */
function stoodBefore(
  transactionHash: string,
  cell: Readonly<StateCell>,
  blocks: readonly CheckedBlock[],
  stateHeight: number,
): boolean {
  const lists = blocks.map((block) => block.transactions);
  const from = blocks.findIndex(
    (block) => block.number <= stateHeight && block.transactions?.includes(transactionHash),
  );
  if (from === -1 || lists.includes(null)) return false;
  const since = lists.slice(from).flat();
  return [cell.createdByTx, cell.latestMutationTx].every((hash) => hash !== undefined && !since.includes(hash));
}

/** False only when the stored text is at hand and is other content, also with its letters composed. */
function mayBeSameContent(cell: Readonly<StateCell>, contentHash: string): boolean {
  if (!CONTENT_HASH.test(contentHash)) return true;
  try {
    // Without a text the parser throws.
    const composed = sha256Hex(canonicalize(JSON.parse(new TextDecoder().decode(cell.valueBytes))));
    return cell.valueHash === contentHash || composed === contentHash;
  } catch {
    return true;
  }
}

/**
 * True only when somebody else's write made the record at the address of a `create`: the record is proven, it stood
 * there before the block that lists the expected write, and its owner or content differs. A `true` may free a number,
 * so every doubt is `false`: an `update`, an unreadable account, a write that no checked block lists, a record that
 * names the write or was made or changed since. The address of the other party's write comes from the served record,
 * so another owner there says nothing about that write.
 */
export async function provenOtherRecord(
  write: Readonly<SentWrite>,
  evidence: Readonly<WriteEvidence>,
): Promise<boolean> {
  const { input, raw, trust } = evidence;
  const writer = ownerHex(write.writer);
  if (write.operation !== "create" || writer === null || !sameChain(write.chain, trust.chain)) return false;
  const blocks = await checkedBlocks(raw, trust);
  const cells = shownCells(input);
  if ("reason" in blocks || cells?.length !== 1) return false;
  const cell = cells[0]!;
  if (
    input.expect?.logicalAddress !== write.logicalAddress ||
    cell.nativeAddress !== write.nativeAddress ||
    cell.programName !== write.expectedProgramName ||
    !stoodBefore(write.transactionHash, cell, blocks, raw.asOfBlock)
  ) {
    return false;
  }
  const differs = ownerHex(cell.owner) === writer
    ? !mayBeSameContent(cell, write.contentHash)
    : write.signedTransactionHash !== undefined;
  return differs && (await verifyStateEvidence(writeInput(input), raw, trust)).verdict === "present";
}

/** Only use blocks from checkedBlocks, including the signed child of the listed transaction. */
export function confirmedResult(blocks: readonly CheckedBlock[], txHash: string, height: number, answer: unknown) {
  const inclusionBlock = blocks.find(block => block.number === height);
  const commitBlock = blocks.find(block => block.number === height + 1);
  return !!inclusionBlock && !!commitBlock &&
    verifyFinalResult({ txHash, inclusionBlock, commitBlock, answer }).status === "confirmed";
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
  if (status.state === "transport-failure") {
    return say({ did: "unknown", reason: "evidence-unavailable" });
  }
  if (status.state === "awaiting-result") {
    return say({ did: "unknown", reason: "receipt-not-final" });
  }
  if (hasRow && status.state === "unrecognised" && facts.status !== undefined && facts.status !== null) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }

  const cells = shownCells(evidence.input);
  if (cells === null) return say({ did: "unknown", reason: "input-malformed" });
  const touched = cells.some(
    ({ createdByTx, latestMutationTx }) => createdByTx === write.transactionHash || latestMutationTx === write.transactionHash,
  );
  if (row.status === "failed" && touched) {
    return say({ did: "unknown", reason: "evidence-contradictory" });
  }
  const input = writeInput(evidence.input);
  const { packet, limits, clock } = input;
  const cell = cells.length === 1 ? cells[0] : undefined;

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
  if (row.status === "failed") {
    return say({ did: "included", ran: "failed", block: execution.height, reason: "execution-failed" });
  }
  if (row.status !== "confirmed") {
    return say({ did: "included", ran: "not-known", block: execution.height, reason: "receipt-not-final" });
  }
  const rule = facts.finalResultFrom;
  if (rule !== "not-active" && (typeof rule !== "number" || !Number.isSafeInteger(rule) || rule < 0 ||
      (rule <= execution.height && !confirmedResult(blocks, write.transactionHash, execution.height, facts.result)))) {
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
    if (evidence.input.expect?.logicalAddress !== write.logicalAddress) {
      return say({ did: "unknown", reason: "address-invalid" });
    }
    const verified = await verifyStateEvidence(input, evidence.raw, evidence.trust);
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
