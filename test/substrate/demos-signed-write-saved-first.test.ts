/**
 * A signed record write is saved before the node gets its bytes. Each test stops
 * the writing process at one step, reopens the journal in a new process and counts
 * signatures, confirmations and broadcasts. The node and its chain are in memory
 * and outlive every process.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AnchorWaitError,
  DemosAdapter,
  createFsDemosWriteJournal,
  createInMemoryDemosWriteJournal,
  type DemosWriteJournal,
  type DemosWriteJournalLease,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";

import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";

const SIGNER = createTestEd25519Signer();
const WALLET = SIGNER.address;
const PAYEE = "cd".repeat(32);
const KEY = { chainIdentity: "test-chain", wallet: WALLET };
const BLOCK = 42;
const OS_PER_DEM = 1_000_000_000n;
const WAIT = { timeoutMs: 1_000, pollMs: 1 };

interface SignedWrite {
  hash: string;
  content: { nonce: number; [field: string]: unknown };
  signature: { type: "ed25519"; data: string };
}

/** What the node answers to `confirm`, or does instead of answering. */
type ConfirmAnswer = (signed: SignedWrite) => Promise<unknown>;

const confirmed: ConfirmAnswer = async (signed) => ({
  response: { data: { valid: true, transaction: { hash: signed.hash } } },
});

const confirmedWithFee = (fee: string): ConfirmAnswer => async (signed) => ({
  response: {
    data: {
      valid: true,
      transaction: { hash: signed.hash },
      gas_operation: { fees: { network_fee: fee, rpc_fee: "0", additional_fee: "0" } },
    },
  },
});

function fakeNode() {
  const signed: SignedWrite[] = [];
  const chain = new Map<string, SignedWrite["content"]>();
  const node = {
    signed,
    confirms: 0,
    broadcasts: 0,
    failed: new Set<string>(),
    /** Nonces used by something other than the writes of these tests. */
    foreignNonces: 0,
    confirmAnswer: confirmed,
    /** What the node answers about the wallet's balance, its unit and the fees. */
    funds: {
      account: async (): Promise<unknown> => ({ balance: 1_000n * OS_PER_DEM, nonce: chain.size }),
      network: async (): Promise<unknown> => ({
        forks: {
          osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
          signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
        },
        chainId: 1,
      }),
      parameters: async (): Promise<unknown> => ({ networkFee: 1, rpcFee: 1 }),
    },
    execute(hash: string, content: SignedWrite["content"]) {
      chain.set(hash, content);
    },
    executeSigned(index = 0) {
      const write = signed[index]!;
      chain.set(write.hash, write.content);
      return write.hash;
    },
    accountNonce: () => chain.size + node.foreignNonces,
    status: (hash: string) =>
      chain.has(hash) ? { state: "included", blockNumber: BLOCK }
        : node.failed.has(hash) ? { state: "failed", blockNumber: BLOCK }
          : { state: "unknown" },
    row: (hash: string) => {
      if (chain.has(hash)) {
        return { hash, status: "confirmed", blockNumber: BLOCK, content: chain.get(hash) };
      }
      const write = node.failed.has(hash) ? signed.find((entry) => entry.hash === hash) : undefined;
      return write ? { hash, status: "failed", blockNumber: BLOCK, content: write.content } : null;
    },
    block: (number: number) => ({
      number,
      hash: `block-${number}`,
      status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [...chain.keys()] },
      validation_data: { signatures: ["validator-test-signature"] },
    }),
    program(address: string) {
      const found = [...chain].reverse().find(([, content]) => content.to === address);
      if (!found) throw Object.assign(new Error("not found"), { response: { status: 404 } });
      const [hash, content] = found;
      const payload = (content.data as [string, Record<string, unknown>])[1];
      return {
        success: true,
        storageAddress: address,
        owner: WALLET,
        programName: payload.programName,
        data: payload.data,
        metadata: payload.metadata,
        createdByTx: hash,
        lastModifiedByTx: hash,
        interactionTxs: [hash],
      };
    },
  };
  return node;
}

