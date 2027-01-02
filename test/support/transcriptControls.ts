import { canonicalize, sha256Hex } from "../../src/canonical/index.js";

export const binding = {
  jobId: "01KD9Q0V3M0000000000000001", agreementHash: sha256Hex("agreement"), channelId: sha256Hex("channel"),
};
export const scope = {
  ...binding, buyer: "did:demos:agent:" + "1".repeat(64), seller: "did:demos:agent:" + "2".repeat(64),
};
export const target = {
  jobId: binding.jobId, agreementHash: binding.agreementHash, transcriptHash: sha256Hex("price discussion"),
  policy: "required", chain: sha256Hex("test"), writer: scope.seller, feeLimit: "1000",
};
export const ready = { ...binding, kind: "ready", payload: target } as const;
export const decline = { ...binding, kind: "decline", payload: {} } as const;
export const checked = { ...binding, kind: "checked", payload: {
  target, channelTranscriptRef: { anchor: { kind: "storage-program" }, contentHash: sha256Hex("stored") },
  transactionRef: "write",
} } as const;
export const proof = { ...binding, kind: "proof", payload: {
  ...checked.payload, receipt: { state: "finalized" },
} } as const;

export const encode = (value: unknown) => new TextEncoder().encode(canonicalize(value));
export const signingBytes = (value: unknown) =>
  new TextEncoder().encode("dacs-x-transcript-control:v1:" + sha256Hex(encode(value)));
export function marker(signer: string, bytes: Uint8Array) {
  return Buffer.from(sha256Hex(signer + sha256Hex(bytes))).toString("base64url");
}
export function outer(control: unknown, signer = scope.seller) {
  return { signatureVersion: "1", algorithm: "ed25519", signer, value: marker(signer, signingBytes(control)) } as const;
}
export function boxFor(bytes: Uint8Array, nonce = 1) {
  const padded = Buffer.alloc(16_400);
  padded.writeUInt32BE(bytes.length);
  padded.set(bytes, 4);
  padded.fill(nonce, 16_384);
  return {
    ciphertext: padded.toString("base64url"), nonce: Buffer.alloc(12, nonce).toString("base64url"),
    ephemeralKey: sha256Hex("opening"),
  };
}
