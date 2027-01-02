import { afterEach, expect, test, vi } from "vitest";
import { contentHash, sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import type { VerifiedListingInput } from "../../src/negotiate/fixedPrice.js";
import { compareDecimal } from "../../src/negotiate/rfq.js";
import { classifyPurchase, inspectListingTerms } from "../../src/wire/negotiatedListing.js";
import { tp1Listing } from "./commitmentFixture.js";

// Exercise both initiators and the cleared profile entirely within this file.
const profile = vi.hoisted(() => ({ cleared: false }));
vi.mock("../../src/wire/rfqSelection.js", async (original) => {
  const actual = await original<typeof import("../../src/wire/rfqSelection.js")>();
  const { oneOf } = await import("../../src/internal/schema.js");
  return {
    ...actual,
    RFQ_INITIATOR: oneOf(["buyer", "seller"]),
    get LIST_PRICE_ENABLED() { return profile.cleared || actual.LIST_PRICE_ENABLED; },
  };
});
afterEach(() => { profile.cleared = false; });

const seller = {
  claim: "did:demos:agent:" + "ab".repeat(32),
  sign: (bytes: Uint8Array) => Buffer.from(sha256Hex(bytes).repeat(2), "hex").toString("base64url"),
};
const now = Date.UTC(2026, 5, 1);
const jobId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const price = { amount: "2.5", currency: "DEM" };
const band = { bandCenter: price, minPct: 20, maxPct: 10, maxTurns: 4 };
const permission = { fixedPriceFallback: true };
const tail = [
  { kind: "commit-payee-bound-agreement" },
  { kind: "pay-dem", parameters: { rail: "demos-native:DEM" } },
  { kind: "deliver-storage-program" },
];
const terms = { deadlineSecAfterCommit: 21_600, transcriptDisclosurePolicy: "none" };
const invalid = { ok: false, code: "invalid" };
const denied = { ok: false, code: "denied" };
const changed = { ok: false, code: "changed" };
const unverified = { ok: false, code: "listing" };
const rfq = (initiator = "buyer", timeoutSec = 600) =>
  ({ kind: "rfq", range: { lower: "2", upper: "2.8" }, initiator, maxTurns: 4, timeoutSec });

// The seller and local reader use test signatures over each draft's own bytes.
function readback(fields: Record<string, unknown> = {}, patch: Record<string, unknown> = {}): VerifiedListingInput {
  const { bandCenter, minPct, maxPct, ...parameters } = { ...band, timeoutSec: 600, rfqInitiator: "buyer", ...fields };
  const { listing, pin } = tp1Listing({ seller, patch: {
    pricing: { kind: "negotiable", bandCenter, minPct, maxPct },
    pipeline: [{ kind: "negotiate-rfq", parameters }, ...tail],
    offering: { title: "Report", description: "A report", category: "data.test", tags: ["report"],
      deliverable: { kind: "storage-program", accessModel: "public" } },
    terms, ...patch,
  } });
  expect(listing.validity.notBefore <= now && now < (listing.validity.notAfter ?? Infinity)).toBe(true);
  expect(listing.signature.signer).toBe(seller.claim);
  expect(listing.signature.value).toBe(seller.sign(Buffer.from("dacs-listing:v1:" + contentHash({ ...listing }))));
  return { disposition: "verified", listing, pin };
}

function choose({ pin }: VerifiedListingInput, overrides: Record<string, unknown> = {}) {
  const binding = { jobId, listingRef: { ...pin }, pattern: "fixed-price", price: { ...price }, ...overrides };
  return { ...binding, choiceId: sha256Hex(canonicalize(binding)) };
}

function refuse(input: VerifiedListingInput, expected: object, ...choice: [choice?: unknown]) {
  const start = vi.fn();
  const result = classifyPurchase(input, ...choice);
  if ("kind" in result) start(result);
  expect(start).not.toHaveBeenCalled();
  expect(result).toStrictEqual(expected);
}

test("Only an omitted choice selects ordinary RFQ", () => {
  for (const flag of [{}, { fixedPriceFallback: false }, permission]) {
    profile.cleared = flag === permission;
    const input = readback(flag);
    expect(classifyPurchase(input)).toStrictEqual(rfq());
    expect(classifyPurchase(input, undefined)).toStrictEqual(rfq());
    refuse(input, invalid, null);
    refuse(input, invalid, {});
  }
});

test("Permission requires the signed RFQ flag and a separate choice for each initiator", () => {
  for (const cleared of [false, true]) {
    profile.cleared = cleared;
    const fixed = readback({}, { pipeline: [{ kind: "negotiate-fixed-price" }, ...tail], pricing: { kind: "fixed", price } });
    expect(classifyPurchase(fixed)).toStrictEqual({ kind: "fixed" });
    refuse(fixed, invalid, choose(fixed));
    for (const rfqInitiator of ["buyer", "seller"]) {
      for (const flag of [{}, { fixedPriceFallback: false }, permission]) {
        const input = readback({ rfqInitiator, ...flag });
        const choice = choose(input);
        if (flag === permission && !cleared) {
          expect(inspectListingTerms(input.listing)).toStrictEqual(invalid);
          refuse(input, invalid);
          refuse(input, invalid, choice);
          continue;
        }
        expect(classifyPurchase(input)).toStrictEqual(rfq(rfqInitiator));
        if (flag === permission) {
          expect(classifyPurchase(input, choice)).toStrictEqual({ ...rfq(rfqInitiator), choice });
        } else {
          refuse(input, denied, choice);
          refuse({ ...input, ...permission }, denied, choice);
        }
      }
      for (const fixedPriceFallback of [null, "true", 1, 0, "false"]) {
        const input = readback({ rfqInitiator, fixedPriceFallback });
        refuse(input, invalid);
        refuse(input, invalid, choose(input));
      }
    }
  }
});

test("Permission checks the pin and signer before the fallback flag", () => {
  for (const input of [readback({ fixedPriceFallback: "true" }), readback({}, permission)]) {
    refuse(input, invalid);
    for (const patch of [{ listingId: "other" }, { version: 99 }, { contentHash: "0".repeat(64) }]) {
      refuse({ ...input, pin: { ...input.pin, ...patch } }, unverified);
    }
    input.listing.signature.signer = "did:demos:agent:" + "cd".repeat(32);
    refuse(input, unverified);
    Reflect.deleteProperty(input.listing, "signature");
    refuse(input, unverified);
  }
});

test("Permission belongs only to the verified first RFQ step", () => {
  for (const cleared of [false, true]) {
    profile.cleared = cleared;
    const input = readback(permission);
    const [first, commit, pay, delivery] = input.listing.pipeline;
    for (const other of [
      readback({}, permission),
      ...(["offering", "terms", "pricing", "seller"] as const).map(field =>
        readback({}, { [field]: { ...input.listing[field], ...permission } })),
      readback({}, { pipeline: [{ kind: "negotiate-fixed-price" }, ...tail] }),
      readback({}, { pipeline: [{ ...first, ...permission }, ...tail] }),
      readback({}, { pipeline: [first, commit, { ...pay, parameters: { ...pay?.parameters, ...permission } }, delivery] }),
      readback({ ...permission, extra: true }),
      readback({ ...permission, channelSubnet: "a".repeat(64) }),
      readback(permission, { terms: { deadlineSecAfterCommit: Number.MAX_SAFE_INTEGER } }),
    ]) {
      refuse(other, invalid);
      refuse(other, invalid, choose(other));
    }
    const hint = { ...readback(), directory: permission };
    expect(classifyPurchase(hint)).toStrictEqual(rfq());
    refuse(hint, denied, choose(hint));
    refuse({ ...input, pin: hint.pin }, unverified, choose(input));
    const inherited = readback();
    Object.setPrototypeOf(inherited.listing.pipeline[0]!.parameters!, permission);
    refuse(inherited, unverified, choose(inherited));
    refuse({ ...input, disposition: "rejected" } as unknown as VerifiedListingInput, unverified);
    refuse(readback(permission, { terms: { ...terms, transcriptDisclosurePolicy: "encrypted-anchored-required" } }),
      { ok: false, code: "transcript" });
  }
});

test("Permission distinguishes absent, false and true in both directions of signed readback", () => {
  profile.cleared = true;
  const configs = [{}, { fixedPriceFallback: false }, permission].map(flag =>
    ({ band: { ...band, timeoutSec: 600, rfqInitiator: "buyer", ...flag } }));
  const records = configs.map(config => readback(config.band));
  for (const [i, record] of records.entries()) {
    const { pricing, pipeline, signature } = record.listing;
    if (pricing.kind !== "negotiable") throw new Error("Expected range pricing");
    const { bandCenter, minPct, maxPct } = pricing;
    const fromListing = { band: { bandCenter, minPct, maxPct, ...pipeline[0]?.parameters } };
    for (const [j, config] of configs.entries()) {
      expect(canonicalize(fromListing) === canonicalize(config)).toBe(i === j);
      const other = records[j]!;
      expect(record.pin.contentHash === other.pin.contentHash).toBe(i === j);
      expect(signature.value === other.listing.signature.value).toBe(i === j);
      if (i !== j) refuse({ ...record, pin: other.pin }, unverified);
    }
  }
});

// Publication and local timing stand in for the seller and buyer hosts.
function publish(input: VerifiedListingInput) {
  const selection = inspectListingTerms(input.listing);
  if (!("kind" in selection) || selection.kind !== "rfq") return selection;
  const duration = (selection.maxTurns + 4) * selection.timeoutSec * 1000 + 30_000;
  if (duration > 5_400_000 || duration > input.listing.terms.deadlineSecAfterCommit! * 1000 - 1_800_000) {
    return { ok: false, code: "talk-too-long", message: "This price talk could take longer than a purchase may last. Use fewer turns, a shorter time per turn or a longer delivery time." };
  }
  return selection;
}

test("Permission keeps inclusive publication limits separate from the buyer's two cutoffs", () => {
  profile.cleared = true;
  const excess = { ok: false, code: "talk-too-long",
    message: "This price talk could take longer than a purchase may last. Use fewer turns, a shorter time per turn or a longer delivery time." };
  for (const flag of [{}, { fixedPriceFallback: false }, permission]) {
    for (const delta of [-1, 0, 1]) {
      const timeoutSec = 895 + delta;
      const atCap = readback({ ...flag, maxTurns: 2, timeoutSec });
      expect(publish(atCap)).toStrictEqual(delta > 0 ? excess : { ...rfq("buyer", timeoutSec), maxTurns: 2 });
      const atDelivery = readback(flag, { terms: { ...terms, deadlineSecAfterCommit: 6630 + delta } });
      expect(publish(atDelivery)).toStrictEqual(delta < 0 ? excess : rfq());
    }
  }
  const foreign = readback({ ...permission, timeoutSec: 700 }, { terms: { ...terms, deadlineSecAfterCommit: 3600 } });
  expect(publish(foreign)).toStrictEqual(excess);
  const choice = choose(foreign);
  const result = classifyPurchase(foreign, choice);
  expect(result).toStrictEqual({ ...rfq("buyer", 700), choice });
  if (!("kind" in result) || result.kind !== "rfq") throw new Error("Expected RFQ");
  const until = now + 7_200_000;
  const { validity, terms: delivery } = foreign.listing;
  const end = Math.min(until, validity.notAfter! - 1_800_000, now + 5_400_000,
    now + delivery.deadlineSecAfterCommit! * 1000 - 1_800_000);
  const lastSignature = end - result.timeoutSec * 1000 - 30_000;
  expect([end, lastSignature]).toStrictEqual([now + 1_800_000, now + 1_070_000]);
});

test("Centre binds the exact DEM amount, pin, job and pattern in one closed choice", () => {
  profile.cleared = true;
  const input = readback(permission);
  const choice = choose(input);
  expect(compareDecimal(choice.price.amount, "2.5")).toBe(0);
  const result = classifyPurchase(input, choice);
  expect(result).toStrictEqual({ ...rfq(), choice });
  choice.price.amount = "2.4";
  expect(result).toStrictEqual({ ...rfq(), choice: choose(input) });
  for (const amount of ["2", "2.4", "2.8"]) {
    refuse(input, changed, choose(input, { price: { ...price, amount } }));
  }
  const exact = choose(input);
  for (const other of [
    { ...exact, jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }, { ...exact, choiceId: "a".repeat(64) },
    ...[{ version: 2 }, { listingId: "other" }, { contentHash: "b".repeat(64) }].map(patch =>
      choose(input, { listingRef: { ...input.pin, ...patch } })),
  ]) refuse(input, changed, other);
  for (const malformed of [
    null, false, {}, exact.choiceId, { choiceId: exact.choiceId }, { ...exact, extra: 1 },
    { ...exact, choiceId: "A".repeat(64) },
    choose(input, { jobId: "8" + jobId.slice(1) }), choose(input, { jobId: jobId.toLowerCase() }),
    choose(input, { jobId: "job" }), choose(input, { pattern: "rfq" }),
    choose(input, { listingRef: { ...input.pin, version: 0 } }),
    choose(input, { listingRef: { ...input.pin, extra: 1 } }),
    ...["02.5", "0.0000000001", "1000000000000000000", "2.50", 2.5, "0"].map(amount =>
      choose(input, { price: { ...price, amount } })),
    ...[{ currency: "USD" }, { unit: "item" }].map(patch =>
      choose(input, { price: { ...price, ...patch } })),
  ]) refuse(input, invalid, malformed);
});
