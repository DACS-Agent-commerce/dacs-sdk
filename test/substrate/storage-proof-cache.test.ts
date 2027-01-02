import assert from "node:assert/strict";
import { it } from "vitest";
import { proveNeverExecuted, type StorageWriteFateInput } from "../../src/substrate/storageWriteFate.js";

const id = (number: number) => number.toString(16).padStart(64, "0");
const ok = (response: unknown) => ({ result: 200, response, require_reply: false, extra: null });

it.each(["buyerPayment", "sellerWrite"] as const)(
  "checks a cached parent against the stricter %s list rules before using it", async mode => {
    const connection = {};
    const blocks: number[] = [];
    const interrupted = Object.assign(new Error("status unavailable"), { kind: "timeout" });
    const input: StorageWriteFateInput = {
      signedReference: 100, closingBlock: { number: 111, hash: id(111) },
      pins: { network: "demos-testnet", chainIdentity: id(1) },
      hash: id(500), address: id(600), nonce: 5, signal: new AbortController().signal,
      reads: {
        connection: async () => connection,
        failedMatches: () => false,
        async call(message, data) {
          if (message === "getNetworkInfo") return ok({
            nodeVersion: { version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false }, forks: { l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true } },
          });
          if (message === "getLastBlockNumber") return ok(127);
          if (message === "getTransactionStatus") throw interrupted;
          assert.equal(message, "getBlockByNumber");
          const number = Number(data.blockNumber);
          blocks.push(number);
          return ok({ number, status: "confirmed", hash: id(number), content: {
            previousHash: id(number - 1), ordered_transactions: number === 105 ? [id(700), id(700)] : [],
          } });
        },
      },
    };

    const legacy = { ...input.reads, call: async () => ok({
      nodeVersion: { version: "1.0.0-rc.33" }, forks: { l2psGate: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true } },
    }) };
    await assert.rejects(proveNeverExecuted({ ...input, reads: legacy }), { code: "storage_write_fate_unproven" });
    // A generic interrupted read may leave a cached parent but no verdict.
    await assert.rejects(proveNeverExecuted(input), error => error === interrupted);
    assert.ok(blocks.includes(105));
    blocks.length = 0;
    await assert.rejects(proveNeverExecuted({ ...input, [mode]: true }), {
      cause: new Error("block 105 lists a transaction twice"),
    });
    assert.ok(!blocks.includes(105));
  },
);
