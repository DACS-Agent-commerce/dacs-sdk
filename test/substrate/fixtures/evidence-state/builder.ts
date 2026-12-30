import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { logicalToStorageProgramName } from "../../../../src/canonical/addressing.js";
import type {
  AbsenceProof,
  BlockHeaderRef,
  EvidencePolicyLimits,
  Expect,
  FreshnessPolicy,
  SigningRules,
  StateCell,
  StateEvidenceEvaluationInput,
  StatePoint,
  TrustedClockReading,
  TrustedStart,
  ValidatorEvidence,
  ValidatorMember,
  ValidatorSet,
  ValidatorSetTransition,
} from "../../../../src/substrate/evidence/types.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  EVIDENCE_HARD_LIMITS,
  STATE_COMMIT_OFFSET_BLOCKS,
} from "../../../../src/substrate/evidence/types.js";

/** Synthetic active validator status value matching the stored node vectors. */
export const FIXTURE_ACTIVE_STATUS = "2";
export const FIXTURE_PROFILE_REVISION = "fixture-profile-v1";
export const FIXTURE_BASE_HEIGHT = 100;
export const FIXTURE_BASE_TIMESTAMP_SEC = 1_767_225_600;
export const FIXTURE_BLOCK_INTERVAL_SEC = 10;
export const FIXTURE_MAX_AGE_MS = 30 * 60 * 1000;
export const FIXTURE_MAX_FUTURE_SKEW_MS = 60 * 1000;
export const FIXTURE_SHARD_SIZE = 4;
export const FIXTURE_TX_A = "aa".repeat(32);
export const FIXTURE_TX_B = "bb".repeat(32);
export const FIXTURE_OTHER_CHAIN_GENESIS = "ee".repeat(32);

const ZERO_BYTES = Buffer.alloc(32);
const VALUE_TAG = Buffer.of(0x00);
const INNER_TAG = Buffer.of(0x01);
const LEAF_TAG = Buffer.of(0x02);
const ED25519_SPKI_PREFIX_LEN = 12;

export interface FixtureValidator {
  readonly identity: string;
  readonly stake: string;
  readonly status: string | null;
  readonly validAt: number | null;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
}

export interface FixtureValidatorRow {
  readonly identity: string;
  readonly stake: string;
  readonly status: string | null;
  readonly validAt: number | null;
}

export interface FixtureBlock {
  number: number;
  hash: string;
  contentBytes: string;
  round?: number | null;
  signedMessage?: string | null;
  signatures?: Record<string, string>;
}

export interface FixtureStorageRecord {
  readonly storageAddress: string;
  readonly owner: string;
  readonly programName: string;
  readonly encoding: string;
  readonly dataHash: string;
  readonly sizeBytes: number;
  readonly aclHash: string;
  readonly metadataHash: string;
  readonly createdByTx?: string;
  readonly lastModifiedByTx?: string;
  readonly isDeleted?: boolean;
}

export interface FixtureStorageEntry {
  readonly storageAddress: string;
  readonly record: FixtureStorageRecord | null;
  readonly siblings: string[];
  readonly terminal:
    | { readonly kind: "empty" }
    | { readonly kind: "leaf"; readonly key: string; readonly valueHash: string };
}

export interface FixtureTreeItem {
  readonly logicalAddress: string;
  readonly storageAddress: string;
  readonly value: Record<string, unknown>;
  readonly valueBytes: Uint8Array;
  readonly record: FixtureStorageRecord;
}

export interface FixtureTree {
  readonly root: string;
  readonly items: readonly FixtureTreeItem[];
  readonly entries: Record<string, FixtureStorageEntry>;
  readonly absenceEntryFor: (logicalAddress: string, storageAddress: string) => FixtureStorageEntry;
}

export interface FixtureRawBundle {
  readonly blocks: FixtureBlock[];
  readonly validatorLists: FixtureValidatorRow[][];
  readonly entries: FixtureStorageEntry[];
  readonly asOfBlock: number;
  readonly refreshBlocks?: FixtureBlock[];
}

export interface FixtureStateCaseInput {
  readonly input: StateEvidenceEvaluationInput;
  readonly raw: FixtureRawBundle;
  readonly trust: TrustedStart;
}

