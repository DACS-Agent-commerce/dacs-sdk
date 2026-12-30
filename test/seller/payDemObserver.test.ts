import { describe, expect, it, vi } from "vitest";

import {
  createPayDemSellerObserver,
  observePayDemTransferCore,
  type PayDemObservationClient,
} from "../../src/seller/index.js";
import { readNativeSendAmount, type NativeSendAmount } from "../../src/seller/payDemObserverReadOnly.js";
import { nodeInclusionForms, unreadableInclusions } from "../helpers/node-transaction-answer.mjs";
import { nativeSendEdits } from "../support/payDemEdits.js";
import { getNetworkInfo, payDemSigner } from "../support/payDemSigner.js";

const payer = payDemSigner();
const PAYER = payer.address;
const PAYEE = "22".repeat(32);
const BLOCK_NUMBER = 91_452;
const BLOCK_TIMESTAMP_SECONDS = 1_786_694_557;

function includedFixture(amount: string | number = "2398") {
  const payment = payer.payment({
    type: "native",
    nonce: "7",
    from: `0x${PAYER}`,
    from_ed25519_address: `0x${PAYER}`,
    to: PAYEE,
    amount,
    gcr_edits: nativeSendEdits({ payer: PAYER, payee: PAYEE, amount: String(amount) }),
    timestamp: BLOCK_TIMESTAMP_SECONDS * 1_000 - 5_000,
    data: [
      "native",
      { nativeOperation: "send", args: [`0x${PAYEE}`, amount] },
    ],
  });
  return {
    status: { state: "included", blockNumber: BLOCK_NUMBER },
    transaction: { ...payment, status: "included", blockNumber: BLOCK_NUMBER },
    block: {
      number: BLOCK_NUMBER,
      status: "confirmed",
      content: {
        timestamp: BLOCK_TIMESTAMP_SECONDS,
        ordered_transactions: ["00".repeat(32), `0x${payment.hash}`],
      },
    },
  };
}

const HASH = includedFixture().transaction.hash;

// Bind the request and its block entry to the content the case supplies.
function observeContent(fixture: ReturnType<typeof includedFixture>, owner = payer) {
  const payment = owner.payment(fixture.transaction.content);
  Object.assign(fixture.transaction, payment);
  if (owner !== payer) {
    Object.assign(fixture.transaction, {
      signature: { type: "falcon", data: "01" },
      ed25519_signature: payment.signature.data,
    });
  }
  fixture.block.content.ordered_transactions[1] = `0x${payment.hash}`;
  return observePayDemTransferCore(payment.hash, fixtureClient(fixture));
}

