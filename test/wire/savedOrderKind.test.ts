import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import * as policy from "../../src/ingress/v1/profile/policy.js";
import * as wire from "../../src/wire/index.js";
import { buyerSide } from "./buyerFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";
import { ENDPOINT, JOB, LOCAL, NOW, P, PIN, header, nonce, party } from "./reservationFixture.js";

// Enable the Phase 1 wire switch ONLY inside this test file.
vi.mock("../../src/wire/revision.js", () => ({ phaseOneWire: true }));

const current = policy.PHASE1_POLICY.active;
const signed = (payload: unknown, signer: ReturnType<typeof party>, domain: string) =>
  ({ payload, signature: signer.sign(Buffer.from(domain + canonicalize(payload))).toString("base64url") });

function legacyOf(profile: wire.Tp1WireProfile) {
  return {
    id: profile.id,
    revision: "TP-1",
    base: profile.base,
    chainIdentity: profile.chainIdentity,
    pinVersion: profile.pinVersion,
  };
}

async function bindWithParticipants(
  record: typeof wire.TP1_APPROVED_IDENTITY_RECORD,
  participantOf: (claim: string) => { profile: Record<string, unknown>; modules: policy.ModuleVersions },
) {
  return wire.bindTp1Profile({
    record,
    local: LOCAL,
    readAuthority: ({ local, sessionId, participants }) => ({
      local,
      sessionId,
      chainIdentity: record.chainIdentity,
      provenance: "test-only-independent-authority/v1",
      participants: participants.map((claim) => ({ claim, ...participantOf(claim) })),
    }),
  });
}