export interface MutableChain {
  readonly validators: FixtureValidator[];
  readonly validatorRows: FixtureValidatorRow[];
  readonly validatorSetHash: string;
  readonly signing: SigningRules;
  readonly genesisHash: string;
  readonly chainId: number;
  readonly owner: string;
  readonly tree: FixtureTree;
  readonly blocks: FixtureBlock[];
  readonly validatorLists: FixtureValidatorRow[][];
  readonly stateBlockNumber: number;
  readonly anchorBlockNumber: number;
  readonly raw: FixtureRawBundle;
  readonly trust: TrustedStart;
  readonly input: StateEvidenceEvaluationInput;
}

export function sha256Hex(...parts: Array<string | Uint8Array>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(typeof part === "string" ? Buffer.from(part, "utf8") : part);
  }
  return hash.digest("hex");
}

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalText(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalText(item) ?? "null").join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort(byCodeUnits)) {
    const rendered = canonicalText(obj[key]);
    if (rendered !== undefined) parts.push(`${JSON.stringify(key)}:${rendered}`);
  }
  return `{${parts.join(",")}}`;
}

export function fixtureCanonicalJson(value: unknown): string {
  const rendered = canonicalText(value);
  if (rendered === undefined) throw new TypeError("unsupported value");
  return rendered;
}

function jcsText(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("non-safe integer");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("unsupported value");
  if (Array.isArray(value)) return `[${value.map(jcsText).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort(byCodeUnits).map((k) => `${JSON.stringify(k)}:${jcsText(obj[k])}`).join(",")}}`;
}

export function fixtureJcs(value: unknown): string {
  return jcsText(value);
}

export function validatorRowOf(validator: FixtureValidator): FixtureValidatorRow {
  return {
    identity: validator.identity,
    stake: validator.stake,
    status: validator.status,
    validAt: validator.validAt,
  };
}

export function makeValidator(
  overrides: Partial<Pick<FixtureValidatorRow, "stake" | "status" | "validAt">> = {},
  { publicKey, privateKey } = generateKeyPairSync("ed25519"),
): FixtureValidator {
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawPub = spki.subarray(ED25519_SPKI_PREFIX_LEN);
  const identity = `0x${rawPub.toString("hex")}`;
  return {
    identity,
    stake: overrides.stake ?? "1000",
    status: overrides.status === undefined ? FIXTURE_ACTIVE_STATUS : overrides.status,
    validAt: overrides.validAt === undefined ? 0 : overrides.validAt,
    publicKey,
    privateKey,
  };
}

export function makeValidators(count: number): FixtureValidator[] {
  return Array.from({ length: count }, () => makeValidator());
}

export function precommitMessage(number: number, round: number, hash: string, commitLock: boolean): string {
  return commitLock ? `demos-precommit:${number}:${round}:${hash}` : hash;
}

export function signBlockMessage(validator: FixtureValidator, message: string): string {
  return sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
}

function bitAt(key: Buffer, depth: number): number {
  return (key[depth >> 3]! >> (7 - (depth & 7))) & 1;
}

function sha256Buf(...parts: Buffer[]): Buffer {
  return createHash("sha256").update(Buffer.concat(parts)).digest();
}

function leafHash(key: Buffer, valueHash: Buffer): Buffer {
  return sha256Buf(LEAF_TAG, key, valueHash);
}

function recordValueHash(record: FixtureStorageRecord): Buffer {
  return sha256Buf(VALUE_TAG, Buffer.from(fixtureCanonicalJson(record), "utf8"));
}

interface SmtLeaf {
  readonly key: Buffer;
  readonly valueHash: Buffer;
  readonly storageAddress: string;
}

function buildSmtSubtree(leaves: readonly SmtLeaf[], depth: number): Buffer {
  if (leaves.length === 0) return ZERO_BYTES;
  if (leaves.length === 1) return leafHash(leaves[0]!.key, leaves[0]!.valueHash);
  const left = leaves.filter((leaf) => bitAt(leaf.key, depth) === 0);
  const right = leaves.filter((leaf) => bitAt(leaf.key, depth) === 1);
  return sha256Buf(INNER_TAG, buildSmtSubtree(left, depth + 1), buildSmtSubtree(right, depth + 1));
}

