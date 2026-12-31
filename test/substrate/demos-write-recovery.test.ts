import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { TransactionPostNotSentError } from "../../src/rails/demosClient.js";
import { AnchorWaitError } from "../../src/substrate/AnchorWaitError.js";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import { createInMemoryDemosWriteJournal, type DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class {
    tx = {};
    storagePrograms = {};
    async _doPost() { throw new Error("offline"); }
  },
}));

const key = { wallet: "ab".repeat(32), chainIdentity: "cd".repeat(32) };
const hash = "12".repeat(32);
const blockHash = (number: number) => number.toString(16).padStart(64, "0");
const envelope = (txRef: string) => ({
  hash: txRef, content: { type: "storageProgram", from: key.wallet, nonce: 3, reference_block: 100 },
});
const ok = (response: unknown) => ({ result: 200, response, extra: null, require_reply: false });
// The replies for a write the node did not find, searched through its head.
const unknownAt = (head: number) => ({ ...ok({ state: "unknown", checkedThroughBlock: head }), result: 404, extra: { reason: "not_found" } });
const absentAt = (head: number) => ({ ...ok(null), result: 404, extra: { reason: "not_found", checkedThroughBlock: head } });
const held = { code: "demos-write-unresolved" };

function record(generation: number, txRef = hash): DemosWriteJournalRecord {
  const signed = envelope(txRef);
  return {
    writeId: txRef, generation, stage: "canonical-failed", kind: "mutable", operation: "update",
    owner: key.wallet, logicalName: "entry", programName: "entry", nativeAddress: "stor-entry",
    valueHash: "value", nonce: 3, txRef, signedTransaction: canonicalize(signed),
    signedTransactionHash: demosSignedTransactionProofHash(signed), updatedAt: 1,
  };
}

async function setup() {
  const adapter = new DemosAdapter({ rpc: "https://node.invalid" });
  await adapter.initialize();
  const node = {
    version: "1.0.0-rc.33", head: 111, status: { state: "unknown" } as unknown, row: null as unknown,
    proofStatus: undefined as unknown, proofBody: undefined as unknown,
    blocks: [] as number[], listed: -1, posts: 0, changed: -1, gap: -1, enforcement: true, activation: 0,
    onRead: (() => {}) as (message: string) => void,
  };
  const noPost = async () => { node.posts++; throw new Error("read only"); };
  Object.assign(adapter.raw, {
    connect: async () => true,
    getAddress: () => key.wallet,
    nodeCall: async (method: string) => {
      if (method === "getLastBlockNumber") return node.head;
      if (method === "getAddressNonce") return 3;
      assert.equal(method, "getTransactionStatus");
      return node.status;
    },
    getTxByHash: async () => node.row,
  });
  adapter.raw.storagePrograms.sign = noPost;
  adapter.raw.tx.confirm = noPost;
  adapter.raw.tx.broadcast = noPost;
  await adapter.connect();
  Object.assign(adapter, {
    getChainIdentityDetails: async () => ({ genesisHash: key.chainIdentity }),
    readGenesisHash: async () => key.chainIdentity,
    requestBoundedJson: async (_url: string, init: RequestInit) => {
      const { message, data } = JSON.parse(String(init.body)).params[0];
      node.onRead(message);
      if (message === "getNetworkInfo") return ok({ nodeVersion: { version: node.version }, forks: {
        referenceBlockRoom10: { activated: true }, nonceEnforcement: { activated: node.enforcement, activationHeight: node.activation },
      } });
      if (message === "getTransactionHistory") return { ...ok(null), result: 503 };
      if (message === "getLastBlockNumber") return ok(node.head);
      if (message === "getTransactionStatus") return node.proofStatus ?? unknownAt(node.head);
      if (message === "getTxByHash") return node.proofBody ?? absentAt(node.head);
      assert.equal(message, "getBlockByNumber");
      const number = data.blockNumber;
      node.blocks.push(number);
      if (number === node.gap) throw new Error("block unavailable");
      const digest = number === node.changed ? hash : blockHash(number);
      return ok({ number, status: "confirmed", hash: digest, content: {
        previousHash: blockHash(number - 1), ordered_transactions: number === node.listed ? [hash] : [],
      } });
    },
  });
  const journal = createInMemoryDemosWriteJournal();
  const lease = await journal.acquire(key);
  const recover = () => adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 });
  return { adapter, journal, node, lease, recover };
}