describe("per-order saved kind while phaseOneWire is on", () => {
  it("continues and finishes a saved ordinary TP-1 order as in Phase 0 while phaseOneWire is on", async () => {
    const b = await buyerSide();
    const { x } = b;
    const phase1Profile = x.binding.profile;
    const legacyTP1 = legacyOf(phase1Profile);
    const record = wire.TP1_APPROVED_IDENTITY_RECORD;

    const { modules, ...phase1WithoutModules } = phase1Profile as policy.Profile;
    const binding = await bindWithParticipants(record, () => ({
      profile: legacyTP1,
      modules: { ...wire.TESTNET_PROFILE_TP1.tuple },
    }));
    const mixedBinding = await wire.bindTp1Profile({
      record,
      local: LOCAL,
      readAuthority: ({ local, sessionId, participants }) => ({
        local,
        sessionId,
        chainIdentity: record.chainIdentity,
        provenance: "test-only-independent-authority/v1",
        participants: participants.map((claim) => (
          sessionId === wire.DACS_SELLER_DISCOVERY_FORMAT
            ? { claim, profile: phase1WithoutModules, modules }
            : { claim, profile: legacyTP1, modules: { ...wire.TESTNET_PROFILE_TP1.tuple } }
        )),
      }),
    });
    const ordinaryCtx = { binding: mixedBinding, local: LOCAL, purchaseProfile: legacyTP1 };

    await expect(wire.assertPurchaseProfile(legacyTP1, binding)).resolves.toBeUndefined();
    await expect(wire.assertPeerProfile(legacyTP1, binding, 409, legacyTP1)).resolves.toBeUndefined();
    await expect(wire.assertPeerProfile(phase1Profile, binding, 409, legacyTP1))
      .rejects.toMatchObject({ code: "tp1_profile_revision_unknown", status: 409 });
    await expect(wire.assertPeerProfile({ ...legacyTP1, modules: current.modules }, binding, 409, legacyTP1))
      .rejects.toMatchObject({ code: "tp1_profile_mismatch", status: 409 });

    // Authority check uses Phase 0 rules for the saved ordinary order.
    await expect(wire.assertTp1Authority(binding, LOCAL, [x.buyer.claim, x.seller.claim], JOB, legacyTP1))
      .resolves.toBeUndefined();

    // A Phase 1 participant answer is rejected for a saved ordinary order.
    const phase1AuthorityBinding = await bindWithParticipants(record, () => ({
      profile: phase1WithoutModules,
      modules,
    }));
    await expect(wire.assertTp1Authority(phase1AuthorityBinding, LOCAL, [x.buyer.claim, x.seller.claim], JOB, legacyTP1))
      .rejects.toMatchObject({ code: "tp1_participant_profile_mismatch", status: 500 });

    // Full wire round-trip (request -> open -> response -> verify) finishes under the saved ordinary profile.
    const discoveryDoc = await wire.signDiscoveryDocument({
      format: "dacs-seller-discovery/v1",
      profile: mixedBinding.profile,
      seller: x.seller.claim,
      publicEndpoint: ENDPOINT,
      transport: ["dacs-seller-http/v1"],
      listings: [PIN],
      capabilities: wire.TP1_CAPABILITIES,
      ready: true,
      issuedAt: NOW,
      expiresAt: NOW + 60_000,
    }, x.seller, mixedBinding, LOCAL);
    const proof = await wire.verifyEndpointProof(discoveryDoc, {
      binding: mixedBinding,
      local: LOCAL,
      now: NOW,
      listing: { seller: x.seller.claim, publicEndpoint: ENDPOINT, listingPin: PIN },
      readListingEligibility: readFixtureListingEligibility,
    });
    const req = await wire.signWireRequest({
      ...ordinaryCtx,
      signer: x.buyer,
      endpointProof: proof,
      publicEndpoint: ENDPOINT,
      path: P.state,
      jobId: JOB,
      text: "{}",
      seller: x.seller.claim,
      now: NOW,
      nonce: nonce(),
      job: { listingPin: PIN, agreementHash: x.agreementHash, profile: legacyTP1 },
    });
    expect(req.payload.profile).toEqual(legacyTP1);

    const opened = await wire.openWireEnvelope(req.header, "request", ordinaryCtx);
    expect(opened.payload.profile).toEqual(legacyTP1);

    // The seller's opener has no saved profile yet and asks for the one saved for this job.
    const asked: string[] = [];
    const bySaved = await wire.openWireEnvelope(req.header, "request", { ...ordinaryCtx, purchaseProfile: null,
      savedProfileOf: (jobId) => { asked.push(jobId); return legacyTP1 as wire.Tp1WireProfile; } });
    expect(bySaved.payload.profile).toEqual(legacyTP1);
    expect(asked).toEqual([JOB]);

    const answerHeader = await wire.signWireResponse(opened.payload, 200, "{}", {
      ...ordinaryCtx,
      signer: x.seller,
      now: NOW,
    });
    const receipt = await wire.verifyWireResponse(req.payload, {
      ...ordinaryCtx,
      header: answerHeader,
      status: 200,
      body: Buffer.from("{}"),
      now: NOW,
    });
    expect(receipt.body).toEqual({});
  });

  it("keeps Phase 1 rules for two-sided saved orders and new orders while phaseOneWire is on", async () => {
    const b = await buyerSide();
    const { x } = b;
    const phase1Profile = x.binding.profile as policy.Profile;
    const legacyTP1 = legacyOf(phase1Profile as wire.Tp1WireProfile);
    const oldReason = "The other side uses profile TP-1. Needed here: profile " + current.revision + ".";

    // Two-sided saved order refuses TP-1 peer profile with the version reason.
    await expect(wire.assertPeerProfile(legacyTP1, x.binding, 409, phase1Profile))
      .rejects.toMatchObject({ code: "tp1_profile_revision_unknown", status: 409, detail: oldReason });

    // Discovery / new order (no saved order) refuses TP-1.
    await expect(wire.assertPeerProfile(legacyTP1, x.binding, 502))
      .rejects.toMatchObject({ code: "tp1_profile_revision_unknown", status: 502, detail: oldReason });

    // New request (purchaseProfile: null) takes the build's kind and refuses TP-1.
    const legacyRequest = signed({ ...x.request(P.state), profile: legacyTP1 }, x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.request);
    await expect(wire.openWireEnvelope(header(legacyRequest), "request", { binding: x.binding, local: LOCAL, purchaseProfile: null }))
      .rejects.toMatchObject({ code: "tp1_profile_revision_unknown", status: 409, detail: oldReason });
    // The same when nothing is saved for the job, or a two-sided order is.
    for (const saved of [null, phase1Profile as wire.Tp1WireProfile]) {
      await expect(wire.openWireEnvelope(header(legacyRequest), "request", { binding: x.binding, local: LOCAL, purchaseProfile: null, savedProfileOf: () => saved }))
        .rejects.toMatchObject({ code: "tp1_profile_revision_unknown", status: 409, detail: oldReason });
    }

    // Two-sided saved order refuses Phase 0 participant entries in assertTp1Authority.
    const ordinaryAuthorityBinding = await bindWithParticipants(wire.TP1_APPROVED_IDENTITY_RECORD, () => ({
      profile: legacyTP1,
      modules: { ...wire.TESTNET_PROFILE_TP1.tuple },
    }));
    await expect(wire.assertTp1Authority(ordinaryAuthorityBinding, LOCAL, [x.buyer.claim, x.seller.claim], JOB, phase1Profile))
      .rejects.toMatchObject({ code: "tp1_participant_profile_mismatch", status: 500 });
  });

  it("holds orders whose saved kind cannot be read with a clear reason and never treats them as either", async () => {
    const b = await buyerSide();
    const { x } = b;
    const phase1Profile = x.binding.profile as policy.Profile;
    const legacyTP1 = legacyOf(phase1Profile as wire.Tp1WireProfile);
    const noRevision: Record<string, unknown> = { ...legacyTP1 };
    delete noRevision.revision;
    const noModules: Record<string, unknown> = { ...phase1Profile };
    delete noModules.modules;

    const unreadable = [
      ["null", null],
      ["undefined", undefined],
      ["empty object", {}],
      ["missing revision", noRevision],
      ["TP-1 with modules", { ...legacyTP1, modules: current.modules }],
      ["TP-1 with recordWrites", { ...legacyTP1, recordWrites: current.recordWrites }],
      ["TP-1 wrong chain", { ...legacyTP1, chainIdentity: "e".repeat(64) }],
      ["TP-1 wrong pinVersion", { ...legacyTP1, pinVersion: "other-pin" }],
      ["Phase 1 missing modules", noModules],
    ] as const;

    // A supplied profile that cannot be copied is refused, not read as "none given".
    for (const saved of [new Proxy({ ...legacyTP1 }, {}), Object.defineProperty({ ...legacyTP1 }, "revision", { enumerable: true, get: () => "TP-1" })]) {
      expect(wire.savedOrderKind(saved, phase1Profile)).toBe("unreadable");
      await expect(wire.assertTp1Authority(x.binding, LOCAL, [x.buyer.claim, x.seller.claim], JOB, saved as never))
        .rejects.toMatchObject({ code: "tp1_purchase_profile_mismatch", status: 500 });
    }
    expect(wire.savedOrderKind(legacyTP1, phase1Profile)).toBe("ordinary");
    expect(wire.savedOrderKind(phase1Profile, phase1Profile)).toBe("two-sided");

    for (const [label, saved] of unreadable) {
      await expect(wire.assertPurchaseProfile(saved, x.binding), `assertPurchaseProfile: ${label}`)
        .rejects.toMatchObject({ code: "tp1_purchase_profile_mismatch", detail: expect.any(String) });
      if (saved !== undefined) {
        await expect(wire.assertPeerProfile(legacyTP1, x.binding, 409, saved as never), `assertPeerProfile: ${label}`)
          .rejects.toMatchObject({ code: "tp1_purchase_profile_mismatch", detail: expect.any(String) });
        await expect(wire.assertTp1Authority(x.binding, LOCAL, [x.buyer.claim, x.seller.claim], JOB, saved as never), `assertTp1Authority: ${label}`)
          .rejects.toMatchObject({ code: "tp1_purchase_profile_mismatch", detail: expect.any(String) });
      }
    }
  });
});
