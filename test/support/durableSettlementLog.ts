import {
  createInMemorySettlementLog,
  type SettlementLog,
} from "../../src/rails/idempotency.js";

/**
 * Process-local log marked durable so tests can share one record across two
 * bridge instances (a simulated restart). Production code never does this;
 * a real durable log must survive the process.
 */
export function durableSettlementLog(): SettlementLog {
  const log = createInMemorySettlementLog();
  return Object.assign(log, { durability: "durable" as const });
}
