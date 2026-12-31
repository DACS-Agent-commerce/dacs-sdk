// An ordinary purchase without the Phase 1 revision: discovery answers as Phase 0 did. rangeDiscovery.test.ts holds the Phase 1 answers.
import { expect, it } from "vitest";
import * as wire from "../../src/wire/index.js";
import { NOW, wireWorld } from "./conformanceFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";

const plain = (code: string, status: number) => ({ code, status, message: code });

it("refuses a price range as unknown capabilities, before its expiry and before the Listing is read", async () => {
  const x = await wireWorld();
  let reads = 0;
  const readListingEligibility: wire.ListingEligibilityReader = (scope) => { reads++; return readFixtureListingEligibility(scope); };
  for (const capabilities of [wire.TP1_RFQ_CAPABILITIES, { ...wire.TP1_CAPABILITIES, extra: true }]) {
    const payload = { ...x.discovery, capabilities } as wire.DiscoveryPayload;
    for (const now of [NOW, payload.expiresAt]) {
      await expect(wire.verifyEndpointProof(x.document(payload), { ...x.options, readListingEligibility, now }))
        .rejects.toMatchObject(plain("discovery_capabilities_unsupported", 502));
    }
    await expect(wire.signDiscoveryDocument(payload, x.seller, x.binding, x.local, readListingEligibility))
      .rejects.toMatchObject(plain("discovery_capabilities_unsupported", 500));
  }
  expect([reads, x.seller.calls, x.buyer.calls]).toEqual([0, 0, 0]);
});

it("refuses a Listing with a price range or other unsupported terms by its code alone", async () => {
  const x = await wireWorld();
  for (const patch of [{ pricingKind: "negotiable", negotiation: "negotiate-rfq" }, { pricingKind: "metered" }, { buyerRequestInput: true }, { extra: true }]) {
    await expect(wire.verifyEndpointProof(x.document(), { ...x.options, readListingEligibility: (scope) => ({ ...readFixtureListingEligibility(scope), ...patch }) }))
      .rejects.toMatchObject(plain("listing_unsupported", 500));
  }
  await expect(wire.verifyEndpointProof(x.document(), x.options)).resolves.toMatchObject({ ready: true });
});
