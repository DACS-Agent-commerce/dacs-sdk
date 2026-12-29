import { describe, expect, it, vi } from "vitest";

import {
  canonicalize, contentHash, encodeAddressSegment, listingAddress, sha256Hex,
} from "@kynesyslabs/dacs/canonical";
import { demosAgentClaimRef } from "@kynesyslabs/dacs/identity";

import { createDacsPayDemBuyerPaymentTrackV1 } from "../src/payDemPayment.js";
import { markDacsSdkPreparedPayDemRailV1 } from "../src/payDemRailCapabilities.js";
import { createAccountingTestWalletSpendAuthorityV1 } from "./helpers/walletSpend.js";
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

vi.mock("../src/orderInput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/orderInput.js")>()),
  loadDacsLiveOrderInputForTrackV1: () => ({}),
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

function publication(revoked = false, agreed = listing()) {
  const hash = contentHash(agreed);
  const pin = { listingId: "stored-result", listingVersion: 1, listingContentHash: hash };
  const marker = { ...pin, revokedAt: 2, signature: listing().signature };
  const revocation = {
    ...pin, sellerPrimaryClaim: SELLER,
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(SELLER)}:stored-result:v1`,
    markerAnchor: { kind: "storage-program", locator: MARKER_REF }, markerContentHash: contentHash(marker),
  };
  const index = {
    indexVersion: "1", generatedAt: 2, seller: SELLER,
    listings: [{
      listingId: pin.listingId, version: 1, contentHash: hash,
      anchor: { kind: "storage-program", locator: LISTING_REF },
      ...(revoked ? { status: "revoked", revocation } : { status: "active" }),
    }],
  };
  const listings = { indexUrl: "https://seller.example/index", indexHash: `sha256-${sha256Hex(canonicalize(index))}` };
  loaded.readJson.mockImplementation((url) => url === listings.indexUrl
    ? index : { dacs: { dacsVersion: "1", listings } });
  return {
    agreed,
    readAnchor: vi.fn(async (ref: string): Promise<Record<string, unknown> | null> =>
      ref === LISTING_REF ? agreed : ref === MARKER_REF ? marker : null),
    resolveDemosAnchorReceipt: vi.fn(async (anchor: unknown) => anchor),
    verifyDemosAnchorReceipt: vi.fn(async () => true),
  };
}

/** Resolves the payment authority of one order at this time of the buyer's database. */
function resolveAt(
  readTime: number | (() => number), order: Readonly<Record<string, unknown>> = {}, adapter = publication(),
  pin: Readonly<Record<string, unknown>> = {}, logicalAddress = listingAddress(SELLER, "stored-result", 1),
) {
  const hash = contentHash(adapter.agreed);
  const artifact = signedAgreement(JOB_ID, DEADLINE);
  artifact.listingRef = { listingId: "stored-result", version: 1, contentHash: hash, ...pin };
  loaded.agreement = { artifact, agreementHash: contentHash(artifact) };
  loaded.application = {
    listingRef: LISTING_REF, requestHash: REQUEST_HASH, listing: adapter.agreed,
    listingContentHash: hash, listingLogicalAddress: logicalAddress,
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

/** A new payment worker on each pass, sharing the wallet and the buyer's store. */
function paymentWorker() {
  const database = createMemoryEffectDatabase({ authority: BUYER, now: () => Date.now() });
  const wallet = createAccountingTestWalletSpendAuthorityV1({ wallet: DEMOS_PAYER, asset: "DEM", chainId: "demos" });
  const reserve = vi.fn(wallet.reserve);
  const reconcile = vi.fn(wallet.reconcile);
  const settle = vi.fn();
  const localBindingHash = "8".repeat(64);
  const attempt = (adapter: ReturnType<typeof publication>) => createDacsPayDemBuyerPaymentTrackV1({
    database, workerId: "buyer", walletSpendAuthority: { ...wallet, reserve, reconcile },
    rail: markDacsSdkPreparedPayDemRailV1({ address: DEMOS_PAYER, settle } as never),
    resolveAuthority: () => resolveAt(() => Date.now(), {}, adapter),
    reconcile: vi.fn(), publishNotice: vi.fn(),
  })({
    order: {
      role: "buyer", jobId: JOB_ID, bindingHash: "9".repeat(64), localBindingHash,
      protocol: { rail: { ...RAIL, railDefinitionHash: "5".repeat(64) } },
    },
    fence: {
      role: "buyer", jobId: JOB_ID, track: "payment", idempotencyKey: REQUEST_HASH,
      localBindingHash, assertCurrent: async () => undefined,
    },
  } as never);
  async function stopAfterHold() {
    vi.spyOn(database, "putEffectIntent").mockImplementationOnce(() => { throw new Error("stop"); });
    await expect(attempt(publication())).rejects.toThrow("stop");
    expect(database.loadEffectInput("payment", REQUEST_HASH)).toBeUndefined();
    const claim = await reserve.mock.results[0]!.value;
    if (claim.status !== "reserved") throw new Error("expected a hold");
    return claim.permit;
  }
  return { attempt, stopAfterHold, wallet, reserve, reconcile, settle, database };
}

describe("the wallet before the first payment intent", () => {
  it("remembers a passed deadline while waiting for the wallet and the Listing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100 });
    try {
      const worker = paymentWorker();
      await worker.stopAfterHold();
      const adapter = publication();
      adapter.readAnchor.mockImplementation(async () => null);
      vi.setSystemTime(DEADLINE + 1);
      worker.reconcile.mockRejectedValueOnce(new Error("wallet unavailable"));
      await expect(worker.attempt(adapter)).resolves.toMatchObject({
        status: "indeterminate", reasonCode: "wallet-spend-reconciliation-required",
      });
      expect(adapter.readAnchor).not.toHaveBeenCalled();
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 1 });
      vi.setSystemTime(DEADLINE - 1);
      await expect(worker.attempt(adapter)).resolves.toMatchObject({
        status: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid",
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 0 });
      expect(worker.settle).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the Listing refusal without reserving a new hold", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100 });
    try {
      const worker = paymentWorker();
      await expect(worker.attempt(publication(true))).resolves.toMatchObject({
        status: "operator-action", reasonCode: "pay-dem-listing-revoked",
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ retainedReservations: 0 });
      expect(worker.reserve).not.toHaveBeenCalled();
      expect(worker.settle).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["revoked", "terms-changed"])("waits for an unsigned hold to end for %s", async (reason) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100 });
    try {
      const worker = paymentWorker();
      const permit = await worker.stopAfterHold();
      const refused = () => {
        const adapter = publication(reason === "revoked");
        if (reason === "terms-changed") adapter.readAnchor.mockResolvedValueOnce({ ...listing(), listingVersion: 2 });
        return worker.attempt(adapter);
      };
      await expect(refused()).resolves.toMatchObject({
        status: "indeterminate", reasonCode: "wallet-spend-reconciliation-required",
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 1 });
      vi.setSystemTime(DEADLINE);
      worker.reconcile.mockRejectedValueOnce(new Error("wallet unavailable"));
      await expect(refused()).resolves.toMatchObject({
        status: "indeterminate", reasonCode: "wallet-spend-reconciliation-required",
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 1 });
      await expect(refused()).resolves.toMatchObject({
        status: "operator-action", reasonCode: `pay-dem-listing-${reason}`,
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 0 });
      await expect(permit.beginEffect()).rejects.toThrow();
      await expect(worker.wallet.reserve(worker.reserve.mock.calls[0]![0])).resolves.toMatchObject({ status: "released" });
      expect(worker.reserve).toHaveBeenCalledTimes(1);
      expect(worker.settle).not.toHaveBeenCalled();
      expect(worker.database.loadEffectInput("payment", REQUEST_HASH)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["signing", "checkpoint", "sending"])("keeps the wallet's record of %s open", async (stage) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100 });
    try {
      const worker = paymentWorker();
      const permit = await worker.stopAfterHold();
      await permit.recordDemPreparation!("signing");
      if (stage !== "signing") await permit.recordDemPreparation!("checkpoint");
      if (stage === "sending") await permit.beginEffect();
      vi.setSystemTime(DEADLINE);
      await expect(worker.attempt(publication(true))).resolves.toMatchObject({
        status: "indeterminate", reasonCode: "wallet-spend-reconciliation-required",
      });
      await expect(worker.wallet.inspect()).resolves.toMatchObject({ activeEffects: 1 });
      expect(worker.settle).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Listing at the first DEM payment authority", () => {
  it.each([
    ["identifier", { listingId: "another" }], ["version", { version: 2 }],
    ["content", { contentHash: "0".repeat(64) }],
  ] as const)("requires the Agreement Listing %s before reading", async (_name, pin) => {
    const adapter = publication();
    await expect(resolveAt(DEADLINE, {}, adapter, pin)).rejects.toMatchObject({
      status: "operator-action", reasonCode: "pay-dem-payment-authority-invalid",
    });
    expect(adapter.readAnchor).not.toHaveBeenCalled();
  });

  it("requires the verified admission to match the retained logical address", async () => {
    const adapter = publication();
    await expect(resolveAt(DEADLINE, {}, adapter, {}, listingAddress(SELLER, "another", 1))).rejects.toMatchObject({
      status: "operator-action", reasonCode: "pay-dem-listing-terms-changed",
    });
    expect(adapter.verifyDemosAnchorReceipt).toHaveBeenCalledTimes(1);
  });

  it.each(["not yet valid", "expired", "missing endpoint"])("waits for the agreed Listing when %s", async (part) => {
    const agreed = listing();
    if (part === "not yet valid") agreed.validity.notBefore = DEADLINE + 1;
    if (part === "expired") Object.assign(agreed.validity, { notAfter: DEADLINE - 1 });
    if (part === "missing endpoint") Reflect.deleteProperty(agreed.seller, "publicEndpoint");
    const adapter = publication(false, agreed);
    await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
      status: "pending-retry", reasonCode: "pay-dem-listing-recheck-unavailable",
    });
    expect(adapter.verifyDemosAnchorReceipt).toHaveBeenCalledTimes(part === "missing endpoint" ? 0 : 1);
  });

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

  it.each(["missing", "different", "unverified", "unavailable"])(
    "waits for the receipt of changed content when it is %s", async (part) => {
      const adapter = publication();
      const changed = { ...listing(), listingVersion: 2 };
      adapter.readAnchor.mockResolvedValueOnce(changed);
      if (part === "missing") adapter.resolveDemosAnchorReceipt.mockResolvedValueOnce(null);
      if (part === "different") adapter.resolveDemosAnchorReceipt.mockResolvedValueOnce({
        logicalAddress: listingAddress(SELLER, "stored-result", 1), nativeAddress: LISTING_REF,
        writer: SELLER, contentHash: LISTING_HASH,
      });
      if (part === "unverified") adapter.verifyDemosAnchorReceipt.mockResolvedValueOnce(false);
      if (part === "unavailable") adapter.resolveDemosAnchorReceipt.mockRejectedValueOnce(new Error("unavailable"));
      await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
        status: "pending-retry", reasonCode: "pay-dem-listing-recheck-unavailable",
      });
      expect(adapter.resolveDemosAnchorReceipt.mock.calls).toEqual([[{
        logicalAddress: listingAddress(SELLER, "stored-result", 1), nativeAddress: LISTING_REF,
        writer: SELLER, contentHash: contentHash(changed),
      }]]);
      await expect(resolveAt(DEADLINE, {}, adapter)).resolves.toMatchObject({ jobId: JOB_ID });
    },
  );

  it.each(["signer", "signature", "changed signature", "canonical form", "marker receipt"])(
    "waits for an authenticated Listing and %s", async (part) => {
      const adapter = publication(part === "marker receipt");
      if (part === "signer") adapter.readAnchor.mockResolvedValueOnce({
        ...listing(), signature: { ...listing().signature, signer: BUYER },
      });
      if (part === "signature") adapter.readAnchor.mockResolvedValueOnce({
        ...listing(), signature: { ...listing().signature, value: "AA" },
      });
      if (part === "changed signature") adapter.readAnchor.mockResolvedValueOnce({
        ...listing(), listingVersion: 2, signature: { ...listing().signature, value: "AA" },
      });
      if (part === "canonical form") adapter.readAnchor.mockResolvedValueOnce({ ...listing(), extra: BigInt(1) });
      if (part === "marker receipt") adapter.verifyDemosAnchorReceipt.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await expect(resolveAt(DEADLINE, {}, adapter)).rejects.toMatchObject({
        status: "pending-retry", reasonCode: "pay-dem-listing-recheck-unavailable",
      });
      await expect(resolveAt(DEADLINE)).resolves.toMatchObject({ jobId: JOB_ID });
    },
  );

  it("ends at the Agreement deadline when the Listing read fails", async () => {
    let now = DEADLINE;
    const adapter = publication();
    adapter.readAnchor.mockImplementation(async () => {
      now += 1;
      throw new Error("unavailable");
    });
    await expect(resolveAt(() => now, {}, adapter)).rejects.toBeInstanceOf(DacsPayDemDeadlinePassedError);
    await expect(resolveAt(() => now, {}, adapter)).rejects.toBeInstanceOf(DacsPayDemDeadlinePassedError);
    expect(adapter.readAnchor).toHaveBeenCalledTimes(1);
  });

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
