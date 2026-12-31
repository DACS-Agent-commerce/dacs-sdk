// Discovery for an ordinary order with the Phase 1 switch off: the answers of Phase 0.
import { expect, it, vi } from "vitest";
import * as wire from "../../src/wire/index.js";
import { wireWorld } from "./conformanceFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";

const capabilities = "discovery_capabilities_unsupported";

it("refuses the capabilities of a price range by the code alone", async () => {
  const x = await wireWorld();
  const payload = { ...x.discovery, capabilities: wire.TP1_RFQ_CAPABILITIES };
  await expect(wire.signDiscoveryDocument(payload, x.seller, x.binding, x.local, readFixtureListingEligibility))
    .rejects.toMatchObject({ code: capabilities, message: capabilities, status: 500 });
  await expect(wire.verifyEndpointProof(x.document(payload), x.options))
    .rejects.toMatchObject({ code: capabilities, message: capabilities, status: 502 });
});

it("signs a fixed price without a Listing reader and refuses a Listing with a price range", async () => {
  const x = await wireWorld();
  const reader = vi.fn(readFixtureListingEligibility);
  expect(await wire.signDiscoveryDocument(x.discovery, x.seller, x.binding, x.local, reader)).toEqual(x.document());
  expect(reader).not.toHaveBeenCalled();
  await expect(wire.verifyEndpointProof(x.document(), {
    ...x.options,
    readListingEligibility: (scope) => ({ ...readFixtureListingEligibility(scope), pricingKind: "negotiable", negotiation: "negotiate-rfq" }),
  })).rejects.toMatchObject({ code: "listing_unsupported", message: "listing_unsupported" });
});
