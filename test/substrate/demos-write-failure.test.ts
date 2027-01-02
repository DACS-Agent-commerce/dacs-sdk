import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import {
  createInMemoryDemosWriteJournal, type DemosWriteJournalLease, type DemosWriteJournalRecord,
} from "../../src/substrate/demosWriteJournal.js";
import { createFsDemosWriteJournal } from "../../src/substrate/demosWriteJournalFs.js";
// @ts-expect-error plain JavaScript without declarations
import { rc35NetworkInfo } from "../helpers/rc35-node-answer.mjs";

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class {
    storagePrograms = {};
    tx = {};
    async _doPost(_url: string, _request: unknown, code: string) {
      throw Object.assign(new Error("confirmation unavailable"), {
        attempts: 1, cause: { code, request: { _redirectCount: 0 } },
      });
    }
  },
}));

const key = { wallet: "ab".repeat(32), chainIdentity: "cd".repeat(32) };
const hash = "12".repeat(32);
const blockHash = (number: number) => number.toString(16).padStart(64, "0");
const signed = { hash, content: { type: "storageProgram", from: key.wallet, nonce: 3, reference_block: 100 } };
const feeBudget = { budgetId: "records", reservedFeeOs: "2", maximumPerWriteFeeOs: "2", maximumTotalFeeOs: "4" };
const failed = { state: "failed", blockNumber: 104 };
const body = { ...signed, status: "failed", blockNumber: 104 };
const held = { code: "demos-write-unresolved" };
// The failure in block 104 used account number 3 itself, and the history names no other transaction at it.
const ownNumber = /the account number was used without an identified transaction/;
const ok = (response: unknown) => ({ result: 200, response, extra: null, require_reply: false });

function saved(generation: number, stage: DemosWriteJournalRecord["stage"]): DemosWriteJournalRecord {
  return {
    writeId: "record", generation, stage, kind: "immutable", operation: "create", owner: key.wallet,
    logicalName: "record", programName: "record", nativeAddress: "stor-record", valueHash: "value",
    nonce: 3, txRef: hash, signedTransaction: canonicalize(signed),
    signedTransactionHash: demosSignedTransactionProofHash(signed), feeBudget, updatedAt: 1,
  };
}

async function reader() {
  const adapter = new DemosAdapter({ rpc: "https://node.invalid" });
  await adapter.initialize();
  const node = {
    head: 111, status: failed as unknown, proofStatus: ok(failed) as unknown,
    proofBody: ok(body) as unknown, gap: -1, listed: hash, fork: 104,
    // nonceIntegrity is active from block 0, so the failure in block 104 used account number 3.
    number: 3, genesis: key.chainIdentity, requested: hash, reads: 0, posts: 0, blocks: [] as number[],
  };
  const noPost = async () => { node.posts++; throw new Error("read only"); };
  Object.assign(adapter.raw, {
    connect: async () => true,
    getAddress: () => key.wallet,
    nodeCall: async (method: string, data: { hash: string }) => {
      node.reads++;
      if (method === "getLastBlockNumber") return node.head;
      assert.equal(method, "getTransactionStatus");
      assert.equal(data.hash, node.requested);
      return node.status;
    },
    getTxByHash: async (txRef: string) => {
      assert.equal(txRef, node.requested);
      return body;
    },
  });
  adapter.raw.storagePrograms.sign = noPost;
  adapter.raw.tx.confirm = noPost;
  adapter.raw.tx.broadcast = noPost;
  await adapter.connect();
  Object.assign(adapter, {
    getChainIdentityDetails: async () => ({ genesisHash: key.chainIdentity }),
    readGenesisHash: async () => node.genesis,
    requestBoundedJson: async (_url: string, init: RequestInit) => {
      const { message, data } = JSON.parse(String(init.body)).params[0];
      if (message === "getNetworkInfo") return ok(rc35NetworkInfo({
        currentHeight: node.head, forks: { nonceEnforcement: { activated: true, activationHeight: node.fork } } }));
      if (message === "getAddressNonce") return ok(node.number);
      if (message === "getTransactionHistory") return { ...ok(null), result: 503 };
      if (message === "getLastBlockNumber") return ok(node.head);
      if (message === "getBlockByNumber") {
        const number = data.blockNumber;
        node.blocks.push(number);
        if (number === node.gap) throw new Error("block unavailable");
        return ok({ number, status: "confirmed", hash: blockHash(number), content: {
          previousHash: blockHash(number - 1), ordered_transactions: number === 104 ? [node.listed] : [],
        } });
      }
      assert.equal(data.hash, hash);
      if (message === "getTransactionStatus") return node.proofStatus;
      assert.equal(message, "getTxByHash");
      return node.proofBody;
    },
  });
  const recover = (lease: DemosWriteJournalLease) => adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 });
  return { adapter, recover, node };
}

