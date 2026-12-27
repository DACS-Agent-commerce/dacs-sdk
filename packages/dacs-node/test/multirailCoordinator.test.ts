import { describe, expect, it, vi } from "vitest";

import {
  FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  FIXED_PRICE_X402_COMMERCE_PROFILE,
  FIXED_PRICE_X402_REGISTRY_INDEX_REF,
  FIXED_PRICE_X402_STANDARD_REVISION,
  createFixedPricePayDemBuyerCoordinator,
  createFixedPriceX402BuyerCoordinator,
  createInMemoryFixedPricePayDemCoordinatorStore,
  createInMemoryFixedPriceX402CoordinatorStore,
  type FixedPricePayDemCommerceCoordinator,
  type FixedPricePayDemOrderInput,
  type FixedPriceX402CommerceCoordinator,
  type FixedPriceX402EffectFence,
  type FixedPriceX402OrderInput,
  type FixedPriceX402TrackOperationResult,
} from "@kynesyslabs/dacs/commerce";

import {
  createDacsFixedPricePayDemRoleOrderV1,
  createDacsFixedPriceX402RoleOrderV1,
} from "../src/liveOrder.js";
import {
  createDacsLiveMultirailCoordinatorV1,
  type DacsLiveCommerceRailProfileV1,
} from "../src/multirailCoordinator.js";

const JOB = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const BUYER = "did:example:multirail-buyer";
const SELLER = "did:example:multirail-seller";

function buyerX402Order(jobId = JOB): Readonly<FixedPriceX402OrderInput> {
  return createDacsFixedPriceX402RoleOrderV1({
    role: "buyer",
    jobId,
    buyer: BUYER,
    seller: SELLER,
    protocol: {
      commerceProfile: FIXED_PRICE_X402_COMMERCE_PROFILE,
      standardRevision: FIXED_PRICE_X402_STANDARD_REVISION,
      phase: "pay-x402",
      orchestratorTopology: "seller-as-phase-orchestrator-v1",
      orchestrator: SELLER,
      rail: {
        registryIndexRef: FIXED_PRICE_X402_REGISTRY_INDEX_REF,
        registryIndexHash: "1".repeat(64),
        railDefinitionRef: "dacs4:rail:x402%3Amultirail:1",
        railDefinitionHash: "2".repeat(64),
        railId: "x402:multirail",
        railVersion: 1,
        railType: "x402",
        phaseHandler: "pay-x402",
        network: "eip155:84532",
        availability: "live",
      },
    },
  });
}

function buyerPayDemOrder(jobId = JOB): Readonly<FixedPricePayDemOrderInput> {
  return createDacsFixedPricePayDemRoleOrderV1({
    role: "buyer",
    jobId,
    buyer: BUYER,
    seller: SELLER,
    protocol: {
      commerceProfile: FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
      standardRevision: FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
      phase: "pay-dem",
      orchestratorTopology: "seller-as-phase-orchestrator-v1",
      orchestrator: SELLER,
      rail: {
        registryIndexRef: FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
        registryIndexHash: "3".repeat(64),
        railDefinitionRef: "dacs4:rail:demos-native%3ADEM:1",
        railDefinitionHash: "4".repeat(64),
        railId: "demos-native:DEM",
        railVersion: 1,
        railType: "demos-native",
        phaseHandler: "pay-dem",
        network: "demos",
        availability: "live",
      },
    },
  });
}

function buyerOperations(
  profile: DacsLiveCommerceRailProfileV1,
  payments: DacsLiveCommerceRailProfileV1[],
) {
  const finalOperation = (track: string) =>
    async ({ fence }: Readonly<{ fence: Readonly<FixedPriceX402EffectFence> }>):
      Promise<FixedPriceX402TrackOperationResult> => {
      await fence.assertCurrent();
      if (track === "payment") payments.push(profile);
      return {
        status: "final",
        outcome: "success",
        reference: `${profile}:${track}:${fence.jobId}`,
      };
    };
  return {
    agreement: finalOperation("agreement"),
    payment: finalOperation("payment"),
    "payment-evidence": finalOperation("payment-evidence"),
    "buyer-received": finalOperation("buyer-received"),
    audit: finalOperation("audit"),
  };
}

function order(
  phase: "pay-x402" | "pay-dem",
  jobId = JOB,
): FixedPriceX402OrderInput | FixedPricePayDemOrderInput {
  return {
    jobId,
    protocol: { phase },
  } as FixedPriceX402OrderInput | FixedPricePayDemOrderInput;
}

function fake(profile: DacsLiveCommerceRailProfileV1) {
  const statuses = new Map<string, unknown>();
  const reports = [{
    jobId: `${profile}-job`,
    track: "payment",
    status: "processed",
  }];
  const value = {
    role: "buyer" as const,
    startOrder: vi.fn(async (input: { jobId: string }) => {
      const status = { jobId: input.jobId, profile };
      statuses.set(input.jobId, status);
      return status;
    }),
    getOrderStatus: vi.fn(async (jobId: string) => statuses.get(jobId) ?? null),
    runPending: vi.fn(async (input: { cursor?: string; limit?: number }) => ({
      items: reports.slice(0, input.limit),
      ...(input.cursor === "page-two" ? {} : { nextCursor: "page-two" }),
    })),
    resumePendingOrders: vi.fn(async (input: { cursor?: string; limit?: number }) => ({
      items: reports.slice(0, input.limit),
      ...(input.cursor === "page-two" ? {} : { nextCursor: "page-two" }),
    })),
    repairTrack: vi.fn(async (input: { jobId: string }) => statuses.get(input.jobId)),
  };
  return { value, statuses };
}