function proofPath(
  leaves: readonly SmtLeaf[],
  targetKey: Buffer,
): { siblings: string[]; terminal: FixtureStorageEntry["terminal"] } {
  const siblings: string[] = [];
  let current = leaves;
  let depth = 0;
  while (current.length > 1) {
    const goRight = bitAt(targetKey, depth) === 1;
    const same = current.filter((leaf) => (bitAt(leaf.key, depth) === 1) === goRight);
    const other = current.filter((leaf) => (bitAt(leaf.key, depth) === 1) !== goRight);
    siblings.push(buildSmtSubtree(other, depth + 1).toString("hex"));
    current = same;
    depth += 1;
  }
  if (current.length === 0) return { siblings, terminal: { kind: "empty" } };
  const sole = current[0]!;
  return {
    siblings,
    terminal: { kind: "leaf", key: sole.key.toString("hex"), valueHash: sole.valueHash.toString("hex") },
  };
}

export function storageAddressFor(label: string): string {
  return `stor-${sha256Hex(`fixture-storage:${label}`).slice(0, 40)}`;
}

/**
 * Provisional absence proofHash encoding: SHA-256 of canonical JSON [stateRoot, storageAddress, siblings, terminal].
 * This layout is a guess and is not yet confirmed by a node recording.
 */
export function absenceProofHash(
  stateRoot: string,
  storageAddress: string,
  siblings: readonly string[],
  terminal: FixtureStorageEntry["terminal"],
): string {
  return sha256Hex(fixtureCanonicalJson([stateRoot, storageAddress, siblings, terminal]));
}

export function makeTree(owner: string, specs: ReadonlyArray<{
  readonly owner?: string;
  readonly label: string;
  readonly value: Record<string, unknown>;
  readonly metadata?: unknown;
  readonly encoding?: string;
  readonly isDeleted?: boolean;
  readonly omitIsDeleted?: boolean;
  readonly omitCreatedByTx?: boolean;
  readonly omitLastModifiedByTx?: boolean;
  readonly logicalAddress?: string;
  readonly storageAddress?: string;
  readonly createdByTx?: string;
  readonly lastModifiedByTx?: string;
}>): FixtureTree {
  const nullHash = sha256Hex("null");
  const items: FixtureTreeItem[] = specs.map((spec) => {
    const logicalAddress = spec.logicalAddress ?? `dacs1:listing:${spec.label}`;
    const storageAddress = spec.storageAddress ?? storageAddressFor(spec.label);
    const valueBytes = new TextEncoder().encode(fixtureCanonicalJson(spec.value));
    const dataHash = sha256Hex(valueBytes);
    const metadataHash = spec.metadata === undefined ? nullHash : sha256Hex(fixtureCanonicalJson(spec.metadata));
    const record: FixtureStorageRecord = {
      storageAddress,
      owner: spec.owner ?? owner,
      programName: logicalToStorageProgramName(logicalAddress),
      encoding: spec.encoding ?? "json",
      dataHash,
      sizeBytes: valueBytes.byteLength,
      aclHash: nullHash,
      metadataHash,
      ...(spec.omitCreatedByTx === true ? {} : { createdByTx: spec.createdByTx ?? FIXTURE_TX_A }),
      ...(spec.omitLastModifiedByTx === true ? {} : { lastModifiedByTx: spec.lastModifiedByTx ?? FIXTURE_TX_A }),
      ...(spec.omitIsDeleted === true ? {} : { isDeleted: spec.isDeleted ?? false }),
    };
    return { logicalAddress, storageAddress, value: spec.value, valueBytes, record };
  });

  const leaves: SmtLeaf[] = items.map((item) => ({
    key: sha256Buf(Buffer.from(item.storageAddress, "utf8")),
    valueHash: recordValueHash(item.record),
    storageAddress: item.storageAddress,
  }));
  const root = buildSmtSubtree(leaves, 0).toString("hex");
  const entries: Record<string, FixtureStorageEntry> = {};
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const leaf = leaves[i]!;
    const { siblings, terminal } = proofPath(leaves, leaf.key);
    entries[item.storageAddress] = {
      storageAddress: item.storageAddress,
      record: item.record,
      siblings,
      terminal,
    };
  }
  return {
    root,
    items,
    entries,
    absenceEntryFor: (_logicalAddress: string, storageAddress: string): FixtureStorageEntry => {
      const targetKey = sha256Buf(Buffer.from(storageAddress, "utf8"));
      const { siblings, terminal } = proofPath(leaves, targetKey);
      return { storageAddress, record: null, siblings, terminal };
    },
  };
}

