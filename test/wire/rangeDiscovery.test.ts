// Price ranges belong to the Phase 1 revision. ordinaryDiscovery.test.ts holds the answers of an ordinary order.
import "./private/revision.js";
import { afterEach, expect, it, vi } from "vitest";
import { verifyArtifact } from "../../src/crypto/signing.js";
import * as receipts from "../../src/wire/commitment.js";
import * as wire from "../../src/wire/index.js";
import { received, signedAgreement, tp1Listing, validReceipt, WIDE_VALIDITY, wireCommitment } from "./commitmentFixture.js";
import { JOB, NOW, wireWorld } from "./conformanceFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";

// Price ranges belong to the Phase 1 revision; discoveryRevision.test.ts holds the answers without it.
vi.mock("../../src/wire/revision.js", () => ({ phaseOneWire: true }));

const fixed = wire.TP1_CAPABILITIES;
const range = wire.TP1_RFQ_CAPABILITIES;
const moduleService = { kind: "pure-synchronous-text-module", configured: true, pure: true, deterministic: true, synchronous: true };
const unsupported = { code: "listing_unsupported", message: "This Listing cannot be used for this purchase." };
const mismatch = { code: "discovery_capabilities_unsupported", message: "The seller does not support this purchase." };
const payments = wire.DACS_SELLER_HTTP_PATHS.payments;

afterEach(() => { vi.restoreAllMocks(); });

async function example(rfq: boolean, validity = WIDE_VALIDITY) {
  const x = await wireWorld();
  const publicEndpoint = x.discovery.publicEndpoint;
  const terms = { deadlineSecAfterCommit: 21_600 };
  const signed = tp1Listing({ seller: x.seller, publicEndpoint, validity, patch: rfq ? {
    terms, pricing: { kind: "negotiable", bandCenter: { amount: "2.5", currency: "DEM" }, minPct: 20, maxPct: 10 },
    offering: { title: "Report", description: "Report", category: "data.test", tags: [], deliverable: { kind: "storage-program", accessModel: "public" } },
    pipeline: [{ kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: "buyer" } },
      { kind: "commit-payee-bound-agreement" }, { kind: "pay-dem", parameters: { rail: "demos-native:DEM" } }, { kind: "deliver-storage-program" }],
  } : { terms } });
  const { listing, pin } = signed;
  const payload = { ...x.discovery, listings: [pin], capabilities: rfq ? range : fixed };
  const endpoint = { ...x.options.listing, listingPin: pin };
  const read = (scope: Parameters<wire.ListingEligibilityReader>[0]) => {
    expect(verifyArtifact("dacs-listing:v1:", { ...listing }, Buffer.from(listing.signature.value, "base64url"), x.seller.key)).toBe(true);
    expect(wire.classifyPurchase({ disposition: "verified", listing, pin: scope.listingPin })).toMatchObject({ kind: rfq ? "rfq" : "fixed" });
    return { ...readFixtureListingEligibility(scope), pricingKind: listing.pricing.kind, negotiation: listing.pipeline[0]!.kind,
      service: rfq ? moduleService : { kind: "fixed-text" }, notBefore: listing.validity.notBefore, expiresAt: listing.validity.notAfter };
  };
  const options = { ...x.options, listing: endpoint, readListingEligibility: read, readCommitmentReceipt: validReceipt };
  const input = { ...x.input, job: { ...x.input.job, listingPin: pin } };
  const wrong = { ...payload, capabilities: rfq ? fixed : range };
  const sign = (p: wire.DiscoveryPayload, reader?: wire.ListingEligibilityReader) =>
    wire.signDiscoveryDocument(p, x.seller, x.binding, x.local, reader);
  return { ...x, signed, payload, wrong, read, sign, options, input };
}

it("signs and reuses the exact frozen capabilities for each verified pair", async () => {
  expect(wire.TESTNET_PROFILE_TP1.capabilities).toBe(fixed);
  expect(range).toEqual({ ...fixed, capability: "RFQ-DEM", negotiation: ["negotiate-rfq"] });
  expect(Object.isFrozen(range)).toBe(true);
  expect(Object.isFrozen(range.negotiation)).toBe(true);
  for (const rfq of [false, true]) {
    const x = await example(rfq);
    const bytes = await x.sign(x.payload, rfq ? x.read : undefined);
    expect(bytes).toEqual(x.document(x.payload));
    const endpointProof = await wire.verifyEndpointProof(bytes, x.options);
    await wire.signWireRequest({ ...x.input, endpointProof });
    expect(x.buyer.calls).toBe(1);
  }
});