const STOPS = [
  { stop: "before signing", saved: false, signed: 0, confirms: 0, broadcasts: 0 },
  { stop: "after signing and before the save", saved: false, signed: 1, confirms: 0, broadcasts: 0 },
  { stop: "after the save and before confirm", saved: true, signed: 1, confirms: 0, broadcasts: 0 },
  { stop: "during confirm", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after confirm and before the broadcast mark", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after the broadcast mark", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after the broadcast", saved: true, signed: 1, confirms: 1, broadcasts: 1 },
] as const;
type Stop = (typeof STOPS)[number]["stop"];

const JOURNALS = [
  {
    journal: "memory",
    async open(): Promise<() => Promise<DemosWriteJournal>> {
      const journal = createInMemoryDemosWriteJournal();
      return async () => journal;
    },
  },
  {
    journal: "file",
    async open(): Promise<() => Promise<DemosWriteJournal>> {
      const dir = await mkdtemp(join(tmpdir(), "dacs-signed-write-"));
      directories.push(dir);
      return () => createFsDemosWriteJournal({ dir });
    },
  },
] as const;

const WRITES = [
  {
    kind: "mutable",
    write: (adapter: DemosAdapter, name: string) =>
      adapter.anchorAndWait(name, { value: 1 }, { completion: "included", ...WAIT }),
  },
  {
    kind: "immutable",
    write: (adapter: DemosAdapter, name: string) =>
      adapter.anchorWriteOnce(name, { value: 1 }, WAIT),
  },
] as const;

const directories: string[] = [];
let processCount = 0;

/** One wallet's journal and node, shared by every process of a test. */
async function openWorld(journal: (typeof JOURNALS)[number] = JOURNALS[0]) {
  const node = fakeNode();
  const reopen = await journal.open();
  return {
    node,
    reopen,
    async rows(): Promise<readonly DemosWriteJournalRecord[]> {
      const lease = await (await reopen()).acquire(KEY);
      await lease.release();
      return lease.snapshot.records;
    },
    async put(record: Omit<DemosWriteJournalRecord, "generation" | "updatedAt">) {
      const lease = await (await reopen()).acquire(KEY);
      await lease.put({ ...record, generation: lease.generation, updatedAt: 1 });
      await lease.release();
    },
  };
}
type World = Awaited<ReturnType<typeof openWorld>>;

/**
 * One process that writes with the wallet. With `stop`, the call at that step
 * waits for `resume`; `kill` ends the process, which gives its lease back.
 */
async function startProcess(world: World, stop?: Stop, maximumFeeOs?: bigint) {
  const { node } = world;
  const journal = await world.reopen();
  const leases: DemosWriteJournalLease[] = [];
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const halt = async (at: Stop) => {
    if (at !== stop) return;
    reached();
    await resumed;
  };
  processCount += 1;
  const adapter = new DemosAdapter({
    // Adapters of one process queue their writes by address, so each process has its own.
    rpc: `https://node-${processCount}.test`,
    chainIdentity: KEY.chainIdentity,
    writeJournal: {
      async acquire(key) {
        const lease = await journal.acquire(key);
        leases.push(lease);
        const put = lease.put.bind(lease);
        lease.put = async (record) => {
          if (record.stage === "signed") await halt("after signing and before the save");
          if (record.stage === "broadcast-intent") {
            await halt("after confirm and before the broadcast mark");
          }
          await put(record);
          if (record.stage === "signed") await halt("after the save and before confirm");
          if (record.stage === "broadcast-intent") await halt("after the broadcast mark");
        };
        return lease;
      },
    },
    ...(maximumFeeOs === undefined ? {} : { maximumFeeOs }),
  });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null, genesisHash: "test-chain", genesisDataHash: null, source: "genesis-read",
  });
  await adapter.initialize();
  const raw = adapter.raw as any;
  raw.connect = async () => undefined;
  raw.getAddress = () => WALLET;
  raw.getAddressNonce = async () => node.accountNonce();
  raw.getAddressInfo = async () => node.funds.account();
  raw.getNetworkInfo = async () => node.funds.network();
  raw.nodeCall = async (message: string, data?: { hash: string }) =>
    message === "getNetworkInfo" ? raw.getNetworkInfo()
      : message === "getTransactionStatus" ? node.status(data!.hash)
        : message === "getAddressNonce" ? node.accountNonce()
          : message === "getNetworkParameters" ? node.funds.parameters() : BLOCK;
  raw.getTxByHash = async (hash: string) => node.row(hash);
  raw.getBlockByNumber = async (number: number) => node.block(number);
  raw.storagePrograms.read = async (address: string) => node.program(address);
  raw.storagePrograms.sign = async (payload: Record<string, unknown>, options: { nonce: number }) => {
    await halt("before signing");
    const hash = `tx-${node.signed.length + 1}`;
    const write: SignedWrite = {
      hash,
      content: {
        type: "storageProgram",
        from: WALLET,
        to: payload.storageAddress,
        nonce: options.nonce,
        data: ["storageProgram", payload],
        transaction_fee: { network_fee: "1", rpc_fee: "0", additional_fee: "0" },
      },
      signature: SIGNER.signHash(hash),
    };
    node.signed.push(write);
    return write;
  };
  raw.tx.confirm = async (write: SignedWrite) => {
    node.confirms += 1;
    await halt("during confirm");
    return node.confirmAnswer(write);
  };
  raw.tx.broadcast = async (validity: any) => {
    node.broadcasts += 1;
    await halt("after the broadcast");
    const { hash } = validity.response.data.transaction;
    node.execute(hash, node.signed.find((write) => write.hash === hash)!.content);
    return nodeBroadcastAnswer(hash);
  };
  vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({ status: "absent" });
  await adapter.connect();
  return {
    adapter,
    stopped,
    resume,
    async kill() {
      for (const lease of leases) await lease.release();
    },
    /** What a payment does with the shared journal before it signs. */
    async startPayment() {
      const lease = await journal.acquire(KEY);
      try {
        await adapter.reconcileWalletJournal(lease, WAIT.timeoutMs, { pollMs: WAIT.pollMs });
      } finally {
        await lease.release();
      }
    },
  };
}