it("saves a local cancellation before confirmation and holds the write if the save stops", async () => {
  for (const stop of [false, true]) {
    const { adapter, node } = await reader();
    const journal = createInMemoryDemosWriteJournal();
    const lease = await journal.acquire(key);
    const record = saved(lease.generation, "signed");
    await lease.put(record);
    if (stop) lease.put = async () => { throw new Error("save stopped"); };
    Object.assign(adapter, { activeWriteLease: lease, activeWriteRecord: record });
    const ctx = adapter["newContext"]("record", 1_000, 1, { signal: AbortSignal.abort() });
    await assert.rejects(adapter["confirmSavedWrite"](ctx, signed as never, hash),
      stop ? { message: "save stopped" } : { code: "cancelled" });
    await lease.release();
    const next = await journal.acquire(key);
    const second = await reader();
    if (stop) {
      assert.equal(next.snapshot.records[0]?.stage, "signed");
      await assert.rejects(second.recover(next), held);
    } else {
      assert.equal(next.snapshot.records[0]?.failureProof?.kind, "not-sent");
      await second.recover(next);
      assert.equal(second.node.reads, 0);
    }
    assert.equal(node.posts + second.node.posts, 0);
    await next.release();
  }
});

it("saves the transport's proof for a confirmation that never connected", async () => {
  for (const code of ["ECONNREFUSED", "ECONNRESET"]) {
    const { adapter, node } = await reader();
    const lease = await createInMemoryDemosWriteJournal().acquire(key);
    const record = saved(lease.generation, "signed");
    await lease.put(record);
    Object.assign(adapter, { activeWriteLease: lease, activeWriteRecord: record });
    const transport = adapter.raw as unknown as {
      _doPost(url: string, request: object, code: string): Promise<never>;
    };
    let confirmations = 0;
    adapter.raw.tx.confirm = () => {
      confirmations++;
      return transport._doPost("offline", { method: "execute" }, code);
    };
    const ctx = adapter["newContext"]("record", 1_000, 1);
    await assert.rejects(adapter["confirmSavedWrite"](ctx, signed as never, hash), { code: "prepare-failed" });
    if (code === "ECONNREFUSED") {
      assert.equal(lease.snapshot.records[0]?.stage, "canonical-failed");
      assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "not-sent");
    } else {
      assert.deepEqual(lease.snapshot.records[0], record);
    }
    assert.equal(confirmations, 1);
    assert.equal(node.posts, 0);
    await lease.release();
  }
});

it("resumes a write that failed in a block from its saved closing block, and it stays held on rc.35", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const lease = await journal.acquire(key);
  await lease.put(saved(lease.generation, "signed"));
  const { node, recover } = await reader();
  await assert.rejects(recover(lease), held);
  const closed = lease.snapshot.records[0]!;
  assert.deepEqual(closed.closingBlock, { number: 111, hash: blockHash(111) });
  assert.equal(closed.stage, "signed");
  node.head = 127;
  let saves = 0;
  lease.put = async () => { saves++; };
  await assert.rejects(recover(lease), { ...held, message: ownNumber });
  assert.equal(saves, 0);
  await lease.release();
  const next = await journal.acquire(key);
  assert.deepEqual(next.snapshot.records[0], closed);
  const second = await reader();
  second.node.head = 127;
  second.node.gap = 117;
  await assert.rejects(second.recover(next), held);
  assert.deepEqual(next.snapshot.records[0], closed);
  second.node.gap = -1;
  second.node.blocks = [];
  await assert.rejects(second.recover(next), { ...held, message: ownNumber });
  assert.deepEqual(second.node.blocks, [...Array.from({ length: 28 }, (_, i) => 100 + i), 104, 111]);
  assert.deepEqual(next.snapshot.records[0], closed);
  assert.equal(closed.failureProof, undefined);
  assert.deepEqual(closed.feeBudget, feeBudget);
  assert.equal(second.node.posts + node.posts, 0);
  await next.release();
});

