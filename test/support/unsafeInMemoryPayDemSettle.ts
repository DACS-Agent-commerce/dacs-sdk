import {
  payDemSettle as payDemSettleStrict,
} from "../../src/rails/payDem.js";

/**
 * Test-only process-local pay-DEM bridge. Production payDemSettle fails closed
 * unless it is given a durable SettlementLog. This wrapper sets the explicit
 * unsafe opt-in so existing harnesses can keep an in-memory store.
 */
export function unsafeInMemoryPayDemSettle(
  rail: Parameters<typeof payDemSettleStrict>[0],
  cfg?: Parameters<typeof payDemSettleStrict>[1],
  opts?: Parameters<typeof payDemSettleStrict>[2],
): ReturnType<typeof payDemSettleStrict> {
  return payDemSettleStrict(rail, cfg, {
    ...opts,
    unsafeAllowInMemorySettlementLog: true,
  });
}
