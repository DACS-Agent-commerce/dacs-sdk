/**
 * The balance check uses the account number returned with the balance to decide
 * which earlier writes to count before signing a storage record.
 */
import { readFileSync } from "node:fs";
// Let Vitest transform the real WebSDK with the rest of the module graph.
import { Demos } from "@kynesyslabs/demosdk/websdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { canonicalize } from "../../src/canonical/index.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import { hasWriteFailureProof, saveWriteFailure } from "../../src/substrate/demosWriteFailure.js";
import { readDemosWriteFunds } from "../../src/substrate/demosWriteOsDenomination.js";
import {
  AnchorWaitError,
  DemosAdapter,
  createInMemoryDemosWriteJournal,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";

const WALLET = `0x${"ab".repeat(32)}`;
const PAYEE = "cd".repeat(32);
const KEY = { chainIdentity: "test-chain", wallet: WALLET };
const WAIT = { timeoutMs: 1_000, pollMs: 1 };
const DEM = 1_000_000_000n;
/** Storage of a small record, gas, network fee and RPC fee at 1 DEM each. */
const COST = 4n * DEM;

const NETWORK = {
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
  },
  chainId: 1,
};

type Row = Omit<DemosWriteJournalRecord, "generation">;

const FEE = { network_fee: String(DEM), rpc_fee: String(DEM), additional_fee: "0" };

function recordRow(nonce: number, fee: unknown = FEE, data: Record<string, unknown> = { value: 1 }): Row {
  const hash = String(nonce).padStart(64, "0");
  const signed = {
    hash,
    content: { type: "storageProgram", from: WALLET, nonce, reference_block: 100, data: ["storageProgram", { data }], transaction_fee: fee },
  };
  return {
    writeId: `record-${nonce}`, kind: "immutable", operation: "create", stage: "native-visible",
    logicalName: `earlier-${nonce}`, programName: `earlier-${nonce}`, owner: WALLET,
    nativeAddress: `stor-${nonce}`, valueHash: "12".repeat(32), nonce, txRef: hash,
    signedTransaction: canonicalize(signed), signedTransactionHash: demosSignedTransactionProofHash(signed),
    updatedAt: 1,
  };
}

function closedRecord(nonce: number, generation: number): DemosWriteJournalRecord {
  return {
    ...recordRow(nonce), generation, stage: "broadcast-intent",
    closingBuild: "1.0.0-rc.33", closingBlock: { number: 111, hash: "34".repeat(32) },
  };
}

const reserving = (row: Row, feeOs: bigint): Row => ({
  ...row,
  feeBudget: {
    budgetId: "purchase", reservedFeeOs: String(feeOs),
    maximumPerWriteFeeOs: String(feeOs), maximumTotalFeeOs: String(feeOs),
  },
});

function transferRow(nonce: number, maximum?: bigint): Row {
  const hash = String(nonce).padStart(64, "0");
  return {
    writeId: `payment-${nonce}`, kind: "native-transfer", operation: "transfer", stage: "canonical-confirmed",
    logicalName: `payment-${nonce}`, programName: "native-dem-transfer", owner: WALLET, nativeAddress: PAYEE,
    valueHash: hash, nonce, txRef: hash, updatedAt: 1,
    transfer: {
      payer: WALLET, payee: PAYEE, amountOs: String(3n * DEM), denomination: "os", network: "demos",
      ...(maximum === undefined ? {} : { maxTotalDebitOs: String(maximum) }),
    },
  };
}