export function defaultFourRecordTree(owner: string): FixtureTree {
  return makeTree(owner, [
    { label: "item-1", value: { kind: "listing", slot: 1 } },
    { label: "item-2", value: { kind: "listing", slot: 2 } },
    { label: "item-3", value: { kind: "listing", slot: 3 } },
    { label: "item-4", value: { kind: "listing", slot: 4 } },
  ]);
}

export interface BuildChainOptions {
  readonly validatorCount?: number;
  readonly validators?: FixtureValidator[];
  readonly shardSize?: number;
  readonly commitLock?: boolean;
  readonly widePoolFrom?: number | null;
  readonly startHeight?: number;
  readonly blockCount?: number;
  readonly startTimestampSec?: number;
  readonly intervalSec?: number;
  readonly timestampUnit?: "seconds" | "milliseconds";
  readonly extraPaddingBytes?: (index: number, height: number) => number;
  readonly transactionsFor?: (index: number, height: number) => string[];
  readonly listAt?: (index: number, height: number) => FixtureValidator[];
  readonly signersFor?: (index: number, height: number, active: FixtureValidator[]) => FixtureValidator[];
  readonly peerlistFor?: (index: number, height: number, active: FixtureValidator[]) => string[];
  readonly owner?: string;
  readonly tree?: FixtureTree;
  readonly itemIndex?: number;
  readonly absenceLabel?: string;
  readonly absence?: { logicalAddress: string; storageAddress: string };
  readonly genesisHash?: string;
  readonly chainId?: number;
  readonly maxAgeMs?: number;
  readonly maxFutureSkewMs?: number;
  readonly requireInlineValue?: boolean;
  readonly requirePublicVisibility?: boolean;
  readonly evaluatedAtOffsetMs?: number;
}

