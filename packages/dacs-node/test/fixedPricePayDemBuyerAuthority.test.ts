import { describe, expect, it, vi } from "vitest";

import {
  canonicalize, contentHash, encodeAddressSegment, listingAddress, sha256Hex,
} from "@kynesyslabs/dacs/canonical";
import { demosAgentClaimRef } from "@kynesyslabs/dacs/identity";

import { createDacsGuardedPayDemPurchasePlanV1 } from "../src/guardedCommands.js";
import { createDacsFixedPricePayDemBuyerPaymentV1 } from "../src/fixedPricePayDemBuyerPayment.js";
import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import { DacsPayDemDeadlinePassedError, payDemDeadlinePassed } from "../src/payDemOrderDeadline.js";
import { createMemoryEffectDatabase } from "./helpers/memoryEffectDatabase.js";
import { PAY_DEM_BUYER, retainAgreement, signedAgreement } from "./helpers/payDemAgreement.js";
import { JOB_ID } from "./helpers/payDemBuyer.js";
import { DEMOS_PAYEE, DEMOS_PAYER } from "./helpers/walletSpendDemosNode.js";

const loaded = vi.hoisted(() => ({
  application: {} as Record<string, unknown>,
  agreement: {} as Record<string, unknown>,
  readJson: vi.fn<(url: string) => unknown>(),
}));

vi.mock("../src/publicJson.js", () => ({ readDacsPublicJsonV1: loaded.readJson }));
vi.mock("@kynesyslabs/dacs/crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kynesyslabs/dacs/crypto")>()),
  ed25519Verify: () => true,
}));
vi.mock("@kynesyslabs/dacs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kynesyslabs/dacs")>()),
  isAuthenticatedRailDefinition: () => true,
  getAuthenticatedRailProvenance: () => ({
    indexContentHash: "4".repeat(64), definitionContentHash: "5".repeat(64),
  }),
}));
vi.mock("../src/fixedPriceX402Profile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/fixedPriceX402Profile.js")>()),
  captureDacsFixedPriceX402ApplicationV1: () => loaded.application,
  ensureDacsFixedPriceBuyerCommitmentV1: async () => ({ agreementHash: loaded.agreement.agreementHash }),
}));
vi.mock("../src/fixedPricePayDemProfile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/fixedPricePayDemProfile.js")>()),
  loadDacsFixedPricePayDemBuyerAgreementPublicationV1: async () => loaded.agreement,
}));
vi.mock("../src/sessionBootstrapAgreementRuntime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sessionBootstrapAgreementRuntime.js")>()),
  loadDacsPayDemBuyerSessionAgreementFactsForOrderV1: () => ({}),
}));

const BUYER = demosAgentClaimRef(DEMOS_PAYER);
const SELLER = demosAgentClaimRef(DEMOS_PAYEE);
const DEADLINE = 1_000_000;
const REQUEST_HASH = "e".repeat(64);
const RAIL = { railId: "demos-native:DEM", railVersion: 1 };
const LISTING_REF = `stor-${"6".repeat(40)}`;
const MARKER_REF = `stor-${"7".repeat(40)}`;
const SIGNATURE = "A".repeat(86);

