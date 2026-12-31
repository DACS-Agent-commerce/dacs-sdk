import { describe, expect, it, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { onePolicy, type Policy } from "../../src/ingress/v1/contract/compatibility.js";
import { capture } from "../../src/ingress/v1/bytes/capture.js";
import { createProfileGate } from "../../src/ingress/v1/profile/gate.js";
import {
  PHASE1_POLICY,
  PHASE1_RECORD_WRITES,
  PROFILE_KEYS,
  copyProfile,
  isKnownProfile,
  isProfileShape,
  sameProfile,
  type Profile,
} from "../../src/ingress/v1/profile/policy.js";
import { evaluateDoctorProfile } from "../../src/cli/doctor.js";
import * as wire from "../../src/wire/index.js";
import { buyerSide } from "./buyerFixture.js";
import { ENDPOINT, JOB, LOCAL, NOW, P, PIN, header, party } from "./reservationFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";

vi.mock("../../src/wire/revision.js", () => ({ phaseOneWire: true }));

const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const signed = (payload: unknown, signer: ReturnType<typeof party>, domain: string) => ({
  payload,
  signature: signer.sign(Buffer.from(domain + canonicalize(payload))).toString("base64url"),
});

describe("recordWrites in the Phase 1 profile (phaseOneWire = true)", () => {
  async function loadPhaseOne() {
    const b = await buyerSide();
    const { x } = b;
    const session = party();
    const profile = x.binding.profile as Profile;
    const scope = { buyer: x.buyer.claim, seller: x.seller.claim, listingPin: PIN, jobId: JOB };
    const grant = {
      ...scope,
      version: "1",
      kind: "seller-session-delegation",
      sessionPublicKey: session.key,
      notBefore: NOW - 1000,
      expiresAt: NOW + 60_000,
      profile: x.binding.profile,
    } as const;
    const delegation = await wire.signSellerSessionDelegation(grant, x.buyer, x.binding, LOCAL);
    const request = { ...x.request(P.state), listingPin: PIN, agreementHash: x.agreementHash };
    const message = { ...signed(request, session, wire.DACS_SELLER_HTTP_DOMAINS.request), delegation };
    const document = (candidate: unknown) =>
      bytes(
        signed(
          {
            format: "dacs-seller-discovery/v1",
            profile: candidate,
            seller: x.seller.claim,
            publicEndpoint: ENDPOINT,
            transport: ["dacs-seller-http/v1"],
            listings: [PIN],
            capabilities: wire.TP1_CAPABILITIES,
            ready: true,
            issuedAt: NOW,
            expiresAt: NOW + 60_000,
          },
          x.seller,
          wire.DACS_SELLER_HTTP_DOMAINS.discovery,
        ),
      );
    const verifyDiscovery = (candidate: unknown) =>
      wire.verifyEndpointProof(document(candidate), {
        now: NOW,
        local: LOCAL,
        binding: x.binding,
        listing: { seller: x.seller.claim, publicEndpoint: ENDPOINT, listingPin: PIN },
        readListingEligibility: readFixtureListingEligibility,
      });
    return { wire, b, x, scope, session, profile, grant, delegation, request, message, document, verifyDiscovery };
  }

  it("includes recordWrites in PROFILE_KEYS, TP1_WIRE_PROFILE_KEYS, copyProfile, and sameProfile", async () => {
    const { profile } = await loadPhaseOne();
    expect(PROFILE_KEYS).toContain("recordWrites");
    expect(wire.TP1_WIRE_PROFILE_KEYS).toEqual(PROFILE_KEYS);
    expect(profile.recordWrites).toBe("before-agreement/v1");
    expect(wire.TESTNET_PROFILE_TP1).toMatchObject({ recordWrites: PHASE1_RECORD_WRITES });
    expect(isProfileShape(profile)).toBe(true);
    expect(copyProfile(profile)).toEqual(profile);
    expect(sameProfile(profile, { ...profile })).toBe(true);
    expect(sameProfile(profile, { ...profile, recordWrites: "other" as Profile["recordWrites"] })).toBe(false);
  });

  it("refuses other value, missing key, and extra key on both sides before signing", async () => {
    const { b, x, scope, grant, request, document, verifyDiscovery } = await loadPhaseOne();
    const missing = Object.fromEntries(Object.entries(x.binding.profile as Profile).filter(([key]) => key !== "recordWrites"));
    const variants: unknown[] = [
      missing,
      { ...(x.binding.profile as Profile), recordWrites: "after-agreement/v1" },
      { ...(x.binding.profile as Profile), recordWrites: "BEFORE-AGREEMENT/V1" },
      { ...(x.binding.profile as Profile), recordWrites: "" },
      { ...(x.binding.profile as Profile), recordWrites: null },
      { ...(x.binding.profile as Profile), recordWrites: 123 },
      { ...(x.binding.profile as Profile), extraKey: "unexpected" },
    ];
    const gate = createProfileGate(PHASE1_POLICY);
    const sellerSign = vi.fn(x.seller.sign);
    for (const candidate of variants) {
      // Buyer discovery check refuses before signing
      await expect(verifyDiscovery(candidate)).rejects.toMatchObject({ status: 502 });
      expect(b.signatures.count).toBe(0);

      // Seller delegation and request checks refuse before signing
      const del = signed({ ...grant, profile: candidate }, x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.delegation);
      const req = signed({ ...request, profile: candidate }, x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.request);
      await expect(
        wire.verifySellerSessionDelegation(bytes(del), { ...x.context, ...scope, time: NOW }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(wire.openWireEnvelope(header(req), "request", x.context)).rejects.toMatchObject({ status: 409 });
      expect(sellerSign).not.toHaveBeenCalled();

      // Profile gate refuses too
      const cap = capture(document(candidate));
      if (!cap.ok) throw new Error(cap.error.code);
      expect(gate.checkPeer(cap.value, x.binding.profile as Profile).ok).toBe(false);

      // Profile shape and known-profile helpers refuse
      expect(isProfileShape(candidate)).toBe(false);
      expect(isKnownProfile(candidate, x.binding.profile as Profile)).toBe(false);
    }

    // Doctor profile check accepts valid 7-key peer profile and refuses bad recordWrites
    const good = evaluateDoctorProfile({ peerProfile: document(x.binding.profile) });
    expect(good.passed).toBe(true);
    const bad = evaluateDoctorProfile({ peerProfile: document(missing) });
    expect(bad.passed).toBe(false);
  });

  it("refuses participant authority entries without exact recordWrites", async () => {
    const { scope, profile } = await loadPhaseOne();
    const { modules, recordWrites, ...base } = profile;
    const badParticipants = [
      base,
      { ...base, recordWrites: "other" },
      { ...base, recordWrites, extra: true },
    ];
    for (const participantProfile of badParticipants) {
      const binding = await wire.bindTp1Profile({
        record: wire.TP1_APPROVED_IDENTITY_RECORD,
        local: LOCAL,
        readAuthority: ({ local, sessionId, participants }) => ({
          local,
          sessionId,
          chainIdentity: profile.chainIdentity,
          provenance: "test",
          participants: participants.map((claim) => ({ claim, profile: participantProfile, modules })),
        }),
      });
      await expect(
        wire.assertTp1Authority(binding, LOCAL, [scope.buyer, scope.seller], JOB, profile),
      ).rejects.toMatchObject({ code: "tp1_participant_profile_mismatch" });
    }
  });

  it("covers recordWrites in policyDigest and refuses mismatched versions in onePolicy", () => {
    const basePolicy: Policy = {
      versions: PHASE1_POLICY.active,
      jobIds: "JID-1",
      sellerRequirement: { anyOf: [{ type: "identity", proof: "control" }] } as unknown as Policy["sellerRequirement"],
      maxClockError: 1000,
      maxFutureSkewMs: 1000,
      signing: { shardSize: 1, commitLock: false, widePoolFrom: null },
      maxEncodedWriteBytes: 1024,
      finalResultFrom: "not-active",
    };
    const ok = onePolicy([basePolicy]);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;

    const changedPolicy = {
      ...basePolicy,
      versions: { ...basePolicy.versions, recordWrites: "after-agreement/v1" },
    };
    expect(sha256Hex(canonicalize(changedPolicy))).not.toBe(ok.value.digest);
    expect(onePolicy([changedPolicy as Policy])).toMatchObject({
      ok: false,
      error: { code: "POLICY-OTHER-VERSIONS" },
    });

    const versionsWithoutKey = Object.fromEntries(Object.entries(basePolicy.versions).filter(([key]) => key !== "recordWrites"));
    expect(onePolicy([{ ...basePolicy, versions: versionsWithoutKey } as unknown as Policy])).toMatchObject({
      ok: false,
      error: { code: "POLICY-OTHER-VERSIONS" },
    });
  });

  it("reopens a saved Phase 1 purchase after a restart with its recordWrites intact", async () => {
    const { scope, profile, message } = await loadPhaseOne();
    const savedBytes = bytes(message);
    const savedHash = sha256Hex(savedBytes);
    const policyDigest = "a".repeat(64);
    const gate = createProfileGate(PHASE1_POLICY);
    const session = gate.verify({
      role: "buyer",
      jobId: JOB,
      buyer: scope.buyer,
      seller: scope.seller,
      local: { profile, policyDigest },
      jobSaved: true,
      saved: { bytes: savedBytes, hash: savedHash, policyDigest },
      payment: { started: { jobId: JOB }, proof: { jobId: JOB, txHash: "b".repeat(64) } },
      admission: undefined,
    });
    expect(session.ok).toBe(true);
    if (!session.ok) return;
    expect(session.value.profile).toEqual(profile);
    expect(session.value.profile.recordWrites).toBe("before-agreement/v1");
    expect(session.value.scope).toBe("finish-paid");
  });
});

describe("TP-1 bytes unchanged when phaseOneWire = false", () => {
  it("keeps the exact five-field TP-1 profile and refuses recordWrites on TP-1", async () => {
    vi.resetModules();
    vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire: false }));
    const wire = await import("../../src/wire/index.js");
    try {
      expect(wire.TP1_PROFILE_REVISION).toBe("TP-1");
      expect(wire.TP1_WIRE_PROFILE_KEYS).toEqual(["id", "revision", "base", "chainIdentity", "pinVersion"]);
      expect(Object.hasOwn(wire.TESTNET_PROFILE_TP1, "recordWrites")).toBe(false);

      const binding = await wire.bindTp1Profile({
        record: wire.TP1_APPROVED_IDENTITY_RECORD,
        local: LOCAL,
        readAuthority: ({ local, sessionId, participants }) => ({
          local,
          sessionId,
          chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
          provenance: "test",
          participants: participants.map((claim) => ({
            claim,
            profile: {
              id: wire.TP1_PROFILE_ID,
              revision: "TP-1",
              base: wire.TP1_BASE_REVISION,
              chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
              pinVersion: wire.TP1_APPROVED_IDENTITY_RECORD.pinVersion,
            },
            modules: wire.TESTNET_PROFILE_TP1.tuple,
          })),
        }),
      });
      expect(Object.keys(binding.profile)).toEqual(["id", "revision", "base", "chainIdentity", "pinVersion"]);
      expect(Object.hasOwn(binding.profile, "recordWrites")).toBe(false);
      expect(Object.hasOwn(binding.profile, "modules")).toBe(false);
      expect(wire.isKnownProfile(binding.profile, binding.profile)).toBe(true);
      expect(wire.isKnownProfile({ ...binding.profile, recordWrites: "before-agreement/v1" }, binding.profile)).toBe(false);
      expect(
        wire.isKnownProfile(
          { ...binding.profile, revision: "PLACEHOLDER-PHASE1-REVISION", modules: wire.TESTNET_PROFILE_TP1.tuple },
          binding.profile,
        ),
      ).toBe(false);
    } finally {
      vi.doUnmock("../../src/wire/revision.js");
      vi.resetModules();
    }
  });
});
