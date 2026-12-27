import { expect, it } from "vitest";

import { createDacsWalletSpendDemosReaderV1 } from "../src/walletSpendDemosReader.js";
import {
  CONFIRMED_BLOCK, CONFIRMED_HASH, CONFIRMED_NONCE, demosPolicy, recordedTransaction,
} from "./helpers/walletSpendDemosNode.js";

it("observes the recorded debit only with the signature domain of the policy wallet's node", async () => {
  const calls: string[] = [];
  const replies: Record<string, unknown> = {
    getTransactionStatus: { state: "included", blockNumber: CONFIRMED_BLOCK },
    getTxByHash: recordedTransaction(CONFIRMED_HASH),
    getBlockByNumber: {
      number: CONFIRMED_BLOCK, status: "confirmed",
      content: { ordered_transactions: [CONFIRMED_HASH], timestamp: 1_791_649_650 },
    },
    getNetworkInfo: { forks: {} },
  };
  const reader = createDacsWalletSpendDemosReaderV1({
    policy: demosPolicy(),
    rpcUrl: "https://node.example/",
    fetch: async (_url, init) => {
      const { params } = JSON.parse(String(init?.body)) as { params: [{ message: string }] };
      const { message } = params[0];
      calls.push(message);
      return Response.json({ result: 200, response: replies[message] });
    },
  });
  const observe = () => reader.observeTransfer(CONFIRMED_HASH);
  expect((await observe()).observation.status).toBe("unavailable");
  replies.getNetworkInfo = { forks: { signatureDomain: { activated: false } } };
  expect((await observe()).observation).toMatchObject({
    status: "included", execution: "executed", nonce: CONFIRMED_NONCE, txHash: CONFIRMED_HASH,
  });
  expect(calls.filter(message => message === "getNetworkInfo")).toHaveLength(2);
});