it("waits for the confirmation reference and the full proof after a refused broadcast", async () => {
  const { adapter, node, lease, recover } = await setup();
  const signed = { ...record(lease.generation), stage: "signed" as const };
  await lease.put(signed);
  Object.assign(adapter, { activeWriteLease: lease, activeWriteRecord: signed });
  let confirmations = 0;
  Object.assign(adapter.raw.tx, { confirm: async () => {
    confirmations++;
    return ok({ data: { transaction: { hash }, reference_block: 102 } });
  } });
  const ctx = adapter["newContext"]("entry", 1_000, 1);
  await adapter["confirmSavedWrite"](ctx, envelope(hash) as never, hash);
  const intent = lease.snapshot.records[0]!;
  assert.equal(intent.confirmedReference, 102);
  assert.equal(intent.stage, "broadcast-intent");
  await assert.rejects(adapter["waitForTerminal"](hash, ctx, 3, Promise.resolve({ result: 400 }), intent),
    { code: "broadcast-failed" });
  await assert.rejects(recover(), { ...held, message: /closing block at or above 113/ });
  assert.deepEqual(lease.snapshot.records, [intent]);
  node.head = 113;
  await assert.rejects(recover(), { ...held, message: /after closing block 113/ });
  assert.deepEqual(lease.snapshot.records[0]?.closingBlock, { number: 113, hash: blockHash(113) });
  node.head = 128;
  await assert.rejects(recover(), { ...held, message: /once block 129 is confirmed/ });
  node.head = 129;
  node.listed = 105;
  await assert.rejects(recover(), held);
  node.listed = -1;
  node.proofBody = ok(null);
  await assert.rejects(recover(), held);
  const beforeRecovery = lease.snapshot.records[0];
  assert.equal(beforeRecovery?.failureProof, undefined);
  node.proofBody = undefined;
  await recover();
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
  assert.equal(confirmations, 1);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("checks each saved failure in turn and keeps the wallet held until each proof is saved", async () => {
  const { lease, recover, node } = await setup();
  await lease.put(record(lease.generation));
  const second = "34".repeat(32);
  await lease.put(record(lease.generation, second));
  const row = (txRef: string) => lease.snapshot.records.find((entry) => entry.txRef === txRef)!;
  await assert.rejects(recover(), { ...held, message: /after closing block 111/ });
  assert.equal(row(second).closingBlock, undefined);
  node.head = 127;
  await assert.rejects(recover(), { ...held, message: /after closing block 127/ });
  assert.equal(row(hash).failureProof?.kind, "never-executed");
  assert.equal(row(second).failureProof, undefined);
  node.head = 143;
  await recover();
  const proofs = lease.snapshot.records.map((row) => row.failureProof);
  assert.deepEqual(proofs.map((proof) => proof?.kind), ["never-executed", "never-executed"]);
  assert.notEqual(proofs[0]?.binding, proofs[1]?.binding);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("requires the canonical signed envelope and its digest before saving a closing block", async () => {
  const { lease, recover, node } = await setup();
  const kept = record(lease.generation);
  for (const change of [{ signedTransactionHash: hash }, { signedTransaction: " " + kept.signedTransaction }]) {
    await lease.put({ ...kept, ...change });
    await assert.rejects(recover(), { ...held, message: /signed envelope/ });
    assert.equal(lease.snapshot.records[0]?.closingBlock, undefined);
  }
  assert.deepEqual(node.blocks, []);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("finishes a short wallet retry in two parallel rounds of block reads", async () => {
  const { adapter, lease, node, recover } = await setup();
  await lease.put({ ...record(lease.generation), confirmedReference: 100 });
  await assert.rejects(recover(), { ...held, message: /after closing block 111/ });
  node.head = 127;
  node.blocks = [];
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    node.onRead = (message) => {
      const finish = now + (message === "getBlockByNumber" ? 1_000 : 10);
      queueMicrotask(() => { now = Math.max(now, finish); });
    };
    await adapter.reconcileWalletJournal(lease, 2_500, { pollMs: 1 });
    assert.ok(now >= 2_000 && now < 2_500);
    assert.deepEqual(node.blocks, Array.from({ length: 28 }, (_, i) => 100 + i));
    assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
    assert.equal(node.posts, 0);
  } finally {
    clock.mockRestore();
    await lease.release();
  }
});

it("resumes a failed write within the default budget with one second per node read", async () => {
  const { adapter, lease, journal, node, recover } = await setup();
  const failure = { state: "failed", blockNumber: 104 };
  const failed = { ...envelope(hash), status: "failed", blockNumber: 104 };
  Object.assign(node, {
    head: 3_000, listed: 104, status: failure, row: failed, proofStatus: ok(failure), proofBody: ok(failed),
  });
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head += 16;
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    node.onRead = () => {
      const finish = now + 1_000;
      queueMicrotask(() => { now = Math.max(now, finish); });
    };
    await assert.rejects(adapter.reconcileWalletJournal(lease), { code: "timeout" });
    const saved = lease.snapshot.records[0]!;
    assert.equal(saved.failureProof, undefined);
    assert.ok(saved.proofProgress && saved.proofProgress.number > 1_000);
    await lease.release();
    const next = await journal.acquire(key);
    node.blocks = [];
    await adapter.reconcileWalletJournal(next);
    assert.equal(node.blocks[0], saved.proofProgress.number);
    assert.deepEqual(node.blocks.slice(-3), [3016, 104, 3000]);
    assert.equal(next.snapshot.records[0]?.failureProof?.kind, "never-executed");
    assert.equal(next.snapshot.records[0]?.proofProgress, undefined);
    assert.equal(node.posts, 0);
    await next.release();
  } finally {
    clock.mockRestore();
  }
});

it.each([-1, 105])("rechecks a prefix after fork activation and restart with listing at %i", async listed => {
  const first = await setup();
  Object.assign(first.node, { head: 200, enforcement: false, activation: 217, listed });
  await first.lease.put(record(first.lease.generation));
  await assert.rejects(first.recover(), held);
  Object.assign(first.node, { head: 216, gap: 155 });
  await assert.rejects(first.recover(), held);
  const saved = first.lease.snapshot.records[0]!;
  assert.ok(saved.proofProgress && saved.proofProgress.number > 119);
  await first.lease.release();

  const next = await setup();
  await next.lease.release();
  const lease = await first.journal.acquire(key);
  const recover = () => next.adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 });
  Object.assign(next.node, { head: 217, activation: 217, gap: 135, listed });
  await assert.rejects(recover(), held);
  assert.equal(next.node.blocks[0], 100);
  assert.deepEqual(lease.snapshot.records[0], saved);
  Object.assign(next.node, { gap: -1, changed: saved.proofProgress.number });
  await assert.rejects(recover(), held);
  assert.deepEqual(lease.snapshot.records[0], saved);
  next.node.changed = -1;
  if (listed === -1) {
    await recover();
    assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
  } else {
    next.node.listed = -1;
    await assert.rejects(recover(), { ...held, message: /listing changed at block 105/ });
    assert.deepEqual(lease.snapshot.records[0], saved);
    next.node.listed = listed;
    await assert.rejects(recover(), { ...held, message: /block 105 lists/ });
    assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  }
  assert.equal(first.node.posts + next.node.posts, 0);
  await lease.release();
});

it("checks the saved boundary and keeps evidence of a listing across a gap", async () => {
  const { lease, recover, node } = await setup();
  node.head = 200;
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head = 216;
  node.listed = 105;
  node.gap = 135;
  await assert.rejects(recover(), held);
  const saved = lease.snapshot.records[0]!;
  assert.equal(saved.proofProgress?.number, 119);
  node.gap = -1;
  node.changed = 119;
  await assert.rejects(recover(), { ...held, message: /block 119/ });
  assert.deepEqual(lease.snapshot.records[0], saved);
  node.changed = -1;
  node.blocks = [];
  await assert.rejects(recover(), { ...held, message: /block 105 lists/ });
  assert.equal(node.blocks[0], 119);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("binds saved progress to the write, closing block and checked range", async () => {
  const { adapter, lease, recover, node } = await setup();
  node.head = 200;
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head = 216;
  node.gap = 135;
  await assert.rejects(recover(), held);
  const saved = lease.snapshot.records[0]!;
  assert.ok(saved.proofProgress);
  node.gap = -1;
  for (const change of [
    { writeId: "another" },
    { closingBlock: { number: 199, hash: blockHash(199) } },
    { proofProgress: { ...saved.proofProgress, number: 120 } },
  ]) {
    const other = await createInMemoryDemosWriteJournal().acquire(key);
    await other.put({ ...saved, ...change, generation: other.generation });
    await assert.rejects(adapter.reconcileWalletJournal(other), held);
    assert.equal(other.snapshot.records[0]?.failureProof, undefined);
    await other.release();
  }
  await recover();
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
  await lease.release();
});

it("reports an uncertain outcome after confirmation and on the next recovery attempt", async () => {
  const { adapter, lease, node, recover } = await setup();
  const intent = { ...record(lease.generation), stage: "broadcast-intent" as const };
  await lease.put(intent);
  const ctx = adapter["newContext"]("entry", 1_000, 1);
  ctx.receipt.state = "broadcast-unknown";
  ctx.receipt.txRef = hash;
  const broadcast = Promise.resolve({ result: 500, response: new TransactionPostNotSentError("offline") });
  await assert.rejects(adapter["waitForTerminal"](hash, ctx, 3, broadcast, intent), {
    code: "broadcast-failed", message: /was not broadcast after confirmation/,
  });
  assert.equal(ctx.receipt.state, "broadcast-unknown");
  await assert.rejects(recover(), (error) => {
    assert.ok(error instanceof AnchorWaitError);
    assert.equal(error.code, held.code);
    assert.match(error.message, /after closing block 111/);
    assert.equal(error.receipt.state, "broadcast-unknown");
    assert.equal(error.receipt.txRef, hash);
    return true;
  });
  node.head = 127;
  await recover();
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
  assert.equal(node.posts, 0);
  await lease.release();
});

it("keeps a native transfer awaiting execution even at a saved failure stage", async () => {
  const { lease, recover, node } = await setup();
  const payee = "56".repeat(32);
  const payment: DemosWriteJournalRecord = {
    writeId: "payment", generation: lease.generation, stage: "canonical-failed",
    kind: "native-transfer", operation: "transfer", owner: key.wallet, logicalName: "payment",
    nativeAddress: payee, programName: "native-dem-transfer", nonce: 3, txRef: hash, valueHash: hash,
    transfer: { payer: key.wallet, payee, amountOs: "1", denomination: "os", network: "demos" },
    updatedAt: 1,
  };
  await lease.put(payment);
  await assert.rejects(recover(), { ...held, message: /does not know it/ });
  node.head = 1_000;
  node.status = { state: "failed", blockNumber: 104 };
  node.row = { hash, status: "failed", blockNumber: 104 };
  await assert.rejects(recover(), { ...held, message: /DEM transfer is recorded as failed/ });
  assert.deepEqual(lease.snapshot.records, [payment]);
  assert.deepEqual(node.blocks, []);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("holds an unreadable pending status and waits for the recorded block result", async () => {
  const { adapter, lease, node, recover } = await setup();
  const saved = record(lease.generation);
  await lease.put(saved);
  node.status = { state: "pending", detail: "waiting" };
  await assert.rejects(recover(), { ...held, message: /status answer/ });
  assert.deepEqual(lease.snapshot.records, [saved]);

  let reads = 0;
  Object.assign(adapter.raw, {
    nodeCall: async (method: string) => {
      if (method === "getLastBlockNumber") return node.head;
      if (method === "getAddressNonce") return 3;
      reads++;
      return reads === 1
        ? { state: "included", blockNumber: 104, checkedThroughBlock: 104, resultCommittedInBlock: null }
        : { state: "unknown" };
    },
    getTxByHash: async () => reads === 1 ? { ...envelope(hash), status: "failed", blockNumber: 104 } : null,
  });
  await assert.rejects(recover(), { ...held, message: /after closing block 111/ });
  assert.equal(reads, 2);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("counts the reserved fee after the failed write has a saved proof", async () => {
  const { adapter, lease, node, recover } = await setup();
  const budgetId = "records";
  const feeBudget = { budgetId, maximumPerWriteFeeOs: "3", maximumTotalFeeOs: "3", reservedFeeOs: "3" };
  const failed = { ...envelope(hash), status: "failed", blockNumber: 104 };
  const status = { state: "failed", blockNumber: 104 };
  Object.assign(node, { listed: 104, status, row: failed, proofStatus: ok(status), proofBody: ok(failed) });
  await lease.put({ ...record(lease.generation), feeBudget });
  await assert.rejects(recover(), held);
  node.head = 127;
  await recover();
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
  assert.deepEqual(lease.snapshot.records[0]?.feeBudget, feeBudget);
  adapter["activeWriteLease"] = lease;
  assert.throws(() => adapter["reserveAggregateFeeBudget"]({
    budgetId, maximumPerWriteFeeOs: 3n, maximumTotalFeeOs: 3n,
  }, 1n), /aggregate confirmed fee exceeds purchase budget/);
  assert.equal(node.posts, 0);
  await lease.release();
});

it.each(["120", -1, 120.5, null, undefined])("holds a named confirmation reference of %s", async reference => {
  const { adapter, node, lease, recover } = await setup();
  const signed = { ...record(lease.generation), stage: "signed" as const };
  await lease.put(signed);
  Object.assign(adapter, { activeWriteLease: lease, activeWriteRecord: signed });
  Object.assign(adapter.raw.tx, { confirm: async () => ok({
    data: { valid: true, transaction: { hash }, reference_block: reference },
  }) });
  await assert.rejects(adapter["confirmSavedWrite"](adapter["newContext"]("entry", 1_000, 1),
    envelope(hash) as never, hash), /reference block/);
  assert.equal(lease.snapshot.records[0]?.stage, "signed");
  node.head = 200;
  await assert.rejects(recover(), { ...held, message: /reference block/ });
  assert.equal(lease.snapshot.records[0]?.closingBlock, undefined);
  assert.equal(node.posts, 0);
});

it("allows a confirmation with no reference field", async () => {
  const { adapter, lease } = await setup();
  const signed = { ...record(lease.generation), stage: "signed" as const };
  await lease.put(signed);
  Object.assign(adapter, { activeWriteLease: lease, activeWriteRecord: signed });
  Object.assign(adapter.raw.tx, { confirm: async () => ok({ data: { valid: true, transaction: { hash } } }) });
  await adapter["confirmSavedWrite"](adapter["newContext"]("entry", 1_000, 1), envelope(hash) as never, hash);
  assert.equal(lease.snapshot.records[0]?.stage, "broadcast-intent");
  assert.equal(lease.snapshot.records[0]?.confirmedReference, undefined);
});

it("keeps the node build with the closing block through the proof", async () => {
  const { lease, node, recover } = await setup();
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.closingBuild, node.version);
  node.head = 127;
  await recover();
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
});

it.each([undefined, "unknown", "0.9.8"])("holds a closing block with saved build %s", async closingBuild => {
  const { lease, node, recover } = await setup();
  await lease.put({ ...record(lease.generation), closingBlock: { number: 111, hash: blockHash(111) }, closingBuild });
  node.head = 127;
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
});

it("holds when the node changes after saving the closing block", async () => {
  const { lease, node, recover } = await setup();
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.version = "0.9.8";
  node.head = 127;
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
});

it.each(["unknown", "0.9.8"])("does not close a window on build %s", async version => {
  const { lease, node, recover } = await setup();
  await lease.put(record(lease.generation));
  node.version = version;
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.closingBlock, undefined);
});

it("keeps a legacy window decision without a node build held", async () => {
  const { lease, recover, node } = await setup();
  const saved = record(lease.generation);
  const closingBlock = { number: 111, hash: blockHash(111) };
  const binding = sha256Hex(canonicalize({
    kind: "never-executed", chain: key.chainIdentity, writeId: saved.writeId, owner: saved.owner, nonce: saved.nonce,
    txRef: hash, signed: saved.signedTransaction, digest: saved.signedTransactionHash,
    reference: null, closing: closingBlock,
  }));
  await lease.put({ ...saved, closingBlock, failureProof: { kind: "never-executed", binding } });
  node.head = 200;
  await assert.rejects(recover(), held);
  assert.deepEqual(node.blocks, []);
});
