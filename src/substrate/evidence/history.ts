import { sha256Hex } from "../../canonical/hash.js";
import { isStrictEd25519Input } from "../../crypto/ed25519Strict.js";
import { hexBytes } from "../../internal/hexBytes.js";
import { isRecord } from "../../internal/isRecord.js";
import { nodeJcs } from "./nodeJson.js";
import { EVIDENCE_HARD_LIMITS, STATE_COMMIT_OFFSET_BLOCKS } from "./types.js";
import type { EvidenceReason, SigningRules } from "./types.js";

/** Assumption: active validator status value is "2"; matches the stored proofs and seller proof verifier. */
export const ACTIVE_VALIDATOR_STATUS = "2";

const MAX_CONTENT_BYTES = 65_536;
const MAX_SIGNATURES = 256;
const MAX_VALIDATOR_STATUS_LENGTH = 64;
const MAX_VALIDATOR_STAKE_LENGTH = 128;
/** Interval between blocks whose committed peer lists contribute to the wider signing pool. */
export const WIDE_POOL_INTERVAL_BLOCKS = 720;
/** Number of earlier refresh blocks united with the parent's peer list. */
export const WIDE_POOL_DEPTH = 3;
const MAX_VALIDATOR_LISTS = EVIDENCE_HARD_LIMITS.maxRosterTransitions + 1;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_CI = /^[0-9a-f]{64}$/i;
const IDENTITY = /^(?:0x)?([0-9a-f]{64})$/;
const SIGNATURE = /^(?:0x)?([0-9a-f]{128})$/;
const DECIMAL = /^[0-9]+$/;
const VALIDATOR_MEMBERS = ["identity", "stake", "status", "validAt"] as const;
const ENCODER = new TextEncoder();

export interface RawBlock {
  readonly number: number;
  readonly hash: string;
  readonly contentBytes: string;
  readonly signatures?: unknown;
  readonly round?: unknown;
  readonly signedMessage?: unknown;
}

export interface ValidatorRow {
  readonly identity: string;
  readonly stake: string;
  readonly status: string | null;
  readonly validAt: number | null;
}

export interface CheckedBlock {
  readonly number: number;
  readonly hash: string;
  /** Read from `contentBytes`; `null` only for block 0 or when absent on the starting block. */
  readonly previousHash: string | null;
  /** Read from `contentBytes` (`parent_results_root`); `null` when absent. */
  readonly resultsRoot: string | null;
  /** The hashes of its transactions in their order, or `null` when its content has no such list. */
  readonly transactions: readonly string[] | null;
  readonly storageRoot: string;
  readonly timestamp: number;
  readonly validatorSetHash: string;
  readonly peerlist: readonly string[];
  readonly signatures: readonly (readonly [string, string])[] | null;
  readonly rawSignatures: Readonly<Record<string, string>>;
  readonly round: number | null;
  readonly signedMessage: string | null;
}

export interface History {
  readonly blocks: readonly CheckedBlock[];
  readonly lists: ReadonlyMap<string, readonly ValidatorRow[]>;
  readonly refreshPeerlists?: ReadonlyMap<number, readonly string[]>;
}

/** Whether block `height` is a multiple of 720 subject to the wider validator pool rule. */
export function isWidePoolHeight(height: number): boolean {
  return Number.isSafeInteger(height) && height > 0 && height % WIDE_POOL_INTERVAL_BLOCKS === 0;
}

/**
 * Earlier refresh block heights united with the parent's peer list at `height`, newest first.
 * When the window reaches before block 1, it ends with 0.
 */
export function widePoolRefreshHeights(height: number): number[] {
  const heights: number[] = [];
  for (let j = 1; j <= WIDE_POOL_DEPTH; j += 1) {
    const sample = height - j * WIDE_POOL_INTERVAL_BLOCKS;
    if (sample < 1) {
      heights.push(0);
      break;
    }
    heights.push(sample);
  }
  return heights;
}

/** Thrown and caught inside the evidence folder to stop at the first refusal row. */
export class EvidenceStop extends Error {
  readonly verdict: "unknown" | "invalid" | "unsupported";
  readonly reason: EvidenceReason;

