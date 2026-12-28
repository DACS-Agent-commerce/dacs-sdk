import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "vitest";

import { observePayDemTransferCore } from "../../src/seller/payDemObserver.js";
import { createPayDemSellerObserver } from "../../src/seller/payDemObserverReadOnly.js";
import { nodeTransactionAnswer } from "../helpers/node-transaction-answer.mjs";
import { payDemSigner } from "../support/payDemSigner.js";

type Transaction = {
  hash: string;
  blockNumber: number;
  status: string;
  content: {
    type: string;
    nonce: number | string;
    from_ed25519_address: string;
    to: string;
    amount: string | number;
    data: [string, { args: [string, string] }];
    reference_block?: number;
  };
  attrs: { reference_block: number };
  signature?: { type: string; data: string };
};
type Reads = {
  getTransactionStatus: unknown;
  getTxByHash: Transaction;
  getBlockByNumber: { number: number; content: { timestamp?: number } };
  getNetworkInfo: unknown;
};

function recording(file: string): unknown {
  return JSON.parse(readFileSync(new URL(
    `../substrate/fixtures/demos-node-replies/transactions/${file}.json`, import.meta.url,
  ), "utf8"));
}

const bare = (recording("native-payment") as { reads: Reads }).reads;
const active = recording("chain-id-signed") as { getNetworkInfo: unknown; reads: Record<string, Reads> };
const tagged = Object.values(active.reads).find((row) => row.getTxByHash.content.type === "native")!;
const domain = (activationHeight: number, chainId = 1337) => ({
  chainId, forks: { signatureDomain: { activated: true, activationHeight } },
});

function payment(source: Reads) {
  const reads = structuredClone(source);
  const transaction = reads.getTxByHash;
  if (source === tagged) {
    reads.getNetworkInfo = active.getNetworkInfo;
    // The recording keeps only the transaction list of this block.
    reads.getBlockByNumber.content.timestamp = 1_798_034_094;
  }
  const observer = createPayDemSellerObserver({
    rpc: "https://node.example",
    fetchImpl: async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { params: [{ message: keyof Reads }] };
      return Response.json({ result: 200, response: reads[request.params[0].message] });
    },
  });
  assert.deepEqual(Object.keys(observer), ["observeDemosTransfer"]);
  // Return the exact fixture copy supplied to the reader only for an included observation.
  async function verifiedTransaction(hash: string, value: unknown, blockNumber: number) {
    const body = structuredClone(value);
    const result = await observePayDemTransferCore(hash, {
      getNetworkInfo: async () => reads.getNetworkInfo,
      getTransactionStatus: async () => ({ state: "included", blockNumber }),
      getTxByHash: async () => body,
      getBlockByNumber: async () => ({
        number: blockNumber, status: "confirmed", content: { timestamp: 1, ordered_transactions: [hash] },
      }),
    });
    return result.status === "included" ? body : null;
  }
  return { reads, transaction, verifiedTransaction, observe: () => observer.observeDemosTransfer(transaction.hash) };
}

for (const [label, source] of [["bare hash", bare], ["chain ID", tagged]] as const) {
  it(`observes the recorded payment signed with the ${label}`, async () => {
    const { transaction, observe } = payment(source);
    const observed = await observe();
    assert.equal(observed.status, "included");
    assert.equal(observed.execution, "executed");
    assert.equal(observed.txHash, transaction.hash);
    assert.equal(observed.payer, transaction.content.from_ed25519_address.slice(2));
    assert.equal(observed.payee, transaction.content.to.slice(2));
    assert.equal(observed.nonce, Number(transaction.content.nonce));
    assert.equal(observed.amountOs, "1000000000");
  });
}

it("reports a failed transfer from its signed record in a confirmed block", async () => {
  for (const source of [bare, tagged]) {
    const { transaction, reads, observe } = payment(source);
    const { blockNumber } = transaction;
    for (const state of ["failed", "rejected"]) {
      reads.getTransactionStatus = { state, blockNumber };
      transaction.status = "failed";
      assert.equal((await observe()).status, "failed");
      transaction.status = "confirmed";
      assert.equal((await observe()).status, "unavailable");
    }
  }
});

it("waits for the signed failed transaction and the block that records its result", async () => {
  const { transaction, reads, observe } = payment(tagged);
  const { blockNumber } = transaction;
  transaction.status = "failed";
  reads.getTransactionStatus = { state: "failed", blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null };
  assert.equal((await observe()).status, "pending");
  reads.getTransactionStatus = { state: "failed", blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 };
  assert.equal((await observe()).status, "failed");
  const block = reads.getBlockByNumber;
  reads.getBlockByNumber = { ...block, content: {} };
  assert.equal((await observe()).status, "unavailable");
  reads.getBlockByNumber = block;
  transaction.content.nonce = "123456789";
  assert.equal((await observe()).status, "unavailable");
  transaction.content.nonce = tagged.getTxByHash.content.nonce;
  delete transaction.signature;
  assert.equal((await observe()).status, "unavailable");
});