it("checks every advertised pin and the local service before signing range discovery", async () => {
  const x = await example(true);
  const second = tp1Listing({ seller: x.seller, publicEndpoint: x.payload.publicEndpoint, listingId: "another" });
  const before = x.seller.calls;
  await expect(x.sign(x.payload)).rejects.toMatchObject({ code: "listing_eligibility_required" });
  await expect(x.sign(x.wrong, x.read)).rejects.toMatchObject(mismatch);
  await expect(x.sign(x.payload, (scope) => ({ ...x.read(scope), buyerRequestInput: true }))).rejects.toMatchObject(unsupported);
  await expect(x.sign({ ...x.payload, listings: [...x.payload.listings, second.pin] },
    (scope) => scope.listingPin.listingId === second.pin.listingId ? readFixtureListingEligibility(scope) : x.read(scope))).rejects.toMatchObject(mismatch);
  expect(x.seller.calls).toBe(before);
});

it("requires a synchronous service even when discovery outlasts the range Listing", async () => {
  const x = await example(true);
  const before = x.seller.calls;
  const read = (scope: Parameters<wire.ListingEligibilityReader>[0]) => ({ ...x.read(scope), expiresAt: x.payload.issuedAt + 1 });
  await expect(x.sign(x.payload, scope => ({ ...read(scope), service: { ...moduleService, synchronous: false } }))).rejects.toMatchObject(unsupported);
  expect(x.seller.calls).toBe(before);
  await x.sign(x.payload, read);
  expect(x.seller.calls).toBe(before + 1);
});

it("reports malformed eligibility for both pairs and checks expiry with a fixed Listing reader", async () => {
  for (const rfq of [true, false]) {
    const x = await example(rfq);
    const refusal = rfq ? unsupported : { code: "listing_unsupported", message: "listing_unsupported" };
    const before = x.seller.calls;
    await expect(x.sign(x.payload, scope => ({ ...x.read(scope), service: undefined }))).rejects.toMatchObject(refusal);
    if (!rfq) await expect(x.sign(x.payload, scope => ({ ...x.read(scope), expiresAt: NOW - 1 }))).rejects.toMatchObject(refusal);
    const failure = new Error("reader unavailable");
    await expect(x.sign(x.payload, () => { throw failure; })).rejects.toBe(failure);
    expect(x.seller.calls).toBe(before);
  }
});

it("compares a newly signed advertisement with the authenticated Listing on receipt", async () => {
  for (const rfq of [false, true]) {
    const x = await example(rfq);
    await expect(wire.verifyEndpointProof(x.document(x.wrong), x.options)).rejects.toMatchObject(mismatch);
    expect(x.buyer.calls).toBe(0);
  }
});

it("rejects unknown capabilities before expiry and before either signer runs", async () => {
  const x = await example(true);
  const before = x.seller.calls;
  for (const capabilities of [{ ...range, negotiation: fixed.negotiation }, { ...range, extra: true }, { ...range, rails: ["pay-dem", "other"] }]) {
    const payload = { ...x.payload, capabilities };
    await expect(x.sign(payload, x.read)).rejects.toMatchObject(mismatch);
    await expect(wire.verifyEndpointProof(x.document(payload), { ...x.options, now: payload.expiresAt })).rejects.toMatchObject(mismatch);
  }
  expect(x.seller.calls).toBe(before);
  expect(x.buyer.calls).toBe(0);
});

it("rechecks the pair, service, endpoint, pin and window before signing a fresh request", async () => {
  const x = await example(true);
  let change: object = {};
  const endpointProof = await wire.verifyEndpointProof(x.document(x.payload), {
    ...x.options, readListingEligibility: (scope) => ({ ...x.read(scope), ...change }),
  });
  const cases = [
    [{ pricingKind: "fixed", negotiation: "negotiate-fixed-price" }, mismatch],
    [{ pricingKind: "fixed" }, unsupported], [{ negotiation: "negotiate-fixed-price" }, unsupported],
    [{ pricingKind: "metered" }, unsupported], [{ buyerRequestInput: true }, unsupported],
    ...["configured", "pure", "deterministic", "synchronous"].map((flag) => [{ service: { ...moduleService, [flag]: false } }, unsupported] as const),
    [{ publicEndpoint: "https://other.invalid" }, { code: "listing_eligibility_mismatch" }],
    [{ listingPin: x.pin }, { code: "listing_eligibility_mismatch" }],
    [{ notBefore: NOW + 1 }, unsupported], [{ expiresAt: NOW - 1 }, unsupported],
  ] as const;
  for (const [patch, refusal] of cases) {
    change = patch;
    await expect(wire.signWireRequest({ ...x.input, endpointProof })).rejects.toMatchObject(refusal);
    expect(x.buyer.calls).toBe(0);
  }
});