export function buildSignedChain(options: BuildChainOptions = {}): MutableChain {
  const validators = options.validators ?? makeValidators(options.validatorCount ?? 4);
  const shardSize = options.shardSize ?? FIXTURE_SHARD_SIZE;
  const commitLock = options.commitLock ?? true;
  const startHeight = options.startHeight ?? FIXTURE_BASE_HEIGHT;
  const blockCount = options.blockCount ?? 6;
  const startTimestampSec = options.startTimestampSec ?? FIXTURE_BASE_TIMESTAMP_SEC;
  const intervalSec = options.intervalSec ?? FIXTURE_BLOCK_INTERVAL_SEC;
  const timestampUnit = options.timestampUnit ?? "seconds";
  const owner = options.owner ?? validators[0]!.identity;
  const tree = options.tree ?? defaultFourRecordTree(owner);
  const genesisHash = options.genesisHash ?? sha256Hex("fixture-genesis-chain");
  const chainId = options.chainId ?? 7;
  const signing: SigningRules = options.widePoolFrom === undefined
    ? { shardSize, commitLock }
    : { shardSize, commitLock, widePoolFrom: options.widePoolFrom };
  const nullHash = sha256Hex("null");

  const listMap = new Map<string, FixtureValidatorRow[]>();
  const blockListHashes: string[] = [];
  const blockListValidators: FixtureValidator[][] = [];
  const blocks: FixtureBlock[] = [];
  let previousHash = sha256Hex(`fixture-before-${startHeight}`);

  for (let i = 0; i < blockCount; i += 1) {
    const height = startHeight + i;
    const activeList = options.listAt ? options.listAt(i, height) : validators;
    const rows = activeList.map(validatorRowOf);
    const setHash = sha256Hex(fixtureJcs(rows));
    if (!listMap.has(setHash)) listMap.set(setHash, rows);
    blockListHashes.push(setHash);
    blockListValidators.push(activeList);

    const tsBase = startTimestampSec + i * intervalSec;
    const timestamp = timestampUnit === "milliseconds" ? tsBase * 1000 : tsBase;
    const peerlist = options.peerlistFor
      ? options.peerlistFor(i, height, activeList)
      : activeList.map((v) => v.identity);
    const orderedTransactions = options.transactionsFor ? options.transactionsFor(i, height) : [];
    const content: Record<string, unknown> = {
      number: height,
      previousHash,
      timestamp,
      ordered_transactions: orderedTransactions,
      native_tables_hashes: { native_storage_programs: tree.root },
      peerlist,
      validator_set_hash: setHash,
    };
    let contentBytes = JSON.stringify(content);
    const padTarget = options.extraPaddingBytes ? options.extraPaddingBytes(i, height) : 0;
    if (padTarget > 0) {
      const withEmpty = JSON.stringify({ ...content, pad: "" });
      const padLen = padTarget - Buffer.byteLength(withEmpty, "utf8");
      if (padLen > 0) {
        content.pad = "p".repeat(padLen);
        contentBytes = JSON.stringify(content);
      }
    }
    const hash = sha256Hex(contentBytes);
    previousHash = hash;

    if (i === 0) {
      blocks.push({ number: height, hash, contentBytes, round: null, signedMessage: null, signatures: {} });
    } else {
      const signingList = blockListValidators[i - 1]!;
      const signers = options.signersFor
        ? options.signersFor(i, height, signingList)
        : signingList.filter((v) => v.status === FIXTURE_ACTIVE_STATUS && v.validAt !== null && v.validAt <= height);
      const round = 1;
      const signedMessage = precommitMessage(height, round, hash, commitLock);
      const signatures: Record<string, string> = {};
      for (const signer of signers) {
        signatures[signer.identity] = signBlockMessage(signer, signedMessage);
      }
      blocks.push({ number: height, hash, contentBytes, round, signedMessage, signatures });
    }
  }

  const validatorLists = [...listMap.values()];
  const validatorRows = blockListValidators[0]!.map(validatorRowOf);
  const validatorSetHash = blockListHashes[0]!;
  const anchorIndex = blockCount - 1;
  const stateIndex = anchorIndex - STATE_COMMIT_OFFSET_BLOCKS;
  const anchorBlock = blocks[anchorIndex]!;
  const stateBlock = blocks[stateIndex]!;

  const headers: BlockHeaderRef[] = blocks.map((block, index) => {
    const parsed = JSON.parse(block.contentBytes) as {
      previousHash: string;
      timestamp: number;
      validator_set_hash: string;
    };
    const committedBy = blocks[index + STATE_COMMIT_OFFSET_BLOCKS] ?? block;
    const committedParsed = JSON.parse(committedBy.contentBytes) as {
      native_tables_hashes: { native_storage_programs: string };
    };
    return {
      height: block.number,
      hash: block.hash,
      parentHash: parsed.previousHash,
      stateRoot: committedParsed.native_tables_hashes.native_storage_programs,
      timestampMs: parsed.timestamp * 1000,
      validatorSetHash: parsed.validator_set_hash,
    };
  });

  const quorum = Math.floor((shardSize * 2) / 3) + 1;
  const rosterFor = (list: FixtureValidator[], setHash: string): ValidatorSet => ({
    setHash,
    quorumWeight: quorum,
    members: list
      .filter((v) => v.status === FIXTURE_ACTIVE_STATUS)
      .map((v): ValidatorMember => ({ id: v.identity, publicKey: v.identity, weight: 1 })),
  });
  const transitions: ValidatorSetTransition[] = [];
  for (let i = 1; i < blocks.length; i += 1) {
    if (blockListHashes[i] !== blockListHashes[i - 1]) {
      transitions.push({
        fromSetHash: blockListHashes[i - 1]!,
        toSetHash: blockListHashes[i]!,
        atHeight: blocks[i]!.number,
        proofHash: blocks[i]!.hash,
      });
    }
  }
  const validatorsEvidence: ValidatorEvidence = {
    pinnedRoster: rosterFor(blockListValidators[0]!, blockListHashes[0]!),
    activeRoster: rosterFor(blockListValidators[anchorIndex]!, blockListHashes[anchorIndex]!),
    transitions,
  };

  const anchorSigs = Object.entries(anchorBlock.signatures ?? {});
  const finalityProofHash = sha256Hex(fixtureCanonicalJson([anchorBlock.hash, Object.fromEntries(anchorSigs)]));
  const point: StatePoint = {
    chain: { genesisHash, chainId },
    stateBlock: headers[stateIndex]!,
    anchorBlock: headers[anchorIndex]!,
    checkpoint: {
      height: headers[0]!.height,
      hash: headers[0]!.hash,
      validatorSetHash: headers[0]!.validatorSetHash,
    },
    history: headers,
    finalityProofHash,
  };

  const item = tree.items[options.itemIndex ?? 0]!;
  const absentStorageAddress = options.absence?.storageAddress ??
    (options.absenceLabel === undefined ? undefined : storageAddressFor(options.absenceLabel));
  const selectedLogical = absentStorageAddress === undefined
    ? item.logicalAddress
    : options.absence?.logicalAddress ?? `dacs1:listing:${options.absenceLabel}`;
  const selectedKey = absentStorageAddress ?? item.storageAddress;
  const entry = absentStorageAddress === undefined
    ? tree.entries[item.storageAddress]!
    : tree.absenceEntryFor(selectedLogical, absentStorageAddress);

  const raw: FixtureRawBundle = {
    blocks,
    validatorLists,
    entries: [entry],
    asOfBlock: stateBlock.number,
  };

  const stateTimestampMs = headers[stateIndex]!.timestampMs;
  const evaluatedAtMs = stateTimestampMs + (options.evaluatedAtOffsetMs ?? 15_000);
  const clock: TrustedClockReading = {
    evaluatedAtMs,
    clockUncertaintyMs: 0,
    floorHeight: headers[0]!.height,
    floorHash: headers[0]!.hash,
  };
  const freshness: FreshnessPolicy = {
    maxAgeMs: options.maxAgeMs ?? FIXTURE_MAX_AGE_MS,
    maxFutureSkewMs: options.maxFutureSkewMs ?? FIXTURE_MAX_FUTURE_SKEW_MS,
  };
  const limits: EvidencePolicyLimits = {
    maxPacketBytes: EVIDENCE_HARD_LIMITS.maxInputBytes,
    maxHistoryBlocks: EVIDENCE_HARD_LIMITS.maxHistoryBlocks,
    maxRosterTransitions: EVIDENCE_HARD_LIMITS.maxRosterTransitions,
    maxSelectedKeys: EVIDENCE_HARD_LIMITS.maxSelectedKeys,
    freshness,
  };

  const expect: Expect = {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: FIXTURE_PROFILE_REVISION,
    chain: { genesisHash, chainId },
    purpose: "verify stored listing record",
    mode: "ordinary-read",
    kind: "listing",
    logicalAddress: selectedLogical,
    nativeAddress: selectedKey,
    expectedOwner: owner,
    expectedProgramName: logicalToStorageProgramName(selectedLogical),
    selectedKeys: [selectedKey],
    requireInlineValue: options.requireInlineValue ?? (absentStorageAddress === undefined),
    requirePublicVisibility: options.requirePublicVisibility ?? (absentStorageAddress === undefined),
  };

  const value = absentStorageAddress === undefined
    ? {
        status: "present" as const,
        cells: [
          {
            key: item.storageAddress,
            valueHash: item.record.dataHash,
            valueBytes: item.valueBytes,
            ...(item.record.metadataHash === nullHash ? {} : { metadataHash: item.record.metadataHash }),
            owner: item.record.owner,
            programName: item.record.programName,
            nativeAddress: item.record.storageAddress,
            ...(item.record.createdByTx === undefined ? {} : { createdByTx: item.record.createdByTx }),
            ...(item.record.lastModifiedByTx === undefined ? {} : { latestMutationTx: item.record.lastModifiedByTx }),
            visibility: "public" as const,
          } satisfies StateCell,
        ],
      }
    : {
        status: "absent" as const,
        proofs: [
          {
            key: absentStorageAddress,
            logicalAddress: selectedLogical,
            nativeAddress: absentStorageAddress,
            stateRoot: headers[stateIndex]!.stateRoot,
            proofKind: "sparse-merkle-empty-address",
            proofHash: absenceProofHash(
              headers[stateIndex]!.stateRoot,
              absentStorageAddress,
              entry.siblings,
              entry.terminal,
            ),
          } satisfies AbsenceProof,
        ],
      };

  const input: StateEvidenceEvaluationInput = {
    expect,
    packet: {
      contractVersion: EVIDENCE_CONTRACT_VERSION,
      profileRevision: FIXTURE_PROFILE_REVISION,
      mode: "ordinary-read",
      receivedAtMs: evaluatedAtMs,
      byteLength: Buffer.byteLength(JSON.stringify(raw), "utf8"),
      point,
      validators: validatorsEvidence,
      value,
    },
    limits,
    clock,
  };

  const trust: TrustedStart = {
    chain: { genesisHash, chainId },
    checkpoint: { height: headers[0]!.height, hash: headers[0]!.hash },
    signing,
  };

  return {
    validators,
    validatorRows,
    validatorSetHash,
    signing,
    genesisHash,
    chainId,
    owner,
    tree,
    blocks,
    validatorLists,
    stateBlockNumber: stateBlock.number,
    anchorBlockNumber: anchorBlock.number,
    raw,
    trust,
    input,
  };
}

