import assert from "node:assert/strict";
import { it } from "vitest";
import { decodeDemosCommittedInclusion, readableDemosFailure } from "../../src/internal/demosTransactionStatus.js";
import { createPayDemSellerObserver, observePayDemTransferCore } from "../../src/seller/payDemObserver.js";

const included = { state: "included", blockNumber: 8, checkedThroughBlock: 9, resultCommittedInBlock: 9 };
const failed = { ...included, state: "failed" };
const observe = async (status: unknown) => (await observePayDemTransferCore("a".repeat(64), {
  getTransactionStatus: async () => status,
  getTxByHash: async () => assert.fail("unexpected body read"),
  getBlockByNumber: async () => assert.fail("unexpected block read"),
})).status;

it("waits for the recorded block result and accepts a known completed result", async () => {
  const pending = { ...included, checkedThroughBlock: 8, resultCommittedInBlock: null };
  assert.deepEqual(decodeDemosCommittedInclusion(pending), { state: "pending", blockNumber: 8 });
  assert.deepEqual(decodeDemosCommittedInclusion(included), { state: "committed", blockNumber: 8 });
  assert.equal(await observe(pending), "pending");
  assert.equal(await observe(failed), "failed");
  assert.equal(await observe({ state: "unknown" }), "not-found");
});

it("leaves a transfer undecided for each unreadable status", async () => {
  for (const status of [
    { ...failed, detail: "waiting" },
    { ...failed, checkedThroughBlock: 8 },
    { ...failed, resultCommittedInBlock: null },
    { ...failed, resultCommittedInBlock: 10 },
    { ...failed, blockNumber: "8" },
    { ...included, detail: "waiting" },
    { state: "unknown", checkedThroughBlock: -1 },
    { state: "unknown", resultCommittedInBlock: 9 },
    { state: "not_found", extra: true },
    { result: 200, response: failed, extra: null, require_reply: true },
  ]) {
    assert.equal(readableDemosFailure(status), false);
    assert.equal(await observe(status), "unavailable");
  }
});

it("checks the status envelope before the seller reads a failed transfer", async () => {
  for (const [requireReply, expected] of [[true, "unavailable"], [false, "failed"]] as const) {
    let calls = 0;
    const observer = createPayDemSellerObserver({
      rpc: "https://node.invalid",
      fetchImpl: async () => {
        calls++;
        return Response.json({ result: 200, response: failed, extra: null, require_reply: requireReply });
      },
    });
    const answer = await observer.observeDemosTransfer("a".repeat(64));
    assert.equal(answer.status, expected);
    assert.equal(calls, 1);
  }
});
