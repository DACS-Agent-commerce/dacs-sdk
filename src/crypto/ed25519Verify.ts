// Ed25519 public keys and signature verification, with no private-key code,
// so verification-only modules need not import ./ed25519.ts.
import { createPublicKey, type KeyObject, verify as nodeVerify } from "node:crypto";

import { DacsError } from "../errors.js";
import { isStrictEd25519Input } from "./ed25519Strict.js";

// DER framing that turns a raw 32-byte Ed25519 public key into a KeyObject.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Build an Ed25519 public key from its raw 32 bytes. Any other length throws a
 * `DacsError` with code `key.public_key_length_invalid`.
 */
export function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) {
    throw new DacsError(`ed25519 public key must be 32 bytes, got ${raw.length}`, {
      code: "key.public_key_length_invalid",
    });
  }
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "spki",
  });
}

/** Extract the raw 32-byte public key from a KeyObject. */
export function rawPublicKey(key: KeyObject): Uint8Array {
  const spki = key.export({ format: "der", type: "spki" }) as Buffer;
  return spki.subarray(spki.length - 32);
}

/** Verify an Ed25519 signature. A private key verifies as its public key. */
export function ed25519Verify(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: KeyObject,
): boolean {
  const key = publicKey.type === "private" ? createPublicKey(publicKey) : publicKey;
  if (!isStrictEd25519Input(rawPublicKey(key), signature)) return false;
  return nodeVerify(null, message, key, signature);
}