async function refusal(work: Promise<unknown>): Promise<AnchorWaitError> {
  const error = await work.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AnchorWaitError);
  return error as AnchorWaitError;
}

/** Every use of the wallet is refused and names what it waits for; nothing is signed or sent. */
async function expectWalletHeld(world: World, names: RegExp) {
  const { signed: { length: signatures }, confirms, broadcasts } = world.node;
  const process = await startProcess(world);
  for (const { write } of WRITES) {
    for (const name of ["record-one", "record-two"]) {
      const error = await refusal(write(process.adapter, name));
      expect(error.code).toBe("demos-write-unresolved");
      expect(error.message).toMatch(names);
      expect(error.message).toMatch(/wallet stays blocked/);
    }
  }
  expect((await refusal(process.startPayment())).message).toMatch(names);
  expect(world.node.signed).toHaveLength(signatures);
  expect(world.node).toMatchObject({ confirms, broadcasts });
}

/** The first process writes `record-one` and ends at `stop`, after its row is saved. */
async function stopAfterSave(
  journal: (typeof JOURNALS)[number],
  write: (typeof WRITES)[number]["write"],
  { stop, signed, confirms, broadcasts }: (typeof STOPS)[number],
) {
  const world = await openWorld(journal);
  const first = await startProcess(world, stop);
  void write(first.adapter, "record-one").catch(() => undefined);
  await first.stopped;
  await first.kill();
  expect(world.node.signed).toHaveLength(signed);
  expect(world.node).toMatchObject({ confirms, broadcasts });
  expect(await world.rows()).toMatchObject([{
    logicalName: "record-one",
    txRef: "tx-1",
    nonce: 1,
    signedTransaction: expect.stringContaining("tx-1"),
  }]);
  return world;
}