function* changedLeaves(value: unknown, path = ""): Generator<[string, unknown]> {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      for (const [name, changed] of changedLeaves(child, path ? `${path}.${key}` : key)) {
        const copy = Array.isArray(value) ? value.slice() : { ...value };
        yield [name, Object.assign(copy, { [key]: changed })];
      }
    }
  } else if (typeof value === "number") yield [path, value + 1];
  else if (typeof value === "boolean") yield [path, !value];
  else if (typeof value === "string" && /^\d+$/.test(value)) yield [path, String(BigInt(value) + 1n)];
  else if (typeof value === "string" && value) yield [path, value.slice(0, -1) + (value.endsWith("0") ? "1" : "0")];
  else yield [path, "1".repeat(64)];
}

for (const [file, source] of [["native-payment", bare], ["chain-id-signed", tagged]] as const) {
  const { content, hash, signature, attrs } = source.getTxByHash;
  const signed = { content, hash, signature, ...(Object.hasOwn(content, "reference_block") ? {} : { attrs }) };
  for (const [path, patch] of changedLeaves(signed)) {
    it(`requires the recorded ${path} for inclusion of ${file}.json`, async () => {
      const { reads, transaction, observe } = payment(source);
      reads.getTxByHash = Object.assign({}, transaction, patch);
      assert.notEqual((await observe()).status, "included");
    });
  }
}

it("uses the bare hash before activation and the chain ID from the activation block", async () => {
  for (const source of [bare, tagged]) {
    const { reads, transaction, observe } = payment(source);
    reads.getNetworkInfo = domain(transaction.blockNumber + Number(source === tagged));
    assert.equal((await observe()).status, "unavailable");
    reads.getNetworkInfo = domain(transaction.blockNumber + Number(source === bare));
    assert.equal((await observe()).status, "included");
  }
});

const changes: [string, (reads: Reads) => void][] = [
  ["a different nonce", ({ getTxByHash: tx }) => { tx.content.nonce = 21; }],
  ["a different transaction type", ({ getTxByHash: tx }) => { tx.content.type = "storageProgram"; }],
  ["an extra content member", ({ getTxByHash: tx }) => { Object.assign(tx.content, { extra: true }); }],
  ["a different payer", ({ getTxByHash: tx }) => { tx.content.from_ed25519_address = bare.getTxByHash.content.from_ed25519_address; }],
  ["a different recipient", ({ getTxByHash: tx }) => { tx.content.to = tx.content.from_ed25519_address; }],
  ["a different send recipient", ({ getTxByHash: tx }) => { tx.content.data[1].args[0] = tx.content.from_ed25519_address; }],
  ["a different amount", ({ getTxByHash: tx }) => { tx.content.amount = "1000000001"; }],
  ["a different send amount", ({ getTxByHash: tx }) => { tx.content.data[1].args[1] = "1000000001"; }],
  ["a different reference block", ({ getTxByHash: tx }) => { tx.content.reference_block = tx.blockNumber; }],
  ["an additional memo", ({ getTxByHash: tx }) => { Object.assign(tx.content, { memo: "order" }); }],
  ["a block behind the reported height", ({ getBlockByNumber: block }) => { block.number -= 1; }],
  ["a failed status alone", (reads) => { reads.getTransactionStatus = { state: "failed" }; }],
  ["a rejected status alone", (reads) => { reads.getTransactionStatus = { state: "rejected" }; }],
  ["an unreadable signature", ({ getTxByHash: tx }) => { tx.signature = { type: "ed25519", data: "01" }; }],
  ["a signature in the alternate slot only", ({ getTxByHash: tx }) => {
    Object.assign(tx, { ed25519_signature: tx.signature!.data, signature: { type: "other", data: "01" } });
  }],
  ["a missing signature", ({ getTxByHash: tx }) => { delete tx.signature; }],
  ["another payment's signature", ({ getTxByHash: tx }) => { tx.signature = bare.getTxByHash.signature; }],
  ["a failed body without a signature", ({ getTxByHash: tx }) => { tx.status = "failed"; delete tx.signature; }],
  ["another chain ID", (reads) => { reads.getNetworkInfo = domain(0, 1338); }],
  ["an unreadable signature domain", (reads) => { reads.getNetworkInfo = {}; }],
];

for (const [label, change] of changes) {
  it(`leaves the payment open with ${label} and accepts a subsequent signed answer`, async () => {
    const { reads, observe } = payment(tagged);
    const original = structuredClone(reads);
    change(reads);
    assert.equal((await observe()).status, "unavailable");
    Object.assign(reads, original);
    assert.equal((await observe()).status, "included");
  });
}

it("verifies the same signed transfer when the node reverses the content field order", async () => {
  for (const source of [bare, tagged]) {
    const { transaction, observe } = payment(source);
    const expected = await observe();
    assert.equal(expected.status, "included");
    const reversed = Object.fromEntries(Object.entries(transaction.content).reverse());
    Object.assign(transaction, { content: reversed });
    assert.deepEqual(await observe(), expected);
  }
});

