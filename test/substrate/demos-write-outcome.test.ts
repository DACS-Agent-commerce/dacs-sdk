import { readFileSync } from "node:fs";
import { StorageProgram } from "@kynesyslabs/demosdk/storage";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AnchorWaitError,
  DemosAdapter,
  createInMemoryDemosWriteJournal,
  type DemosWriteJournalLease,
} from "../../src/substrate/index.js";
import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { fundDemosWallet } from "../helpers/funded-demos-wallet.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";

// Recorded testnet answers from node2 (demosdk 4.0.16). Each value is what the
// SDK method returned to its caller; rows keep only the fields the adapter reads.
const FIXTURES = new URL(
  "./fixtures/demos-node-replies/write-lifecycle/",
  import.meta.url,
);
const RPC = "https://node2.demos.sh";
const CHAIN = "test-chain";
const RECONCILE_MS = 1_000;

interface RecordedWrite { hash: string; nonce: number; amountOs: string }
interface RecordedRead { getTransactionStatus: unknown; getTxByHash: unknown }
interface ScriptedRead {
  getTransactionStatus: unknown;
  getTxByHash?: unknown;
  getTxByHashError?: Error;
}
interface PendingRecording {
  sender: string;
  write: RecordedWrite;
  rounds: {
    A: { getAddressNonce: number };
    B1: RecordedRead;
    B36: RecordedRead & { getAddressNonce: number; getLastBlockNumber: number };
    C: RecordedRead & { getAddressNonce: number };
  };
  neverSeen: { B1: RecordedRead };
}
interface SameBlockRecording {
  sender: string;
  writes: { A: RecordedWrite; B: RecordedWrite };
  rounds: {
    B1: { A: RecordedRead; B: RecordedRead };
    B40: { A: RecordedRead; B: RecordedRead; getAddressNonce: number };
  };
  block74933: unknown;
  unknownMessage: unknown;
}
interface LateRecording {
  sender: string;
  writes: { L: RecordedWrite };
  rounds: {
    B1: { L: RecordedRead; getAddressNonce: number; getLastBlockNumber: number };
  };
}
interface ReadOnlyErrors {
  returned: {
    getTransactionStatusEmptyHash: unknown;
    getTxByHashEmptyHash: unknown;
    getAddressInfoMalformedAddress: unknown;
    getAddressNonceMalformedAddress: unknown;
  };
}

function recorded<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8")) as T;
}

const pending = recorded<PendingRecording>("pending");
const sameBlock = recorded<SameBlockRecording>("same-nonce-same-block");
const late = recorded<LateRecording>("same-nonce-late");
const readOnly = recorded<ReadOnlyErrors>("read-only-errors");
const SENDER = pending.sender;

interface NodeScript {
  /** Status and row answers, one pair per poll; the last pair repeats. */
  reads: ScriptedRead[];
  /** `nodeCall("getAddressNonce")` answers in order; the last repeats. */
  nonces?: unknown[];
  lastBlock?: unknown;
  block?: unknown;
  /** `demos.getAddressNonce` for the wallet-nonce step after finality. */
  accountNonce?: number;
  /** After this many answers, a node call never answers, as one cut off by the deadline. */
  hangAfter?: { getAddressNonce?: number; getLastBlockNumber?: number };
  /**
   * The clock passes the deadline while this status read (counted from 1) is
   * in flight: the read goes out before the deadline and answers after it.
   */
  deadlineDuringStatusRead?: number;
}

function answerAt<T>(answers: readonly T[], index: number): T | undefined {
  return answers[Math.min(index, answers.length - 1)];
}

