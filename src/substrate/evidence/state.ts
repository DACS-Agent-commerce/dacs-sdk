import { sha256Hex } from "../../canonical/hash.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import { assessEvidenceAge, evaluateStateEvidence, evaluateWriteCapacity } from "./contract.js";
import {
  ACTIVE_VALIDATOR_STATUS, EvidenceStop, checkHistorySignatures, quorumOf, readHistory,
} from "./history.js";
import type { CheckedBlock, History, ValidatorRow } from "./history.js";
import { nodeCanonicalJson } from "./nodeJson.js";
import { verifyStorageEntry } from "./storageProof.js";
import { EVIDENCE_HARD_LIMITS, STATE_COMMIT_OFFSET_BLOCKS } from "./types.js";
import type {
  AbsenceProof, BlockHeaderRef, EvidenceDecision, EvidencePacket, EvidenceReason, EvidenceVisibility,
  NonDefinitiveEffect, SigningRules, StateCell, StateEvidenceEvaluationInput, StatePoint, TrustedStart,
  ValidatorEvidence, ValidatorMember, ValidatorSet, ValidatorSetTransition, WriteCapacityDecision,
} from "./types.js";

const NULL_METADATA_HASH = sha256Hex("null");
const ENCODER = new TextEncoder();
const NONE: readonly NonDefinitiveEffect[] = Object.freeze(["none"] as const);
const RETAIN: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence"] as const);
const REOBSERVE: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence", "reobserve-readonly"] as const);
const ALLOW: readonly ("retain-evidence" | "allow-consumer-check")[] = Object.freeze(["retain-evidence", "allow-consumer-check"] as const);

export interface RawStateProofBundle {
  readonly blocks: readonly unknown[];
  readonly validatorLists: readonly unknown[];
  readonly entries: readonly unknown[];
  readonly asOfBlock: number;
  /** Optional content of up to three trusted refresh blocks used only for their peer lists. */
  readonly refreshBlocks?: readonly unknown[];
}

export interface StateFacts {
  readonly point: Omit<StatePoint, "chain">;
  readonly validators: ValidatorEvidence;
  readonly value:
    | { readonly status: "present"; readonly cells: readonly Omit<StateCell, "valueBytes" | "visibility">[] }
    | { readonly status: "absent"; readonly proofs: readonly Omit<AbsenceProof, "logicalAddress">[] };
}

type StopResult = { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason };

const isValidSigning = (signing: unknown): signing is SigningRules =>
  isRecord(signing) && Number.isSafeInteger(signing.shardSize) && (signing.shardSize as number) >= 1 && typeof signing.commitLock === "boolean";

const sameChain = (expected: Readonly<ExpectedDemosChainIdentity>, seen: Readonly<ExpectedDemosChainIdentity>): boolean =>
  expected.genesisHash.toLowerCase() === seen.genesisHash.toLowerCase() && (expected.chainId == null || seen.chainId === expected.chainId);

const stopToDecision = (stop: StopResult): Readonly<EvidenceDecision> => {
  if (stop.verdict === "unsupported") {
    return deepFreeze({
      verdict: "unsupported",
      reason: "unsupported-capability",
      visibility: "unknown",
      effects: NONE,
    });
  }
  if (stop.verdict === "invalid") {
    return deepFreeze({ verdict: "invalid", reason: stop.reason, visibility: "unknown", effects: RETAIN });
  }
  return deepFreeze({ verdict: "unknown", reason: stop.reason, visibility: "unknown", effects: REOBSERVE });
};

function buildRoster(rows: readonly ValidatorRow[], setHash: string, quorum: number): ValidatorSet {
  const members: ValidatorMember[] = rows
    .filter((row) => row.status === ACTIVE_VALIDATOR_STATUS)
    .map((row) => ({ id: row.identity, publicKey: row.identity, weight: 1 }));
  return { setHash, quorumWeight: quorum, members };
}