const stages = async (world: World) =>
  (await world.rows()).map(({ logicalName, txRef, stage }) => [logicalName, txRef, stage]);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.each(JOURNALS.flatMap((journal) => WRITES.map((write) => ({ ...journal, ...write }))))(
  "$kind record write, $journal journal",
  ({ write, ...journal }) => {
    it.each(STOPS.filter(({ saved }) => !saved))(
      "stopped $stop: nothing was handed out and the write is made normally",
      async ({ stop, signed }) => {
        const world = await openWorld(journal);
        const first = await startProcess(world, stop);
        void write(first.adapter, "record-one").catch(() => undefined);
        await first.stopped;
        await first.kill();
        expect(world.node.signed).toHaveLength(signed);
        expect(world.node).toMatchObject({ confirms: 0, broadcasts: 0 });
        expect(await world.rows()).toEqual([]);

        const second = await startProcess(world);
        await write(second.adapter, "record-one");
        expect(world.node.signed).toHaveLength(signed + 1);
        expect(world.node).toMatchObject({ confirms: 1, broadcasts: 1 });
        expect(await world.rows()).toHaveLength(1);
      },
    );

    it.each(STOPS.filter(({ saved }) => saved))(
      "stopped $stop: held, and nothing is signed or sent",
      async (step) => {
        const world = await stopAfterSave(journal, write, step);
        await expectWalletHeld(world, /tx-1/);
      },
    );

    it.each(STOPS.filter(({ saved }) => saved))(
      "stopped $stop: found as executed, never signed again, and the wallet goes on",
      async (step) => {
        const world = await stopAfterSave(journal, write, step);
        const { confirms, broadcasts } = step;

        world.node.executeSigned();
        const later = await startProcess(world);
        await later.startPayment();
        await write(later.adapter, "record-two");
        expect(world.node.signed).toHaveLength(2);
        expect(world.node).toMatchObject({ confirms: confirms + 1, broadcasts: broadcasts + 1 });
        expect(await stages(world)).toEqual([
          ["record-one", "tx-1", "native-visible"],
          ["record-two", "tx-2", "native-visible"],
        ]);
      },
    );
  },
);

const NO_CONFIRMATION: ReadonlyArray<{ answer: string; confirm: ConfirmAnswer; reason: RegExp; code: string }> = [
  {
    answer: "says no",
    confirm: async (signed) => ({
      response: { data: { valid: false, message: "balance", transaction: { hash: signed.hash } } },
    }),
    reason: /did not confirm/,
    code: "prepare-failed",
  },
  {
    answer: "answers with a failure",
    confirm: async () => ({ result: 500, response: null }),
    reason: /did not confirm/,
    code: "prepare-failed",
  },
  {
    answer: "throws",
    confirm: async () => { throw new Error("connection reset"); },
    reason: /connection reset/,
    code: "prepare-failed",
  },
  {
    answer: "times out",
    confirm: () => new Promise<never>(() => undefined),
    reason: /timed out during confirmation/,
    code: "timeout",
  },
  {
    answer: "confirms another transaction",
    confirm: async () => ({ response: { data: { transaction: { hash: "tx-other" } } } }),
    reason: /returned transaction hash tx-other; expected tx-1/,
    code: "prepare-failed",
  },
  {
    answer: "confirms a fee over the ceiling",
    confirm: confirmedWithFee("9"),
    reason: /exceeds maximumFeeOs/,
    code: "prepare-failed",
  },
];