it("checks an older payment against an explicit domain and leaves an unknown domain open", async () => {
  const recorded = JSON.parse(readFileSync(new URL("../fixtures/demos-node2-records.json", import.meta.url), "utf8")) as {
    getTxByHash: Record<string, { response: Transaction }>;
    source: { networkInfoEnvelope: { response: unknown } };
  };
  const tx = Object.values(recorded.getTxByHash).find(({ response }) => response.status === "confirmed")!.response;
  const { verifiedTransaction, reads } = payment(bare);
  reads.getNetworkInfo = recorded.source.networkInfoEnvelope.response;
  assert.equal(await verifiedTransaction(tx.hash, tx, tx.blockNumber), null);
  reads.getNetworkInfo = domain(tx.blockNumber + 1);
  assert.deepEqual(await verifiedTransaction(tx.hash, tx, tx.blockNumber), tx);
});

it("checks the requested hash, block and owner signature on the exact returned copy", async () => {
  const { verifiedTransaction, transaction: tx } = payment(tagged);
  const { hash, blockNumber } = tx;
  assert.equal(await verifiedTransaction(bare.getTxByHash.hash, tx, blockNumber), null);
  assert.equal(await verifiedTransaction(hash, tx, blockNumber + 1), null);
  const pending = verifiedTransaction(hash, tx, blockNumber);
  tx.content.nonce = 12;
  assert.deepEqual(await pending, tagged.getTxByHash);
  assert.equal(await verifiedTransaction(hash, tx, blockNumber), null);
});

it("checks a projected wallet approval with its reference block beside the content", async () => {
  const { transaction: tx, verifiedTransaction } = payment(tagged);
  const projected = nodeTransactionAnswer({ ...tx, signature: tx.signature }, { blockNumber: tx.blockNumber });
  assert.deepEqual(await verifiedTransaction(tx.hash, projected, tx.blockNumber), projected);
  projected.attrs.reference_block = 123;
  assert.equal(await verifiedTransaction(tx.hash, projected, tx.blockNumber), null);
});

it("reads the signed OS amount when the node projects it in whole DEM", async () => {
  const { transaction, observe } = payment(bare);
  Object.assign(transaction.content, { amount: 1 });
  const result = await observe();
  assert.equal(result.status, "included");
  assert.equal(result.amountOs, "1000000000");
});

it("reserves the activation window for manual review of an owner's hash-only payment", async () => {
  for (const distance of [0, 49, 50, 51]) {
    const { reads, transaction, observe } = payment(bare);
    reads.getNetworkInfo = domain(transaction.blockNumber - distance);
    const result = await observe();
    assert.equal(result.status, "unavailable");
    assert.equal(result.code, distance <= 50 ? "hash-only-signature" : undefined);
    transaction.signature = tagged.getTxByHash.signature!;
    const changed = await observe();
    assert.equal(changed.status, "unavailable");
    assert.equal(changed.code, undefined);
  }
});

function hashOnlySend(activationHeight: number, blockNumber: number, arity = 2, status = "confirmed") {
  const buyer = payDemSigner(), from = buyer.address, to = "bb".repeat(32);
  const payment = buyer.payment({
    type: "native", from, from_ed25519_address: from, to, amount: "1", nonce: 1,
    data: ["native", { nativeOperation: "send", args: [to, "1", "extra"].slice(0, arity) }],
  });
  return observePayDemTransferCore(payment.hash, {
    getNetworkInfo: async () => domain(activationHeight),
    getTransactionStatus: async () => ({ state: "included", blockNumber }),
    getTxByHash: async () => ({ ...payment, status, blockNumber }),
    getBlockByNumber: async () => ({
      number: blockNumber, status: "confirmed", content: { timestamp: 5, ordered_transactions: [payment.hash] },
    }),
  });
}

it("requires a pre-activation signing period for hash-only review", async () => {
  for (const height of [0, 1, 50]) {
    const result = await hashOnlySend(0, height);
    assert.equal(result.status, "unavailable");
    assert.equal(result.code, undefined);
  }
  const eligible = await hashOnlySend(1, 51);
  assert.equal(eligible.status, "unavailable");
  assert.equal(eligible.code, "hash-only-signature");
});

it("recognizes the recipient of a hash-only send with or without its amount", async () => {
  for (const arity of [0, 1, 2, 3]) {
    const result = await hashOnlySend(1, 51, arity);
    assert.equal(result.status, "unavailable");
    assert.equal(result.code, arity === 1 || arity === 2 ? "hash-only-signature" : undefined);
  }
});

it("reserves hash-only review for confirmed transaction bodies", async () => {
  for (const status of ["included", "finalized", "failed"]) {
    const result = await hashOnlySend(1, 1, 2, status);
    assert.equal(result.status, "unavailable");
    assert.equal(result.code, undefined);
  }
});
