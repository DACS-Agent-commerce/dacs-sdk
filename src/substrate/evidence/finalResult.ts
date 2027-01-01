// Checks one node `getTransactionProof` answer against two already-authenticated blocks N and N+1.
// Index and tree size come from N's own ordered list; the leaf is rebuilt locally as UTF-8 JCS
// `{"code":null,"hash":"<tx>","status":"confirmed"}`; an RFC 6962 path must fold to N+1's `resultsRoot`.
import { sha256Hex } from "../../canonical/hash.js";
import { bytesToHex, hexBytes } from "../../internal/hexBytes.js";
import type { CheckedBlock } from "./history.js";
import { nodeJcs } from "./nodeJson.js";
import type { EvidenceReason } from "./types.js";

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_CONTENT_BYTES = 65_536;
const LEAF_TAG = new Uint8Array([0x00]);
const BRANCH_TAG = new Uint8Array([0x01]);
const PROOF_FIELDS = ["hash", "blockNumber", "leafIndex", "treeSize", "committedIn", "leaf", "auditPath"] as const;
const ENCODER = new TextEncoder();

export type FinalResultOutcome =
  | { readonly status: "confirmed" }
  | { readonly status: "not-proven"; readonly reason: EvidenceReason };

const CONFIRMED: FinalResultOutcome = Object.freeze({ status: "confirmed" });
const notProven = (reason: EvidenceReason): FinalResultOutcome => Object.freeze({ status: "not-proven", reason });
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isHex64 = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);
const isHeight = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const hasDefined = (obj: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(obj, key) && obj[key] !== undefined;

function sha256Bytes(tag: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, tag.length));
  out.set(tag, 0);
  let offset = tag.length;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return hexBytes(sha256Hex(out));
}

/** Exact RFC 6962 leaf-to-root sibling sides: `true` means sibling is on the left. */
function rfc6962Sides(index: number, size: number): boolean[] {
  const sides: boolean[] = [];
  for (let m = index, n = size; n > 1;) {
    let k = 1;
    while (k * 2 < n) k *= 2;
    if (m < k) { sides.push(false); n = k; }
    else { sides.push(true); m -= k; n -= k; }
  }
  return sides.reverse();
}

function uniqueIndex(transactions: readonly string[], txHash: string): number | "missing" | "duplicate" {
  let found = -1;
  for (let i = 0; i < transactions.length; i += 1) {
    if (transactions[i] !== txHash) continue;
    if (found !== -1) return "duplicate";
    found = i;
  }
  return found === -1 ? "missing" : found;
}

function checkStatedBlock(raw: unknown, expected: CheckedBlock): EvidenceReason | null {
  if (!isPlainObject(raw)) return "input-malformed";
  if (hasDefined(raw, "number") && raw.number !== expected.number) return "evidence-contradictory";
  if (hasDefined(raw, "hash") && raw.hash !== expected.hash) return "evidence-contradictory";
  if (hasDefined(raw, "contentBytes")) {
    if (typeof raw.contentBytes !== "string" || raw.contentBytes.length > MAX_CONTENT_BYTES) return "input-malformed";
    const bytes = ENCODER.encode(raw.contentBytes);
    if (bytes.byteLength > MAX_CONTENT_BYTES) return "input-malformed";
    if (sha256Hex(bytes) !== expected.hash) return "evidence-contradictory";
  }
  return null;
}

function checkStatedFields(
  answer: Record<string, unknown>, txHash: string, inc: CheckedBlock, com: CheckedBlock,
  leafIndex: number, treeSize: number,
): EvidenceReason | null {
  if (!PROOF_FIELDS.every((key) => hasDefined(answer, key))) return "proof-unverified";
  if (answer.hash !== txHash || answer.blockNumber !== inc.number || answer.committedIn !== com.number ||
      answer.leafIndex !== leafIndex || answer.treeSize !== treeSize) return "evidence-contradictory";
  if (hasDefined(answer, "inclusionBlock")) { const err = checkStatedBlock(answer.inclusionBlock, inc); if (err) return err; }
  if (hasDefined(answer, "commitBlock")) { const err = checkStatedBlock(answer.commitBlock, com); if (err) return err; }
  if (hasDefined(answer, "tx")) {
    if (!isPlainObject(answer.tx)) return "input-malformed";
    if (hasDefined(answer.tx, "hash") && answer.tx.hash !== txHash) return "evidence-contradictory";
    if (hasDefined(answer.tx, "blockNumber") && answer.tx.blockNumber !== inc.number) return "evidence-contradictory";
  }
  return null;
}

/**
 * Verifies a node `getTransactionProof` `response` for `txHash` against the already-authenticated
 * execution block `inclusionBlock` (N) and successor block `commitBlock` (N+1).
 */
export function verifyFinalResult(input: Readonly<{
  txHash: string; inclusionBlock: CheckedBlock; commitBlock: CheckedBlock; answer: unknown;
}>): FinalResultOutcome {
  if (!isPlainObject(input)) return notProven("input-malformed");
  const { txHash, inclusionBlock: inc, commitBlock: com, answer } = input;
  if (!isHex64(txHash) || !isPlainObject(inc) || !isPlainObject(com) || !isPlainObject(answer)) {
    return notProven("input-malformed");
  }
  if (!isHeight(inc.number) || !isHex64(inc.hash) || !isHeight(com.number) || !isHex64(com.hash)) {
    return notProven("input-malformed");
  }
  if (com.number !== inc.number + 1 || com.previousHash !== inc.hash) return notProven("ancestry-broken");
  if (!isHex64(inc.validatorSetHash) || com.resultsRoot === null || !isHex64(com.resultsRoot)) {
    return notProven("proof-unverified");
  }
  if (!Array.isArray(inc.transactions) || inc.transactions.length === 0 || !inc.transactions.every(isHex64)) {
    return notProven("proof-unverified");
  }
  const leafIndex = uniqueIndex(inc.transactions, txHash);
  if (leafIndex === "missing") return notProven("proof-unverified");
  if (leafIndex === "duplicate") return notProven("evidence-contradictory");
  const treeSize = inc.transactions.length;
  const statedErr = checkStatedFields(answer, txHash, inc, com, leafIndex, treeSize);
  if (statedErr !== null) return notProven(statedErr);
  const expectedLeafText = nodeJcs({ code: null, hash: txHash, status: "confirmed" });
  if (answer.leaf !== expectedLeafText) return notProven("evidence-contradictory");
  if (!Array.isArray(answer.auditPath)) return notProven("input-malformed");
  const sides = rfc6962Sides(leafIndex, treeSize);
  if (answer.auditPath.length !== sides.length) return notProven("evidence-contradictory");
  let current = sha256Bytes(LEAF_TAG, ENCODER.encode(expectedLeafText));
  for (let i = 0; i < sides.length; i += 1) {
    if (!Object.hasOwn(answer.auditPath, i)) return notProven("input-malformed");
    const step: unknown = answer.auditPath[i];
    if (!isHex64(step)) return notProven("input-malformed");
    const sibling = hexBytes(step);
    current = sides[i] ? sha256Bytes(BRANCH_TAG, sibling, current) : sha256Bytes(BRANCH_TAG, current, sibling);
  }
  return bytesToHex(current) === com.resultsRoot ? CONFIRMED : notProven("evidence-contradictory");
}
