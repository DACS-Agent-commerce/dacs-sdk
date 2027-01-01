import { canonicalize } from "./jcs.js";
import { snapshotCanonicalJsonRead } from "./snapshot.js";

const SIGNATURE_FIELDS = ["signature", "signatures"];

// The round constants of SHA-256, FIPS 180-4 section 4.2.2.
const ROUND = Int32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);

/** Mix one 64-byte block into `state`. `words` is scratch space for 64 words, reused between blocks. */
function mixBlock(state: Int32Array, words: Int32Array, bytes: Uint8Array, offset: number): void {
  for (let i = 0, at = offset; i < 16; i += 1, at += 4) {
    words[i] = (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
  }
  for (let i = 16; i < 64; i += 1) {
    const x = words[i - 15]!;
    const y = words[i - 2]!;
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    words[i] = (words[i - 16]! + s0 + words[i - 7]! + s1) | 0;
  }
  let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
  let e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
  for (let i = 0; i < 64; i += 1) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + ROUND[i]! + words[i]!) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0]! += a; state[1]! += b; state[2]! += c; state[3]! += d;
  state[4]! += e; state[5]! += f; state[6]! += g; state[7]! += h;
}

const slotsOf = (prototype: object) => (["buffer", "byteOffset", "byteLength"] as const)
  .map((name) => Object.getOwnPropertyDescriptor(prototype, name)!.get!);
const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_ARRAY_SLOTS = slotsOf(TYPED_ARRAY);
const DATA_VIEW_SLOTS = slotsOf(DataView.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(TYPED_ARRAY, Symbol.toStringTag)!.get!;

/** The bytes a view covers, read from its internal slots, which own properties and subclasses can't shadow. */
function bytesOf(view: ArrayBufferView): Uint8Array {
  const slots = Reflect.apply(typedArrayName, view, []) === undefined ? DATA_VIEW_SLOTS : TYPED_ARRAY_SLOTS;
  try {
    const [buffer, byteOffset, byteLength] = slots.map((slot) => Reflect.apply(slot, view, []) as unknown);
    return new Uint8Array(buffer as ArrayBuffer, byteOffset as number, byteLength as number);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return new Uint8Array(0); // The view's buffer was transferred or cut short, so it covers no bytes.
  }
}

/** sha256 hex of a UTF-8 string or raw bytes. */
export function sha256Hex(input: string | Uint8Array): string {
  if (typeof input !== "string" && !ArrayBuffer.isView(input)) {
    // Node words its own refusal, with a code. A browser has no such call.
    globalThis.process?.getBuiltinModule?.("node:crypto")?.createHash("sha256").update(input);
    throw new TypeError("sha256Hex takes text, a typed array or a DataView");
  }
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : bytesOf(input);
  const state = Int32Array.of(
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  );
  const words = new Int32Array(64);
  const rem = bytes.length % 64;
  const whole = bytes.length - rem;
  for (let offset = 0; offset < whole; offset += 64) mixBlock(state, words, bytes, offset);

  // The last one or two blocks: the remaining bytes, 0x80, zeros and the length in bits.
  const tailLen = rem < 56 ? 64 : 128;
  const tail = new Uint8Array(tailLen);
  tail.set(bytes.subarray(whole));
  tail[rem] = 0x80;
  const length = new DataView(tail.buffer);
  length.setUint32(tailLen - 8, Math.floor(bytes.length / 0x2000_0000));
  length.setUint32(tailLen - 4, bytes.length << 3);
  for (let offset = 0; offset < tailLen; offset += 64) mixBlock(state, words, tail, offset);
  let hex = "";
  for (let i = 0; i < 8; i += 1) hex += (state[i]! >>> 0).toString(16).padStart(8, "0");
  return hex;
}

/** Return the document with its signature field(s) omitted — the signed scope (§7.2). */
export function stripSignature<T extends Record<string, unknown>>(doc: T): Partial<T> {
  const snapshot = snapshotCanonicalJsonRead(doc, "signed artifact");
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new TypeError("signed artifact must be a canonical JSON object");
  }

  // Object.fromEntries uses CreateDataProperty rather than [[Set]]. An own
  // `__proto__` member therefore remains ordinary signed data instead of
  // dispatching through Object.prototype.__proto__ and disappearing. The
  // The canonical snapshot normalises CF-1 string values while preserving
  // member names exactly, and ensures the returned normal-prototype object owns
  // its complete graph.
  return Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => !SIGNATURE_FIELDS.includes(key)),
  ) as Partial<T>;
}

/** RFC 8785 canonical form of the signed scope (signature field omitted). */
export function canonicalSignedScope(doc: Record<string, unknown>): string {
  return canonicalize(stripSignature(doc));
}

/** Content hash: sha256 hex of the canonical form of the signed scope (§7.2). */
export function contentHash(doc: Record<string, unknown>): string {
  return sha256Hex(canonicalSignedScope(doc));
}
