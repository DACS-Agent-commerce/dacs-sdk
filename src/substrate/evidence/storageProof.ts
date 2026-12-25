// Checks one entry of a node `getStorageProof` answer against a storage root: whether the root commits the entry's
// record at its storage address, or commits nothing there. The tree is the node's compressed sparse Merkle tree:
// key = SHA-256(UTF-8 address), bits most significant first; siblings run from the root down and fold in reverse;
// empty subtree = 32 zero bytes; leaf = SHA-256(0x02 || key || valueHash); inner = SHA-256(0x01 || left || right);
// a record's valueHash = SHA-256(0x00 || UTF-8 canonical JSON of the record).
// The root must already be authenticated by the caller.
import { sha256Hex } from "../../canonical/hash.js";
import { hexBytes } from "../../internal/hexBytes.js";
import { nodeCanonicalJson } from "./nodeJson.js";

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SIBLINGS = 256;
const VALUE_TAG = new Uint8Array([0x00]);
const INNER_TAG = new Uint8Array([0x01]);
const LEAF_TAG = new Uint8Array([0x02]);
const EMPTY_SUBTREE = new Uint8Array(32);
const ENCODER = new TextEncoder();

export type StorageEntryResult =
  | { readonly status: "present"; readonly record: Readonly<Record<string, unknown>> }
  | { readonly status: "absent" }
  | { readonly status: "invalid" };

const INVALID: StorageEntryResult = Object.freeze({ status: "invalid" });
const ABSENT: StorageEntryResult = Object.freeze({ status: "absent" });

type Terminal =
  | { readonly kind: "empty" }
  | { readonly kind: "leaf"; readonly keyHex: string; readonly keyBytes: Uint8Array; readonly valueHashHex: string; readonly valueHashBytes: Uint8Array };

const isHex64 = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object"
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const bitAt = (bytes: Uint8Array, index: number): number => (bytes[index >> 3]! >> (7 - (index & 7))) & 1;

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const sha256Bytes = (...parts: Uint8Array[]): Uint8Array => hexBytes(sha256Hex(concatBytes(...parts)));
const leafHash = (key: Uint8Array, valueHash: Uint8Array): Uint8Array => sha256Bytes(LEAF_TAG, key, valueHash);

function recordValueHash(record: Record<string, unknown>): string | null {
  try {
    return sha256Hex(concatBytes(VALUE_TAG, ENCODER.encode(nodeCanonicalJson(record))));
  } catch {
    return null;
  }
}

function parseSiblings(siblings: unknown): Uint8Array[] | null {
  if (!Array.isArray(siblings) || siblings.length > MAX_SIBLINGS) return null;
  const out: Uint8Array[] = [];
  for (let i = 0; i < siblings.length; i += 1) {
    const entry: unknown = siblings[i];
    if (!isHex64(entry)) return null;
    out.push(hexBytes(entry));
  }
  return out;
}

function parseTerminal(terminal: unknown): Terminal | null {
  if (!isPlainObject(terminal)) return null;
  if (terminal.kind === "empty") return { kind: "empty" };
  if (terminal.kind !== "leaf" || !isHex64(terminal.key) || !isHex64(terminal.valueHash)) return null;
  return {
    kind: "leaf",
    keyHex: terminal.key,
    keyBytes: hexBytes(terminal.key),
    valueHashHex: terminal.valueHash,
    valueHashBytes: hexBytes(terminal.valueHash),
  };
}

function foldRoot(key: Uint8Array, terminalHash: Uint8Array, siblings: Uint8Array[]): Uint8Array {
  let hash = terminalHash;
  for (let depth = siblings.length - 1; depth >= 0; depth -= 1) {
    hash = bitAt(key, depth) ? sha256Bytes(INNER_TAG, siblings[depth]!, hash) : sha256Bytes(INNER_TAG, hash, siblings[depth]!);
  }
  return hash;
}

function sharesPath(a: Uint8Array, b: Uint8Array, depth: number): boolean {
  for (let index = 0; index < depth; index += 1) {
    if (bitAt(a, index) !== bitAt(b, index)) return false;
  }
  return true;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Checks one node `StorageProofEntry` `{storageAddress, record, siblings, terminal}` against an authenticated
 * `storageRoot` (lower-case 64-hex). `expectedAddress` must equal the entry's `storageAddress` exactly. Reads only
 * those members and never throws.
 */
export function verifyStorageEntry(entry: unknown, options: unknown): StorageEntryResult {
  if (!isPlainObject(entry) || !isPlainObject(options)) return INVALID;
  const { storageAddress, record } = entry;
  if (!isNonEmptyString(storageAddress) || storageAddress !== options.expectedAddress) return INVALID;
  if (!isHex64(options.storageRoot)) return INVALID;
  const siblings = parseSiblings(entry.siblings);
  const terminal = parseTerminal(entry.terminal);
  if (!siblings || !terminal) return INVALID;
  const keyHex = sha256Hex(ENCODER.encode(storageAddress));
  const key = hexBytes(keyHex);
  const root = hexBytes(options.storageRoot);
  if (record === null) {
    let terminalHash: Uint8Array = EMPTY_SUBTREE;
    if (terminal.kind === "leaf") {
      if (terminal.keyHex === keyHex || !sharesPath(terminal.keyBytes, key, siblings.length)) return INVALID;
      terminalHash = leafHash(terminal.keyBytes, terminal.valueHashBytes);
    }
    return sameBytes(foldRoot(key, terminalHash, siblings), root) ? ABSENT : INVALID;
  }
  if (!isPlainObject(record) || record.storageAddress !== storageAddress) return INVALID;
  const valueHashHex = recordValueHash(record);
  if (!valueHashHex || terminal.kind !== "leaf" || terminal.keyHex !== keyHex || terminal.valueHashHex !== valueHashHex) {
    return INVALID;
  }
  const valueHashBytes = hexBytes(valueHashHex);
  return sameBytes(foldRoot(key, leafHash(key, valueHashBytes), siblings), root)
    ? Object.freeze({ status: "present", record })
    : INVALID;
}
