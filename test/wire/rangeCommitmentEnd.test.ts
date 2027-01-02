import { expect, test, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import * as wire from "../../src/wire/index.js";
import * as validation from "../../src/wire/validate.js";
import { fixtureBinder } from "./authorityFixture.js";

test("A range commitment checks the retained deadline before requiring a journal", async ({ onTestFinished }) => {
  const verifier = vi.spyOn(validation, "verifyEd25519").mockReturnValue(true);
  onTestFinished(() => { verifier.mockRestore(); });
  const local = { endpoint: "https://rpc.example.invalid/", transportAuthority: "test", connectionId: "1" };
  const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local });
  const profile = binding.profile, now = 1_800_000_000_000, end = now + 60_000;
  const buyer = "did:demos:agent:" + "34".repeat(32), seller = "did:demos:agent:" + "56".repeat(32);
  const jobId = "01M5YKPJG0248H248H248H248H", agreementHash = sha256Hex("agreement");
  const listingPin = { listingId: "range", version: 1, contentHash: sha256Hex("listing") };
  const identity = { jobId, buyer, seller, listingPin, profile, version: "1" };
  const signature = Buffer.alloc(64, 1).toString("base64url");
  const delegation = { payload: { ...identity, kind: "seller-session-delegation", sessionPublicKey: "78".repeat(32),
    notBefore: now, expiresAt: end }, signature };
  const rawBody = Buffer.from(canonicalize({ jobId })), path = wire.DACS_SELLER_HTTP_PATHS.commitments;
  const payload = { ...identity, method: "POST", path, kind: "request", agreementHash, bodyHash: sha256Hex(rawBody),
    expiresAt: now + 30_000, nonce: Buffer.alloc(24, 2).toString("base64url") };
  const context = { binding, local, purchaseProfile: profile, requireDelegation: true };
  const header = Buffer.from(canonicalize({ payload, delegation, signature })).toString("base64url");
  const opened = await wire.openWireEnvelope(header, "request", context);
  const parties = [{ role: "buyer", primaryClaim: buyer }, { role: "seller", primaryClaim: seller }];
  const check = (deadline: number) => wire.checkWireRequest(opened, {
    ...context, seller, listingPin, method: "POST", path, rawBody, now, ready: true,
    retained: { jobId, buyer, seller, agreementHash, allocated: false },
    artifacts: [{ jobId, listingRef: listingPin, parties, derivedFromPattern: "rfq", terms: { deadline } }],
  });
  for (const deadline of [end - 1, end]) {
    await expect(check(deadline)).rejects.toMatchObject({ code: "peer_delegation_deadline", status: 409 });
  }
  await expect(check(end + 1)).rejects.toMatchObject({ code: "seller_replay_guard_required", status: 500 });
});
