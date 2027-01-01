import { expect, it, vi } from "vitest";
import type { Tp1WireProfile } from "../../src/wire/profile.js";

it.each([false, true])("request reads and optional delegation scope with Phase 1 = %s", async phaseOneWire => {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const wire = await import("../../src/wire/index.js");
  const { world, P, JOB, PIN, NOW } = await import("./reservationFixture.js");
  let profile: Tp1WireProfile;
  const reads: number[] = [];
  const x = await world({ readAuthority(scope) {
    reads.push(scope.participants.length);
    return {
      local: scope.local, chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      sessionId: scope.sessionId, provenance: "test-only-independent-authority/v1",
      participants: scope.participants.map(claim => ({ claim, profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
    };
  } });
  profile = x.binding.profile;
  const opened = await x.delegated(x.request(P.proposals));
  reads.length = 0;
  // Stop immediately after the prefix, before any reservation.
  await expect(wire.checkWireRequest(opened, { ...x.check(P.proposals), maxLifetimeMs: 0 }))
    .rejects.toMatchObject({ code: "seller_configuration_invalid" });
  expect(reads).toEqual(phaseOneWire ? [0, 0, 0, 2] : [0, 0, 2]);

  const scope = { ...x.context, seller: x.seller.claim, jobId: JOB, listingPin: PIN, time: NOW };
  const result = wire.verifySellerSessionDelegation(Buffer.from(JSON.stringify(opened.delegation)),
    Object.assign(scope, { profile: undefined }));
  if (phaseOneWire) await expect(result).rejects.toMatchObject({ code: "wire_input_invalid", status: 500 });
  else await expect(result).resolves.toMatchObject({ jobId: JOB });
}, 30_000);
