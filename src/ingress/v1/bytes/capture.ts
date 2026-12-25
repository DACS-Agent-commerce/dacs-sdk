// Takes in the bytes of one input once: size limit, own copy, comparison with a recorded hash, strict parsing, both hashes.
import { sha256Hex } from "../../../canonical/hash.js";
import { canonicalize } from "../../../canonical/jcs.js";
import {
  admitRawJson, copyRawBytes, DEFAULT_RAW_JSON_MAX_BYTES, RawJsonAdmissionError,
} from "../../../canonical/rawJson.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { refusal } from "../contract/refusals.js";
import type { Result } from "../contract/types.js";

export { refusal } from "../contract/refusals.js";

/** The most bytes one input may have, counted as received and before anything is parsed. */
export const MAX_INPUT_BYTES = DEFAULT_RAW_JSON_MAX_BYTES;
const HASH_HEX = /^[0-9a-f]{64}$/;

/** Undefined or an object. Anything else, also null and a list, throws TypeError. */
export interface CaptureOptions {
  /** A lower limit for this input: a whole number from 1 to MAX_INPUT_BYTES. Anything else throws TypeError. */
  readonly maxBytes?: number;
  /**
   * SHA-256 hex of the bytes the caller already recorded. Other bytes are refused before they are parsed.
   * A value that is not 64 lower-case hex characters throws TypeError. Undefined means no comparison.
   */
  readonly expectedHash?: string;
}

/** One input, taken in once. Later changes to the caller's array have no effect on it. */
export interface Captured {
  readonly size: number;
  /** SHA-256 hex of the bytes as received. */
  readonly originalHash: string;
  /** SHA-256 hex of the canonical form of the whole value, signatures included. */
  readonly canonicalHash: string;
  /** The parsed value, frozen at every level. Unknown members are kept. */
  readonly value: unknown;
  /** A fresh copy of the bytes as received. */
  original(): Uint8Array;
  /** The canonical form of the whole value, as UTF-8 bytes. */
  canonical(): Uint8Array;
}

export function capture(input: Uint8Array, options?: CaptureOptions): Result<Captured> {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new TypeError("options must be an object");
  }
  const { maxBytes = MAX_INPUT_BYTES, expectedHash } = options ?? {};
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_INPUT_BYTES) {
    throw new TypeError(`maxBytes must be a whole number from 1 to ${MAX_INPUT_BYTES}`);
  }
  if (expectedHash !== undefined && (typeof expectedHash !== "string" || !HASH_HEX.test(expectedHash))) {
    throw new TypeError("expectedHash must be 64 lower-case hex characters");
  }
  try {
    const copy = copyRawBytes(input, { maxBytes });
    const originalHash = sha256Hex(copy);
    if (expectedHash !== undefined && originalHash !== expectedHash) return refusal("INPUT-CHANGED");
    const value = deepFreeze(admitRawJson(copy));
    const text = canonicalize(value);
    const captured: Captured = {
      size: copy.length,
      originalHash,
      canonicalHash: sha256Hex(text),
      value,
      original: () => copy.slice(),
      canonical: () => new TextEncoder().encode(text),
    };
    return deepFreeze({ ok: true, value: captured });
  } catch (error) {
    if (error instanceof RawJsonAdmissionError) return refusal(error.code);
    throw error;
  }
}
