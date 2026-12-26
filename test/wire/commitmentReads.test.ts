import { describe, expect, it, vi } from "vitest";

import * as validators from "../../src/artifacts/validators.js";
import { commitmentReceiptTime } from "../../src/wire/commitment.js";
import * as wire from "../../src/wire/index.js";
import { ascendingParameters, charactersNormalizedUntilSettled } from "../helpers/countReads.js";
import { fixtureBinder } from "./authorityFixture.js";
import { fixedParty, received, tp1Listing, validReceipt } from "./commitmentFixture.js";

const SELLER = fixedParty(51);
const LOCAL = { endpoint: "https://rpc.continuation.invalid/", transportAuthority: "test", connectionId: "1" };

describe("claims read by the continuation's Listing check", () => {
  it("refuses a Listing signed by a claim outside the seller's identity", async ({ onTestFinished }) => {
    const { seller } = tp1Listing({ seller: SELLER }).listing;
    const { listing, pin } = tp1Listing({ seller: fixedParty(52), patch: { seller } });
    const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local: LOCAL });
    const scope = { seller: SELLER.claim, listingPin: pin, binding, request: { jobId: "", agreementHash: "", buyer: "" } };

    // Isolate the signature check from isListing's own signer membership check.
    const shape = vi.spyOn(validators, "isListing").mockReturnValueOnce(true);
    onTestFinished(() => shape.mockRestore());
    await expect(commitmentReceiptTime(received({}), undefined, received(listing), validReceipt, scope))
      .rejects.toMatchObject({ code: "continuation_listing_invalid", detail: "LISTING-SIGNATURE" });
  });

  it("reads the Listing signer's claim once for all carried claims", async () => {
    const { seller } = tp1Listing({ seller: SELLER }).listing;
    const claims = [...Array.from({ length: 300 }, () => ({ ref: "x:a" })), { ref: SELLER.claim }];
    const { listing, pin } = tp1Listing({ seller: SELLER, patch: { seller: { ...seller, identity: { ...seller.identity, claims } } } });
    const signature = { ...listing.signature, signer: `${SELLER.claim}?${ascendingParameters(300)}` };
    const bytes = received({ ...listing, signature }) as Buffer;
    const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local: LOCAL });
    const scope = { seller: SELLER.claim, listingPin: pin, binding, request: { jobId: "", agreementHash: "", buyer: "" } };

    // The Listing and its signature are accepted, so the empty commitment is what is refused.
    const read = await charactersNormalizedUntilSettled(async () => {
      await expect(commitmentReceiptTime(received({}), undefined, bytes, validReceipt, scope))
        .rejects.toMatchObject({ code: "continuation_commitment_invalid" });
    });
    expect(read).toBeLessThan(20 * bytes.length);
  });
});
