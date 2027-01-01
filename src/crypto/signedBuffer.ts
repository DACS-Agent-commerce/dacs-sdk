// The Node form of signedBytes. It stands alone because ./signedBytes.ts is also loaded in a browser, which has no Buffer.

/**
 * `signed_bytes := separator (UTF-8) || artifact_hash (ASCII hex)`, per §B.7, as a `Buffer`.
 * An argument that is not a text is converted, or refused with a `TypeError`, by `Buffer.from`, as in Phase 0. The browser form refuses it.
 */
export function signedBuffer(separator: string, artifactHash: string): Uint8Array {
  return Buffer.concat([Buffer.from(separator, "utf8"), Buffer.from(artifactHash, "ascii")]);
}