it("checks a saved terminal stage without a proof, which stays held on rc.35, and binds a decision to one write", async () => {
  const lease = await createInMemoryDemosWriteJournal().acquire(key);
  await lease.put(saved(lease.generation, "canonical-failed"));
  const { node, recover } = await reader();
  await assert.rejects(recover(lease), held);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  node.head = 127;
  await assert.rejects(recover(lease), { ...held, message: ownNumber });
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
  // A decision exists only where the failure left its number unused. It covers no other write.
  node.number = 2;
  await recover(lease);
  const proven = lease.snapshot.records[0]!;
  assert.ok(proven.failureProof);
  node.requested = "34".repeat(32);
  await lease.put({ ...proven, txRef: node.requested });
  await assert.rejects(recover(lease), held);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("waits for the write's full window and a readable matching failure, and then the write stays held on rc.35", async () => {
  const lease = await createInMemoryDemosWriteJournal().acquire(key);
  const { node, recover } = await reader();
  const record = { ...saved(lease.generation, "broadcast-intent"), confirmedReference: 102 };
  await lease.put(record);
  node.status = { ...failed, detail: "waiting" };
  node.head = 113;
  await assert.rejects(recover(lease), { ...held, message: /status answer/ });
  assert.deepEqual(lease.snapshot.records[0], record);
  node.status = failed;
  node.head = 111;
  await assert.rejects(recover(lease), held);
  assert.deepEqual(lease.snapshot.records[0], record);
  node.head = 113;
  await assert.rejects(recover(lease), held);
  const closed = lease.snapshot.records[0]!;
  assert.equal(closed.closingBlock?.number, 113);
  node.head = 128;
  await assert.rejects(recover(lease), held);
  node.head++;
  for (const incomplete of [
    { listed: "34".repeat(32) }, { fork: 105 }, { genesis: "34".repeat(32) },
    { proofBody: ok({ ...body, hash: "34".repeat(32) }) },
    { proofBody: ok({ ...body, content: { ...body.content, nonce: 4 } }) },
    { proofStatus: ok({ ...failed, detail: "waiting" }) },
    { proofStatus: ok({ ...failed, state: "included" }) },
    { proofStatus: { ...ok(failed), require_reply: true } },
    { proofStatus: ok({ ...failed, checkedThroughBlock: 104, resultCommittedInBlock: null }) },
  ]) {
    const original = { ...node };
    Object.assign(node, incomplete);
    // Each of these holds the write before its account number is looked at.
    await assert.rejects(recover(lease), (error: Error & { code?: string }) => error.code === held.code && !ownNumber.test(error.message));
    assert.deepEqual(lease.snapshot.records[0], closed);
    assert.equal(node.posts, 0);
    Object.assign(node, original);
  }
  await assert.rejects(recover(lease), { ...held, message: ownNumber });
  assert.deepEqual(lease.snapshot.records[0], closed);
  assert.equal(closed.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("keeps the wallet fenced in a second process, where the failed write stays held on rc.35", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dacs-write-proof-"));
  const otherProcess = () => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createFsDemosWriteJournal } from "./dist/substrate/demosWriteJournalFs.js";
    const journal = await createFsDemosWriteJournal({ dir: process.argv[1], lockTimeoutMs: 50 });
    try {
      const lease = await journal.acquire(JSON.parse(process.argv[2]));
      const row = lease.snapshot.records[0];
      console.log(row.failureProof?.kind ?? row.stage);
      await lease.release();
    } catch (error) {
      if (!/timed out acquiring Demos wallet journal/.test(error.message)) throw error;
      console.log("held");
    }
  `, dir, JSON.stringify(key)], { encoding: "utf8" }).trim();
  try {
    const journal = await createFsDemosWriteJournal({ dir });
    const lease = await journal.acquire(key);
    await lease.put(saved(lease.generation, "signed"));
    const { node, recover } = await reader();
    await assert.rejects(recover(lease), held);
    assert.equal(otherProcess(), "held");
    await lease.release();
    assert.equal(otherProcess(), "signed");
    const next = await journal.acquire(key);
    node.head = 127;
    await assert.rejects(recover(next), { ...held, message: ownNumber });
    assert.equal(next.snapshot.records[0]?.failureProof, undefined);
    await next.release();
    assert.equal(otherProcess(), "signed");
    assert.equal(node.posts, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