/** A wallet whose journal keeps `rows`. Signing is counted and then stops, so that nothing is saved. */
async function openWallet(rows: readonly Row[]) {
  const journal = createInMemoryDemosWriteJournal();
  const lease = await journal.acquire(KEY);
  for (const row of rows) await lease.put({ ...row, generation: lease.generation });
  const adapter = new DemosAdapter({
    rpc: "https://node.test", chainIdentity: KEY.chainIdentity, writeJournal: journal,
  });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null, genesisHash: KEY.chainIdentity, genesisDataHash: null, source: "genesis-read",
  });
  vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({ status: "absent" });
  await adapter.initialize();
  expect(adapter.raw).toBeInstanceOf(Demos);
  const node = { account: {} as Record<string, unknown>, signatures: 0 };
  Object.assign(adapter.raw, {
    connect: async () => true,
    getAddress: () => WALLET,
    getAddressNonce: async () => rows.length,
    getAddressInfo: async () => node.account,
    nodeCall: async (message: string) =>
      message === "getNetworkInfo" ? NETWORK
        : message === "getNetworkParameters" ? { networkFee: 1, rpcFee: 1 } : 42,
  });
  adapter.raw.storagePrograms.sign = async () => {
    node.signatures += 1;
    throw new Error("signing ends here");
  };
  await adapter.connect();
  return { adapter, journal, lease, node };
}
type Wallet = Awaited<ReturnType<typeof openWallet>>;

const WRITES = [
  {
    kind: "mutable",
    write: (adapter: DemosAdapter) =>
      adapter.anchorAndWait("record", { value: 1 }, { completion: "included", ...WAIT }),
  },
  { kind: "immutable", write: (adapter: DemosAdapter) => adapter.anchorWriteOnce("record", { value: 1 }, WAIT) },
] as const;
type Write = (typeof WRITES)[number]["write"];

/** How many signatures one attempt asks for while the node answers `account`, and why it ended. */
async function attempt({ adapter, node }: Wallet, write: Write, account: Record<string, unknown>) {
  node.account = account;
  node.signatures = 0;
  const error = await write(adapter).then(() => undefined, (caught: unknown) => caught);
  return { signatures: node.signatures, error };
}

function expectRefused({ signatures, error }: Awaited<ReturnType<typeof attempt>>, reason: RegExp) {
  expect(signatures).toBe(0);
  expect(error).toBeInstanceOf(AnchorWaitError);
  expect(error).toMatchObject({ code: "prepare-failed", receipt: { state: "not-broadcast" } });
  expect((error as AnchorWaitError).message).toMatch(/was not signed and nothing was sent/);
  expect((error as AnchorWaitError).message).toMatch(reason);
}

