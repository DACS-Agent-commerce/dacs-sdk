import { expect, test, vi } from "vitest";
import type { Listing, PricingSpec } from "../../src/artifacts/types.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { admitRawJson } from "../../src/canonical/rawJson.js";
import type { VerifiedListingInput } from "../../src/negotiate/fixedPrice.js";
import * as rfq from "../../src/negotiate/rfq.js";
import { classifyPurchase, inspectListingTerms, listingExplanation } from "../../src/wire/index.js";
import { tp1Listing } from "./commitmentFixture.js";

// The local reader stands in for signature verification. Bind each fixture to its own bytes.
const seller = {
  claim: "did:demos:agent:" + "ab".repeat(32),
  sign: (bytes: Uint8Array) => Buffer.from(sha256Hex(bytes).repeat(2), "hex"),
};
const rail = { railId: "demos-native:DEM", railVersion: 1 };
const parameters = { maxTurns: 4, timeoutSec: 300, rfqInitiator: "buyer" };
const talk = { kind: "negotiate-rfq", parameters };
const fixed = { kind: "negotiate-fixed-price" };
const commit = { kind: "commit-payee-bound-agreement" };
const pay = { kind: "pay-dem", parameters: { rail: rail.railId } };
const deliver = { kind: "deliver-storage-program" };
const tail = [commit, pay, deliver];
const terms = { deadlineSecAfterCommit: 21_600, cancellationPolicy: "pre-commit" };
const offering = {
  title: "Report", description: "A report", category: "data.test", tags: ["report"],
  deliverable: { kind: "storage-program", accessModel: "public" },
};
const price = (amount: string) => ({ amount, currency: "DEM" });
const band = (amount = "2.5", minPct = 20, maxPct = 10) =>
  ({ kind: "negotiable" as const, bandCenter: price(amount), minPct, maxPct });
const fixedPrice = { kind: "fixed", price: price("2.5") };
const fixedPair = { pricing: fixedPrice, pipeline: [fixed, ...tail] };

function verified(patch: Record<string, unknown> = {}): VerifiedListingInput {
  return {
    disposition: "verified",
    ...tp1Listing({ seller, patch: { pipeline: [talk, ...tail], pricing: band(), offering, terms, ...patch } }),
  };
}

function selected(lower: string, upper: string, maxTurns = 4, timeoutSec = 300) {
  return { kind: "rfq", range: { lower, upper }, initiator: "buyer", maxTurns, timeoutSec };
}

function checkSelection(input: VerifiedListingInput, expected: object) {
  const before = JSON.stringify(input);
  const { signature, ...draft } = input.listing;
  expect(signature.signer).toBe(seller.claim);
  expect(inspectListingTerms(draft)).toStrictEqual(expected);
  expect(classifyPurchase(input)).toStrictEqual(expected);
  expect(JSON.stringify(input)).toBe(before);
}

const unsupported = "This pricing or purchase sequence is unsupported.";
const badBand = "The price range is invalid. Check the centre, percentages and both limits.";
const badTurns = "Use buyer first, 2 to 4 turns and 60 to 14,400 seconds per turn, without a subnet or fallback.";
const unverified = "The Listing could not be verified.";

function refused(listing: Listing, sentence: string, code: "invalid" | "listing" | "transcript" = "invalid") {
  expect(inspectListingTerms(listing), JSON.stringify(listing.pricing)).toStrictEqual({ ok: false, code });
  expect(listingExplanation(listing, code)).toBe(sentence);
}

function offer(pricing: Extract<PricingSpec, { kind: "negotiable" }>, amount: string) {
  return rfq.validateRfqProposal({ rfqProposalVersion: "1", price: price(amount) }, pricing);
}

test("Exact ends include both rounded limits and exclude the next OS", () => {
  for (const [pricing, lower, upper, below, above] of [
    [band(), "2", "2.8", "1.999999999", "2.800000001"],
    [band("10", 30, 10), "7", "11", "6.999999999", "11.000000001"],
  ] as const) {
    checkSelection(verified({ pricing }), selected(lower, upper));
    for (const amount of [lower, upper]) expect(offer(pricing, amount).price).toStrictEqual(price(amount));
    for (const amount of [below, above]) expect(() => offer(pricing, amount)).toThrow(/outside/);
  }
  expect(offer(band(), "2.799999999").price).toStrictEqual(price("2.799999999"));
});