function listing(seller = SELLER) {
  return {
    dacsVersion: "1", listingId: "stored-result", listingVersion: 1,
    seller: {
      displayName: "Seller", publicEndpoint: "https://seller.example/buy",
      identity: {
        bundleVersion: "1", presentedBy: seller, presentedAt: 1, claims: [{ ref: seller }],
        presentation: { kind: "per-claim", signatures: [{ ref: seller, signature: SIGNATURE }] },
      },
    },
    offering: {
      title: "Result", description: "Stored result", category: "software.service", tags: ["dacs"],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" }, { kind: "commit-payee-bound-agreement" },
      { kind: "pay-dem", parameters: { rail: RAIL.railId } }, { kind: "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "1", currency: "DEM" } },
    acceptedRails: [{ ...RAIL, parameters: { network: "demos", payTo: DEMOS_PAYEE } }],
    terms: { deadlineSecAfterCommit: 3_600 }, validity: { notBefore: 1 },
    signature: { algorithm: "ed25519", signer: seller, value: SIGNATURE },
  };
}

const LISTING_HASH = contentHash(listing());

function publication(revoked = false) {
  const pin = { listingId: "stored-result", listingVersion: 1, listingContentHash: LISTING_HASH };
  const marker = { ...pin, revokedAt: 2, signature: listing().signature };
  const revocation = {
    ...pin, sellerPrimaryClaim: SELLER,
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(SELLER)}:stored-result:v1`,
    markerAnchor: { kind: "storage-program", locator: MARKER_REF }, markerContentHash: contentHash(marker),
  };
  const index = {
    indexVersion: "1", generatedAt: 2, seller: SELLER,
    listings: [{
      listingId: pin.listingId, version: 1, contentHash: LISTING_HASH,
      anchor: { kind: "storage-program", locator: LISTING_REF },
      ...(revoked ? { status: "revoked", revocation } : { status: "active" }),
    }],
  };
  const listings = { indexUrl: "https://seller.example/index", indexHash: `sha256-${sha256Hex(canonicalize(index))}` };
  loaded.readJson.mockImplementation((url) => url === listings.indexUrl
    ? index : { dacs: { dacsVersion: "1", listings } });
  return {
    readAnchor: vi.fn(async (ref: string): Promise<Record<string, unknown> | null> =>
      ref === LISTING_REF ? listing() : ref === MARKER_REF ? marker : null),
    resolveDemosAnchorReceipt: vi.fn(async (anchor: unknown) => anchor),
    verifyDemosAnchorReceipt: vi.fn(async () => true),
  };
}

/** Resolves the payment authority of one order at this time of the buyer's database. */
function resolveAt(
  readTime: number | (() => number), order: Readonly<Record<string, unknown>> = {}, adapter = publication(),
) {
  const artifact = signedAgreement(JOB_ID, DEADLINE);
  artifact.listingRef = { listingId: "stored-result", version: 1, contentHash: LISTING_HASH };
  loaded.agreement = { artifact, agreementHash: contentHash(artifact) };
  loaded.application = {
    listingRef: LISTING_REF, requestHash: REQUEST_HASH, listing: listing(),
    listingContentHash: LISTING_HASH, listingLogicalAddress: listingAddress(SELLER, "stored-result", 1),
  };
  const effectId = `purchase:${JOB_ID}:${REQUEST_HASH}`;
  const plan = createDacsGuardedPayDemPurchasePlanV1({
    effectId, jobId: JOB_ID, listingRef: LISTING_REF, requestHash: REQUEST_HASH,
    buyerAuthority: BUYER, sellerAuthority: SELLER, payer: DEMOS_PAYER, payee: DEMOS_PAYEE,
    railId: RAIL.railId, serviceAmount: "1", maximumServiceAmount: "1", maximumTotalDebitDem: "2",
    maximumDemosStorageWriteFeeDem: { buyer: "1", seller: "1" },
  });
  const { resolveAuthority } = createDacsFixedPricePayDemBuyerPaymentV1({
    context: {
      role: "buyer", authority: BUYER, peerAuthority: SELLER,
      demos: { adapter, payDem: { rail: { address: `0x${DEMOS_PAYER}` } } },
      database: {
        readTime: typeof readTime === "function" ? readTime : () => readTime,
        loadEffectInput: (_kind: string, id: string) => id === effectId ? plan : undefined,
      },
    },
    rail: {
      ...RAIL, railType: "demos-native", phaseHandler: "pay-dem", availability: "live",
      asset: { kind: "native-dem", symbol: "DEM", decimals: 9 }, network: { kind: "demos" },
    },
  } as never);
  return Promise.resolve(resolveAuthority({
    operation: {
      order: {
        role: "buyer", jobId: JOB_ID, buyer: BUYER, seller: SELLER, localBindingHash: "8".repeat(64),
        protocol: { phase: "pay-dem", rail: {
          ...RAIL, registryIndexHash: "4".repeat(64), railDefinitionHash: "5".repeat(64),
        } },
        ...order,
      },
    },
    retained: { role: "buyer", jobId: JOB_ID, localBindingHash: "8".repeat(64), application: {} },
  } as never));
}

describe("the Listing at the first DEM payment authority", () => {
  it("requires an active Listing after the Agreement", async () => {
    const adapter = publication(true);
    await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
      status: "operator-action", reasonCode: "pay-dem-listing-revoked",
    });
    expect(adapter.readAnchor.mock.calls).toEqual([[LISTING_REF], [MARKER_REF]]);
  });

  it.each([
    ["content", () => ({ ...listing(), listingVersion: 2 })],
    ["price", () => ({ ...listing(), pricing: { kind: "fixed", price: { amount: "0.5", currency: "DEM" } } })],
    ["seller", () => listing(BUYER)],
    ["recipient", () => ({ ...listing(), acceptedRails: [{ ...RAIL, parameters: { network: "demos", payTo: DEMOS_PAYER } }] })],
    ["network", () => ({ ...listing(), acceptedRails: [{ ...RAIL, parameters: { network: "other", payTo: DEMOS_PAYEE } }] })],
  ] as const)("requires the agreed %s", async (_field, changed) => {
    const adapter = publication();
    adapter.readAnchor.mockResolvedValueOnce(changed());
    await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
      status: "operator-action", reasonCode: "pay-dem-listing-terms-changed",
    });
    expect(adapter.readAnchor.mock.calls).toEqual([[LISTING_REF]]);
  });

  it.each(["read", "missing", "partial", "receipt", "verification", "index", "marker"])(
    "waits for the Listing when the %s is unavailable and reads it again", async (part) => {
      const adapter = publication(part === "marker");
      if (part === "read") adapter.readAnchor.mockRejectedValueOnce(new Error("unavailable"));
      if (part === "missing") adapter.readAnchor.mockResolvedValueOnce(null);
      if (part === "partial") adapter.readAnchor.mockResolvedValueOnce({ ...listing(), offering: {} });
      if (part === "receipt") adapter.resolveDemosAnchorReceipt.mockResolvedValueOnce(null);
      if (part === "verification") adapter.verifyDemosAnchorReceipt.mockResolvedValueOnce(false);
      if (part === "index") loaded.readJson.mockReturnValueOnce(null);
      if (part === "marker") adapter.readAnchor.mockResolvedValueOnce(listing()).mockResolvedValueOnce(null);
      await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
        status: "pending-retry", reasonCode: "pay-dem-listing-recheck-unavailable",
      });
      const reopened = publication();
      await expect(resolveAt(DEADLINE, {}, reopened)).resolves.toMatchObject({ jobId: JOB_ID });
      expect(reopened.readAnchor.mock.calls).toEqual([[LISTING_REF]]);
    },
  );

  it("checks the Agreement deadline after the Listing read", async () => {
    const adapter = publication();
    let now = DEADLINE;
    adapter.readAnchor.mockImplementation(async () => {
      now += 1;
      return listing();
    });
    await expect(resolveAt(() => now, {}, adapter)).rejects.toBeInstanceOf(DacsPayDemDeadlinePassedError);
  });
});

describe("the payment authority of a DEM order at its deadline", () => {
  it("stands up to the deadline in the signed terms", async () => {
    await expect(resolveAt(DEADLINE)).resolves.toMatchObject({
      jobId: JOB_ID, payer: DEMOS_PAYER, payee: DEMOS_PAYEE, maxTotalDebitOs: "2000000000",
      agreementHash: loaded.agreement.agreementHash,
    });
  });

  it("is refused after it, and the refusal carries the authority the order had", async () => {
    const before = await resolveAt(DEADLINE);
    const refusal = await resolveAt(DEADLINE + 1).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DacsPayDemDeadlinePassedError);
    expect(refusal).toMatchObject({
      status: "operator-action", reasonCode: "pay-dem-payment-authority-invalid", authority: before,
    });
  });

  it("is refused without an authority when anything else about the order is wrong", async () => {
    const refusal = await resolveAt(DEADLINE + 1, { localBindingHash: "0".repeat(64) })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DacsLiveEffectInputControlError);
    expect(refusal).not.toBeInstanceOf(DacsPayDemDeadlinePassedError);
  });
});

describe("the deadline of a DEM order in the buyer's database", () => {
  function retained(deadline = DEADLINE) {
    const clock = { now: DEADLINE };
    const database = createMemoryEffectDatabase({ authority: PAY_DEM_BUYER, now: () => clock.now });
    retainAgreement(database, JOB_ID, deadline);
    const order = {
      effectId: "effect", bindingHash: "8".repeat(64), jobId: JOB_ID,
      agreementHash: contentHash(signedAgreement(JOB_ID, DEADLINE)),
    };
    return { clock, passed: () => payDemDeadlinePassed(database, order) };
  }

  it("is the one in the signed terms, and stays passed when the clock is set back", () => {
    const { clock, passed } = retained();
    expect(passed()).toBe(false);
    clock.now = DEADLINE + 1;
    expect(passed()).toBe(true);
    clock.now = 0;
    expect(passed()).toBe(true);
  });

  it("is not passed while the retained Agreement is not the one the payment names", () => {
    const { clock, passed } = retained(DEADLINE - 1);
    clock.now = DEADLINE + 1;
    expect(passed()).toBe(false);
  });
});