function buildStateFacts(
  raw: unknown,
  signing: unknown,
  trustedRefreshBlocks?: unknown,
  checkpoint?: Readonly<{ height: number; hash: string }> | null,
): { readonly facts: StateFacts; readonly history: History } {
  if (!isRecord(raw) || !isValidSigning(signing)) throw new EvidenceStop("invalid", "input-malformed");
  const history = readHistory(
    raw.blocks as readonly unknown[],
    raw.validatorLists as readonly unknown[],
    raw.refreshBlocks,
    trustedRefreshBlocks,
    checkpoint,
  );
  const { blocks, lists } = history;
  const first = blocks[0]!;
  const anchorIndex = blocks.length - 1;
  const stateIndex = anchorIndex - STATE_COMMIT_OFFSET_BLOCKS;
  const stateBlock = blocks[stateIndex]!;
  const anchorBlock = blocks[anchorIndex]!;
  const pinnedRows = lists.get(first.validatorSetHash);
  const activeRows = lists.get(anchorBlock.validatorSetHash);
  if (pinnedRows === undefined || activeRows === undefined) throw new EvidenceStop("unknown", "validator-list-changed");
  if (stateBlock.number !== raw.asOfBlock) throw new EvidenceStop("unknown", "evidence-unavailable");
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) throw new EvidenceStop("unknown", "evidence-unavailable");
  if (raw.entries.length > EVIDENCE_HARD_LIMITS.maxSelectedKeys) throw new EvidenceStop("invalid", "input-too-large");

  const cells: Omit<StateCell, "valueBytes" | "visibility">[] = [];
  const proofs: Omit<AbsenceProof, "logicalAddress">[] = [];
  const stateRoot = anchorBlock.storageRoot;
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.storageAddress !== "string") throw new EvidenceStop("invalid", "evidence-contradictory");
    const verified = verifyStorageEntry(entry, { storageRoot: stateRoot, expectedAddress: entry.storageAddress });
    if (verified.status === "invalid") throw new EvidenceStop("invalid", "evidence-contradictory");
    if (verified.status === "present") {
      const rec = verified.record;
      if (rec.isDeleted !== false) throw new EvidenceStop("invalid", "evidence-contradictory");
      if (rec.encoding !== "json") throw new EvidenceStop("unsupported", "unsupported-capability");
      if (typeof rec.dataHash !== "string" || typeof rec.owner !== "string"
          || typeof rec.programName !== "string" || typeof rec.storageAddress !== "string") {
        throw new EvidenceStop("invalid", "evidence-contradictory");
      }
      cells.push({
        key: entry.storageAddress,
        valueHash: rec.dataHash,
        ...(typeof rec.metadataHash === "string" && rec.metadataHash !== NULL_METADATA_HASH ? { metadataHash: rec.metadataHash } : {}),
        owner: rec.owner,
        programName: rec.programName,
        nativeAddress: rec.storageAddress,
        ...(typeof rec.createdByTx === "string" ? { createdByTx: rec.createdByTx } : {}),
        ...(typeof rec.lastModifiedByTx === "string" ? { latestMutationTx: rec.lastModifiedByTx } : {}),
      });
    } else {
      const rawTerminal = entry.terminal as Record<string, unknown>;
      const terminalCore = rawTerminal.kind === "empty"
        ? { kind: "empty" }
        : { kind: "leaf", key: rawTerminal.key, valueHash: rawTerminal.valueHash };
      proofs.push({
        key: entry.storageAddress,
        nativeAddress: entry.storageAddress,
        stateRoot,
        proofKind: "sparse-merkle-empty-address",
        // Assumption: absence proofHash encodes [stateRoot, storageAddress, siblings, terminalCore]; not yet confirmed by a node recording.
        proofHash: sha256Hex(nodeCanonicalJson([stateRoot, entry.storageAddress, entry.siblings, terminalCore])),
      });
    }
  }
  if (cells.length > 0 && proofs.length > 0) throw new EvidenceStop("invalid", "coverage-mismatch");

  const headers: BlockHeaderRef[] = blocks.map((block, index) => ({
    height: block.number,
    hash: block.hash,
    parentHash: block.previousHash ?? "",
    stateRoot: (blocks[index + STATE_COMMIT_OFFSET_BLOCKS] ?? block).storageRoot,
    timestampMs: block.timestamp * 1000,
    validatorSetHash: block.validatorSetHash,
  }));
  const transitions: ValidatorSetTransition[] = [];
  for (let i = 1; i < blocks.length; i += 1) {
    if (blocks[i]!.validatorSetHash !== blocks[i - 1]!.validatorSetHash) {
      transitions.push({
        fromSetHash: blocks[i - 1]!.validatorSetHash,
        toSetHash: blocks[i]!.validatorSetHash,
        atHeight: blocks[i]!.number,
        proofHash: blocks[i]!.hash,
      });
    }
  }
  const quorum = quorumOf(signing);
  const facts: StateFacts = {
    point: {
      stateBlock: headers[stateIndex]!,
      anchorBlock: headers[anchorIndex]!,
      checkpoint: { height: headers[0]!.height, hash: headers[0]!.hash, validatorSetHash: headers[0]!.validatorSetHash },
      history: headers,
      finalityProofHash: sha256Hex(nodeCanonicalJson([anchorBlock.hash, anchorBlock.rawSignatures])),
    },
    validators: {
      pinnedRoster: buildRoster(pinnedRows, first.validatorSetHash, quorum),
      activeRoster: buildRoster(activeRows, anchorBlock.validatorSetHash, quorum),
      transitions,
    },
    value: cells.length > 0 ? { status: "present", cells } : { status: "absent", proofs },
  };
  return { facts, history };
}

