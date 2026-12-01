import { describe, expect, expectTypeOf, test } from "vitest";

import {
  payDemSettleCore,
  type DemosNativeClient,
  type DemosTransferResult,
  type PayDemRail,
  type PayDemSettleCoreOptions,
  type X402PaywallPaymentRequirements,
  type X402PaywallSettlementResult,
} from "../../src/index.js";

const PAYER = "c3".repeat(32);
const TX_HASH = "12".repeat(32);

type HasStringIndex<T> = string extends keyof T ? true : false;

const requirements: X402PaywallPaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  asset: `0x${"33".repeat(20)}`,
  amount: "1",
  payTo: `0x${"22".repeat(20)}`,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};

describe("pay-dem capability brands (F-11)", () => {
  test("hand-rolled rails and clients are not factory capabilities", () => {
    type StructuralRail = {
      readonly address: string;
      settle: PayDemRail["settle"];
    };
    type StructuralClient = {
      address: string;
      transfer: DemosNativeClient["transfer"];
    };
    expectTypeOf<StructuralRail extends PayDemRail ? true : false>().toEqualTypeOf<false>();
    expectTypeOf<StructuralClient extends DemosNativeClient ? true : false>().toEqualTypeOf<false>();

    // @ts-expect-error hand-rolled rails are not createPayDemRail capabilities
    const rail: PayDemRail = {
      address: PAYER,
      settle: async () => {
        throw new Error("unused");
      },
    };
    // @ts-expect-error hand-rolled clients are not createPayDemRail capabilities
    const client: DemosNativeClient = {
      address: PAYER,
      transfer: async () => ({
        ok: true,
        execution: "executed",
        hash: TX_HASH,
      }),
    };
    expect(rail.address).toBe(PAYER);
    expect(client.address).toBe(PAYER);
  });

  test("DemosTransferResult success requires execution and failure forbids it", () => {
    expectTypeOf<Extract<DemosTransferResult, { ok: true }>["execution"]>()
      .toEqualTypeOf<"executed">();
    expectTypeOf<Extract<DemosTransferResult, { ok: false }>["execution"]>()
      .toEqualTypeOf<undefined>();

    const executed: DemosTransferResult = {
      ok: true,
      execution: "executed",
      hash: TX_HASH,
      state: "included",
      blockNumber: 1,
    };
    const failed: DemosTransferResult = {
      ok: false,
      hash: TX_HASH,
      state: "failed",
      message: "rejected",
    };
    expect(executed.execution).toBe("executed");
    expect(failed.ok).toBe(false);

    // @ts-expect-error ok:true requires execution: "executed"
    const missingExecution: DemosTransferResult = { ok: true, hash: TX_HASH };
    const attestedFailure: DemosTransferResult = {
      ok: false,
      hash: TX_HASH,
      // @ts-expect-error a failure must not attest execution
      execution: "executed",
    };
    expect(missingExecution.ok).toBe(true);
    expect(attestedFailure.ok).toBe(false);
  });

  test("payDemSettleCore takes named network and fence options", () => {
    expectTypeOf<Parameters<typeof payDemSettleCore>[2]>().toEqualTypeOf<
      Readonly<PayDemSettleCoreOptions> | undefined
    >();
  });
});

describe("x402 settlement result strictness (F-26)", () => {
  test("facilitator extras live on extra, not an index signature", () => {
    expectTypeOf<HasStringIndex<Extract<X402PaywallSettlementResult, { success: true }>>>()
      .toEqualTypeOf<false>();
    expectTypeOf<HasStringIndex<Extract<X402PaywallSettlementResult, { success: false }>>>()
      .toEqualTypeOf<false>();

    const settled: X402PaywallSettlementResult = {
      success: true,
      transaction: `0x${"ab".repeat(32)}`,
      network: "eip155:84532",
      headers: {},
      requirements,
      extra: { facilitatorId: "fac-1" },
    };
    const declined: X402PaywallSettlementResult = {
      success: false,
      transaction: "",
      network: "eip155:84532",
      errorReason: "insufficient_funds",
      headers: {},
      response: { status: 402, headers: {} },
      extra: { facilitatorId: "fac-1" },
    };
    expect(settled.extra).toEqual({ facilitatorId: "fac-1" });
    expect(declined.extra).toEqual({ facilitatorId: "fac-1" });

    const leaked: X402PaywallSettlementResult = {
      success: true,
      transaction: `0x${"ab".repeat(32)}`,
      network: "eip155:84532",
      headers: {},
      requirements,
      // @ts-expect-error facilitator extras belong on extra
      facilitatorId: "fac-1",
    };
    const failedLeak: X402PaywallSettlementResult = {
      success: false,
      transaction: "",
      network: "eip155:84532",
      errorReason: "insufficient_funds",
      headers: {},
      response: { status: 402, headers: {} },
      // @ts-expect-error facilitator extras belong on extra
      facilitatorId: "fac-1",
    };
    expect(leaked.success).toBe(true);
    expect(failedLeak.success).toBe(false);
  });
});
