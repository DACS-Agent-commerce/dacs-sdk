import { expect, it } from "vitest";
import { authenticateDacsHttpEnvelopeV1 } from "../src/transport/envelope.js";

it("returns a malformed canonical JSON answer for an envelope with a long run", async () => {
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
    status: "rejected", category: "malformed", reasonCode: "envelope-canonical-json-invalid",
  });
});