  constructor(verdict: "unknown" | "invalid" | "unsupported", reason: EvidenceReason) {
    super(reason);
    this.name = "EvidenceStop";
    this.verdict = verdict;
    this.reason = reason;
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isHeight = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isHex64 = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);

function decodeIdentity(text: unknown): string | null {
  const match = typeof text === "string" ? IDENTITY.exec(text) : null;
  return match ? match[1]! : null;
}

function decodeSignature(text: unknown): string | null {
  const match = typeof text === "string" ? SIGNATURE.exec(text) : null;
  return match ? match[1]! : null;
}

function hasExactMembers(value: unknown, members: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === members.length && members.every((member) => Object.hasOwn(value, member));
}

function readResultsRoot(content: Record<string, unknown>): string | null {
  if (!Object.hasOwn(content, "parent_results_root") || content.parent_results_root === undefined) {
    return null;
  }
  if (!isHex64(content.parent_results_root)) {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  return content.parent_results_root;
}

function readTransactions(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => isHex64(entry))) return null;
  return Object.freeze([...value]);
}

function readPeerlist(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0));
}

function readBlockSignatures(raw: Record<string, unknown>, isTrustedFirst: boolean): {
  signatures: readonly (readonly [string, string])[] | null;
  rawSignatures: Readonly<Record<string, string>>;
  round: number | null;
  signedMessage: string | null;
} {
  if (isTrustedFirst) {
    return { signatures: null, rawSignatures: Object.freeze({}), round: null, signedMessage: null };
  }
  if (!Object.hasOwn(raw, "signatures") || raw.signatures === undefined || raw.signatures === null) {
    throw new EvidenceStop("unknown", "proof-unverified");
  }
  if (!isPlainObject(raw.signatures)) {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  const normalized: Array<readonly [string, string]> = [];
  const rawSignatures: Record<string, string> = {};
  let count = 0;
  for (const key in raw.signatures) {
    if (!Object.hasOwn(raw.signatures, key)) continue;
    count += 1;
    if (count > MAX_SIGNATURES) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const sig = raw.signatures[key];
    const id = decodeIdentity(key);
    const decodedSig = decodeSignature(sig);
    if (id === null || decodedSig === null) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    normalized.push(Object.freeze([id, decodedSig] as const));
    rawSignatures[key] = sig as string;
  }
  if (count === 0) {
    throw new EvidenceStop("unknown", "proof-unverified");
  }
  if (raw.signedMessage === null || raw.signedMessage === undefined) {
    throw new EvidenceStop("unknown", "proof-unverified");
  }
  if (typeof raw.signedMessage !== "string") {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  const round = raw.round === null || raw.round === undefined
    ? null
    : typeof raw.round === "number" && Number.isSafeInteger(raw.round) ? raw.round : Number.NaN;
  return {
    signatures: Object.freeze(normalized),
    rawSignatures: Object.freeze(rawSignatures),
    round,
    signedMessage: raw.signedMessage,
  };
}

/** Rejects a raw validator list when two rows share the same normalized identity key. */
function assertNoDuplicateValidatorKeys(identities: readonly string[]): void {
  const seen = new Set<string>();
  for (const identity of identities) {
    if (seen.has(identity)) throw new EvidenceStop("invalid", "input-malformed");
    seen.add(identity);
  }
}

function readValidatorLists(validatorLists: readonly unknown[]): ReadonlyMap<string, readonly ValidatorRow[]> {
  if (validatorLists.length > MAX_VALIDATOR_LISTS) {
    throw new EvidenceStop("invalid", "input-too-large");
  }
  const lists = new Map<string, readonly ValidatorRow[]>();
  for (const rawList of validatorLists) {
    if (!Array.isArray(rawList) || rawList.length > EVIDENCE_HARD_LIMITS.maxRosterEntries) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const rows: ValidatorRow[] = [];
    const identities: string[] = [];
    for (const rawRow of rawList) {
      if (!hasExactMembers(rawRow, VALIDATOR_MEMBERS)) {
        throw new EvidenceStop("invalid", "input-malformed");
      }
      const identity = decodeIdentity(rawRow.identity);
      if (identity === null || typeof rawRow.stake !== "string"
          || rawRow.stake.length > MAX_VALIDATOR_STAKE_LENGTH || !DECIMAL.test(rawRow.stake)) {
        throw new EvidenceStop("invalid", "input-malformed");
      }
      if (rawRow.status !== null
          && (typeof rawRow.status !== "string" || rawRow.status.length > MAX_VALIDATOR_STATUS_LENGTH)) {
        throw new EvidenceStop("invalid", "input-malformed");
      }
      if (rawRow.validAt !== null && !isHeight(rawRow.validAt)) {
        throw new EvidenceStop("invalid", "input-malformed");
      }
      identities.push(identity);
      rows.push(Object.freeze({
        identity: rawRow.identity as string,
        stake: rawRow.stake,
        status: rawRow.status,
        validAt: rawRow.validAt,
      }));
    }
    assertNoDuplicateValidatorKeys(identities);
    let setHash: string;
    try {
      setHash = sha256Hex(nodeJcs(rows));
    } catch {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    lists.set(setHash, Object.freeze(rows));
  }
  return lists;
}

function readTrustedRefreshBlocks(
  trustedRefresh: unknown,
  checkpoint?: Readonly<{ height: number; hash: string }> | null,
): ReadonlyMap<number, string> {
  if (trustedRefresh === undefined) return new Map();
  if (!Array.isArray(trustedRefresh)) {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  if (trustedRefresh.length > WIDE_POOL_DEPTH) {
    throw new EvidenceStop("invalid", "input-too-large");
  }
  const trusted = new Map<number, string>();
  for (let i = 0; i < trustedRefresh.length; i += 1) {
    if (!Object.hasOwn(trustedRefresh, i)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const entry: unknown = trustedRefresh[i];
    if (!isPlainObject(entry) || !isHeight(entry.height) || typeof entry.hash !== "string" || !HEX64_CI.test(entry.hash)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (!isWidePoolHeight(entry.height) || trusted.has(entry.height)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const hash = entry.hash.toLowerCase();
    if (checkpoint !== undefined && checkpoint !== null) {
      if (entry.height > checkpoint.height) {
        throw new EvidenceStop("invalid", "input-malformed");
      }
      if (entry.height === checkpoint.height && hash !== checkpoint.hash.toLowerCase()) {
        throw new EvidenceStop("invalid", "ancestry-broken");
      }
    }
    trusted.set(entry.height, hash);
  }
  return trusted;
}

function readExtraRefreshBlocks(
  rawRefresh: unknown,
  trustedByHeight: ReadonlyMap<number, string>,
  totalBytesStart: number,
): ReadonlyMap<number, readonly string[]> {
  if (rawRefresh === undefined) return new Map();
  if (!Array.isArray(rawRefresh)) {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  if (rawRefresh.length > WIDE_POOL_DEPTH) {
    throw new EvidenceStop("invalid", "input-too-large");
  }
  let totalBytes = totalBytesStart;
  const seen = new Set<number>();
  const peerlists = new Map<number, readonly string[]>();
  for (let i = 0; i < rawRefresh.length; i += 1) {
    if (!Object.hasOwn(rawRefresh, i)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const raw: unknown = rawRefresh[i];
    if (!isPlainObject(raw) || !isHeight(raw.number) || !isHex64(raw.hash) || typeof raw.contentBytes !== "string") {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (raw.contentBytes.length > MAX_CONTENT_BYTES) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    const bytes = ENCODER.encode(raw.contentBytes);
    if (bytes.byteLength > MAX_CONTENT_BYTES) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > EVIDENCE_HARD_LIMITS.maxInputBytes) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    if (seen.has(raw.number)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    seen.add(raw.number);
    if (sha256Hex(bytes) !== raw.hash) {
      throw new EvidenceStop("invalid", "evidence-contradictory");
    }
    let content: unknown;
    try {
      content = JSON.parse(raw.contentBytes);
    } catch {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (!isPlainObject(content)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (!isHeight(content.number)) {
      throw new EvidenceStop("unknown", "proof-unverified");
    }
    if (content.number !== raw.number) {
      throw new EvidenceStop("invalid", "ancestry-broken");
    }
    const trustedHash = trustedByHeight.get(raw.number);
    if (trustedHash === undefined) continue;
    if (raw.hash !== trustedHash) {
      throw new EvidenceStop("invalid", "evidence-contradictory");
    }
    peerlists.set(raw.number, readPeerlist(content.peerlist));
  }
  return peerlists;
}

/** Reads and binds raw blocks and validator lists from `contentBytes` without checking signatures yet. */
export function readHistory(
  blocks: readonly unknown[],
  validatorLists: readonly unknown[],
  refreshBlocks?: unknown,
  trustedRefreshBlocks?: unknown,
  checkpoint?: Readonly<{ height: number; hash: string }> | null,
): History {
  if (!Array.isArray(blocks) || !Array.isArray(validatorLists)) {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  if (blocks.length > EVIDENCE_HARD_LIMITS.maxHistoryBlocks) {
    throw new EvidenceStop("invalid", "history-too-long");
  }
  if (blocks.length < STATE_COMMIT_OFFSET_BLOCKS + 1) {
    throw new EvidenceStop("unknown", "evidence-unavailable");
  }

  let totalBytes = 0;
  const checked: CheckedBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const raw = blocks[i];
    if (!isPlainObject(raw) || !isHeight(raw.number) || !isHex64(raw.hash) || typeof raw.contentBytes !== "string") {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (raw.contentBytes.length > MAX_CONTENT_BYTES) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    const bytes = ENCODER.encode(raw.contentBytes);
    if (bytes.byteLength > MAX_CONTENT_BYTES) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > EVIDENCE_HARD_LIMITS.maxInputBytes) {
      throw new EvidenceStop("invalid", "input-too-large");
    }
    if (sha256Hex(bytes) !== raw.hash) {
      throw new EvidenceStop("invalid", "evidence-contradictory");
    }
    let content: unknown;
    try {
      content = JSON.parse(raw.contentBytes);
    } catch {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    if (!isPlainObject(content)) {
      throw new EvidenceStop("invalid", "input-malformed");
    }
    const tables = content.native_tables_hashes;
    const storageRoot = isPlainObject(tables) ? tables.native_storage_programs : undefined;
    const timestamp = content.timestamp;
    if (!isHeight(content.number) || !isHeight(timestamp) || !Number.isSafeInteger(timestamp * 1000)
        || !isHex64(storageRoot) || !isHex64(content.validator_set_hash)) {
      throw new EvidenceStop("unknown", "proof-unverified");
    }
    if (content.number !== raw.number) {
      throw new EvidenceStop("invalid", "ancestry-broken");
    }
    const sigData = readBlockSignatures(raw, i === 0);
    const previousHash = isHex64(content.previousHash) ? content.previousHash : null;
    if (i > 0) {
      const prev = checked[i - 1]!;
      if (raw.number !== prev.number + 1 || previousHash !== prev.hash) {
        throw new EvidenceStop("invalid", "ancestry-broken");
      }
    }
    checked.push(Object.freeze({
      number: raw.number,
      hash: raw.hash,
      previousHash,
      resultsRoot: readResultsRoot(content),
      transactions: readTransactions(content.ordered_transactions),
      storageRoot,
      timestamp,
      validatorSetHash: content.validator_set_hash,
      peerlist: readPeerlist(content.peerlist),
      signatures: sigData.signatures,
      rawSignatures: sigData.rawSignatures,
      round: sigData.round,
      signedMessage: sigData.signedMessage,
    }));
  }

  const trustedRefresh = readTrustedRefreshBlocks(trustedRefreshBlocks, checkpoint);
  const refreshPeerlists = readExtraRefreshBlocks(refreshBlocks, trustedRefresh, totalBytes);
  return { blocks: Object.freeze(checked), lists: readValidatorLists(validatorLists), refreshPeerlists };
}

/** Quorum threshold `floor(2 * shardSize / 3) + 1`. */
export function quorumOf(rules: SigningRules): number {
  return Math.floor((rules.shardSize * 2) / 3) + 1;
}

function activeAddresses(history: History, prev: CheckedBlock): ReadonlySet<string> {
  const rows = history.lists.get(prev.validatorSetHash);
  if (rows === undefined) {
    throw new EvidenceStop("unknown", "validator-list-changed");
  }
  const maxValidAt = Math.max(prev.number - 1, 0);
  const active = new Set<string>();
  for (const row of rows) {
    if (row.status === ACTIVE_VALIDATOR_STATUS && row.validAt !== null && row.validAt <= maxValidAt) {
      if (decodeIdentity(row.identity) !== null) active.add(row.identity);
    }
  }
  return active;
}

/**
 * Active normalized validator identities allowed to sign block `h` after `prev` (block `h - 1`):
 * rows with active status and `validAt <= Math.max(prev.number - 1, 0)`.
 */
export function signersAfter(history: History, prev: CheckedBlock): ReadonlySet<string> {
  return new Set([...activeAddresses(history, prev)].map((id) => id.replace(/^0x/, "")));
}

function signerPool(peerlist: readonly string[], active: ReadonlySet<string>, quorum: number, refresh: boolean): string[] {
  if (peerlist.length === 0) return [...active];
  // At refresh heights the node matches lowercased peers against the committed addresses, including their prefixes.
  const listed = refresh
    ? [...new Set(peerlist.map((entry) => entry.toLowerCase()).filter((id) => active.has(id)))]
    : [...new Set(peerlist.map((entry) => entry.replace(/^0x/, "").toLowerCase()).filter((id) => active.has(id)))];
  return listed.length < quorum && active.size > listed.length ? [...active] : listed;
}

function effectivePeerlist(
  refreshPeerlists: ReadonlyMap<number, readonly string[]>,
  blockNumber: number,
  parentPeerlist: readonly string[],
  widePoolFrom: unknown,
): readonly string[] {
  if (!isWidePoolHeight(blockNumber) || widePoolFrom === null) {
    return parentPeerlist;
  }
  if (!isHeight(widePoolFrom)) {
    throw new EvidenceStop("unknown", "validator-pool-unverified");
  }
  if (blockNumber < widePoolFrom) {
    return parentPeerlist;
  }
  const needed = widePoolRefreshHeights(blockNumber);
  const sampleLists: (readonly string[])[] = [];
  for (const sampleHeight of needed) {
    if (sampleHeight < 1) {
      throw new EvidenceStop("unknown", "validator-pool-unverified");
    }
    const samplePeerlist = refreshPeerlists.get(sampleHeight);
    if (samplePeerlist === undefined) {
      throw new EvidenceStop("unknown", "validator-pool-unverified");
    }
    sampleLists.push(samplePeerlist);
  }
  if (parentPeerlist.length === 0) {
    return parentPeerlist;
  }
  const combined: string[] = [...parentPeerlist];
  for (const list of sampleLists) {
    for (const entry of list) combined.push(entry);
  }
  return combined;
}

async function verifySignature(
  subtle: SubtleCrypto,
  cache: Map<string, CryptoKey>,
  keyHex: string,
  message: Uint8Array,
  sigHex: string,
): Promise<boolean> {
  const pubBytes = hexBytes(keyHex);
  const sigBytes = hexBytes(sigHex);
  if (!isStrictEd25519Input(pubBytes, sigBytes)) return false;
  try {
    let key = cache.get(keyHex);
    if (key === undefined) {
      key = await subtle.importKey(
        "raw",
        pubBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      cache.set(keyHex, key);
    }
    return await subtle.verify({ name: "Ed25519" }, key, sigBytes as BufferSource, message as BufferSource);
  } catch (error) {
    if (error instanceof Error && error.name === "DataError") return false;
    throw new EvidenceStop("unsupported", "unsupported-capability");
  }
}

/** Verifies every block after the trusted first block against the validator list named by the block before it. */
export async function checkHistorySignatures(history: History, rules: SigningRules): Promise<void> {
  if (!isRecord(rules) || !Number.isSafeInteger(rules.shardSize) || rules.shardSize < 1 || typeof rules.commitLock !== "boolean") {
    throw new EvidenceStop("invalid", "input-malformed");
  }
  const quorum = quorumOf(rules);
  const keyCache = new Map<string, CryptoKey>();
  const refreshPeerlists = new Map<number, readonly string[]>(history.refreshPeerlists);
  for (let i = 1; i < history.blocks.length; i += 1) {
    const prev = history.blocks[i - 1]!;
    const block = history.blocks[i]!;
    const refresh = isWidePoolHeight(block.number);
    const active = refresh ? activeAddresses(history, prev) : signersAfter(history, prev);
    const peerlist = effectivePeerlist(refreshPeerlists, block.number, prev.peerlist, rules.widePoolFrom);
    const pool = signerPool(peerlist, active, quorum, refresh);
    if (pool.length > rules.shardSize) {
      throw new EvidenceStop("unknown", "proof-unverified");
    }
    if (block.signatures === null || block.signatures.length === 0 || block.signedMessage === null) {
      throw new EvidenceStop("unknown", "proof-unverified");
    }
    if (rules.commitLock && block.round === null) {
      throw new EvidenceStop("unknown", "proof-unverified");
    }
    if (rules.commitLock && !(Number.isSafeInteger(block.round) && (block.round as number) > 0)) {
      throw new EvidenceStop("invalid", "evidence-contradictory");
    }
    const expectedMessage = rules.commitLock
      ? `demos-precommit:${block.number}:${block.round}:${block.hash}`
      : block.hash;
    if (block.signedMessage !== expectedMessage) {
      throw new EvidenceStop("invalid", "evidence-contradictory");
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new EvidenceStop("unsupported", "unsupported-capability");
    }
    const messageBytes = ENCODER.encode(expectedMessage);
    const eligible = new Set(refresh ? pool.map((id) => id.replace(/^0x/, "")) : pool);
    const seen = new Set<string>();
    let valid = 0;
    let failed = false;
    for (const [keyHex, sigHex] of block.signatures) {
      if (!eligible.has(keyHex) || seen.has(keyHex)) continue;
      seen.add(keyHex);
      if (await verifySignature(subtle, keyCache, keyHex, messageBytes, sigHex)) {
        valid += 1;
        if (valid >= quorum) break;
      } else {
        failed = true;
      }
    }
    if (valid < quorum) {
      throw new EvidenceStop(failed ? "invalid" : "unknown", failed ? "evidence-contradictory" : "proof-unverified");
    }
    if (refresh) {
      refreshPeerlists.set(block.number, block.peerlist);
    }
  }
}
