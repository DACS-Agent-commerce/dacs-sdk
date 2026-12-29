import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "vitest";

import * as root from "../../src/index.js";
import {
  decodeDemosCommittedInclusion,
  readableDemosFailure,
  withoutDemosFailureText,
} from "../../src/internal/demosTransactionStatus.js";
import { observePayDemTransferCore } from "../../src/seller/payDemObserver.js";
import * as substrate from "../../src/substrate/index.js";

const BLOCK = 8;
const CODE = "TX_NONCE_INVALID_LOW";
const MESSAGE = "Invalid nonce edit. Expected 10, got 9";
const recorded = (blockNumber: number) => ({
  state: "failed", blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1,
});
const full = (blockNumber: number, code: unknown = CODE, message: unknown = MESSAGE) => ({ ...recorded(blockNumber), code, message });
const without = (member: string) => Object.fromEntries(Object.entries(full(BLOCK)).filter(([name]) => name !== member));

it("exports the failure text helper from the root and substrate entrypoints", () => {
  assert.equal(root.withoutDemosFailureText, withoutDemosFailureText);
  assert.equal(substrate.withoutDemosFailureText, withoutDemosFailureText);
});

it("keeps the failure text until the next block records the result and the node has checked that block", () => {
  for (const status of [
    { ...full(BLOCK), checkedThroughBlock: BLOCK, resultCommittedInBlock: null },
    { ...full(BLOCK), resultCommittedInBlock: null },
    { ...full(BLOCK), checkedThroughBlock: BLOCK },
    { ...full(BLOCK), resultCommittedInBlock: BLOCK },
    full(0),
    full(1.5),
    full(Number.MAX_SAFE_INTEGER),
  ]) {
    assert.equal(withoutDemosFailureText(status), status);
  }
  const later = { checkedThroughBlock: BLOCK + 2 };
  assert.deepEqual(withoutDemosFailureText({ ...full(BLOCK), ...later }), { ...recorded(BLOCK), ...later });
});

it("reports an unavailable payment observation for a failure with text and a null result block", async () => {
  const pending = { state: "failed", blockNumber: BLOCK, checkedThroughBlock: BLOCK, resultCommittedInBlock: null };
  let reads = 0;
  const read = async () => { reads++; return null; };
  const observe = (status: unknown) => observePayDemTransferCore("ab".repeat(32), {
    getTransactionStatus: async () => status,
    getTxByHash: read,
    getBlockByNumber: read,
  });
  assert.equal((await observe({ ...pending, code: CODE, message: MESSAGE })).status, "unavailable");
  assert.equal((await observe(pending)).status, "pending");
  assert.equal(reads, 0);
});

it("reads failure text only from the record's own code and message", () => {
  for (const status of [
    Object.assign(Object.create({ code: CODE }), without("code")),
    Object.assign(Object.create({ message: MESSAGE }), without("message")),
    Object.assign([], full(BLOCK)),
    Object.assign([], recorded(BLOCK)),
  ]) {
    assert.equal(withoutDemosFailureText(status), status);
    assert.equal(readableDemosFailure(status), false);
  }
});

it("reads the full failed status with the node's code and message once its block result is recorded", () => {
  for (const status of [full(BLOCK), full(BLOCK, "ANOTHER_CODE", "another text"), full(BLOCK, "", "")]) {
    assert.equal(readableDemosFailure(status), true);
  }
  for (const [label, status] of Object.entries({
    "no code": without("code"),
    "no message": without("message"),
    "no block": without("blockNumber"),
    "no checked block": without("checkedThroughBlock"),
    "no recorded result": without("resultCommittedInBlock"),
    "a code that is no text": full(BLOCK, 7),
    "a null code": full(BLOCK, null),
    "a message that is no text": full(BLOCK, CODE, { text: MESSAGE }),
    "one more member": { ...full(BLOCK), detail: "waiting" },
    "a result that is not recorded yet": { ...full(BLOCK), checkedThroughBlock: BLOCK, resultCommittedInBlock: null },
    "a result of another block": { ...full(BLOCK), resultCommittedInBlock: BLOCK + 2 },
  })) {
    assert.equal(readableDemosFailure(status), false, label);
  }
  assert.equal(decodeDemosCommittedInclusion({ ...full(BLOCK), state: "included" }), null);
});

it("observes a failed payment by its signed record and block, and passes on none of the node's text", async () => {
  const { reads } = JSON.parse(readFileSync(new URL(
    "./fixtures/demos-node-replies/transactions/native-payment.json", import.meta.url,
  ), "utf8"));
  const { getTxByHash: transaction, getBlockByNumber: block, getNetworkInfo } = reads;
  const observe = (status: unknown, bodyStatus = "failed") => observePayDemTransferCore(transaction.hash, {
    getTransactionStatus: async () => status,
    getTxByHash: async () => ({ ...transaction, status: bodyStatus }),
    getBlockByNumber: async () => block,
    getNetworkInfo: async () => getNetworkInfo,
  });
  const plain = await observe(recorded(transaction.blockNumber));
  assert.equal(plain.status, "failed");
  for (const text of [CODE, "ANOTHER_CODE"]) {
    const observed = await observe(full(transaction.blockNumber, text, MESSAGE));
    assert.deepEqual(observed, plain);
    assert.doesNotMatch(JSON.stringify(observed), /TX_NONCE|ANOTHER_CODE|Invalid nonce/);
  }
  assert.equal((await observe(full(transaction.blockNumber), "confirmed")).status, "unavailable");
});