/** Builds a nested array of the given depth without recursion. */
export function buildNestedArray(depth: number): unknown {
  let current: unknown = [];
  for (let i = 1; i < depth; i += 1) {
    current = [current];
  }
  return current;
}

/** Builds a chain block with updated contentBytes and recomputed hash and signatures. */
export function resignBlock(
  block: FixtureBlock,
  nextContent: Record<string, unknown>,
  signers: readonly FixtureValidator[],
  signing: SigningRules,
  round = 1,
): FixtureBlock {
  const contentBytes = JSON.stringify(nextContent);
  const hash = sha256Hex(contentBytes);
  const signedMessage = precommitMessage(block.number, round, hash, signing.commitLock);
  const signatures: Record<string, string> = {};
  for (const signer of signers) {
    signatures[signer.identity] = signBlockMessage(signer, signedMessage);
  }
  return { number: block.number, hash, contentBytes, round, signedMessage, signatures };
}

export function verifySmtEntryWithCrypto(entry: FixtureStorageEntry, expectedRoot: string): boolean {
  const key = sha256Buf(Buffer.from(entry.storageAddress, "utf8"));
  const siblings = entry.siblings.map((s) => Buffer.from(s, "hex"));
  let hash: Buffer;
  if (entry.record === null) {
    if (entry.terminal.kind === "empty") {
      hash = ZERO_BYTES;
    } else {
      const termKey = Buffer.from(entry.terminal.key, "hex");
      const termVal = Buffer.from(entry.terminal.valueHash, "hex");
      if (termKey.equals(key)) return false;
      for (let d = 0; d < siblings.length; d += 1) {
        if (bitAt(termKey, d) !== bitAt(key, d)) return false;
      }
      hash = leafHash(termKey, termVal);
    }
  } else {
    const valHash = recordValueHash(entry.record);
    if (entry.terminal.kind !== "leaf") return false;
    if (!Buffer.from(entry.terminal.key, "hex").equals(key)) return false;
    if (!Buffer.from(entry.terminal.valueHash, "hex").equals(valHash)) return false;
    hash = leafHash(key, valHash);
  }
  for (let depth = siblings.length - 1; depth >= 0; depth -= 1) {
    hash = bitAt(key, depth)
      ? sha256Buf(INNER_TAG, siblings[depth]!, hash)
      : sha256Buf(INNER_TAG, hash, siblings[depth]!);
  }
  return hash.toString("hex") === expectedRoot;
}
