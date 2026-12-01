import type { DemosNativeClient, PayDemRail } from "../../src/rails/payDem.js";

/**
 * Test double for a rail. Production code must call `createPayDemRail`; this
 * assertion is explicit and does not make a structural object a `PayDemRail`.
 */
export function asPayDemRail(rail: {
  readonly address: string;
  settle: PayDemRail["settle"];
}): PayDemRail {
  return rail as PayDemRail;
}

/**
 * Test double for the factory client. `payDemSettleCore` still refuses it at
 * runtime unless the execution-authority mock is installed.
 */
export function asDemosNativeClient<T extends {
  address: string;
  transfer: DemosNativeClient["transfer"];
}>(client: T): DemosNativeClient & T {
  return client as DemosNativeClient & T;
}