test("One OS is positive and the limits retain the centre precision", () => {
  for (const [pricing, lower, upper] of [
    [band("0.000000001", 50, 50), "0.000000001", "0.000000002"],
    [band("2.5", 0, 0), "2.5", "2.5"],
    [band("1.000000001", 0.5, 0.5), "0.995000001", "1.005000001"],
    [band("999999999999999999.999999999", 0, 0), "999999999999999999.999999999", "999999999999999999.999999999"],
    [band("9007199.254740991", 10, 0), "8106479.329266892", "9007199.254740991"],
    [band("9007199.254740992", 10, 0), "8106479.329266893", "9007199.254740992"],
    [band("0.000000001", 0, Number.MAX_SAFE_INTEGER), "0.000000001", "90071.992547411"],
  ] as const) checkSelection(verified({ pricing }), selected(lower, upper));

  for (const amount of [2, "02", "2.50", "0", "-2", "+2", "2 ", " 2", "2e0", "0.0000000001", "1000000000000000000"]) {
    refused(verified({ pricing: { ...band(), bandCenter: { amount, currency: "DEM" } } }).listing, badBand, "listing");
  }
  for (const pricing of [
    band("0.000000001", 51, 50), band("999999999999999999", 0, 1),
    band("10", -1, 0), band("10", 0, -1), band("10", 100, 0),
    { kind: "negotiable", bandCenter: price("2"), minPct: 0 },
    { kind: "negotiable", bandCenter: price("2"), maxPct: 0 },
    { ...band(), minPct: "20" }, { ...band(), bandCenter: { currency: "DEM" } },
  ]) {
    const input = verified({ pricing });
    refused(input.listing, badBand, "listing");
    expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "listing" });
  }
  for (const maxPct of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    refused({ ...verified().listing, pricing: band("2", 0, maxPct) }, badBand, "listing");
  }
  const raw = JSON.stringify(verified().listing);
  for (const token of ["1e-400", "1e400", "9007199254740991.1", "9007199254740992"]) {
    const bytes = Buffer.from(raw.replace('"maxPct":10', '"maxPct":' + token));
    expect(() => admitRawJson(bytes)).toThrow(/NUMBER-(NOT-BINARY64|OUTSIDE-DACS-MAGNITUDE)/);
  }
});

test("Parsed percentages must be finite and in bounds before deriving either endpoint", ({ onTestFinished }) => {
  const { listing } = verified();
  const derive = vi.spyOn(rfq, "deriveRfqPriceBand");
  onTestFinished(() => { derive.mockRestore(); });
  const centre = "0.000000001";
  for (const value of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 1e16]) {
    for (const pricing of [band(centre, value, 0), band(centre, 0, value)]) {
      expect(inspectListingTerms({ ...listing, pricing })).toStrictEqual({ ok: false, code: "listing" });
      expect(derive).not.toHaveBeenCalled();
    }
  }
  expect(inspectListingTerms({ ...listing, pricing: band(centre, 0.5, Number.MAX_SAFE_INTEGER) }))
    .toStrictEqual(selected(centre, "90071.992547411"));
  expect(derive).toHaveBeenCalledOnce();
});

test("A missing centre currency gives the price range refusal", () => {
  for (const bandCenter of [{ amount: "2.5" }, {}]) {
    const input = verified({ pricing: { ...band(), bandCenter } });
    refused(input.listing, badBand, "listing");
    expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "listing" });
  }
});

test.each([NaN, Infinity, -0, 101])("A range refuses minPct of %s", minPct => {
  const listing = { ...verified().listing, pricing: band("2.5", minPct) };
  refused(listing, badBand, "listing");
});

test("An explicit undefined first-step parameters field gives the same Listing refusal on both paths", () => {
  for (const first of [fixed, talk]) {
    const input = verified({ pricing: first === fixed ? fixedPrice : band(), pipeline: [{ ...first }, ...tail] });
    Object.assign(input.listing.pipeline[0]!, { parameters: undefined });
    refused(input.listing, unverified, "listing");
    expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "listing" });
  }
});

test("A range requires explicit public access", () => {
  const input = verified({ offering: { ...offering, deliverable: { kind: "storage-program" } } });
  refused(input.listing, unsupported);
  expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "invalid" });
});

test.each(["http://seller.example", "https://seller.example/", "https://seller.example:443", "https://SELLER.example"])(
  "A range requires a canonical HTTPS origin and refuses %s", publicEndpoint => {
    const input = verified({ seller: { ...verified().listing.seller, publicEndpoint } });
    refused(input.listing, unsupported);
    expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: publicEndpoint.startsWith("http:") ? "listing" : "invalid" });
  },
);