describe("live multirail coordinator", () => {
  it("selects exactly one coordinator before Agreement and never falls back", async () => {
    const x402 = fake("x402");
    const payDem = fake("pay-dem");
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      x402: x402.value as unknown as FixedPriceX402CommerceCoordinator,
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    await coordinator.startOrder(order("pay-dem"));

    expect(payDem.value.startOrder).toHaveBeenCalledOnce();
    expect(x402.value.startOrder).not.toHaveBeenCalled();
    await expect(coordinator.getOrderStatus(JOB)).resolves.toMatchObject({
      jobId: JOB,
      profile: "pay-dem",
    });
    await expect(coordinator.startOrder(order("pay-x402"))).rejects.toMatchObject({
      reasonCode: "multirail-job-profile-conflict",
    });
    expect(x402.value.startOrder).not.toHaveBeenCalled();
  });

  it("rejects an order whose selected rail profile is disabled", async () => {
    const payDem = fake("pay-dem");
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    await expect(coordinator.startOrder(order("pay-x402"))).rejects.toMatchObject({
      reasonCode: "multirail-profile-disabled",
    });
    expect(payDem.value.startOrder).not.toHaveBeenCalled();
  });

  it("paginates both stores without exceeding the caller's batch limit", async () => {
    const x402 = fake("x402");
    const payDem = fake("pay-dem");
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      x402: x402.value as unknown as FixedPriceX402CommerceCoordinator,
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    const first = await coordinator.resumePendingOrders({ limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(x402.value.resumePendingOrders).toHaveBeenCalledWith({ limit: 1 });
    expect(payDem.value.resumePendingOrders).toHaveBeenCalledWith({ limit: 1 });

    const second = await coordinator.resumePendingOrders({
      cursor: first.nextCursor,
      limit: 2,
    });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    expect(x402.value.resumePendingOrders).toHaveBeenLastCalledWith({
      cursor: "page-two",
      limit: 1,
    });
  });

  it("alternates enabled profiles when a worker batch contains one item", async () => {
    const x402 = fake("x402");
    const payDem = fake("pay-dem");
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      x402: x402.value as unknown as FixedPriceX402CommerceCoordinator,
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    await coordinator.runPending({ limit: 1 });
    await coordinator.runPending({ limit: 1 });

    expect(x402.value.runPending).toHaveBeenCalledOnce();
    expect(payDem.value.runPending).toHaveBeenCalledOnce();
  });

  it("fails closed if one job identity exists in both profile stores", async () => {
    const x402 = fake("x402");
    const payDem = fake("pay-dem");
    x402.statuses.set(JOB, { jobId: JOB, profile: "x402" });
    payDem.statuses.set(JOB, { jobId: JOB, profile: "pay-dem" });
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      x402: x402.value as unknown as FixedPriceX402CommerceCoordinator,
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    await expect(coordinator.getOrderStatus(JOB)).rejects.toMatchObject({
      reasonCode: "multirail-job-identity-conflict",
    });
  });

  it(
    "admits one rail and runs one payment when two starts race over independent stores",
    async () => {
      const payments: DacsLiveCommerceRailProfileV1[] = [];
      const x402 = createFixedPriceX402BuyerCoordinator({
        store: createInMemoryFixedPriceX402CoordinatorStore({ now: () => 1_000 }),
        workerId: "buyer-x402-worker",
        operations: buyerOperations("x402", payments),
      });
      const payDem = createFixedPricePayDemBuyerCoordinator({
        store: createInMemoryFixedPricePayDemCoordinatorStore({ now: () => 1_000 }),
        workerId: "buyer-pay-dem-worker",
        operations: buyerOperations("pay-dem", payments),
      });
      const coordinator = createDacsLiveMultirailCoordinatorV1({
        role: "buyer",
        x402,
        payDem,
      });

      const results = await Promise.allSettled([
        coordinator.startOrder(buyerX402Order()),
        coordinator.startOrder(buyerPayDemOrder()),
      ]);
      const page = await coordinator.runPending({ limit: 10 });

      expect(payments).toHaveLength(1);
      expect(page.items.filter((item) => item.track === "payment")).toHaveLength(1);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { reasonCode: "multirail-job-profile-conflict" },
      });
      const statuses = await Promise.all([
        x402.getOrderStatus(JOB),
        payDem.getOrderStatus(JOB),
      ]);
      expect(statuses.filter((status) => status !== null)).toHaveLength(1);
      await expect(coordinator.getOrderStatus(JOB)).resolves.toMatchObject({
        jobId: JOB,
        milestone: "actor-audit-final",
      });
    },
  );

  it("admits the other rail when the earlier start of the same job failed", async () => {
    const x402 = fake("x402");
    const payDem = fake("pay-dem");
    let failFirstStart: (error: Error) => void = () => undefined;
    x402.value.startOrder.mockImplementationOnce(() =>
      new Promise((_resolve, reject) => {
        failFirstStart = reject;
      }));
    const coordinator = createDacsLiveMultirailCoordinatorV1({
      role: "buyer",
      x402: x402.value as unknown as FixedPriceX402CommerceCoordinator,
      payDem: payDem.value as unknown as FixedPricePayDemCommerceCoordinator,
    });

    const first = coordinator.startOrder(order("pay-x402"));
    const second = coordinator.startOrder(order("pay-dem"));
    await vi.waitFor(() => expect(x402.value.startOrder).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(payDem.value.startOrder).not.toHaveBeenCalled();

    failFirstStart(new Error("rail start failed"));

    await expect(first).rejects.toThrow("rail start failed");
    await expect(second).resolves.toMatchObject({ jobId: JOB, profile: "pay-dem" });
    expect(payDem.value.startOrder).toHaveBeenCalledOnce();
  });

});