describe.each(WRITES)("$kind record write that the node does not confirm", ({ write }) => {
  it.each(NO_CONFIRMATION)(
    "confirm $answer: not broadcast, held with a clear message, also after a restart",
    async ({ confirm, reason, code }) => {
      const world = await openWorld();
      world.node.confirmAnswer = confirm;
      const first = await startProcess(world, undefined, 5n);
      const error = await refusal(write(first.adapter, "record-one"));
      expect(error).toMatchObject({
        code,
        receipt: { state: "broadcast-unknown", txRef: "tx-1" },
      });
      expect(error.message).toMatch(reason);
      expect(error.message).toMatch(/tx-1 may have been sent/);
      expect(error.message).toMatch(/wallet stays blocked/);
      expect(world.node.broadcasts).toBe(0);

      world.node.confirmAnswer = confirmed;
      await expectWalletHeld(world, /tx-1/);
      expect(await stages(world)).toEqual([["record-one", "tx-1", "signed"]]);
    },
  );

  it("is not freed by a used nonce or a failed entry", async () => {
    const world = await openWorld();
    world.node.confirmAnswer = async () => { throw new Error("connection reset"); };
    const first = await startProcess(world);
    await refusal(write(first.adapter, "record-one"));

    world.node.foreignNonces = 1;
    await expectWalletHeld(world, /nonce 1 is already used/);
    world.node.failed.add("tx-1");
    await expectWalletHeld(world, /recorded as failed/);
    expect(await stages(world)).toEqual([["record-one", "tx-1", "signed"]]);
  });
});

describe.each(WRITES)("$kind record write that the node confirmed", ({ write }) => {
  it("is not broadcast when its lease ended, and stays held", async () => {
    const world = await openWorld();
    const first = await startProcess(world, "after the broadcast mark");
    const work = write(first.adapter, "record-one").then(() => "written", String);
    await first.stopped;
    await first.kill();
    first.resume();
    expect(await work).toMatch(/no longer current/);
    expect(world.node).toMatchObject({ confirms: 1, broadcasts: 0 });
    await expectWalletHeld(world, /tx-1/);
  });

  it("is not broadcast when its time ran out, and stays held", async () => {
    const world = await openWorld();
    world.node.confirmAnswer = confirmedWithFee("1");
    const first = await startProcess(world, undefined, 5n);
    const raw = first.adapter.raw as any;
    const readNetwork = raw.getNetworkInfo;
    raw.getNetworkInfo = async () => {
      const network = await readNetwork();
      if (world.node.confirms === 0) return network;
      // The clock passes the write's limit as the last answer before the broadcast arrives.
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + WAIT.timeoutMs);
      return network;
    };
    const error = await refusal(write(first.adapter, "record-one"));
    vi.restoreAllMocks();
    expect(error).toMatchObject({ code: "timeout", receipt: { state: "broadcast-unknown", txRef: "tx-1" } });
    expect(error.message).toMatch(/timed out before broadcast/);
    expect(world.node).toMatchObject({ confirms: 1, broadcasts: 0 });
    await expectWalletHeld(world, /tx-1/);
    expect(await stages(world)).toEqual([["record-one", "tx-1", "signed"]]);
  });
});

describe("checks that come before the save", () => {
  it.each(WRITES.flatMap((entry) => [
    { ...entry, fault: "a different nonce", change: (signed: SignedWrite) => { signed.content.nonce = 7; } },
    { ...entry, fault: "no hash", change: (signed: SignedWrite) => { signed.hash = ""; } },
    { ...entry, fault: "a fee over the ceiling", change: (signed: SignedWrite) => {
      signed.content.transaction_fee = { network_fee: "4", rpc_fee: "0", additional_fee: "0" };
    } },
    { ...entry, fault: "no fee", change: (signed: SignedWrite) => { delete signed.content.transaction_fee; } },
    { ...entry, fault: "a fee it cannot read", change: (signed: SignedWrite) => {
      signed.content.transaction_fee = { network_fee: "1", rpc_fee: "0" };
    } },
  ]))("$kind write signed with $fault: nothing is saved or handed out", async ({ write, change }) => {
    const world = await openWorld();
    world.node.confirmAnswer = confirmedWithFee("1");
    const first = await startProcess(world, undefined, 3n);
    const raw = first.adapter.raw as any;
    const sign = raw.storagePrograms.sign;
    raw.storagePrograms.sign = async (...args: unknown[]) => {
      const signed = await sign(...args);
      change(signed);
      return signed;
    };
    await expect(write(first.adapter, "record-one")).rejects.toThrow(/nonce|transaction hash|exceeds its ceiling|no readable fee|canonical decimal OS text/);
    expect(world.node).toMatchObject({ confirms: 0, broadcasts: 0 });
    expect(await world.rows()).toEqual([]);

    raw.storagePrograms.sign = sign;
    await write(first.adapter, "record-two");
    expect(world.node.broadcasts).toBe(1);
  });
});