it("refuses another Listing's endpoint proof before signing a range request", async () => {
  const x = await example(true);
  expect(x.proof.payload.listings).not.toContainEqual(x.signed.pin);
  await expect(wire.signWireRequest({ ...x.input, endpointProof: x.proof })).rejects.toMatchObject({ code: "endpoint_proof_mismatch" });
  expect(x.buyer.calls).toBe(0);
});

it("matches committed fixed terms on receipt and reuse independently of current eligibility", async () => {
  const x = await example(false);
  const { listing, pin } = x.signed;
  const { agreement, agreementHash } = signedAgreement({ buyer: x.buyer, seller: x.seller, jobId: JOB, listingPin: pin, listing: x.signed });
  const commitment = wireCommitment({ seller: x.seller, buyer: x.buyer.claim, jobId: JOB, agreementHash, listingPin: pin, committedAt: NOW - 5000 });
  const evidence = { commitment: received(commitment), agreement: received(agreement), signedListing: received(listing) };
  const request = { ...x.request, path: payments, agreementHash, listingPin: pin };
  const options = { ...x.options, ...evidence, request, readListingEligibility: () => { throw new Error("unexpected fresh read"); } };
  await expect(wire.verifyEndpointProof(x.document(x.wrong), options)).rejects.toMatchObject(mismatch);
  const endpointProof = await wire.verifyEndpointProof(x.document(x.payload), options);
  const input = { ...x.input, ...evidence, path: payments, job: { ...x.input.job, agreementHash }, endpointProof };
  const otherProof = await wire.verifyEndpointProof(x.document(x.wrong), {
    ...x.options, readListingEligibility: (scope) => ({ ...x.read(scope), pricingKind: "negotiable", negotiation: "negotiate-rfq" }),
  });
  await expect(wire.signWireRequest({ ...input, endpointProof: otherProof })).rejects.toMatchObject(mismatch);
  await expect(wire.signWireRequest({ ...input, publicEndpoint: "https://other.invalid" })).rejects.toMatchObject({ code: "endpoint_proof_mismatch" });
  await expect(wire.signWireRequest({ ...input, job: { ...input.job, listingPin: x.pin } })).rejects.toMatchObject({ code: "endpoint_proof_mismatch" });
  expect(x.buyer.calls).toBe(0);
  await wire.signWireRequest(input);
  expect(x.buyer.calls).toBe(1);
});

it("serves a committed range purchase after the Listing ends and refuses a new purchase", async () => {
  const x = await example(true, { notBefore: NOW - 60_000, notAfter: NOW - 1 });
  const { listing, pin } = x.signed;
  const bytes = await x.sign({ ...x.payload, ready: false }, x.read);
  await expect(wire.verifyEndpointProof(bytes, x.options)).rejects.toMatchObject(unsupported);
  const revoked = new Error("Listing revoked");
  const readListingEligibility = () => { throw revoked; };
  await expect(wire.verifyEndpointProof(bytes, { ...x.options, readListingEligibility })).rejects.toBe(revoked);
  const receipt = vi.spyOn(receipts, "commitmentReceiptTime").mockImplementation(async (_commitment, _agreement, admitted, _reader, scope) => {
    expect(admitted).toEqual(listing);
    expect(scope.listingPin).toEqual(pin);
    return NOW - 5000;
  });
  const evidence = { commitment: received({}), agreement: received({}), signedListing: received(listing) };
  const request = { ...x.request, path: payments, listingPin: pin };
  const options = { ...x.options, ...evidence, request, readListingEligibility };
  await expect(wire.verifyEndpointProof(x.document(x.wrong), options)).rejects.toMatchObject(mismatch);
  const endpointProof = await wire.verifyEndpointProof(bytes, options);
  expect(endpointProof.ready).toBe(false);
  await expect(wire.signWireRequest({ ...x.input, endpointProof })).rejects.toBe(revoked);
  expect(x.buyer.calls).toBe(0);
  await wire.signWireRequest({ ...x.input, ...evidence, endpointProof, path: payments });
  expect(receipt.mock.calls.length).toBeGreaterThan(2);
  expect(x.buyer.calls).toBe(1);
});