function fixtureClient(
  fixture = includedFixture(),
): PayDemObservationClient {
  return {
    getNetworkInfo,
    getTransactionStatus: vi.fn(async () => fixture.status),
    getTxByHash: vi.fn(async () => fixture.transaction),
    getBlockByNumber: vi.fn(async () => fixture.block),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const readable = (amountOs: string): NativeSendAmount => ({ status: "readable", amountOs });
const UNREADABLE: NativeSendAmount = { status: "unreadable" };
const INCONSISTENT: NativeSendAmount = { status: "inconsistent" };
// Above Number.MAX_SAFE_INTEGER, where a number does not name one exact amount.
const LARGE = "9007199254740993";

// The amount in the send, content.amount beside it, and what the two say together.
const AMOUNTS: Array<{ name: string; send: unknown; projected: unknown; expected: NativeSendAmount }> = [
  { name: "text and the same text", send: "2398", projected: "2398", expected: readable("2398") },
  { name: "text and the same number of OS", send: "2398", projected: 2398, expected: readable("2398") },
  { name: "text and the whole number of DEM it names", send: "2000000000", projected: 2, expected: readable("2000000000") },
  { name: "large text and the same text", send: LARGE, projected: LARGE, expected: readable(LARGE) },
  { name: "large text and the whole number of DEM it names", send: "9007200000000000", projected: 9_007_200, expected: readable("9007200000000000") },
  { name: "text and a number that is neither", send: "2000000000", projected: 3, expected: INCONSISTENT },
  { name: "text and other text", send: "2398", projected: "2399", expected: INCONSISTENT },
  { name: "text and a whole number of DEM written as text", send: "2000000000", projected: "2", expected: INCONSISTENT },
  { name: "zero text and zero text", send: "0", projected: "0", expected: INCONSISTENT },
  { name: "zero text and zero", send: "0", projected: 0, expected: INCONSISTENT },
  { name: "text and zero", send: "2398", projected: 0, expected: INCONSISTENT },
  { name: "a number and the same number", send: 2, projected: 2, expected: UNREADABLE },
  { name: "a number and another number", send: 2, projected: 3, expected: UNREADABLE },
  { name: "a number and the text of the same OS", send: 2398, projected: "2398", expected: UNREADABLE },
  { name: "a number and the text of the same DEM", send: 2, projected: "2000000000", expected: UNREADABLE },
  { name: "zero and zero", send: 0, projected: 0, expected: UNREADABLE },
  { name: "null in the send", send: null, projected: "2398", expected: UNREADABLE },
  { name: "null beside the send", send: "2398", projected: null, expected: UNREADABLE },
  { name: "a negative amount in the send", send: "-2398", projected: "2398", expected: UNREADABLE },
  { name: "a negative number beside the send", send: "2398", projected: -2398, expected: UNREADABLE },
  { name: "a fraction in the send", send: "2.5", projected: "2.5", expected: UNREADABLE },
  { name: "a fraction beside the send", send: "2500000000", projected: 2.5, expected: UNREADABLE },
  { name: "a leading zero in the send", send: "02398", projected: "2398", expected: UNREADABLE },
  { name: "a leading zero beside the send", send: "2398", projected: "02398", expected: UNREADABLE },
  { name: "empty text in the send", send: "", projected: "", expected: UNREADABLE },
];

describe("readNativeSendAmount", () => {
  it.each(AMOUNTS)("reads $name as $expected.status", ({ send, projected, expected }) => {
    expect(readNativeSendAmount(projected, send)).toEqual(expected);
  });

  it("reads a missing amount on either side as unreadable", () => {
    expect(readNativeSendAmount(undefined, "2398")).toEqual(UNREADABLE);
    expect(readNativeSendAmount("2398", undefined)).toEqual(UNREADABLE);
  });

  it("reads a number too large to be exact beside the send as unreadable", () => {
    expect(readNativeSendAmount(2 ** 53, "9007199254740992")).toEqual(UNREADABLE);
  });
});

describe("pay-DEM seller observation (DACS-4 §9.5.9)", () => {
  it("returns post-fork OS facts from one mutually-consistent confirmed block", async () => {
    await expect(
      observePayDemTransferCore(`0X${HASH.toUpperCase()}`, fixtureClient()),
    ).resolves.toEqual({
      status: "included",
      txHash: HASH,
      payer: PAYER,
      payee: PAYEE,
      amountOs: "2398",
      blockNumber: BLOCK_NUMBER,
      includedAt: BLOCK_TIMESTAMP_SECONDS * 1_000,
    });
  });

  // A number in the send does not say whether it counts DEM or OS, so it proves no payment, also when content.amount is the same number.
  it("leaves a transfer unknown when the send and content.amount give the same number, as the number names no unit", async () => {
    const fixture = includedFixture(2);
    await expect(observeContent(fixture)).resolves.toEqual({
      status: "unavailable",
      reason: "the node gives no readable amount for the transfer",
      code: "amount-unreadable",
      payer: PAYER,
      payee: PAYEE,
    });
  });

  it.each(AMOUNTS)("observes a send of $send with content.amount $projected as $expected.status", async ({ projected, send, expected }) => {
    const fixture = includedFixture();
    const content = fixture.transaction.content as Record<string, unknown>;
    content.amount = projected;
    content.data = ["native", { nativeOperation: "send", args: [`0x${PAYEE}`, send] }];
    const observation = await observeContent(fixture);
    if (expected.status === "readable") {
      expect(observation).toMatchObject({ status: "included", amountOs: expected.amountOs, blockNumber: BLOCK_NUMBER });
    } else if (expected.status === "inconsistent") {
      expect(observation).toEqual({
        status: "invalid",
        reason: "native transfer amounts are inconsistent",
        blockNumber: BLOCK_NUMBER,
      });
    } else {
      expect(observation).toEqual({
        status: "unavailable",
        reason: "the node gives no readable amount for the transfer",
        code: "amount-unreadable",
        payer: PAYER,
        payee: PAYEE,
      });
    }
  });

  it("names the accounts of a send that states no amount at all", async () => {
    const fixture = includedFixture();
    (fixture.transaction.content as Record<string, unknown>).data = ["native", { nativeOperation: "send", args: [`0x${PAYEE}`] }];
    await expect(observeContent(fixture)).resolves.toEqual({
      status: "unavailable",
      reason: "the node gives no readable amount for the transfer",
      code: "amount-unreadable",
      payer: PAYER,
      payee: PAYEE,
    });
  });

  it.each([[[]], [[`0x${PAYEE}`, "2398", "1"]]])("gives a send with the arguments %j no amount code", async (args) => {
    const fixture = includedFixture();
    (fixture.transaction.content as Record<string, unknown>).data = ["native", { nativeOperation: "send", args }];
    await expect(observeContent(fixture)).resolves.toEqual({
      status: "unavailable",
      reason: "the node gives no readable native operation for the transfer",
    });
  });

  it("accepts the observed post-fork numeric projection as OS when the payload and confirmed block establish it", async () => {
    const fixture = includedFixture(1);
    fixture.transaction.status = "confirmed";
    fixture.transaction.content.data[1] = {
      nativeOperation: "send",
      args: [`0x${PAYEE}`, "1"],
    };

    await expect(observeContent(fixture)).resolves.toMatchObject({
      status: "included",
      amountOs: "1",
      blockNumber: BLOCK_NUMBER,
    });
  });

  it("reports the debited ed25519 owner rather than an alternate signing key", async () => {
    const owner = payDemSigner();
    const fixture = includedFixture();
    fixture.transaction.content.from_ed25519_address = `0x${owner.address}`;

    await expect(observeContent(fixture, owner)).resolves.toMatchObject({
      status: "included",
      payer: owner.address,
    });
  });

  it.each([["missing", undefined], ["null", null], ["empty", ""], ["malformed", "not-an-address"]])(
    "leaves the transfer unknown when the ed25519 owner is %s", async (_label, owner) => {
      const fixture = includedFixture();
      const content = fixture.transaction.content as Record<string, unknown>;
      if (owner === undefined) delete content.from_ed25519_address;
      else content.from_ed25519_address = owner;

      await expect(observeContent(fixture)).resolves.toEqual({
        status: "unavailable",
        reason: "the node gives no readable signed transaction for the transfer",
      });
    },
  );

  it("names the agreed block for a confirmed transaction that is no native transfer", async () => {
    const fixture = includedFixture();
    fixture.transaction.content.type = "storageProgram";

    await expect(observeContent(fixture)).resolves.toEqual({
      status: "invalid",
      reason: "transaction is not a native DEM transfer",
      blockNumber: BLOCK_NUMBER,
    });
  });

  it("names no block when the transaction body gives another one than its status", async () => {
    const fixture = includedFixture();
    fixture.transaction.blockNumber = BLOCK_NUMBER + 1;

    await expect(observePayDemTransferCore(HASH, fixtureClient(fixture))).resolves.toEqual({
      status: "unavailable",
      reason: "transaction and status block numbers do not match",
    });
  });

  it.each(["included", "confirmed", "finalized"])(
    "accepts transaction-body state %s only behind included status and confirmed-block proof",
    async (transactionState) => {
      const fixture = includedFixture();
      fixture.transaction.status = transactionState;
      await expect(
        observePayDemTransferCore(HASH, fixtureClient(fixture)),
      ).resolves.toMatchObject({ status: "included" });
    },
  );

  it.each(["included", "confirmed", "finalized", "CONFIRMED", "Confirmed"])(
    "attests execution only for a confirmed transaction record, not %s alone",
    async (transactionState) => {
      const fixture = includedFixture();
      fixture.transaction.status = transactionState;
      const observation = await observePayDemTransferCore(HASH, fixtureClient(fixture));

      expect(observation).toEqual({
        status: "included",
        ...(transactionState === "confirmed" ? { execution: "executed", nonce: 7, totalDebitOs: "1000002398" } : {}),
        txHash: HASH,
        payer: PAYER,
        payee: PAYEE,
        amountOs: "2398",
        blockNumber: BLOCK_NUMBER,
        includedAt: BLOCK_TIMESTAMP_SECONDS * 1_000,
      });
    },
  );

  it.each([undefined, null, "", "-1", "1.5", "07", "7 ", "9007199254740992", -1, -0, 1.5])(
    "withholds execution for invalid confirmed-record nonce %j", async (nonce) => {
      const fixture = includedFixture();
      fixture.transaction.status = "confirmed";
      const content = fixture.transaction.content as Record<string, unknown>;
      if (nonce === undefined) delete content.nonce;
      else content.nonce = nonce;

      const observation = await observeContent(fixture);
      expect(observation.status).toBe("unavailable");
      expect(observation).not.toHaveProperty("execution");
    },
  );

  it.each([0, "0", 7, "7", Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)])(
    "carries validated confirmed-record nonce %j", async (nonce) => {
      const fixture = includedFixture();
      fixture.transaction.status = "confirmed";
      (fixture.transaction.content as Record<string, unknown>).nonce = nonce;
      await expect(observeContent(fixture))
        .resolves.toMatchObject({ status: "included", execution: "executed", nonce: Number(nonce) });
    },
  );

  it.each([
    { record: "an executed record", status: "confirmed", gas: "102", totalDebitOs: "2500" },
    { record: "a confirmed record without the payer's removals", status: "confirmed", gas: null, totalDebitOs: undefined },
    { record: "a record not marked confirmed", status: "included", gas: "102", totalDebitOs: undefined },
  ])("reports the payer's total debit from $record as $totalDebitOs", async ({ status, gas, totalDebitOs }) => {
    const fixture = includedFixture();
    fixture.transaction.status = status;
    const edits = nativeSendEdits({ payer: `0x${PAYER}`, payee: PAYEE, amount: "2398", gas: gas ?? "0" });
    Object.assign(fixture.transaction.content, {
      gcr_edits: gas === null ? edits.filter((edit) => edit.operation !== "remove") : edits,
    });

    const observation = await observeContent(fixture);
    expect(observation.status).toBe("included");
    expect((observation as { totalDebitOs?: string }).totalDebitOs).toBe(totalDebitOs);
  });

  it("rejects an included status whose transaction record failed", async () => {
    const fixture = includedFixture();
    fixture.transaction.status = "failed";

    await expect(observeContent(fixture))
      .resolves.toEqual({
        status: "invalid",
        reason: "transaction body does not represent included finality",
      });
  });

  it("rejects a projected numeric amount that names the send's amount neither in OS nor in DEM", async () => {
    const fixture = includedFixture(3);
    fixture.transaction.content.data[1] = {
      nativeOperation: "send",
      args: [`0x${PAYEE}`, "1000000000"],
    };
    await expect(observeContent(fixture)).resolves.toMatchObject({ status: "invalid" });
  });

  it.each([
    ["pending", "pending"],
    ["accepted", "pending"],
    ["unknown", "not-found"],
    ["failed", "unavailable"],
    ["finalized", "unavailable"],
  ] as const)("maps node state %s to %s without trusting a transaction body", async (
    state,
    expected,
  ) => {
    const client: PayDemObservationClient = {
      getTransactionStatus: vi.fn(async () => ({ state })),
      getTxByHash: vi.fn(async () => {
        throw new Error("must not read");
      }),
      getBlockByNumber: vi.fn(async () => {
        throw new Error("must not read");
      }),
    };

    await expect(observePayDemTransferCore(HASH, client)).resolves.toMatchObject({
      status: expected,
    });
    expect(client.getTxByHash).not.toHaveBeenCalled();
    expect(client.getBlockByNumber).not.toHaveBeenCalled();
  });

  const RESULT_PENDING = { status: "pending", reason: "the result of the including block is not recorded yet" };
  const forms = nodeInclusionForms(BLOCK_NUMBER);
  // An observer over a node whose status answer the test changes; `reads` lists what it was asked for.
  function statusWorld() {
    const fixture = includedFixture();
    const node = { status: forms.pending as unknown, transaction: fixture.transaction as unknown, block: fixture.block as unknown };
    const reads: string[] = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      const { message } = (JSON.parse(String(init?.body)) as { params: Array<{ message: string }> }).params[0]!;
      reads.push(message);
      const response = message === "getTransactionStatus" ? node.status : message === "getTxByHash" ? node.transaction :
        message === "getNetworkInfo" ? await getNetworkInfo() : node.block;
      return new Response(JSON.stringify({ result: 200, response, extra: null }), { headers: { "Content-Type": "application/json" } });
    };
    const observe = () => createPayDemSellerObserver({ rpc: "https://node.example", fetchImpl }).observeDemosTransfer(HASH);
    return { node, reads, observe };
  }

  it("keeps a payment pending until the next block has recorded the result of its block, also for a new observer after a restart", async () => {
    const { node, reads, observe } = statusWorld();
    await expect(observe()).resolves.toEqual(RESULT_PENDING);
    await expect(observe()).resolves.toEqual(RESULT_PENDING);
    expect(reads).toEqual(["getTransactionStatus", "getTransactionStatus"]);

    node.status = forms.committed;
    await expect(observe()).resolves.toMatchObject({ status: "included", amountOs: "2398", blockNumber: BLOCK_NUMBER });
  });

  it.each(Object.entries(unreadableInclusions(BLOCK_NUMBER)))("leaves a payment unknown, not failed, at a status with %s", async (_label, status) => {
    const { node, reads, observe } = statusWorld();
    node.status = status;
    await expect(observe()).resolves.toEqual({ status: "unavailable", reason: "included transaction status cannot be read" });
    expect(reads).toEqual(["getTransactionStatus"]);
  });

  it.each(forms.withoutResult)("takes a payment at its inclusion on a node that answers %j", async (status) => {
    const { node, observe } = statusWorld();
    node.status = status;
    await expect(observe()).resolves.toMatchObject({ status: "included", blockNumber: BLOCK_NUMBER });
  });

  it("asks again for a payment whose block disappears after a first reading, and takes it in the block that includes it next", async () => {
    const { node, observe } = statusWorld(), later = BLOCK_NUMBER + 2, first = { ...node };
    await expect(observe()).resolves.toEqual(RESULT_PENDING);
    Object.assign(node, { status: forms.committed, block: null });
    await expect(observe()).resolves.toMatchObject({ status: "unavailable" });
    Object.assign(node, { status: { state: "unknown" }, transaction: null });
    await expect(observe()).resolves.toMatchObject({ status: "not-found" });
    Object.assign(node, {
      status: nodeInclusionForms(later).committed,
      transaction: { ...(first.transaction as object), blockNumber: later },
      block: { ...(first.block as object), number: later },
    });
    await expect(observe()).resolves.toMatchObject({ status: "included", blockNumber: later });
  });

  it.each([
    ["a rejected transaction record", (fixture: ReturnType<typeof includedFixture>) => {
      fixture.transaction.status = "rejected";
    }],
    ["native transaction type", (fixture: ReturnType<typeof includedFixture>) => {
      fixture.transaction.content.type = "demoswork";
    }],
    ["payload destination", (fixture: ReturnType<typeof includedFixture>) => {
      fixture.transaction.content.data[1] = {
        nativeOperation: "send",
        args: [PAYER, fixture.transaction.content.amount],
      };
    }],
    ["payload amount", (fixture: ReturnType<typeof includedFixture>) => {
      fixture.transaction.content.data[1] = {
        nativeOperation: "send",
        args: [PAYEE, "1250000001"],
      };
    }],
  ] as const)("rejects contradictory included facts: %s", async (_name, mutate) => {
    const fixture = includedFixture();
    mutate(fixture);
    await expect(observeContent(fixture)).resolves.toMatchObject({ status: "invalid" });
  });

  // The status reports the inclusion before the body and block reads show it.
  it.each<[string, (fixture: ReturnType<typeof includedFixture>) => Record<string, unknown>]>([
    ["no transaction body", () => ({ transaction: null })],
    ["no inclusion block", () => ({ block: null })],
    ["transaction state", ({ transaction }) => ({ transaction: { ...transaction, status: "pending" } })],
    ["a pending body without a block number", ({ transaction }) => ({ transaction: { ...transaction, status: "pending", blockNumber: null } })],
    ["confirmed block status", ({ block }) => ({ block: { ...block, status: "derived" } })],
    ["an older block", ({ block }) => ({ block: { ...block, number: BLOCK_NUMBER - 1 } })],
    ["block transaction membership", ({ block }) => ({ block: { ...block, content: { ...block.content, ordered_transactions: [] } } })],
    ...["failed", "rejected"].flatMap((status): Array<[string, (fixture: ReturnType<typeof includedFixture>) => Record<string, unknown>]> => [
      [`a ${status} record in a block that is not confirmed`, ({ transaction, block }) => ({ transaction: { ...transaction, status }, block: { ...block, status: "derived" } })],
      [`a ${status} record that its block does not list`, ({ transaction, block }) => ({ transaction: { ...transaction, status }, block: { ...block, content: { ...block.content, ordered_transactions: [] } } })],
      [`a ${status} record beside an older block`, ({ transaction, block }) => ({ transaction: { ...transaction, status }, block: { ...block, number: BLOCK_NUMBER - 1 } })],
    ]),
  ])("leaves the transfer unknown while the reads are behind the status, and includes it on a later read: %s", async (_name, behind) => {
    const fixture = includedFixture();
    const client = fixtureClient({ ...fixture, ...behind(fixture) } as typeof fixture);
    await expect(observePayDemTransferCore(HASH, client)).resolves.toMatchObject({ status: "unavailable" });
    await expect(observePayDemTransferCore(HASH, fixtureClient(fixture)))
      .resolves.toMatchObject({ status: "included", txHash: HASH, amountOs: "2398", blockNumber: BLOCK_NUMBER });
  });

  // The node answers a read with something other than what was asked for.
  it.each<[string, (fixture: ReturnType<typeof includedFixture>) => Record<string, unknown>]>([
    ["status block", ({ status }) => ({ status: { ...status, blockNumber: BLOCK_NUMBER + 1 } })],
    ["transaction hash", ({ transaction }) => ({ transaction: { ...transaction, hash: "cd".repeat(32) } })],
    ["another transaction that failed", ({ transaction }) => ({ transaction: { ...transaction, hash: "cd".repeat(32), status: "failed" } })],
    ["transaction block", ({ transaction }) => ({ transaction: { ...transaction, blockNumber: BLOCK_NUMBER + 1 } })],
    ["a failed record of another block", ({ transaction }) => ({ transaction: { ...transaction, status: "failed", blockNumber: BLOCK_NUMBER + 1 } })],
    ["a later block", ({ block }) => ({ block: { ...block, number: BLOCK_NUMBER + 1 } })],
  ])("leaves the transfer unknown when an answer is about another transaction or block, and includes it on a later read: %s", async (_name, other) => {
    const fixture = includedFixture();
    const client = fixtureClient({ ...fixture, ...other(fixture) } as typeof fixture);
    await expect(observePayDemTransferCore(HASH, client)).resolves.toMatchObject({ status: "unavailable" });
    await expect(observePayDemTransferCore(HASH, fixtureClient(fixture)))
      .resolves.toMatchObject({ status: "included", txHash: HASH, amountOs: "2398", blockNumber: BLOCK_NUMBER });
  });

  // Each fact the observation needs, left out or in a form that cannot be read.
  const facts = (fixture: ReturnType<typeof includedFixture>) => ({
    body: fixture.transaction as Record<string, any>,
    block: fixture.block as Record<string, any>,
  });
  it.each<[string, (world: ReturnType<typeof facts>) => void]>([
    ["transaction body", ({ body }) => { delete body.content; }],
    ["inclusion block", ({ block }) => { delete block.content; }],
    ["transaction hash", ({ body }) => { body.hash = "TEST-unreadable"; }],
    ["transaction state", ({ body }) => { delete body.status; }],
    ["transaction block number", ({ body }) => { body.blockNumber = "42 "; }],
    ["block number", ({ block }) => { delete block.number; }],
    ["block state", ({ block }) => { block.status = null; }],
    ["block transaction list", ({ block }) => { block.content.ordered_transactions = {}; }],
    ["transaction type", ({ body }) => { delete body.content.type; }],
    ["native payload", ({ body }) => { delete body.content.data; }],
    ["native operation", ({ body }) => { delete body.content.data[1].nativeOperation; }],
    ["native arguments", ({ body }) => { body.content.data[1].args = [`0x${PAYEE}`]; }],
    ["payee", ({ body }) => { body.content.to = "TEST-unreadable"; }],
    ["payload payee", ({ body }) => { body.content.data[1].args[0] = null; }],
    ["amount", ({ body }) => { body.content.amount = null; }],
    ["payload amount", ({ body }) => { body.content.data[1].args[1] = "12.5"; }],
    ["block timestamp", ({ block }) => { block.content.timestamp = -1; }],
  ])("leaves the transfer unknown when the node gives no readable %s", async (_name, change) => {
    const fixture = includedFixture();
    const before = JSON.stringify(fixture.transaction.content);
    change(facts(fixture));
    const { content } = fixture.transaction;
    const observation = content && JSON.stringify(content) !== before
      ? observeContent(fixture)
      : observePayDemTransferCore(HASH, fixtureClient(fixture));
    await expect(observation)
      .resolves.toMatchObject({ status: "unavailable" });
  });

  it("keeps node/read failures retryable instead of authorizing delivery", async () => {
    const client = fixtureClient();
    client.getTransactionStatus = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(observePayDemTransferCore(HASH, client)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction status read failed",
    });

    const included = fixtureClient();
    included.getBlockByNumber = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(observePayDemTransferCore(HASH, included)).resolves.toEqual({
      status: "unavailable",
      reason: "included transaction facts are unavailable",
    });

    const notYetReadable = fixtureClient();
    notYetReadable.getTxByHash = vi.fn(async () => null);
    await expect(
      observePayDemTransferCore(HASH, notYetReadable),
    ).resolves.toEqual({
      status: "unavailable",
      reason: "included transaction facts are unavailable",
    });

    const wrappedRpcFailure = fixtureClient();
    wrappedRpcFailure.getBlockByNumber = vi.fn(async () => ({
      result: 500,
      response: { message: "temporarily unavailable" },
    }));
    await expect(
      observePayDemTransferCore(HASH, wrappedRpcFailure),
    ).resolves.toEqual({
      status: "unavailable",
      reason: "included transaction facts are unavailable",
    });
  });

  it("binds every observation method before the first RPC await", async () => {
    const fixture = includedFixture();
    const status = deferred<typeof fixture.status>();
    const originalNetwork = vi.fn(getNetworkInfo);
    const originalTx = vi.fn(async () => fixture.transaction);
    const originalBlock = vi.fn(async () => fixture.block);
    const client: PayDemObservationClient = {
      getTransactionStatus: vi.fn(() => status.promise),
      getTxByHash: originalTx,
      getBlockByNumber: originalBlock,
      getNetworkInfo: originalNetwork,
    };

    const observation = observePayDemTransferCore(HASH, client);
    client.getNetworkInfo = vi.fn(async () => ({}));
    client.getTxByHash = vi.fn(async () => ({
      ...fixture.transaction,
      content: { ...fixture.transaction.content, to: PAYER },
    }));
    client.getBlockByNumber = vi.fn(async () => ({
      ...fixture.block,
      content: { ...fixture.block.content, ordered_transactions: [] },
    }));
    status.resolve(fixture.status);

    await expect(observation).resolves.toMatchObject({
      status: "included",
      payer: PAYER,
      payee: PAYEE,
    });
    expect(originalNetwork).toHaveBeenCalledTimes(1);
    expect(client.getNetworkInfo).not.toHaveBeenCalled();
    expect(originalTx).toHaveBeenCalledTimes(1);
    expect(originalBlock).toHaveBeenCalledTimes(1);
    expect(client.getTxByHash).not.toHaveBeenCalled();
    expect(client.getBlockByNumber).not.toHaveBeenCalled();
  });

  it("rejects accessor/proxy observation clients without invoking their traps", async () => {
    let getterReads = 0;
    const accessorClient = {
      get getTransactionStatus() {
        getterReads += 1;
        return async () => includedFixture().status;
      },
      getTxByHash: async () => includedFixture().transaction,
      getBlockByNumber: async () => includedFixture().block,
    } as unknown as PayDemObservationClient;
    await expect(observePayDemTransferCore(HASH, accessorClient)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction observation client is unstable",
    });
    expect(getterReads).toBe(0);

    let proxyReads = 0;
    const proxyClient = new Proxy(fixtureClient(), {
      get(target, property, receiver) {
        proxyReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(observePayDemTransferCore(HASH, proxyClient)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction observation client is unstable",
    });
    expect(proxyReads).toBe(0);
  });

  it("rejects accessor/proxy RPC results without invoking their traps", async () => {
    let reads = 0;
    const accessorStatus = {
      get state() {
        reads += 1;
        return "included";
      },
      blockNumber: BLOCK_NUMBER,
    };
    await expect(observePayDemTransferCore(HASH, {
      getTransactionStatus: async () => accessorStatus,
      getTxByHash: async () => includedFixture().transaction,
      getBlockByNumber: async () => includedFixture().block,
    })).resolves.toEqual({
      status: "unavailable",
      reason: "transaction status read failed",
    });
    expect(reads).toBe(0);

    const proxyTransaction = new Proxy(includedFixture().transaction, {
      get(target, property, receiver) {
        // Promise resolution performs the language-level thenable probe. Count
        // only application field reads; the observer must perform none.
        if (property !== "then") reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(observePayDemTransferCore(HASH, {
      getTransactionStatus: async () => includedFixture().status,
      getTxByHash: async () => proxyTransaction,
      getBlockByNumber: async () => includedFixture().block,
    })).resolves.toEqual({
      status: "unavailable",
      reason: "included transaction facts are unavailable",
    });
    expect(reads).toBe(0);
  });

  it("uses the public Demos nodeCall protocol without loading demosdk", async () => {
    const fixture = includedFixture();
    const responses = new Map<string, unknown>([
      ["getTransactionStatus", fixture.status],
      ["getTxByHash", fixture.transaction],
      ["getBlockByNumber", fixture.block],
      ["getNetworkInfo", await getNetworkInfo()],
    ]);
    const messages: string[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        method: string;
        params: Array<{ message: string; data: Record<string, unknown> }>;
      };
      expect(body.method).toBe("nodeCall");
      const message = body.params[0]!.message;
      messages.push(message);
      return new Response(JSON.stringify({
        result: 200,
        response: responses.get(message),
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const observer = createPayDemSellerObserver({
      rpc: "https://node.example",
      fetchImpl,
    });

    await expect(observer.observeDemosTransfer(HASH)).resolves.toMatchObject({
      status: "included",
      amountOs: "2398",
    });
    expect(messages).toEqual([
      "getTransactionStatus",
      "getTxByHash",
      "getBlockByNumber",
      "getNetworkInfo",
    ]);
  });

  it("captures the RPC URL once when the observer is constructed", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({
        result: 200,
        response: { state: "pending" },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const config = { rpc: "https://trusted.example", fetchImpl };
    const observer = createPayDemSellerObserver(config);
    config.rpc = "https://substituted.example";

    await expect(observer.observeDemosTransfer(HASH)).resolves.toMatchObject({
      status: "pending",
    });
    expect(requestedUrls).toEqual(["https://trusted.example"]);
  });

  it("rejects accessor/proxy observer config without invoking traps", () => {
    let reads = 0;
    const accessorConfig = {
      get rpc() {
        reads += 1;
        return "https://node.example";
      },
    };
    expect(() => createPayDemSellerObserver(accessorConfig)).toThrow(
      /must be stable data/,
    );
    expect(reads).toBe(0);

    const proxyConfig = new Proxy({ rpc: "https://node.example" }, {
      get(target, property, receiver) {
        reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(() => createPayDemSellerObserver(proxyConfig)).toThrow(
      /must be stable data/,
    );
    expect(reads).toBe(0);
  });

  it("bounds response-body parsing even when an injected fetch ignores abort", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<never>(() => undefined),
    });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200 }));
    const observer = createPayDemSellerObserver({
      rpc: "https://node.example",
      timeoutMs: 10,
      fetchImpl,
    });

    await expect(observer.observeDemosTransfer(HASH)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction status read failed",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized declared response before decoding it", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<never>(() => undefined),
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "1000",
      },
    }));
    const observer = createPayDemSellerObserver({
      rpc: "https://node.example",
      maxResponseBytes: 100,
      fetchImpl,
    });

    await expect(observer.observeDemosTransfer(HASH)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction status read failed",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it("bounds streamed decoded bytes when content-length is absent", async () => {
    const oversized = new TextEncoder().encode(JSON.stringify({
      result: 200,
      response: { state: "pending", padding: "x".repeat(200) },
    }));
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized.subarray(0, 50));
        controller.enqueue(oversized.subarray(50));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    const observer = createPayDemSellerObserver({
      rpc: "https://node.example",
      maxResponseBytes: 100,
      fetchImpl,
    });

    await expect(observer.observeDemosTransfer(HASH)).resolves.toEqual({
      status: "unavailable",
      reason: "transaction status read failed",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it("rejects an invalid response-byte limit before making any request", () => {
    const fetchImpl = vi.fn();
    expect(() => createPayDemSellerObserver({
      rpc: "https://node.example",
      maxResponseBytes: 0,
      fetchImpl,
    })).toThrow(/maxResponseBytes must be a positive integer/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps both older and current unknown status envelopes to not-found, rejects near misses, and finds an inclusion after two current misses", async () => {
    const older = { result: 200, response: { state: "unknown" }, extra: "", require_reply: false };
    const current = {
      result: 404,
      response: { state: "unknown", checkedThroughBlock: 12 },
      extra: { reason: "not_found" },
      require_reply: false,
    };
    const statusObserver = (body: unknown) => createPayDemSellerObserver({
      rpc: "https://node.example",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })),
    });

    for (const body of [older, { ...older, extra: null }, current]) {
      await expect(statusObserver(body).observeDemosTransfer(HASH)).resolves.toMatchObject({
        status: "not-found",
      });
    }

    const nearMisses: Array<[string, unknown]> = [
      ["extra member", { ...current, unexpected: true }],
      ["checkedThroughBlock as text", { ...current, response: { state: "unknown", checkedThroughBlock: "12" } }],
      ["negative checkedThroughBlock", { ...current, response: { state: "unknown", checkedThroughBlock: -1 } }],
      ["another reason", { ...current, extra: { reason: "other" } }],
      ["result 200 with checkedThroughBlock", { result: 200, response: { state: "unknown", checkedThroughBlock: 12 }, extra: "", require_reply: false }],
      ["result 404 with null", { result: 404, response: null, extra: { reason: "not_found" }, require_reply: false }],
    ];
    for (const [label, body] of nearMisses) {
      await expect(statusObserver(body).observeDemosTransfer(HASH), label).resolves.toMatchObject({
        status: "unavailable",
      });
    }

    const fixture = includedFixture();
    let statusCalls = 0;
    let bodyCalls = 0;
    const observer = createPayDemSellerObserver({
      rpc: "https://node.example",
      fetchImpl: vi.fn(async (_input, init) => {
        const parsed = JSON.parse(String(init?.body)) as { params: Array<{ message: string }> };
        const message = parsed.params[0]!.message;
        if (message === "getTransactionStatus") {
          statusCalls += 1;
          const body = statusCalls <= 2 ? current : { result: 200, response: fixture.status, extra: null, require_reply: false };
          return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (message === "getTxByHash") {
          bodyCalls += 1;
          return new Response(JSON.stringify({ result: 200, response: fixture.transaction }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ result: 200, response: message === "getNetworkInfo" ? await getNetworkInfo() : fixture.block }), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    });

    await expect(observer.observeDemosTransfer(HASH)).resolves.toMatchObject({ status: "not-found" });
    await expect(observer.observeDemosTransfer(HASH)).resolves.toMatchObject({ status: "not-found" });
    await expect(observer.observeDemosTransfer(HASH)).resolves.toMatchObject({ status: "included", blockNumber: BLOCK_NUMBER });
    expect(statusCalls).toBe(3);
    expect(bodyCalls).toBe(1);
  });
});
