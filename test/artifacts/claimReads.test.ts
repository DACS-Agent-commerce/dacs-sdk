import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isAttestationRef, isIdentityBundle, isListing } from "../../src/artifacts/validators.js";
import { ascendingParameters, charactersNormalized, entriesSearched } from "../helpers/countReads.js";

const VECTOR_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../vendor/DACS-Standard/conformance/vectors/security/listing-preserve-unknown-v0.1.json",
);

const KEY = `did:demos:agent:${"ab".repeat(32)}`;
const shortClaims = (count: number) => Array.from({ length: count }, () => ({ ref: "x:a" }));

describe("claims compared with one reference", () => {
  it("reads the presenter's claim once", () => {
    const presentedBy = `${KEY}?${ascendingParameters(300)}`;
    const bundle = (claims: Array<{ ref: string }>) => ({
      bundleVersion: "1",
      presentedBy,
      presentedAt: 1,
      claims,
      presentation: { kind: "per-claim", signatures: [{ ref: "x:a", signature: "s" }] },
    });
    const without = bundle(shortClaims(300));
    const carrying = bundle([...shortClaims(300), { ref: KEY }]);

    // One parse normalizes a reference and its identifier: at most twice its text.
    for (const [value, answer] of [[without, false], [carrying, true]] as const) {
      const text = [presentedBy, ...value.claims.map((claim) => claim.ref)].join("").length;
      let accepted: unknown;
      const read = charactersNormalized(() => {
        accepted = isIdentityBundle(value);
      });
      expect(accepted).toBe(answer);
      expect(read).toBeLessThanOrEqual(2 * text);
    }
  });

  it("reads a listing signer's claim once for all carried claims", () => {
    const vector = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as {
      fixtures: {
        "listing-with-inert-extension": {
          listing: { seller: { identity: { claims: unknown[] } }; signature: { signer: string } };
        };
      };
    };
    const { listing } = vector.fixtures["listing-with-inert-extension"];
    const { identity } = listing.seller;
    identity.claims = [...shortClaims(300), ...identity.claims];
    listing.signature.signer += `?${ascendingParameters(300)}`;

    let accepted: unknown;
    const read = charactersNormalized(() => {
      accepted = isListing(listing);
    });
    expect(accepted).toBe(true);
    expect(read).toBeLessThan(10 * JSON.stringify(listing).length);
  });

  it("looks each parameter name of an attestation signer up in a set", () => {
    const count = 500;
    const signedBy = (signer: string) => ({
      anchor: { kind: "ipfs", locator: "cid" },
      contentHash: "ab".repeat(32),
      signer,
    });
    const reference = `x-test:id?${ascendingParameters(count)}`;
    let accepted: unknown;
    const searched = entriesSearched(() => {
      accepted = isAttestationRef(signedBy(reference));
    });
    expect(accepted).toBe(true);
    expect(searched).toBeLessThan(count);
    expect(isAttestationRef(signedBy(`${reference}&p00000=w`))).toBe(false);
  });
});