function omitKeys<T extends object>(record: T, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!keys.includes(key)) out[key] = value;
  }
  return out;
}

function packetCoreOf(packet: EvidencePacket): Record<string, unknown> {
  const point = omitKeys(packet.point!, ["chain"]);
  const value = packet.value.status === "present"
    ? {
        status: "present" as const,
        cells: packet.value.cells.map((cell) => omitKeys(cell, ["valueBytes", "visibility"])),
      }
    : {
        status: "absent" as const,
        proofs: (packet.value as Extract<EvidencePacket["value"], { status: "absent" }>).proofs.map((proof) =>
          omitKeys(proof, ["logicalAddress"])),
      };
  return { point, validators: packet.validators!, value };
}

/** Builds unverified `StateFacts` from raw blocks, validator lists, and storage entries. */
export function stateFactsFromRaw(raw: RawStateProofBundle, signing: SigningRules): StateFacts | StopResult {
  try {
    return buildStateFacts(raw, signing).facts;
  } catch (error) {
    if (error instanceof EvidenceStop) return { verdict: error.verdict, reason: error.reason };
    throw error;
  }
}

/** Checks a raw state proof bundle against a locally trusted start block, signing rules, and packet claims. */
export async function verifyStateEvidence(
  input: Readonly<StateEvidenceEvaluationInput>,
  raw: Readonly<RawStateProofBundle>,
  trust: Readonly<TrustedStart>,
): Promise<Readonly<EvidenceDecision>> {
  const packet = isRecord(input) ? input.packet : undefined;
  const clock = isRecord(input) ? input.clock : undefined;
  const limits = isRecord(input) ? input.limits : undefined;
  const expect = isRecord(input) ? input.expect : undefined;
  const snapshot = isRecord(input)
    ? { expect, packet, limits, clock } as StateEvidenceEvaluationInput
    : input;
  const firstDecision = evaluateStateEvidence(snapshot);
  if (firstDecision.verdict !== "unknown" || firstDecision.reason !== "proof-unverified") return firstDecision;
  if (expect!.kind === "account-identity") {
    return deepFreeze({ verdict: "unsupported", reason: "unsupported-capability", visibility: "unknown", effects: NONE });
  }
  if (!sameChain(trust.chain, expect!.chain)) {
    return stopToDecision({ verdict: "invalid", reason: "wrong-chain" });
  }
  if (trust.checkpoint === null) {
    return stopToDecision({ verdict: "unknown", reason: "proof-unverified" });
  }
  const point = packet!.point!;
  const value = packet!.value;
  const valueStatus = value.status;
  const visibility: EvidenceVisibility = valueStatus === "present" && value.cells.some((cell) => cell.visibility === "entitled")
    ? "entitled"
    : "public";
  const freshness = limits!.freshness;
  try {
    const { facts, history } = buildStateFacts(raw, trust.signing, trust.refreshBlocks, trust.checkpoint);
    const first = history.blocks[0]!;
    const cp = trust.checkpoint;
    if (first.number !== cp.height || first.hash !== cp.hash.toLowerCase()) {
      return stopToDecision({ verdict: "invalid", reason: "ancestry-broken" });
    }
    if (clock === undefined || clock.floorHeight !== cp.height || clock.floorHash.toLowerCase() !== cp.hash.toLowerCase()) {
      return stopToDecision({ verdict: "unknown", reason: "freshness-unverified" });
    }
    try {
      if (nodeCanonicalJson(packetCoreOf(packet!)) !== nodeCanonicalJson(facts)) {
        return stopToDecision({ verdict: "invalid", reason: "evidence-contradictory" });
      }
    } catch {
      return stopToDecision({ verdict: "invalid", reason: "evidence-contradictory" });
    }
    const age = firstDecision.age ?? assessEvidenceAge(point, clock, freshness)!;
    await checkHistorySignatures(history, trust.signing);
    if (valueStatus === "absent") {
      return deepFreeze({ verdict: "absent", visibility: "unknown", age, effects: ALLOW });
    }
    return deepFreeze({ verdict: "present", visibility, age, effects: ALLOW });
  } catch (error) {
    if (error instanceof EvidenceStop) return stopToDecision({ verdict: error.verdict, reason: error.reason });
    throw error;
  }
}

