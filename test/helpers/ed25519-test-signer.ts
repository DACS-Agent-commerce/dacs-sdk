// Generates a real Ed25519 keypair for test stand-in signers and signs transaction hashes in the active or inactive form.
import { generateKeyPairSync, sign } from "node:crypto";

import { demosCurrentSignedMessage } from "../../src/crypto/demosTransactionSignature.js";

export interface TestEd25519Signer {
  readonly address: string;
  readonly publicKeyHex: string;
  readonly publicKeyBytes: Uint8Array;
  signMessage(message: string): { type: "ed25519"; data: string };
  signHash(hash: string, networkInfo?: unknown): { type: "ed25519"; data: string };
}

export function createTestEd25519Signer(): TestEd25519Signer {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const publicKeyHex = raw.toString("hex");
  const address = `0x${publicKeyHex}`;
  const signMessage = (message: string) => ({
    type: "ed25519" as const,
    data: `0x${sign(null, Buffer.from(message, "utf8"), privateKey).toString("hex")}`,
  });
  return {
    address,
    publicKeyHex,
    publicKeyBytes: Uint8Array.from(raw),
    signMessage,
    signHash(hash: string, networkInfo?: unknown) {
      const message = networkInfo === undefined
        ? hash
        : (demosCurrentSignedMessage(networkInfo, hash) ?? hash);
      return signMessage(message);
    },
  };
}
