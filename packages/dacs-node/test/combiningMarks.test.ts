import { expect, it } from "vitest";
import { authenticateDacsHttpEnvelopeV1 } from "../src/transport/envelope.js";

// The canonical form has no limit on combining marks, so the answer names the envelope's unknown type, as in Phase 0.
it("reads an envelope with a long run as canonical JSON and refuses its type", async () => {
  const audience = "did:demos:agent:" + "0".repeat(64);
  const envelope = {
    version: "1", type: "message", envelopeId: "", jobId: "", sender: "", audience,
    keyId: "", algorithm: "ed25519", issuedAt: 1, expiresAt: 2, nonce: "",
    payloadHash: "", payload: "\u0300".repeat(31), signature: "",
  };
  const answer = await authenticateDacsHttpEnvelopeV1(envelope, {
    storeTime: 1, expectedAudience: audience, resolveIdentity: async () => { throw new Error("unexpected lookup"); },
  });
  expect(answer).toEqual({
    status: "rejected", category: "malformed", reasonCode: "envelope-version-type-or-algorithm-invalid",
  });
});