/** An adapter whose node answers from `script` and records the order of reads. */
async function scriptedAdapter(script: NodeScript) {
  const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: CHAIN });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null, genesisHash: CHAIN, genesisDataHash: null, source: "genesis-read",
  });
  await adapter.initialize();
  Object.assign(adapter, { connected: true });
  const reads: string[] = [];
  let statusReads = 0;
  let rowReads = 0;
  let nonceReads = 0;
  let lastBlockReads = 0;
  const hangs = (name: "getAddressNonce" | "getLastBlockNumber", answered: number) =>
    answered >= (script.hangAfter?.[name] ?? Number.POSITIVE_INFINITY);
  const realNow = performance.now.bind(performance);
  let clockOffset = 0;
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffset);
  vi.spyOn(adapter.raw, "getAddress").mockReturnValue(SENDER);
  vi.spyOn(adapter.raw, "nodeCall").mockImplementation(async (message: unknown) => {
    reads.push(String(message));
    if (message === "getTransactionStatus") {
      const answer = answerAt(script.reads, statusReads++)?.getTransactionStatus;
      if (statusReads === script.deadlineDuringStatusRead) {
        // Let the caller start its wait for this read, then move the clock.
        await Promise.resolve();
        clockOffset += 10 * RECONCILE_MS;
      }
      return answer;
    }
    if (message === "getAddressNonce") {
      if (hangs(message, nonceReads)) return new Promise<never>(() => undefined);
      return answerAt(script.nonces ?? [], nonceReads++);
    }
    if (message === "getLastBlockNumber") {
      if (hangs(message, lastBlockReads)) return new Promise<never>(() => undefined);
      lastBlockReads += 1;
      return script.lastBlock;
    }
    throw new Error(`no recorded answer for nodeCall ${message}`);
  });
  vi.spyOn(adapter.raw, "getTxByHash").mockImplementation(async () => {
    reads.push("getTxByHash");
    const step = answerAt(script.reads, rowReads++);
    if (step?.getTxByHashError !== undefined) throw step.getTxByHashError;
    return step?.getTxByHash;
  });
  vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue(script.block);
  vi.spyOn(adapter.raw, "getAddressNonce").mockResolvedValue(script.accountNonce ?? 0);
  const broadcast = vi.spyOn(adapter.raw.tx, "broadcast")
    .mockRejectedValue(new Error("nothing is broadcast while reconciling"));
  return { adapter, reads, broadcast };
}

/** A wallet journal holding one broadcast native self-transfer, as recorded. */
async function journalledTransfer(write: RecordedWrite): Promise<DemosWriteJournalLease> {
  const journal = createInMemoryDemosWriteJournal();
  const lease = await journal.acquire({ chainIdentity: CHAIN, wallet: SENDER });
  const payer = SENDER.replace(/^0x/, "");
  await lease.put({
    writeId: `pay-dem-${write.hash}`,
    generation: lease.generation,
    kind: "native-transfer",
    operation: "transfer",
    stage: "broadcast-intent",
    logicalName: "pay-dem:pay-dem:job:0",
    programName: "native-dem-transfer",
    owner: payer,
    nativeAddress: payer,
    valueHash: "34".repeat(32),
    nonce: write.nonce,
    txRef: write.hash,
    transfer: {
      payer,
      payee: payer,
      amountOs: write.amountOs,
      denomination: "os",
      network: "demos",
      maxTotalDebitOs: (BigInt(write.amountOs) + 2_000_000_000n).toString(),
      settlementKey: "pay-dem:job:0",
    },
    updatedAt: Date.now(),
  });
  return lease;
}

// Block 74920 was not read in the pending run. This block only lets the step
// after the wait authenticate the row; the wait itself never reads it.
function blockListing(number: number, hash: string) {
  return {
    number,
    hash: "block-listing",
    status: "confirmed",
    content: { ordered_transactions: [hash], timestamp: 1_794_331_326 },
    validation_data: { signatures: {} },
  };
}

async function reconcile(
  adapter: DemosAdapter,
  lease: DemosWriteJournalLease,
): Promise<unknown> {
  return adapter.reconcileWalletJournal(lease, RECONCILE_MS, { pollMs: 1 })
    .then(() => undefined, (error: unknown) => error);
}

function stages(lease: DemosWriteJournalLease): string[] {
  return lease.snapshot.records.map((record) => record.stage);
}

/** The value demosdk's `call()` returns when its HTTP post throws. */
async function sdkTransportFailure(): Promise<unknown> {
  const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: CHAIN });
  await adapter.initialize();
  Object.assign(adapter.raw, {
    _doPost: async () => {
      throw new Error("socket hang up");
    },
  });
  return adapter.raw.nodeCall("getTransactionStatus", { hash: pending.write.hash });
}