test("A range requires exactly one price talk", () => {
  const input = verified({ pipeline: [talk, ...tail, talk] });
  refused(input.listing, "A price range needs one RFQ step first.");
  expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "listing" });
});

test("A fixed Listing refuses a centre price choice", () => {
  const input = verified(fixedPair);
  expect(classifyPurchase(input, "centre")).toStrictEqual({ ok: false, code: "invalid" });
  expect(listingExplanation(input.listing, "invalid")).toBe("Choosing the centre price is unavailable.");
});

test("Pair matrix checks the pin, sequence, disclosure and timing in order", () => {
  checkSelection(verified(fixedPair), { kind: "fixed" });
  checkSelection(verified(), selected("2", "2.8"));
  const fixedTalk = "A fixed price cannot have a price talk.";
  const rangeStep = "A price range needs one RFQ step first.";
  const required = { ...terms, transcriptDisclosurePolicy: "encrypted-anchored-required" };
  const crossed = verified({ pricing: fixedPrice });
  expect(classifyPurchase(crossed)).toStrictEqual({ ok: false, code: "listing" });
  expect(listingExplanation(crossed.listing, "listing")).toBe(unverified);
  for (const pipeline of [[talk, ...tail], [fixed, ...tail], [], [talk, fixed, ...tail], [commit, talk, pay, deliver]]) {
    for (const pricing of [fixedPrice, band(), { kind: "metered" }, { kind: "auction" }, { kind: "other" }]) {
      const input = verified({ pipeline, pricing, terms: required });
      if (pricing.kind === "fixed" && pipeline[0] === talk && pipeline.length === 4) refused(input.listing, fixedTalk);
      else if (pricing.kind === "negotiable" && (pipeline[0] !== talk || pipeline.length !== 4)) refused(input.listing, rangeStep);
      else if ((pricing.kind === "fixed" && pipeline[0] === fixed) || (pricing.kind === "negotiable" && pipeline[0] === talk && pipeline.length === 4)) {
        refused(input.listing, "This Listing requires a stored transcript. This app cannot provide one.", "transcript");
        expect(classifyPurchase(input)).toStrictEqual({ ok: false, code: "transcript" });
      } else refused(input.listing, unsupported);
    }
  }
  const missing = verified().listing;
  Reflect.deleteProperty(missing, "pricing");
  refused(missing, unsupported);
  for (const pair of [fixedPair, { pricing: band(), pipeline: [talk, ...tail] }]) {
    const expected = pair === fixedPair ? { kind: "fixed" } : selected("2", "2.8");
    for (const transcriptDisclosurePolicy of ["none", "encrypted-anchored-recommended"]) {
      const input = verified({ ...pair, terms: { ...terms, transcriptDisclosurePolicy } });
      checkSelection(input, expected);
      if (transcriptDisclosurePolicy === "encrypted-anchored-recommended") {
        expect(listingExplanation(input.listing, undefined)).toBe("Transcript storage is recommended. This app keeps the talk private.");
      }
    }
    for (const transcriptDisclosurePolicy of [null, "other"]) {
      refused(verified({ ...pair, terms: { ...terms, transcriptDisclosurePolicy } }).listing, "This transcript policy is unsupported.");
    }
  }
  for (const [maxTurns, timeoutSec] of [[2, 60], [4, 14_400]] as const) {
    for (const extra of [{}, { rfqInitiator: "buyer" }, { fixedPriceFallback: false }]) {
      const pipeline = [{ ...talk, parameters: { maxTurns, timeoutSec, ...extra } }, ...tail];
      checkSelection(verified({ pipeline }), selected("2", "2.8", maxTurns, timeoutSec));
    }
  }
  for (const params of [
    { maxTurns: 4 }, { timeoutSec: 300 }, { ...parameters, maxTurns: 1 }, { ...parameters, maxTurns: 5 },
    { ...parameters, maxTurns: 2.5 }, { ...parameters, timeoutSec: 59 }, { ...parameters, timeoutSec: 14_401 },
    { ...parameters, timeoutSec: 60.5 }, { ...parameters, rfqInitiator: "seller" },
    { ...parameters, fixedPriceFallback: true }, { ...parameters, channelSubnet: "a".repeat(64) }, { ...parameters, extra: 0 },
  ]) {
    const input = verified({ pipeline: [{ ...talk, parameters: params }, ...tail] });
    refused(input.listing, badTurns);
  }
  for (const deadlineSecAfterCommit of [1, 9_007_199_254_740]) {
    checkSelection(verified({ terms: { deadlineSecAfterCommit } }), selected("2", "2.8"));
  }
  for (const deadlineSecAfterCommit of [0, -1, 1.5, 9_007_199_254_741]) {
    refused(verified({ terms: { deadlineSecAfterCommit } }).listing, unsupported);
  }
  const tooLong = verified({ terms: { deadlineSecAfterCommit: 9_007_199_254_741 } });
  expect(classifyPurchase(tooLong)).toStrictEqual({ ok: false, code: "invalid" });
  for (const title of ["x", "x".repeat(200)]) checkSelection(verified({ offering: { ...offering, title } }), selected("2", "2.8"));
  for (const patch of [
    { terms: {} }, { terms: { ...terms, cancellationPolicy: "none" } }, { terms: { ...terms, retentionYears: 1 } },
    { pricing: { ...band(), extra: true } }, { pricing: { ...band(), bandCenter: { ...price("2.5"), unit: "day" } } },
    { pricing: { ...band(), bandCenter: { amount: "2.5", currency: "USD" } } },
    { acceptedRails: [] }, { acceptedRails: [rail, rail] }, { acceptedRails: [{ railId: rail.railId }] },
    { acceptedRails: [{ ...rail, railVersion: 2 }] }, { acceptedRails: [{ ...rail, parameters: {} }] },
    { pipeline: [talk, pay, commit, deliver] }, { pipeline: [talk, ...tail, deliver] },
    { pipeline: [talk, commit, { ...pay, parameters: { rail: "other" } }, deliver] },
    { pipeline: [talk, commit, { ...pay, parameters: { ...pay.parameters, extra: true } }, deliver] },
    { pipeline: [talk, { ...commit, parameters: {} }, pay, deliver] },
    { pipeline: [talk, commit, pay, { ...deliver, parameters: {} }] },
    { pipeline: [{ ...talk, extra: true }, ...tail] },
    { offering: { ...offering, title: "" } }, { offering: { ...offering, title: "x".repeat(201) } },
    { offering: { ...offering, deliverable: { ...offering.deliverable, accessModel: "buyer-only" } } },
    { seller: { ...verified().listing.seller, publicEndpoint: "https://seller.example/path" } },
  ]) refused(verified(patch).listing, unsupported);

  const input = verified();
  expect(listingExplanation(input.listing, undefined)).toBe("A price talk is needed. No price is agreed.");
  for (const choice of [null, false, "centre", {}]) expect(classifyPurchase(input, choice)).toStrictEqual({ ok: false, code: "invalid" });
  expect(listingExplanation(input.listing, "invalid")).toBe("Choosing the centre price is unavailable.");
  const { pin } = input;
  for (const change of [{ listingId: "other" }, { version: 2 }, { contentHash: "0".repeat(64) }, { extra: true }]) {
    expect(classifyPurchase({ ...input, pin: { ...pin, ...change } }, null)).toStrictEqual({ ok: false, code: "listing" });
  }
  expect(classifyPurchase({ ...input, pin: verified({ pricing: band("3") }).pin })).toStrictEqual({ ok: false, code: "listing" });
  expect(classifyPurchase({ ...input, disposition: "rejected" } as unknown as VerifiedListingInput)).toStrictEqual({ ok: false, code: "listing" });
  const identity = input.listing.seller.identity;
  const other = "did:demos:agent:" + "cd".repeat(32);
  const mismatch = verified({ seller: { ...input.listing.seller, identity: {
    ...identity, presentedBy: other, claims: [...identity.claims, { ref: other }],
  } } });
  expect(classifyPurchase(mismatch)).toStrictEqual({ ok: false, code: "listing" });

  checkSelection(verified({ ...fixedPair, pricing: { kind: "fixed", price: price("9007199.254740991") } }), { kind: "fixed" });
  for (const amount of ["9007199.254740992", "0.0000000001", "0"]) {
    refused(verified({ ...fixedPair, pricing: { kind: "fixed", price: price(amount) } }).listing, unsupported);
  }
  expect(inspectListingTerms(verified({ ...fixedPair, pricing: { kind: "fixed", price: price("02.50") } }).listing)).toStrictEqual({ kind: "fixed" });
});
