import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "vitest";
import { decodeDemosCommittedInclusion, readableDemosFailure } from "../../src/internal/demosTransactionStatus.js";
import { createPayDemSellerObserver, observePayDemTransferCore } from "../../src/seller/payDemObserver.js";

const included = { state: "included", blockNumber: 8, checkedThroughBlock: 9, resultCommittedInBlock: 9 };
const failed = { ...included, state: "failed" };
const { reads } = JSON.parse(readFileSync(new URL(
  "./fixtures/demos-node-replies/transactions/native-payment.json", import.meta.url,
), "utf8"));
const transaction = { ...reads.getTxByHash, status: failed.state, blockNumber: failed.blockNumber };
const block = { ...reads.getBlockByNumber, number: failed.blockNumber };
const observe = async (status: unknown) => (await observePayDemTransferCore(transaction.hash, {
  getTransactionStatus: async () => status,
  getTxByHash: async () => transaction,
  getBlockByNumber: async () => block,
  getNetworkInfo: async () => reads.getNetworkInfo,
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
    const calls: string[] = [];
    const replies: Record<string, unknown> = {
      getTransactionStatus: failed, getTxByHash: transaction, getBlockByNumber: block, getNetworkInfo: reads.getNetworkInfo,
    };
    const observer = createPayDemSellerObserver({
      rpc: "https://node.invalid",
      fetchImpl: async (_url, init) => {
        const { message } = JSON.parse(String(init?.body)).params[0];
        calls.push(message);
        return Response.json({ result: 200, response: replies[message], extra: null, require_reply: requireReply });
      },
    });
    const answer = await observer.observeDemosTransfer(transaction.hash);
    assert.equal(answer.status, expected);
    assert.deepEqual(calls, requireReply ? ["getTransactionStatus"]
      : ["getTransactionStatus", "getTxByHash", "getBlockByNumber", "getNetworkInfo"]);
  }
});