/** The error demosdk's `getTxByHash()` throws when its HTTP post throws. */
async function sdkRowTransportError(): Promise<Error> {
  const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: CHAIN });
  await adapter.initialize();
  Object.assign(adapter.raw, {
    _doPost: async () => {
      throw new Error("socket hang up");
    },
  });
  try {
    await adapter.raw.getTxByHash(pending.write.hash);
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected getTxByHash to throw an Error, got ${String(error)}`);
  }
  throw new Error("expected getTxByHash to throw on a transport failure");
}

function expectUnresolved(error: unknown, write: RecordedWrite): AnchorWaitError {
  expect(error).toBeInstanceOf(AnchorWaitError);
  const unresolved = error as AnchorWaitError;
  expect(unresolved.code).toBe("demos-write-unresolved");
  expect(unresolved.message).toContain(write.hash);
  expect(unresolved.message).toContain(`signed nonce ${write.nonce}`);
  return unresolved;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Demos write outcome from recorded testnet answers", () => {
  it("keeps polling a pending write until its row reads confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, reads } = await scriptedAdapter({
      reads: [rounds.B1, rounds.B36, rounds.C],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(lease.snapshot.records[0]?.blockNumber).toBe(74_920);
    expect(reads.filter((read) => read === "getTransactionStatus")).toHaveLength(3);
    await lease.release();
  });

  it("decides nothing from a null row while the status already reads included", async () => {
    const { write, rounds } = pending;
    const { adapter, reads } = await scriptedAdapter({
      // The status index and the row can advance in either order; this pairs
      // round C's status with the null row every earlier round returned.
      reads: [
        { getTransactionStatus: rounds.C.getTransactionStatus, getTxByHash: rounds.B36.getTxByHash },
        rounds.C,
      ],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(reads.filter((read) => read === "getTxByHash")).toHaveLength(2);
    await lease.release();
  });

  it("reads the hash again after the nonce before stopping an unknown write", async () => {
    const { write, rounds } = pending;
    const { adapter, reads } = await scriptedAdapter({
      // Round B36 showed the nonce moving before any hash read showed the
      // write. This keeps that order: the first hash read answers as for a
      // hash the node does not hold, then the nonce moves, then round C.
      reads: [pending.neverSeen.B1, rounds.C],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    const nonceRead = reads.indexOf("getAddressNonce");
    expect(nonceRead).toBeGreaterThan(-1);
    expect(reads.indexOf("getTransactionStatus", nonceRead)).toBeGreaterThan(nonceRead);
    expect(reads.indexOf("getTxByHash", nonceRead)).toBeGreaterThan(nonceRead);
    await lease.release();
  });

  it("stops a journalled write the node does not know and keeps the wallet blocked", async () => {
    const { writes, rounds } = late;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [rounds.B1.L],
      nonces: [rounds.B1.getAddressNonce],
      lastBlock: rounds.B1.getLastBlockNumber,
    });
    const lease = await journalledTransfer(writes.L);

    const first = expectUnresolved(await reconcile(adapter, lease), writes.L);
    expect(first.message).toContain(`account nonce ${rounds.B1.getAddressNonce}`);
    expect(first.message).toContain(`last block ${rounds.B1.getLastBlockNumber}`);
    expect(stages(lease)).toEqual(["broadcast-intent"]);

    expectUnresolved(await reconcile(adapter, lease), writes.L);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("reads a zero account nonce as a real nonce, not as a failed read", async () => {
    const { write, rounds } = pending;
    const { adapter } = await scriptedAdapter({
      reads: [pending.neverSeen.B1],
      nonces: [readOnly.returned.getAddressNonceMalformedAddress],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("account nonce 0");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it.each([
    ["a bare string", () => readOnly.returned.getAddressInfoMalformedAddress],
    ["an unknown-message object", () => sameBlock.unknownMessage],
  ])("fails closed on %s as the account nonce", async (_label, nonceAnswer) => {
    const { write, rounds } = pending;
    const { adapter } = await scriptedAdapter({
      reads: [pending.neverSeen.B1],
      nonces: [await nonceAnswer()],
      lastBlock: rounds.B36.getLastBlockNumber,
      accountNonce: rounds.A.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("account nonce answer is not a non-negative integer");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it.each([
    ["a bare string", () => readOnly.returned.getTxByHashEmptyHash],
    ["an error object without a state", () => readOnly.returned.getTransactionStatusEmptyHash],
    ["an unknown-message object", () => sameBlock.unknownMessage],
  ])("fails closed on %s as the status, even beside a confirmed row", async (_label, status) => {
    const { write, rounds } = pending;
    const { adapter } = await scriptedAdapter({
      reads: [{ getTransactionStatus: await status(), getTxByHash: rounds.C.getTxByHash }],
      lastBlock: rounds.B36.getLastBlockNumber,
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("status answer");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it.each([
    ["a bare string", () => readOnly.returned.getTxByHashEmptyHash],
    ["an unknown-message object", () => sameBlock.unknownMessage],
  ])("fails closed on %s as the transaction row", async (_label, row) => {
    const { write, rounds } = pending;
    const { adapter } = await scriptedAdapter({
      reads: [{ getTransactionStatus: rounds.C.getTransactionStatus, getTxByHash: await row() }],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("transaction row");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it("returns included once the status reads included and the row reads confirmed", async () => {
    const { writes, rounds, block74933 } = sameBlock;
    const { adapter } = await scriptedAdapter({
      reads: [rounds.B40.B],
      block: block74933,
      accountNonce: rounds.B40.getAddressNonce,
    });
    const lease = await journalledTransfer(writes.B);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(lease.snapshot.records).toMatchObject([{
      stage: "canonical-confirmed",
      blockNumber: 74_933,
      blockHash: "e31332491c741997202d26548cda1d67ac0550d9907ee371431bae729b773ebd",
    }]);
    await lease.release();
  });

  it("keeps the same-block loser and blocks the wallet although its status reads included", async () => {
    const { writes, rounds } = sameBlock;
    const { adapter, broadcast } = await scriptedAdapter({ reads: [rounds.B1.A, rounds.B40.A] });
    const lease = await journalledTransfer(writes.A);

    const error = expectUnresolved(await reconcile(adapter, lease), writes.A);
    expect(error.message).toContain("recorded as failed");

    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("keeps an included transfer whose row then reads failed and blocks the wallet", async () => {
    const { writes, rounds } = sameBlock;
    const { adapter, reads } = await scriptedAdapter({
      // Included before the row is readable, as the nonce and status can lead
      // the row; then the loser's recorded failed row.
      reads: [
        { getTransactionStatus: rounds.B40.A.getTransactionStatus, getTxByHash: rounds.B1.A.getTxByHash },
        rounds.B40.A,
      ],
    });
    const lease = await journalledTransfer(writes.A);

    const error = expectUnresolved(await reconcile(adapter, lease), writes.A);
    expect(error.message).toContain("recorded as failed");

    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(reads.filter((read) => read === "getTxByHash")).toHaveLength(2);
    await lease.release();
  });

  it("a transport failure then a confirmed row ends confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [
        { getTransactionStatus: await sdkTransportFailure(), getTxByHash: rounds.B1.getTxByHash },
        rounds.C,
      ],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  // The node answers a failure of its own lookup with
  // `{result: 500, response: {error: "INTERNAL_ERROR"}}`; demosdk passes back
  // only `response` for a node call.
  const nodeReadError = { error: "INTERNAL_ERROR" };

  it("the node's read-error status beside a confirmed row ends confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: nodeReadError, getTxByHash: rounds.C.getTxByHash }],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a pending write, then the node's read-error status, then a confirmed row ends confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [
        rounds.B1,
        { getTransactionStatus: nodeReadError, getTxByHash: rounds.B1.getTxByHash },
        rounds.C,
      ],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a transport failure then a failed row keeps the transfer and blocks the wallet", async () => {
    const { writes, rounds } = sameBlock;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [
        { getTransactionStatus: rounds.B1.A.getTransactionStatus, getTxByHash: await sdkTransportFailure() },
        rounds.B40.A,
      ],
    });
    const lease = await journalledTransfer(writes.A);

    const error = expectUnresolved(await reconcile(adapter, lease), writes.A);
    expect(error.message).toContain("recorded as failed");

    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("status transport failures beside a missing row until the deadline end demos-write-unresolved", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: await sdkTransportFailure(), getTxByHash: rounds.B1.getTxByHash }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain(`last account nonce read ${rounds.B36.getAddressNonce}`);
    const failures = Number(/only transport failures: (\d+)/.exec(error.message)?.[1]);
    expect(failures).toBeGreaterThan(1);
    expect(failures).toBe(reads.filter((read) => read === "getAddressNonce").length);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a transport failure on the nonce read then a confirmed row ends confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [pending.neverSeen.B1, rounds.C],
      nonces: [await sdkTransportFailure()],
      lastBlock: rounds.B36.getLastBlockNumber,
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(reads.filter((read) => read === "getAddressNonce")).toHaveLength(1);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("reads a decimal-string account nonce as the nonce", async () => {
    const { writes, rounds } = late;
    const { adapter } = await scriptedAdapter({
      reads: [rounds.B1.L],
      nonces: [String(rounds.B1.getAddressNonce)],
      lastBlock: rounds.B1.getLastBlockNumber,
    });
    const lease = await journalledTransfer(writes.L);

    const error = expectUnresolved(await reconcile(adapter, lease), writes.L);
    expect(error.message).toContain(`account nonce ${rounds.B1.getAddressNonce}, so nonce`);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it("a nonce-read transport failure then pending answers until the deadline is a plain timeout", async () => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [pending.neverSeen.B1, rounds.B1],
      nonces: [await sdkTransportFailure()],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = await reconcile(adapter, lease);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("timeout");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("transport failures on the nonce read until the deadline end demos-write-unresolved", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [pending.neverSeen.B1],
      nonces: [await sdkTransportFailure()],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("account nonce could not be read");
    expect(error.message).toContain("account nonce not readable");
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    const failures = Number(/only transport failures: (\d+)/.exec(error.message)?.[1]);
    expect(failures).toBeGreaterThan(1);
    expect(failures).toBe(reads.filter((read) => read === "getAddressNonce").length);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("transport failures until the deadline end demos-write-unresolved with their count", async () => {
    const { write, rounds } = pending;
    const transportFailure = await sdkTransportFailure();
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: transportFailure, getTxByHash: transportFailure }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain(`last account nonce read ${rounds.B36.getAddressNonce}`);
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    const failures = Number(/only transport failures: (\d+)/.exec(error.message)?.[1]);
    // Each round answered by two transport failures then reads the account
    // nonce once; a round cut off by the deadline is neither counted nor read.
    expect(failures).toBeGreaterThan(2);
    expect(failures).toBe(2 * reads.filter((read) => read === "getAddressNonce").length);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it.each([pending.rounds.B36.getAddressNonce, 0, undefined])(
    "reports nonce %s from the last successful read after nonce-read transport failures",
    async (accountNonce) => {
      const { write, rounds } = pending;
      const transportFailure = await sdkTransportFailure();
      const { adapter, reads, broadcast } = await scriptedAdapter({
        reads: [{ getTransactionStatus: transportFailure, getTxByHash: transportFailure }],
        nonces: accountNonce === undefined
          ? [transportFailure]
          : [accountNonce, transportFailure],
        lastBlock: rounds.B36.getLastBlockNumber,
      });
      const lease = await journalledTransfer(write);

      const error = expectUnresolved(await reconcile(adapter, lease), write);
      expect(reads.filter((read) => read === "getAddressNonce").length).toBeGreaterThan(1);
      expect(error.message).toContain(accountNonce === undefined
        ? "account nonce not readable"
        : `last account nonce read ${accountNonce}`);
      expect(stages(lease)).toEqual(["broadcast-intent"]);
      expect(broadcast).not.toHaveBeenCalled();
      await lease.release();
    },
  );

  it("a last-block read cut off by the deadline keeps the block number read before it", async () => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [pending.neverSeen.B1],
      nonces: [await sdkTransportFailure()],
      lastBlock: rounds.B36.getLastBlockNumber,
      hangAfter: { getLastBlockNumber: 1 },
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a deadline between a round's status read and its nonce read, after a nonce-read transport failure, ends demos-write-unresolved", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [pending.neverSeen.B1],
      nonces: [await sdkTransportFailure()],
      lastBlock: rounds.B36.getLastBlockNumber,
      deadlineDuringStatusRead: 2,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("account nonce could not be read");
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    expect(error.message).toContain("only transport failures: 1;");
    // The second round read the hash, then the deadline stopped it before
    // its nonce read went out.
    expect(reads.filter((read) => read === "getTransactionStatus")).toHaveLength(2);
    expect(reads.filter((read) => read === "getAddressNonce")).toHaveLength(1);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("an account-nonce read cut off by the deadline keeps the nonce read before it", async () => {
    const { write, rounds } = pending;
    const transportFailure = await sdkTransportFailure();
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: transportFailure, getTxByHash: transportFailure }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
      hangAfter: { getAddressNonce: 1 },
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain(`last account nonce read ${rounds.B36.getAddressNonce}`);
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("status transport failures beside a throwing getTxByHash until the deadline end demos-write-unresolved", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [{
        getTransactionStatus: await sdkTransportFailure(),
        getTxByHashError: await sdkRowTransportError(),
      }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain(`last account nonce read ${rounds.B36.getAddressNonce}`);
    expect(error.message).toContain(`last block ${rounds.B36.getLastBlockNumber}`);
    const failures = Number(/only transport failures: (\d+)/.exec(error.message)?.[1]);
    expect(failures).toBeGreaterThan(1);
    expect(failures).toBe(reads.filter((read) => read === "getAddressNonce").length);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a throwing getTxByHash beside an included status records a row read error and keeps the wallet blocked", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [{
        getTransactionStatus: rounds.C.getTransactionStatus,
        getTxByHashError: await sdkRowTransportError(),
      }],
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
      deadlineDuringStatusRead: 2,
    });
    const lease = await journalledTransfer(write);

    const error = await reconcile(adapter, lease);
    expect(error).toBeInstanceOf(AnchorWaitError);
    if (!(error instanceof AnchorWaitError)) return;
    expect(error.code).toBe("timeout");
    expect(error.receipt.state).toBe("included");
    expect(error.receipt.blockNumber).toBe(74_920);
    expect(error.receipt.lastObservedState).toBe("included-execution-read-error");
    expect(reads.filter((read) => read === "getTxByHash")).toHaveLength(2);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("a throwing getTxByHash on the unknown-write recheck keeps polling until the row reads confirmed", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [
        pending.neverSeen.B1,
        {
          getTransactionStatus: pending.neverSeen.B1.getTransactionStatus,
          getTxByHashError: await sdkRowTransportError(),
        },
        rounds.C,
      ],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expect(await reconcile(adapter, lease)).toBeUndefined();

    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(reads.filter((read) => read === "getAddressNonce")).toHaveLength(1);
    expect(reads.filter((read) => read === "getTxByHash")).toHaveLength(3);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  const currentUnknownStatus = (checkedThroughBlock: unknown) => ({
    result: 404,
    response: { state: "unknown", checkedThroughBlock },
    extra: { reason: "not_found" },
    require_reply: false,
  });

  const unknownStatus = (checkedThroughBlock: unknown) => ({
    state: "unknown",
    checkedThroughBlock,
  });

  // The wallet of the scripted storage writes signs each one for real, over the bare hash the approved network asks for.
  const STORAGE_SIGNER = createTestEd25519Signer();

  async function scriptedStorageWrite(options: {
    txRef: string;
    blockNumber: number;
    statusReads: unknown[];
    value: Record<string, unknown>;
    name: string;
    metadata?: Record<string, unknown>;
    /** The node knows the write only once its account nonce was read; until then the unknown answers repeat. */
    knownAfterNonceRead?: true;
  }) {
    const SENDER = STORAGE_SIGNER.address;
    const writeJournal = createInMemoryDemosWriteJournal();
    const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: CHAIN, writeJournal });
    vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
      chainId: null, genesisHash: CHAIN, genesisDataHash: null, source: "genesis-read",
    });
    await adapter.initialize();
    Object.assign(adapter, { connected: true });

    let statusIndex = 0;
    let rowIndex = 0;
    let statusReadsBeforeNonceRead: number | undefined;
    const statusCalls: unknown[] = [];
    const known = (index: number) => options.knownAfterNonceRead
      ? statusReadsBeforeNonceRead !== undefined
      : index >= options.statusReads.length - 1;

    vi.spyOn(adapter.raw, "getAddress").mockReturnValue(SENDER);
    vi.spyOn(
      adapter as unknown as { nextAnchorNonce(): Promise<number> },
      "nextAnchorNonce",
    ).mockResolvedValue(1);
    vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({ status: "absent" });
    vi.spyOn(adapter.raw, "getAddressNonce").mockResolvedValue(1);
    vi.spyOn(adapter.raw, "nodeCall").mockImplementation(async (message: unknown) => {
      if (message === "getTransactionStatus") {
        const index = statusIndex++;
        const answer = known(index)
          ? options.statusReads.at(-1)
          : answerAt(options.statusReads.slice(0, -1), index);
        statusCalls.push(answer);
        return answer;
      }
      if (message === "getAddressNonce") {
        statusReadsBeforeNonceRead ??= statusCalls.length;
        return 1;
      }
      if (message === "getLastBlockNumber") return options.blockNumber;
      throw new Error(`no recorded answer for nodeCall ${String(message)}`);
    });
    fundDemosWallet(adapter.raw);
    vi.spyOn(adapter.raw, "getTxByHash").mockImplementation(async () => {
      if (!known(rowIndex++)) return null;
      return {
        status: "confirmed",
        hash: options.txRef,
        blockNumber: options.blockNumber,
      };
    });
    vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue(
      blockListing(options.blockNumber, options.txRef),
    );
    const readStorage = vi.spyOn(adapter.raw.storagePrograms, "read").mockImplementation(
      async (address: string) => ({
        success: true,
        storageAddress: address,
        owner: SENDER,
        programName: options.name,
        data: options.value,
        createdByTx: options.txRef,
        ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      }) as never,
    );
    const sign = vi.spyOn(adapter.raw.storagePrograms, "sign").mockImplementation(
      async (payload: unknown) => {
        const write = payload as Record<string, unknown>;
        return {
          hash: options.txRef,
          content: {
            type: "storageProgram",
            from: SENDER,
            to: write.storageAddress,
            nonce: 1,
            data: ["storageProgram", write],
          },
          signature: STORAGE_SIGNER.signHash(options.txRef),
        } as never;
      },
    );
    vi.spyOn(adapter.raw.tx, "confirm").mockImplementation(
      async (payload: unknown) => payload as never,
    );
    const broadcast = vi.spyOn(adapter.raw.tx, "broadcast")
      .mockResolvedValue(nodeBroadcastAnswer(options.txRef) as never);

    return {
      adapter,
      writeJournal,
      broadcast,
      sign,
      readStorage,
      statusCalls,
      statusReadsBeforeNonceRead: () => statusReadsBeforeNonceRead,
    };
  }

  it.each([
    ["older envelope", { result: 200, response: { state: "unknown" }, extra: "", require_reply: false }],
    ["current 404 envelope", currentUnknownStatus(74_919)],
    ["inner unknown status with checkedThroughBlock", unknownStatus(74_919)],
    ["inner unknown status with checkedThroughBlock 0", unknownStatus(0)],
  ])("stops an unknown journalled write on %s without freeing or resending it", async (_label, status) => {
    const { writes, rounds } = late;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: status, getTxByHash: null }],
      nonces: [rounds.B1.getAddressNonce],
      lastBlock: rounds.B1.getLastBlockNumber,
    });
    const lease = await journalledTransfer(writes.L);

    const error = expectUnresolved(await reconcile(adapter, lease), writes.L);
    expect(error.message).toContain(`account nonce ${rounds.B1.getAddressNonce}`);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("rejects a result 200 unknown envelope with checkedThroughBlock as unrecognised", async () => {
    const { write, rounds } = pending;
    const { adapter } = await scriptedAdapter({
      reads: [{
        getTransactionStatus: { result: 200, response: { state: "unknown", checkedThroughBlock: 74_919 }, extra: "", require_reply: false },
        getTxByHash: null,
      }],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("status answer");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    await lease.release();
  });

  it.each([
    ["extra member", { ...currentUnknownStatus(74_919), extraMember: true }],
    ["checkedThroughBlock as text", currentUnknownStatus("74919")],
    ["negative checkedThroughBlock", currentUnknownStatus(-1)],
    ["another reason", { ...currentUnknownStatus(74_919), extra: { reason: "other" } }],
    ["result 404 with null", { result: 404, response: null, extra: { reason: "not_found" }, require_reply: false }],
  ])("treats malformed 404 status (%s) as a transport failure rather than unknown", async (_label, status) => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: status, getTxByHash: null }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("only transport failures:");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it.each([
    ["extra member", { ...unknownStatus(74_919), extraMember: true }],
    ["checkedThroughBlock as text", unknownStatus("74919")],
    ["fractional checkedThroughBlock", unknownStatus(74_919.5)],
    ["negative checkedThroughBlock", unknownStatus(-1)],
    ["negative zero checkedThroughBlock", unknownStatus(-0)],
    ["unsafe integer checkedThroughBlock", unknownStatus(Number.MAX_SAFE_INTEGER + 1)],
    ["null checkedThroughBlock", unknownStatus(null)],
  ])("rejects malformed inner unknown status (%s) as unrecognised", async (_label, status) => {
    const { write, rounds } = pending;
    const { adapter, broadcast } = await scriptedAdapter({
      reads: [{ getTransactionStatus: status, getTxByHash: null }],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
    });
    const lease = await journalledTransfer(write);

    const error = expectUnresolved(await reconcile(adapter, lease), write);
    expect(error.message).toContain("status answer");
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("confirms a write once after two unknown misses with checkedThroughBlock", async () => {
    const { write, rounds } = pending;
    const { adapter, reads, broadcast } = await scriptedAdapter({
      reads: [
        { getTransactionStatus: unknownStatus(74_918), getTxByHash: null },
        { getTransactionStatus: unknownStatus(74_919), getTxByHash: null },
        rounds.C,
      ],
      nonces: [rounds.B36.getAddressNonce],
      lastBlock: rounds.B36.getLastBlockNumber,
      block: blockListing(74_920, write.hash),
      accountNonce: rounds.C.getAddressNonce,
    });
    const lease = await journalledTransfer(write);

    expectUnresolved(await reconcile(adapter, lease), write);
    expect(stages(lease)).toEqual(["broadcast-intent"]);
    expect(reads.filter((read) => read === "getTransactionStatus")).toHaveLength(2);

    expect(await reconcile(adapter, lease)).toBeUndefined();
    expect(stages(lease)).toEqual(["canonical-confirmed"]);
    expect(reads.filter((read) => read === "getTransactionStatus")).toHaveLength(3);
    expect(broadcast).not.toHaveBeenCalled();
    await lease.release();
  });

  it("confirms a healthy storage write once after two unknown polls with checkedThroughBlock", async () => {
    const SENDER = STORAGE_SIGNER.address;
    const txRef = "tx-healthy-unknown-checked-through";
    const name = "listing-v1";
    const value = { serviceId: "svc", version: 1 };
    const address = StorageProgram.deriveStorageAddress(SENDER, name, 1, "");
    const {
      adapter,
      writeJournal,
      broadcast,
      sign,
      statusCalls,
    } = await scriptedStorageWrite({
      txRef,
      blockNumber: 74_920,
      statusReads: [
        unknownStatus(74_918),
        unknownStatus(74_919),
        { state: "included", blockNumber: 74_920 },
      ],
      value,
      name,
    });

    await expect(
      adapter.anchorAndWait(name, value, {
        completion: "read-visible",
        timeoutMs: RECONCILE_MS,
        pollMs: 1,
      }),
    ).resolves.toMatchObject({
      state: "read-visible",
      txRef,
      blockNumber: 74_920,
      address,
    });
    expect(statusCalls.slice(0, 3)).toEqual([
      unknownStatus(74_918),
      unknownStatus(74_919),
      { state: "included", blockNumber: 74_920 },
    ]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);

    const lease = await writeJournal.acquire({ chainIdentity: CHAIN, wallet: SENDER });
    expect(lease.snapshot.records).toHaveLength(1);
    expect(lease.snapshot.records[0]).toMatchObject({
      txRef,
      blockNumber: 74_920,
      nativeAddress: address,
      stage: "native-visible",
    });
    await lease.release();
  });

  it("confirms anchorWriteOnce by reading the nonce and the hash again after two unknown polls, and returns evidence", async () => {
    const SENDER = STORAGE_SIGNER.address;
    const txRef = "tx-write-once-unknown-checked-through";
    const name = "listing-v1";
    const value = { serviceId: "svc", version: 1 };
    const metadata = { logicalAddress: "dacs1:seller:svc:v1" };
    const address = StorageProgram.deriveStorageAddress(SENDER, name, 1, "");
    const {
      adapter,
      writeJournal,
      broadcast,
      sign,
      readStorage,
      statusCalls,
      statusReadsBeforeNonceRead,
    } = await scriptedStorageWrite({
      txRef,
      blockNumber: 74_920,
      statusReads: [
        unknownStatus(74_918),
        unknownStatus(74_919),
        { state: "included", blockNumber: 74_920 },
      ],
      value,
      name,
      metadata,
      knownAfterNonceRead: true,
    });

    await expect(
      adapter.anchorWriteOnce(name, value, {
        timeoutMs: 200,
        pollMs: 1,
        metadata,
      }),
    ).resolves.toMatchObject({
      address,
      txRef,
      demosEvidence: {
        evidenceVersion: "1",
        chainIdentity: CHAIN,
        writer: SENDER,
        logicalName: name,
        nativeAddress: address,
        operation: "create",
        nonce: 1,
        transactionRef: txRef,
        blockNumber: 74_920,
        blockHash: "block-listing",
        blockTimestamp: 1_794_331_326_000,
      },
    });
    // The write's own wait and its background wait poll side by side: each sees "unknown" once,
    // and the second "unknown" of the write's own wait leads to the nonce read.
    expect(statusReadsBeforeNonceRead()).toBeGreaterThanOrEqual(3);
    expect(statusCalls.slice(0, 3)).toEqual([
      unknownStatus(74_918),
      unknownStatus(74_919),
      unknownStatus(74_919),
    ]);
    expect(statusCalls.at(-1)).toEqual({ state: "included", blockNumber: 74_920 });
    expect(readStorage).toHaveBeenCalledWith(address);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);

    const lease = await writeJournal.acquire({ chainIdentity: CHAIN, wallet: SENDER });
    expect(lease.snapshot.records).toHaveLength(1);
    expect(lease.snapshot.records[0]).toMatchObject({
      txRef,
      blockNumber: 74_920,
      nativeAddress: address,
      stage: "native-visible",
    });
    await lease.release();
  });
});