describe.each(WRITES)("$kind record write and the wallet's balance", ({ write }) => {
  /** Storage of a small record, gas, network fee and RPC fee at 1 DEM each. */
  const COST = 4n * OS_PER_DEM;

  /** The node plainly refuses to confirm a write that its wallet cannot pay for. */
  function giveBalance(world: World, balance: bigint) {
    world.node.funds.account = async () => ({ balance, nonce: world.node.accountNonce() });
    world.node.confirmAnswer = balance >= COST ? confirmed : async (signed) => ({
      response: { data: { valid: false, message: "balance", transaction: { hash: signed.hash } } },
    });
  }

  async function expectNothingSigned(world: World) {
    expect(world.node.signed).toEqual([]);
    expect(world.node).toMatchObject({ confirms: 0, broadcasts: 0 });
    expect(await world.rows()).toEqual([]);
  }

  it("is refused before it is signed when the balance is too low, and is made after a top-up", async () => {
    const world = await openWorld();
    giveBalance(world, COST - 1n);
    const first = await startProcess(world);
    for (const { adapter } of [first, await startProcess(world)]) {
      const error = await refusal(write(adapter, "record-one"));
      expect(error.message).toMatch(/was not signed and nothing was sent/);
      expect(error.message).toMatch(new RegExp(`holds ${COST - 1n} OS and the record costs ${COST} OS`));
      expect(error).toMatchObject({ code: "prepare-failed", receipt: { state: "not-broadcast" } });
      expect(error.receipt.txRef).toBeUndefined();
      await expectNothingSigned(world);
    }
    // The wallet is not held: a payment may start.
    await first.startPayment();

    giveBalance(world, COST);
    await write(first.adapter, "record-one");
    expect(await stages(world)).toEqual([["record-one", "tx-1", "native-visible"]]);
  });

  it.each<{ missing: string; funds: Partial<World["node"]["funds"]> }>([
    { missing: "a failed balance read", funds: { account: async () => { throw new Error("no answer"); } } },
    { missing: "no account", funds: { account: async () => null } },
    { missing: "an account without a balance", funds: { account: async () => ({}) } },
    { missing: "a balance that is not a whole amount", funds: { account: async () => ({ balance: "many" }) } },
    { missing: "a negative balance", funds: { account: async () => ({ balance: -1n }) } },
    { missing: "a failed fee read", funds: { parameters: async () => { throw new Error("no answer"); } } },
    { missing: "no RPC fee", funds: { parameters: async () => ({ networkFee: 1 }) } },
    { missing: "a network fee that is not a whole amount", funds: { parameters: async () => ({ networkFee: 0.5, rpcFee: 1 }) } },
    { missing: "a negative RPC fee", funds: { parameters: async () => ({ networkFee: 1, rpcFee: -1 }) } },
  ])("is refused before it is signed on $missing, and is made once the node answers", async ({ funds }) => {
    const world = await openWorld();
    const readable = { ...world.node.funds };
    Object.assign(world.node.funds, funds);
    const { adapter } = await startProcess(world);
    const error = await refusal(write(adapter, "record-one"));
    expect(error.code).toBe("prepare-failed");
    expect(error.message).toMatch(/was not signed and nothing was sent: the wallet's balance could not be compared/);
    await expectNothingSigned(world);

    Object.assign(world.node.funds, readable);
    await write(adapter, "record-one");
    expect(world.node.signed).toHaveLength(1);
  });

  it("ends at its time limit with nothing signed when the balance read gets no answer", async () => {
    const world = await openWorld();
    world.node.funds.account = () => new Promise(() => undefined);
    const { adapter } = await startProcess(world);
    const error = await refusal(write(adapter, "record-one"));
    expect(error).toMatchObject({ code: "timeout", receipt: { state: "not-broadcast" } });
    expect(error.message).toMatch(/wallet balance check/);
    await expectNothingSigned(world);
  });

  it("refuses before signing when osDenomination is missing or not active, and writes once active", async () => {
    for (const networkReply of [{ forks: {} }, { forks: { osDenomination: { activated: false } } }]) {
      const world = await openWorld();
      world.node.funds.network = async () => networkReply;
      const { adapter } = await startProcess(world);
      const error = await refusal(write(adapter, "record-one"));
      expect(error.code).toBe("os_denomination_required");
      await expectNothingSigned(world);

      world.node.funds.network = async () => ({
        forks: {
          osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
          signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
        },
        chainId: 1,
      });
      world.node.confirmAnswer = confirmed;
      await write(adapter, "record-one");
      expect(world.node.signed).toHaveLength(1);
    }
  });
});

describe("the cost of a record", () => {
  /** A record whose JSON has `bytes` bytes, with a character that takes more than one. */
  const record = (bytes: number) => {
    const frame = Buffer.byteLength(JSON.stringify({ text: "é" }), "utf8");
    return { text: `é${"x".repeat(bytes - frame)}` };
  };

  it.each([
    { bytes: 10_240, networkFee: 0, rpcFee: 0, dem: 2n },
    { bytes: 10_241, networkFee: 0, rpcFee: 0, dem: 3n },
    { bytes: 20_481, networkFee: 3, rpcFee: 2, dem: 9n },
  ])("is $dem DEM for $bytes bytes with fees of $networkFee and $rpcFee DEM", async ({ bytes, networkFee, rpcFee, dem }) => {
    const data = record(bytes);
    expect(Buffer.byteLength(JSON.stringify(data), "utf8")).toBe(bytes);
    const world = await openWorld();
    world.node.funds.parameters = async () => ({ networkFee, rpcFee });
    world.node.funds.account = async () => ({ balance: dem * OS_PER_DEM - 1n, nonce: world.node.accountNonce() });
    const { adapter } = await startProcess(world);
    expect((await refusal(adapter.anchorWriteOnce("record-one", data, WAIT))).message)
      .toMatch(new RegExp(`the record costs ${dem * OS_PER_DEM} OS`));
    expect(world.node.signed).toEqual([]);

    world.node.funds.account = async () => ({ balance: dem * OS_PER_DEM, nonce: world.node.accountNonce() });
    await adapter.anchorWriteOnce("record-one", data, WAIT);
    expect(world.node.signed).toHaveLength(1);
  });

  it("is not asked for an immutable record that the wallet has already written", async () => {
    const world = await openWorld();
    const { adapter } = await startProcess(world);
    await adapter.anchorWriteOnce("record-one", { value: 1 }, WAIT);
    world.node.funds.account = async () => ({ balance: 0n });
    await expect(adapter.anchorWriteOnce("record-one", { value: 1 }, WAIT)).resolves.toMatchObject({ txRef: "tx-1" });
    expect(world.node.signed).toHaveLength(1);
  });
});

describe("fee budget of an immutable write", () => {
  const feeBudget = { budgetId: "purchase", maximumPerWriteFeeOs: 3n, maximumTotalFeeOs: 5n };
  const budgeted = (adapter: DemosAdapter, name: string) =>
    adapter.anchorWriteOnce(name, { value: 1 }, { ...WAIT, feeBudget });
  const reserved = async (world: World) =>
    (await world.rows()).map((record) => record.feeBudget?.reservedFeeOs);

  it("is saved at the per-write maximum before confirm and set to the confirmed fee after it", async () => {
    const world = await openWorld();
    let duringConfirm: unknown;
    const first = await startProcess(world);
    world.node.confirmAnswer = async (signed) => {
      duringConfirm = (first.adapter as unknown as {
        activeWriteLease: DemosWriteJournalLease;
      }).activeWriteLease.snapshot.records[0]?.feeBudget?.reservedFeeOs;
      return confirmedWithFee("1")(signed);
    };
    await budgeted(first.adapter, "record-one");
    expect(duringConfirm).toBe("3");
    expect(await reserved(world)).toEqual(["1"]);

    // 1 confirmed + 3 at most fits in 5.
    await budgeted(first.adapter, "record-two");
    expect(await reserved(world)).toEqual(["1", "1"]);
  });

  it("counts the maximum while the confirmed fee is unknown", async () => {
    const world = await openWorld();
    const first = await startProcess(world, "during confirm");
    void budgeted(first.adapter, "record-one").catch(() => undefined);
    await first.stopped;
    await first.kill();
    world.node.executeSigned();

    // 3 held + 3 at most is over 5, so the second write is refused before its save.
    const second = await startProcess(world);
    await expect(budgeted(second.adapter, "record-two")).rejects.toThrow(/exceeds purchase budget/);
    expect(world.node).toMatchObject({ confirms: 1, broadcasts: 0 });
    expect(await reserved(world)).toEqual(["3"]);
  });
});

describe("rows left at stage prepared", () => {
  const TRANSFER_HASH = "12".repeat(32);
  const payer = WALLET.slice(2);
  const transferRow = {
    writeId: `pay-dem-${TRANSFER_HASH}`,
    kind: "native-transfer",
    operation: "transfer",
    stage: "prepared",
    logicalName: "pay-dem:job:0",
    programName: "native-dem-transfer",
    owner: payer,
    nativeAddress: PAYEE,
    valueHash: "34".repeat(32),
    nonce: 1,
    txRef: TRANSFER_HASH,
    transfer: { payer, payee: PAYEE, amountOs: "1000000000", denomination: "os", network: "demos" },
  } as const;

  it("a payment row with a hash is looked up: it holds the wallet until found as executed", async () => {
    const world = await openWorld();
    await world.put(transferRow);
    await expectWalletHeld(world, new RegExp(TRANSFER_HASH));
    world.node.failed.add(TRANSFER_HASH);
    await expectWalletHeld(world, /recorded as failed/);

    world.node.execute(TRANSFER_HASH, {
      type: "native",
      from: payer,
      to: PAYEE,
      nonce: 1,
      amount: "1000000000",
      data: ["native", { nativeOperation: "send", args: [PAYEE, "1000000000"] }],
    });
    const later = await startProcess(world);
    await WRITES[0].write(later.adapter, "record-one");
    expect(await stages(world)).toEqual([
      ["pay-dem:job:0", TRANSFER_HASH, "canonical-confirmed"],
      ["record-one", "tx-1", "native-visible"],
    ]);
  });

  it.each(WRITES)("a $kind record row without a hash blocks the wallet and names the entry", async ({ kind }) => {
    const world = await openWorld();
    await world.put({
      writeId: "write-old",
      kind,
      operation: "create",
      stage: "prepared",
      logicalName: "record-old",
      programName: "record-old",
      owner: WALLET,
      nativeAddress: "stor-old",
      valueHash: "56".repeat(32),
      nonce: 1,
    });
    await expectWalletHeld(world, /write-old \(record-old, nonce 1\) has no saved transaction hash/);
    expect(await stages(world)).toEqual([["record-old", undefined, "prepared"]]);
  });
});