beforeAll(async () => {
  expect((await import("@kynesyslabs/demosdk/websdk")).Demos).toBe(Demos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function fundsFor(row: Row, parameters = { networkFee: 1, rpcFee: 1 }) {
  return readDemosWriteFunds({
    getAddress: () => WALLET,
    getAddressInfo: async () => ({ balance: 10n * DEM, nonce: 0 }),
    nodeCall: async (method) => method === "getNetworkInfo" ? NETWORK : parameters,
  }, { value: 1 }, { chainIdentity: KEY.chainIdentity, records: [{ ...row, generation: 1 }] });
}

it("counts the recorded storage and gas debits alongside the transaction fee", async () => {
  const file = new URL("./fixtures/demos-node-replies/transactions/chain-id-signed.json", import.meta.url);
  type Edit = { type: string; operation: string; account: string; amount: string };
  type Content = { type: string; from: string; gcr_edits: Edit[]; transaction_fee: typeof FEE };
  const { reads } = JSON.parse(readFileSync(file, "utf8")) as {
    reads: Record<string, { getTxByHash: { content: Content } }>;
  };
  const signed = Object.values(reads).map((read) => read.getTxByHash)
    .find((tx) => tx.content.type === "storageProgram")!;
  const edits = signed.content.gcr_edits.filter((edit) =>
    edit.type === "balance" && edit.operation === "remove" && edit.account === signed.content.from);
  expect(edits.map((edit) => BigInt(edit.amount))).toEqual([DEM, DEM]);
  expect(signed.content.transaction_fee).toMatchObject(FEE);
  const row = { ...recordRow(1), signedTransaction: canonicalize(signed) };
  expect((await fundsFor(row)).earlierOs).toBe(COST);
  expect((await fundsFor(row, { networkFee: 0, rpcFee: 0 })).earlierOs).toBe(COST);
  expect((await fundsFor(row, { networkFee: 3, rpcFee: 2 })).earlierOs).toBe(7n * DEM);
});

it("counts a native send's recorded gas edit once alongside the highest transaction fee", async () => {
  const file = new URL("./fixtures/demos-node-replies/transactions/chain-id-signed.json", import.meta.url);
  type Edit = { type: string; operation: string; account: string; amount: string };
  type Content = { type: string; from: string; amount: string; gcr_edits: Edit[]; transaction_fee: typeof FEE };
  const { reads } = JSON.parse(readFileSync(file, "utf8")) as {
    reads: Record<string, { getTxByHash: { content: Content } }>;
  };
  const signed = Object.values(reads).map((read) => read.getTxByHash).find((tx) => tx.content.type === "native")!;
  const { amount, from, gcr_edits, transaction_fee } = signed.content;
  const removals = gcr_edits.filter((edit) =>
    edit.type === "balance" && edit.operation === "remove" && edit.account === from);
  expect(removals.map((edit) => BigInt(edit.amount))).toEqual([BigInt(amount), DEM]);
  expect(transaction_fee).toMatchObject(FEE);
  const payment = transferRow(1);
  const row = { ...payment, transfer: { ...payment.transfer!, amountOs: amount }, signedTransaction: canonicalize(signed) };
  expect((await fundsFor(row)).earlierOs).toBe(BigInt(amount) + DEM + 2n * DEM);
  expect((await fundsFor(row, { networkFee: 3, rpcFee: 2 })).earlierOs).toBe(BigInt(amount) + DEM + 5n * DEM);
  expect((await fundsFor(reserving(row, 3n * DEM))).earlierOs).toBe(BigInt(amount) + DEM + 3n * DEM);
  expect((await fundsFor(reserving(payment, 5n * DEM))).earlierOs).toBe(9n * DEM);
});

it("prices the UTF-8 bytes of the record data with metadata present", async () => {
  const row = recordRow(1);
  const prefix = "é".repeat((10_240 - Buffer.byteLength('{"value":""}')) / 2);
  for (const [value, expected] of [[prefix, COST], [prefix + "x", COST + DEM]] as const) {
    const payload = { data: { value }, metadata: { logicalAddress: row.logicalName } };
    const signed = {
      hash: row.txRef,
      content: { type: "storageProgram", from: WALLET, nonce: 1, data: ["storageProgram", payload], transaction_fee: FEE },
    };
    const result = await fundsFor({
      ...row, signedTransaction: canonicalize(signed), signedTransactionHash: demosSignedTransactionProofHash(signed),
    });
    expect(result.earlierOs).toBe(expected);
  }
});

it("counts a failed write until its saved proof matches the write", async () => {
  const row: Row = { ...recordRow(1), stage: "canonical-failed" };
  expect((await fundsFor(row)).earlierOs).toBe(COST);
  const failureProof = { kind: "not-sent" as const, binding: "00".repeat(32) };
  expect((await fundsFor({ ...row, failureProof })).earlierOs).toBe(COST);
});

it("names the write when its signed transaction is incomplete JSON", async () => {
  await expect(fundsFor({ ...recordRow(1), signedTransaction: "{" }))
    .rejects.toThrow(/signed transaction of write record-1 cannot be read/);
});

it("applies a saved failure proof only to the same storage write, chain and nonce", async () => {
  const lease = await createInMemoryDemosWriteJournal().acquire(KEY);
  await saveWriteFailure(lease, { ...recordRow(1), generation: lease.generation }, "not-sent");
  const saved = lease.snapshot.records[0]!;
  await lease.release();
  expect(hasWriteFailureProof(saved, KEY.chainIdentity)).toBe(true);
  expect(hasWriteFailureProof(saved, "another-chain")).toBe(false);
  expect((await fundsFor(saved)).earlierOs).toBe(0n);
  expect((await fundsFor({ ...saved, nonce: 2 })).earlierOs).toBe(COST);
  const payment: Row = {
    ...saved, kind: "native-transfer", operation: "transfer", transfer: transferRow(1).transfer!,
  };
  expect((await fundsFor(payment)).earlierOs).toBe(6n * DEM);
  const reader = {
    getAddress: () => WALLET,
    getAddressInfo: async () => ({ balance: 10n * DEM }),
    nodeCall: async (method: string) => method === "getNetworkInfo" ? NETWORK : { networkFee: 1, rpcFee: 1 },
  };
  await expect(readDemosWriteFunds(reader, {}, { chainIdentity: "another-chain", records: [saved] }))
    .rejects.toThrow(/account number/);
  const pending = { ...recordRow(2), generation: saved.generation };
  await expect(readDemosWriteFunds(reader, {}, { chainIdentity: KEY.chainIdentity, records: [saved, pending] }))
    .rejects.toThrow(/account number/);
});

describe.each(WRITES)("$kind record write after earlier writes of the wallet", ({ write }) => {
  it.each([
    { earlier: "a record", rows: [recordRow(1)], debit: COST },
    { earlier: "a record with a lower reserved fee", rows: [reserving(recordRow(1), 2n * DEM)], debit: COST },
    { earlier: "a record with a higher reserved fee", rows: [reserving(recordRow(1), 7n * DEM)], debit: 9n * DEM },
    {
      earlier: "a two-chunk record with a reserved fee",
      rows: [reserving(recordRow(1, FEE, { value: "x".repeat(15 * 1024) }), 5n * DEM)],
      debit: 8n * DEM,
    },
    {
      earlier: "a record with an additional signed fee",
      rows: [recordRow(1, { ...FEE, additional_fee: String(4n * DEM) })],
      debit: 8n * DEM,
    },
    { earlier: "a payment with a maximum", rows: [transferRow(1, 5n * DEM)], debit: 5n * DEM },
    { earlier: "a payment without a maximum", rows: [transferRow(1)], debit: 6n * DEM },
    {
      earlier: "a payment without a maximum with a higher signed fee",
      rows: [{
        ...transferRow(1),
        signedTransaction: canonicalize({ content: { transaction_fee: { ...FEE, network_fee: String(4n * DEM) } } }),
      }],
      debit: 9n * DEM,
    },
    { earlier: "a payment and a record", rows: [transferRow(1, 5n * DEM), recordRow(2)], debit: 5n * DEM + COST },
  ])("waits until the balance covers or includes $earlier", async ({ rows, debit }) => {
    const wallet = await openWallet(rows);
    const kept = wallet.lease.snapshot.records;
    await wallet.lease.release();
    const reason = new RegExp(`counts ${debit} OS for earlier writes`);
    expectRefused(await attempt(wallet, write, { balance: debit + COST - 1n, nonce: 0 }), reason);
    expect((await attempt(wallet, write, { balance: debit + COST, nonce: 0 })).signatures).toBe(1);
    expectRefused(await attempt(wallet, write, { balance: debit + COST - 1n }), /account number/);
    expectRefused(await attempt(wallet, write, { balance: debit + COST }), /account number/);
    // The reported account number has reached the last earlier write.
    expect((await attempt(wallet, write, { balance: COST, nonce: rows.length })).signatures).toBe(1);
    expectRefused(await attempt(wallet, write, { balance: COST - 1n, nonce: rows.length }), /add DEM and write it again/);

    const later = await wallet.journal.acquire(KEY);
    expect(later.snapshot.records).toEqual(kept);
    await later.release();
  });

  it.each([
    { kind: "record", row: recordRow(1, { ...FEE, additional_fee: "01" }) },
    { kind: "payment", row: { ...transferRow(1), signedTransaction: '{"content":{"transaction_fee":{}}}' } },
  ])("names the $kind with an unreadable signed fee", async ({ row }) => {
    const wallet = await openWallet([row]);
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM, nonce: 0 }), new RegExp(row.writeId));
    expect((await attempt(wallet, write, { balance: COST, nonce: 1 })).signatures).toBe(1);
  });

  it("counts only the writes after the number of the account", async () => {
    const wallet = await openWallet([recordRow(1), recordRow(2)]);
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: 2n * COST - 1n, nonce: 1 }), new RegExp(`counts ${COST} OS for earlier writes`));
    expect((await attempt(wallet, write, { balance: 2n * COST, nonce: 1 })).signatures).toBe(1);
  });

  it("names the earlier payment and waits for its account number when the amount is unreadable", async () => {
    const row = transferRow(1);
    const wallet = await openWallet([{ ...row, transfer: { ...row.transfer!, amountOs: "unreadable" } }]);
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM, nonce: 0 }),
      /could not be compared.*payment-1.*account number.*reach 1/);
    expect((await attempt(wallet, write, { balance: COST, nonce: 1 })).signatures).toBe(1);
  });

  it("waits for a readable account number with the balance", async () => {
    const wallet = await openWallet([]);
    await wallet.lease.release();
    for (const nonce of [-1, "01", Number.MAX_SAFE_INTEGER + 1]) {
      expectRefused(await attempt(wallet, write, { balance: COST, nonce }), /account number/);
    }
    expectRefused(await attempt(wallet, write, { balance: COST - 1n }), /add DEM and write it again/);
    expect((await attempt(wallet, write, { balance: COST, nonce: undefined })).signatures).toBe(1);
    expect((await attempt(wallet, write, { balance: COST, nonce: 0 })).signatures).toBe(1);
  });

  it("uses the balance alone when every earlier write has a saved failure proof", async () => {
    const wallet = await openWallet([]);
    const generation = wallet.lease.generation;
    await saveWriteFailure(wallet.lease, { ...recordRow(1), generation }, "not-sent");
    await saveWriteFailure(wallet.lease, closedRecord(2, generation), "never-executed");
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: COST - 1n }), /add DEM and write it again/);
    expect((await attempt(wallet, write, { balance: COST })).signatures).toBe(1);
  });

  it("waits for the balance to include a write saved without a transaction fee", async () => {
    const row = recordRow(2);
    const signed = JSON.parse(row.signedTransaction!) as { content: { transaction_fee?: typeof FEE } };
    delete signed.content.transaction_fee;
    const wallet = await openWallet([{
      ...row, signedTransaction: canonicalize(signed), signedTransactionHash: demosSignedTransactionProofHash(signed),
    }]);
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM }), /wait for.*account number/i);
    expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM, nonce: 1 }), /record-2.*wait for.*account number.*reach 2/i);
    expect((await attempt(wallet, write, { balance: COST, nonce: 2 })).signatures).toBe(1);
  });

  it("names the earlier write whose number cannot be read", async () => {
    for (const nonce of [undefined, NaN, -1, Number.MAX_SAFE_INTEGER + 1]) {
      const row = { ...recordRow(1), nonce: nonce as number };
      const wallet = await openWallet([row]);
      await wallet.lease.release();
      expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM, nonce: 1 }), /record-1.*number/);
    }
  });

  it("uses the account number sent as text", async () => {
    const wallet = await openWallet([recordRow(1), recordRow(2)]);
    await wallet.lease.release();
    expect((await attempt(wallet, write, { balance: 2n * COST, nonce: "1" })).signatures).toBe(1);
    expectRefused(await attempt(wallet, write, { balance: 2n * COST - 1n, nonce: "1" }), /earlier writes/);
  });

  it("excludes a write with saved proof that it was never sent", async () => {
    const wallet = await openWallet([]);
    await saveWriteFailure(wallet.lease, { ...recordRow(1), generation: wallet.lease.generation }, "not-sent");
    await wallet.lease.release();
    expect((await attempt(wallet, write, { balance: COST, nonce: 0 })).signatures).toBe(1);
  });

  it("does not count a write with a saved proof that it never runs", async () => {
    const wallet = await openWallet([]);
    await saveWriteFailure(wallet.lease, closedRecord(1, wallet.lease.generation), "never-executed");
    await wallet.lease.release();
    expect((await attempt(wallet, write, { balance: COST, nonce: 0 })).signatures).toBe(1);
  });

  it("waits for the number of the account when the cost of an earlier write cannot be read", async () => {
    const row = recordRow(1);
    delete row.signedTransaction;
    const wallet = await openWallet([row]);
    await wallet.lease.release();
    expectRefused(await attempt(wallet, write, { balance: 1_000n * DEM, nonce: 0 }), /could not be compared.*record-1/);
    expect((await attempt(wallet, write, { balance: COST, nonce: 1 })).signatures).toBe(1);
  });
});