/** Verifies one walk of blocks from `trust.checkpoint` and returns the checked blocks or the first refusal. */
export async function checkedBlocks(
  raw: Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists" | "refreshBlocks">>,
  trust: Readonly<TrustedStart>,
): Promise<readonly CheckedBlock[] | StopResult> {
  if (trust.checkpoint === null) return { verdict: "unknown", reason: "proof-unverified" };
  if (!isRecord(raw)) return { verdict: "invalid", reason: "input-malformed" };
  try {
    const history = readHistory(raw.blocks, raw.validatorLists, raw.refreshBlocks, trust.refreshBlocks, trust.checkpoint);
    const first = history.blocks[0]!;
    const cp = trust.checkpoint;
    if (first.number !== cp.height || first.hash !== cp.hash.toLowerCase()) {
      return { verdict: "invalid", reason: "ancestry-broken" };
    }
    await checkHistorySignatures(history, trust.signing);
    if (!history.lists.has(history.blocks[history.blocks.length - 1]!.validatorSetHash)) {
      return { verdict: "unknown", reason: "validator-list-changed" };
    }
    return history.blocks;
  } catch (error) {
    if (error instanceof EvidenceStop) return { verdict: error.verdict, reason: error.reason };
    throw error;
  }
}

/** Measures the complete JSON-serialized write transaction in UTF-8 bytes and checks it against `maxEncodedWriteBytes`. */
export function measureAndCheckWriteCapacity(
  nativeWriteInput: unknown,
  maxEncodedWriteBytes: number | undefined,
): Readonly<WriteCapacityDecision> {
  try {
    const encoded = JSON.stringify(nativeWriteInput);
    const byteLength = encoded === undefined ? Number.NaN : ENCODER.encode(encoded).byteLength;
    return evaluateWriteCapacity(byteLength, maxEncodedWriteBytes);
  } catch {
    return evaluateWriteCapacity(Number.NaN, maxEncodedWriteBytes);
  }
}
