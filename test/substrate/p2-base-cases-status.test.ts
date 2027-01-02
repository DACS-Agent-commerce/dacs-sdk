import { expect, it } from "vitest";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import { nodeInclusionForms } from "../helpers/node-transaction-answer.mjs";

it("takes no inclusion and no failure from an array and goes on waiting on pending and unknown", { timeout: 30_000 }, async () => {
  const adapter = new DemosAdapter({ rpc: "https://node.invalid" });
  await adapter.initialize();
  const hash = "ab".repeat(32);
  const [included] = nodeInclusionForms(5).withoutResult;
  const answers = [{ state: "pending" }, { state: "unknown" }, included, { state: "failed", blockNumber: 5 }];

  for (const fields of answers) {
    Object.assign(adapter.raw, {
      nodeCall: async () => Object.assign([], fields),
      getTxByHash: async () => null,
    });
    const ctx = adapter["newContext"]("status", 1_000, 1);
    const { status } = await adapter["readWriteOutcome"](hash, ctx);
    const waits = fields?.state === "pending" || fields?.state === "unknown";
    expect.soft(status, String(fields?.state)).toEqual({ state: waits ? fields.state : "unrecognised" });
  }
});
