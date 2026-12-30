import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { verifyReadableListingArtifact } from "../../src/agent/discover.js";
import { validateListingArtifact } from "../../src/agent/listingValidation.js";
import * as validators from "../../src/artifacts/validators.js";
import { ascendingParameters, charactersNormalizedUntilSettled } from "../helpers/countReads.js";

const VECTOR_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../vendor/DACS-Standard/conformance/vectors/security/listing-preserve-unknown-v0.1.json",
);
const NOW = 1_790_000_000_000;

/** A Listing whose signer carries parameters and is the last of 301 claims. */
function signedByLongReference(): Record<string, unknown> {
  const vector = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as {
    fixtures: {
      "listing-with-inert-extension": {
        listing: { seller: { identity: { claims: unknown[] } }; signature: { signer: string } };
      };
    };
  };
  const { listing } = vector.fixtures["listing-with-inert-extension"];
  const { identity } = listing.seller;
  identity.claims = [...Array.from({ length: 300 }, () => ({ ref: "x:a" })), ...identity.claims];
  listing.signature.signer += `?${ascendingParameters(300)}`;
  return listing;
}

describe("claims compared with the signer of a Listing", () => {
  it("reads the signer's claim once for all claims before the signature check", async () => {
    const listing = signedByLongReference();
    let checked = 0;
    let readable: unknown;
    const read = await charactersNormalizedUntilSettled(async () => {
      readable = await verifyReadableListingArtifact(listing, {
        nowMs: () => NOW,
        resolvePublicKey: () => new Uint8Array(32),
        verify: () => {
          checked += 1;
          return true;
        },
      });
    });
    expect(checked).toBe(1);
    expect(readable).toMatchObject({ compatibility: "normative", listing });
    expect(read).toBeLessThan(20 * JSON.stringify(listing).length);
  });

  it("refuses a Listing signer absent from the seller's claims during signature authorization", async ({ onTestFinished }) => {
    const listing = signedByLongReference();
    const readable = validators.readListingArtifact(listing)!;
    // Isolate signer authorization from the envelope's presenter membership check.
    readable.listing.seller.identity.claims.pop();
    const read = vi.spyOn(validators, "readListingArtifact").mockReturnValue(readable);
    onTestFinished(() => read.mockRestore());

    const result = await verifyReadableListingArtifact(listing, {
      nowMs: () => NOW,
      resolvePublicKey: () => new Uint8Array(32),
      verify: () => true,
    });
    expect(result).toBeNull();
  });

  it("reads the signer's claim once for all claims before the seller control check", async () => {
    const listing = signedByLongReference();
    let result: unknown;
    const read = await charactersNormalizedUntilSettled(async () => {
      result = await validateListingArtifact(listing, {
        nowMs: () => NOW,
        verifyListingSignature: () => true,
        revocation: {
          surfaces: [{ kind: "well-known", status: "active", integrity: "verified" }],
          readMarker: async () => null,
          verifyMarkerSignature: () => false,
        },
        verifyIdentityPresentation: () => true,
        resolvePayloadVerificationCapability: () => ({ disposition: "supported" }),
        verifySellerControl: () => true,
      });
    });
    expect(result).toMatchObject({ disposition: "verified", step: 9 });
    expect(read).toBeLessThan(20 * JSON.stringify(listing).length);
  });
});
