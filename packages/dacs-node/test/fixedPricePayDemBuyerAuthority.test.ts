import { describe, expect, it, vi } from "vitest";

import { contentHash } from "@kynesyslabs/dacs/canonical";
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

/** Resolves the payment authority of one order at this time of the buyer's database. */
function resolveAt(readTime: number, order: Readonly<Record<string, unknown>> = {}) {
  const artifact = signedAgreement(JOB_ID, DEADLINE);
  loaded.agreement = { artifact, agreementHash: contentHash(artifact) };
  loaded.application = {
    listingRef: "stor-test-listing", requestHash: REQUEST_HASH,
    listing: {
      pipeline: [{ kind: "vet" }, { kind: "agree" }, { kind: "pay-dem" }, { kind: "deliver" }],
      acceptedRails: [{ ...RAIL, parameters: { network: "demos", payTo: DEMOS_PAYEE } }],
    },
  };
  const effectId = `purchase:${JOB_ID}:${REQUEST_HASH}`;
  const plan = createDacsGuardedPayDemPurchasePlanV1({
    effectId, jobId: JOB_ID, listingRef: "stor-test-listing", requestHash: REQUEST_HASH,
    buyerAuthority: BUYER, sellerAuthority: SELLER, payer: DEMOS_PAYER, payee: DEMOS_PAYEE,
    railId: RAIL.railId, serviceAmount: "1", maximumServiceAmount: "1", maximumTotalDebitDem: "2",
    maximumDemosStorageWriteFeeDem: { buyer: "1", seller: "1" },
  });
  const { resolveAuthority } = createDacsFixedPricePayDemBuyerPaymentV1({
    context: {
      role: "buyer", authority: BUYER, peerAuthority: SELLER,
      demos: { payDem: { rail: { address: `0x${DEMOS_PAYER}` } } },
      database: {
        readTime: () => readTime,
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
