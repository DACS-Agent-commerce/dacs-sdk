// The Node form of signedBytes. It stands alone because ./signedBytes.ts is also loaded in a browser, which has no Buffer.
import { signedBytes } from "./signedBytes.js";

/**
 * `signed_bytes := separator (UTF-8) || artifact_hash (ASCII hex)`, per §B.7, as a `Buffer`.
 * Throws a `TypeError` when one of the two is not a text.
 */
export function signedBuffer(separator: string, artifactHash: string): Uint8Array {
  return Buffer.from(signedBytes(separator, artifactHash));
}
