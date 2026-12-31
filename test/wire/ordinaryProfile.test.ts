import { afterEach, expect, it, vi } from "vitest";

const BUYER = `did:demos:agent:${"ab".repeat(32)}`;
const SELLER = `did:demos:agent:${"cd".repeat(32)}`;
const JOB = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const NOW = 1_780_000_000_000;

/** The wire of one build, loaded anew because its profile is fixed when it loads. */
async function load(twoSided: boolean) {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire: twoSided }));
  const wire = await import("../../src/wire/index.js");
  const { isKnownProfile } = await import("../../src/wire/profile.js");
  const { PHASE1_POLICY } = await import("../../src/ingress/v1/profile/policy.js");
  const { fixtureBinder } = await import("./authorityFixture.js");
  const local = { endpoint: "https://rpc.profile.invalid/", transportAuthority: "test", connectionId: "1" };
  const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local });
  return { wire, isKnownProfile, refusedChain: PHASE1_POLICY.refusedChainIdentities[0]!, local, binding };
}
afterEach(() => { vi.doUnmock("../../src/wire/revision.js"); vi.resetModules(); });

it.each([false, true])("compares a peer and the parties with a saved profile only when two-sided: %s", async (twoSided) => {
  const { wire, isKnownProfile, refusedChain, local, binding } = await load(twoSided);
  const other = { ...binding.profile, pinVersion: "other" };
  const checks = [
    () => wire.assertPeerProfile(binding.profile, binding, 409, other),
    () => wire.assertTp1Authority(binding, local, [BUYER, SELLER], JOB, other),
  ];
  for (const check of checks) {
    if (twoSided) await expect(check()).rejects.toMatchObject({ code: "tp1_purchase_profile_mismatch", status: 500 });
    else await expect(check()).resolves.toBeUndefined();
  }
  await expect(wire.assertPeerProfile(other, binding)).rejects.toMatchObject({ code: "tp1_profile_mismatch", status: 409 });

  expect(isKnownProfile(binding.profile, binding.profile)).toBe(true);
  const onRefusedChain = { ...binding.profile, chainIdentity: refusedChain };
  expect(isKnownProfile(onRefusedChain, onRefusedChain)).toBe(!twoSided);
});

it.each([false, true])("names what is wrong with the profile of a resume proof as in its own build, two-sided: %s", async (twoSided) => {
  const { wire, local, binding } = await load(twoSided);
  const sign = vi.fn(() => new Uint8Array(64));
  const payload = {
    version: "1", kind: "explicit-create-resume", buyer: BUYER, seller: SELLER,
    listingPin: { listingId: "resume", version: 1, contentHash: "a".repeat(64) }, jobId: JOB,
    path: wire.DACS_SELLER_HTTP_PATHS.commitments, agreementHash: "c".repeat(64), requestHash: "d".repeat(64),
    nonce: Buffer.alloc(16, 9).toString("base64url"), expiresAt: NOW + 30_000,
    profile: { ...binding.profile, pinVersion: "other" },
    operationId: "TEST-operation", lane: "TEST-lane", hash: "e".repeat(64),
  };
  await expect(wire.signExplicitCreateResume(payload as never, { signer: { claim: BUYER, sign }, binding, local, now: NOW }))
    .rejects.toMatchObject({ code: twoSided ? "tp1_purchase_profile_mismatch" : "tp1_profile_mismatch", status: 500 });
  expect(sign).not.toHaveBeenCalled();
});
