import { hasWriteFailureProof } from "../../src/substrate/demosWriteFailure.js";
// @ts-expect-error plain JavaScript without declarations
import { rc35NetworkInfo } from "../helpers/rc35-node-answer.mjs";
import { endpoint, signedProfile as profile } from "../helpers/operator-route.js";
import { activeRig } from "../../src/wire/rig.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { TransactionPostNotSentError } from "../../src/rails/demosClient.js";
import { AnchorWaitError } from "../../src/substrate/AnchorWaitError.js";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import { createInMemoryDemosWriteJournal, type DemosWriteJournalLease, type DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";
import { createFsDemosWriteJournal } from "../../src/substrate/demosWriteJournalFs.js";
import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { fundDemosWallet } from "../helpers/funded-demos-wallet.js";

const revision = vi.hoisted(() => ({ phaseOneWire: false }));
vi.mock("../../src/wire/revision.js", () => revision);
vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class {
    tx = {};
    storagePrograms = {};
    async _doPost(_url: string, _request: unknown, code: string) {
      throw Object.assign(new Error("offline"), {
        attempts: 1, cause: { code, request: { _redirectCount: 0 } },
      });
    }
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

async function setup(wallet = key.wallet, rpc = "https://node.invalid") {
  const adapter = new DemosAdapter({ rpc });
  await adapter.initialize();
  const deployment = activeRig()?.deployment.payload;
  const build: Record<string, unknown> = deployment ? { commit: deployment.commit, dirty: deployment.dirty } : {};
  const node = {
    version: reviewed.version as string, build, head: 111, status: { state: "unknown" } as unknown, row: null as unknown,
    dirty: false as boolean | undefined, commit: reviewed.commit as string | undefined, forkActive: true,
    proofStatus: undefined as unknown, proofBody: undefined as unknown,
    blocks: [] as number[], listed: -1, posts: 0, changed: -1, gap: -1, enforcement: true, activation: 0,
    onRead: (() => {}) as (message: string) => void,
  };
  const noPost = async () => { node.posts++; throw new Error("read only"); };
  Object.assign(adapter.raw, {
    connect: async () => true,
    getAddress: () => wallet,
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
      if (message === "getNetworkInfo") return ok({ nodeVersion: { version: node.version, ...(!deployment && { commit: node.commit, dirty: node.dirty }), ...node.build }, forks: rc35NetworkInfo({
        currentHeight: node.head, room10: node.forkActive, forks: { nonceEnforcement: { activated: node.enforcement, activationHeight: node.activation } } }).forks });
      if (message === "getAddressNonce") return ok(2);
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
  const lease = await journal.acquire({ ...key, wallet });
  const recover = () => adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 });
  return { adapter, journal, node, lease, recover };
}

it("waits for the confirmation reference and the full proof after a refused broadcast", async () => {
  const { adapter, node, lease, recover, journal } = await setup();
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
  await lease.release();
  for (let restart = 0; restart < 2; restart++) {
    const next = await journal.acquire(key);
    await adapter.reconcileWalletJournal(next);
    assert.deepEqual(next.snapshot.records, lease.snapshot.records);
    await next.release();
  }
  assert.equal(confirmations, 1);
  assert.equal(node.posts, 0);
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

// The checkpoint as releases before the expanded node observation saved it.
function olderCheckpoint(saved: DemosWriteJournalRecord, build = "referenceBlockRoom10:[true,null]:[true,0]"): DemosWriteJournalRecord {
  const { binding, ...prefix } = saved.proofProgress!;
  void binding;
  const older = { ...prefix, build };
  const writeBinding = sha256Hex(canonicalize({
    kind: "never-executed", chain: key.chainIdentity, writeId: saved.writeId, owner: saved.owner, nonce: saved.nonce,
    txRef: saved.txRef, signed: saved.signedTransaction, digest: saved.signedTransactionHash,
    build: saved.closingBuild ?? null, reference: saved.confirmedReference ?? null, closing: saved.closingBlock ?? null,
  }));
  const { closingRoute, ...original } = saved;
  void closingRoute;
  return { ...original, proofProgress: { ...older, binding: sha256Hex(canonicalize({ writeBinding, prefix: older })) } };
}

it("reads the whole window again after an upgrade over an older checkpoint", async () => {
  const { adapter, lease, recover, node } = await setup();
  node.head = 200;
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head = 216;
  node.gap = 135;
  await assert.rejects(recover(), held);
  const current = lease.snapshot.records[0]!;
  assert.equal(current.proofProgress?.number, 119);
  assert.match(current.closingRoute!, /^[a-f0-9]{64}$/);
  assert.match(current.proofProgress!.build, /referenceBlockRoom10/);
  const oldBuild = "storage-proof-v2:" + sha256Hex(JSON.stringify(["https://node.invalid", current.proofProgress!.build]));
  const older = olderCheckpoint(current, oldBuild);
  assert.match(older.proofProgress!.build, /^storage-proof-v2:/);
  const restored = async (row: DemosWriteJournalRecord) => {
    const next = await createInMemoryDemosWriteJournal().acquire(key);
    await next.put({ ...row, generation: next.generation });
    node.blocks = [];
    return next;
  };

  // An interrupted rescan keeps the hold and replaces the older row.
  const next = await restored(older);
  await assert.rejects(adapter.reconcileWalletJournal(next), held);
  assert.equal(node.blocks[0], 100);
  const replaced = next.snapshot.records[0]!;
  assert.equal(replaced.failureProof, undefined);
  assert.equal(replaced.proofProgress?.number, 119);
  assert.equal(replaced.proofProgress?.build, current.proofProgress?.build);
  assert.deepEqual(replaced.proofProgress, current.proofProgress);
  node.blocks = [];
  node.gap = -1;
  await adapter.reconcileWalletJournal(next);
  assert.deepEqual(node.blocks, Array.from({ length: 98 }, (_, i) => 119 + i));
  assert.equal(next.snapshot.records[0]?.failureProof?.kind, "never-executed");
  await next.release();

  // A complete rescan in one pass ends it and starts at the first block.
  const legacy = await restored(olderCheckpoint(current));
  await adapter.reconcileWalletJournal(legacy);
  assert.deepEqual(node.blocks, Array.from({ length: 117 }, (_, i) => 100 + i));
  assert.equal(legacy.snapshot.records[0]?.failureProof?.kind, "never-executed");
  await legacy.release();

  const single = await restored(older);
  await adapter.reconcileWalletJournal(single);
  assert.deepEqual([...node.blocks].sort((a, b) => a - b), Array.from({ length: 117 }, (_, i) => 100 + i));
  assert.equal(single.snapshot.records[0]?.failureProof?.kind, "never-executed");
  await single.release();

  // A listing in the part the older row covered still holds the write.
  node.listed = 105;
  const listed = await restored(older);
  await assert.rejects(adapter.reconcileWalletJournal(listed), { ...held, message: /the saved listing changed at block 105\./ });
  assert.equal(listed.snapshot.records[0]?.failureProof, undefined);
  await listed.release();

  const unknown = await restored(olderCheckpoint(current, "storage-proof-v3:future"));
  await assert.rejects(adapter.reconcileWalletJournal(unknown), { ...held, message: /the saved listing changed at block 105\./ });
  assert.equal(node.blocks[0], 100);
  assert.equal(unknown.snapshot.records[0]?.failureProof, undefined);
  await unknown.release();
  node.listed = -1;

  // An older row whose digest does not match stays held.
  const altered = await restored({ ...older, proofProgress: { ...older.proofProgress!, number: 120 } });
  await assert.rejects(adapter.reconcileWalletJournal(altered), held);
  assert.deepEqual(node.blocks, []);
  assert.equal(altered.snapshot.records[0]?.failureProof, undefined);
  await altered.release();
  assert.equal(node.posts, 0);
  await lease.release();
});

async function interruptedScan(forkActive = true) {
  const context = await setup();
  const { node, lease, recover } = context;
  node.head = 200;
  node.forkActive = forkActive;
  await lease.put({ ...record(lease.generation), confirmedReference: 102 });
  await assert.rejects(recover(), held);
  node.head = 216;
  node.gap = 135;
  await assert.rejects(recover(), held);
  const saved = lease.snapshot.records[0]!;
  assert.equal(saved.proofProgress?.number, 119);
  assert.equal(hasWriteFailureProof(saved, key.chainIdentity), false);
  node.blocks = [];
  node.gap = -1;
  return { ...context, saved };
}

/** The same interrupted scan with its row as rc.33 wrote it: closed there and read through block 119. */
async function interruptedOnRc33() {
  const context = await interruptedScan();
  const saved = olderCheckpoint({ ...context.saved, closingBuild: "1.0.0-rc.33" });
  await context.lease.put(saved);
  return { ...context, saved };
}

it("rechecks the signed reference through the full margin after fork activation", async () => {
  const { node, lease, recover } = await interruptedScan(false);
  node.forkActive = true;
  node.head = 217;
  const observations: boolean[] = [];
  node.onRead = () => observations.push(hasWriteFailureProof(lease.snapshot.records[0]!, key.chainIdentity));
  await recover();
  assert.deepEqual(node.blocks, Array.from({ length: 117 }, (_, i) => 100 + i));
  assert.ok(observations.length > 117 && observations.every(value => !value));
  const final = lease.snapshot.records[0]!;
  assert.equal(final.proofProgress, undefined);
  assert.ok(hasWriteFailureProof(final, key.chainIdentity));
  assert.equal(hasWriteFailureProof({ ...final, txRef: blockHash(7) }, key.chainIdentity), false);
  assert.equal(node.posts, 0);
  await lease.release();
});

it.each(["gap", "changed"] as const)("keeps a post-fork write held on a %s block inside the old prefix", async fault => {
  const { node, lease, recover, saved } = await interruptedScan(false);
  node.forkActive = true;
  node[fault] = 105;
  await assert.rejects(recover(), held);
  assert.equal(node.blocks[0], 100);
  assert.ok(node.blocks.includes(105));
  assert.deepEqual(lease.snapshot.records[0], saved);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("starts over after the fork and resumes only the new checked range after restart", async () => {
  const { node, lease, journal, recover, saved } = await interruptedScan(false);
  node.forkActive = true;
  node.gap = 155;
  await assert.rejects(recover(), held);
  assert.equal(node.blocks[0], 100);
  const next = lease.snapshot.records[0]!;
  assert.notEqual(next.proofProgress?.build, saved.proofProgress?.build);
  assert.equal(next.proofProgress?.number, 139);
  assert.equal(next.failureProof, undefined);
  await lease.release();

  const fresh = await setup();
  fresh.node.head = 216;
  const resumed = await journal.acquire(key);
  await fresh.adapter.reconcileWalletJournal(resumed);
  assert.equal(fresh.node.blocks[0], 139);
  assert.equal(fresh.node.blocks.at(-1), 216);
  assert.ok(hasWriteFailureProof(resumed.snapshot.records[0]!, key.chainIdentity));
  await resumed.release();
  await fresh.lease.release();
});

it.each(["route", "build"])("restarts at 100 on another %s even with the same genesis and node version", async change => {
  const { lease, saved } = await interruptedScan();
  const replacement = await setup(key.wallet, change === "route" ? "https://other.invalid/private" : undefined);
  replacement.node.head = 216;
  if (change === "build") {
    // Another commit proves no end. The reviewed commit in another build does, after every block again.
    replacement.node.commit = "new-build";
    await assert.rejects(replacement.adapter.reconcileWalletJournal(lease), { ...held, message: /needs a known node build/ });
    assert.deepEqual(replacement.node.blocks, []);
    assert.deepEqual(lease.snapshot.records[0], saved);
    replacement.node.commit = reviewed.commit;
    replacement.node.build.builtAt = "another build";
  }
  await replacement.adapter.reconcileWalletJournal(lease);
  assert.deepEqual(replacement.node.blocks, Array.from({ length: 117 }, (_, i) => 100 + i));
  assert.ok(hasWriteFailureProof(lease.snapshot.records[0]!, key.chainIdentity));
  await replacement.lease.release();
  await lease.release();
});

it.each(["url", "redirected"])("rejects a proof response from another route (%s)", async field => {
  const { adapter, lease } = await setup();
  const reply = Response.json(ok(216));
  Object.defineProperty(reply, field, { value: field === "url" ? "https://other.invalid/" : true });
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => reply);
  vi.stubGlobal("fetch", fetch);
  try {
    const request = DemosAdapter.prototype["requestBoundedJson"];
    await assert.rejects(request.call(adapter, "https://node.invalid/", {}, "write proof"), /redirected/);
    assert.equal(fetch.mock.calls[0]?.[1].redirect, "error");
  } finally {
    vi.unstubAllGlobals();
    await lease.release();
  }
});

it.each(["route", "build"])("holds if the %s changes during a live scan", async change => {
  const { adapter, lease, node, recover } = await interruptedScan();
  node.onRead = message => {
    if (message !== "getBlockByNumber") return;
    if (change === "build") node.commit = "changed";
    else Object.assign(adapter, { config: { ...adapter["config"], rpc: "https://changed.invalid" } });
  };
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
});

it("refuses a bad digest even when the fork state no longer matches", async () => {
  const { node, lease, saved, recover } = await interruptedScan(false);
  node.forkActive = true;
  const altered = { ...saved, proofProgress: { ...saved.proofProgress!, binding: "0".repeat(64) } };
  await lease.put(altered);
  await assert.rejects(recover(), held);
  assert.deepEqual(node.blocks, []);
  assert.deepEqual(lease.snapshot.records[0], altered);
  await lease.release();
});

it.each(["generation", "throw", "other transaction", "persistent"])(
  "reads the owner's published inclusion under the same lease after a snapshot fault (%s)", async fault => {
    const { adapter, lease } = await setup();
    const intent = { ...record(lease.generation), stage: "broadcast-intent" as const };
    await lease.put(intent);
    let reads = 0;
    const puts: string[] = [];
    const owner = {
      ...lease,
      get snapshot() {
        const view = lease.snapshot;
        const row = view.records[0]!;
        if (row.stage !== "canonical-confirmed") return view;
        reads++;
        if (fault === "other transaction") return { ...view, records: [{ ...row, txRef: blockHash(33) }] };
        if (fault === "throw" && reads === 1) throw new Error("temporary snapshot error");
        if (fault === "persistent" || reads === 1) return { ...view, generation: view.generation + 1 };
        return view;
      },
      async put(row: DemosWriteJournalRecord) {
        puts.push(row.stage);
        await lease.put(row);
      },
    };
    const lookup = vi.fn(async () => "included");
    const authenticate = vi.fn(async () => ({ blockNumber: 104, blockHash: blockHash(104) }));
    const native = vi.fn(async (row: DemosWriteJournalRecord) => {
      assert.equal(reads, 2);
      assert.deepEqual(row, lease.snapshot.records[0]);
      return { owner: row.owner, programName: row.programName, valueHash: row.valueHash, observedAt: 1 };
    });
    Object.assign(adapter, {
      activeWriteLease: owner, activeWriteRecord: intent, waitForTerminal: lookup,
      authenticateCanonicalWrite: authenticate, waitForNativeJournalVisibility: native,
    });
    const ctx = adapter["newContext"]("entry", 1_000, 1);
    ctx.receipt.completion = "accepted";
    const save = vi.spyOn(adapter as any, "saveInclusion");
    // The observer itself reports nothing: its caller decides, and holds the write.
    await adapter["resolveInBackground"]("key", hash, 3, adapter["snapshot"](ctx), 1, "pending", ctx.deadline);
    assert.equal(save.mock.calls.length, 1);
    if (fault === "other transaction" || fault === "persistent") {
      await assert.rejects(save.mock.results[0]!.value as Promise<void>, /inclusion/);
      assert.equal(native.mock.calls.length, 0);
      assert.deepEqual(puts, ["canonical-confirmed"]);
      assert.equal(adapter["activeWriteRecord"]?.stage, "broadcast-intent");
    } else {
      await save.mock.results[0]!.value;
      assert.equal(native.mock.calls.length, 1);
      assert.deepEqual(puts, ["canonical-confirmed", "native-visible"]);
      assert.equal(lease.snapshot.records[0]?.stage, "native-visible");
    }
    assert.equal(lookup.mock.calls.length, 1);
    assert.equal(authenticate.mock.calls.length, 1);
    await lease.release();
  },
);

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
  assert.equal(lease.snapshot.records[0]?.closingBuild, reviewedId);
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

const signer = createTestEd25519Signer();
const entry = { value: 1 };

async function liveWrite() {
  const fixture = await setup(signer.address);
  const { adapter, lease, node } = fixture;
  const payload = { operation: "WRITE_STORAGE", storageAddress: "stor-entry", encoding: "json", data: entry };
  const signed = {
    hash,
    signature: signer.signHash(hash),
    content: { ...envelope(hash).content, from: signer.address, to: "stor-entry", data: ["storageProgram", payload] },
  };
  const sign = vi.fn(async () => signed);
  const confirm = vi.fn(async () => ok({ data: { valid: true, transaction: { hash }, reference_block: 102 } }));
  const broadcast = vi.fn(async (): Promise<unknown> => ({ result: 400 }));
  const release = vi.spyOn(lease, "release");
  const reads = vi.fn<(txRef: string) => Promise<unknown>>(async () => node.row);
  Object.assign(adapter, {
    acquireWriteLease: async () => lease,
    prepareAnchorPayload: async () => ({
      address: "stor-entry", programName: "entry", operation: "update", nonce: 3, payload,
    }),
  });
  Object.assign(adapter.raw.tx, { confirm, broadcast });
  Object.assign(adapter.raw, {
    getAddressNonce: async () => 99,
    getTxByHash: reads,
    getBlockByNumber: async () => ({
      number: 104,
      hash: blockHash(104),
      status: "confirmed",
      content: { ordered_transactions: [hash], timestamp: 1_750_000_000_000 },
      validation_data: { signatures: ["fixture"] },
    }),
  });
  Object.assign(adapter.raw.storagePrograms, {
    sign,
    read: async () => ({
      success: true, owner: signer.address, programName: "entry",
      storageAddress: "stor-entry", lastModifiedByTx: hash, data: entry,
    }),
  });
  fundDemosWallet(adapter.raw);
  const start = (mode: "accepted" | "included" | "read-visible", timeout = 1000) => {
    const ctx = adapter["newContext"]("entry", timeout, 5);
    return adapter["withWriteLease"](() => adapter["startAnchorWrite"](
      adapter["walletQueueKey"](), "entry", entry, mode, undefined, ctx,
    ));
  };
  const include = () => { node.row = { ...signed, status: "confirmed", blockNumber: 104 }; };
  function sentOnce() {
    assert.deepEqual([sign.mock.calls.length, confirm.mock.calls.length, broadcast.mock.calls.length], [1, 1, 1]);
    assert.ok(reads.mock.calls.every(([txRef]) => txRef === hash));
  }
  return { ...fixture, start, release, sentOnce, include, sign, confirm, broadcast, reads, signed };
}

for (const mode of ["accepted", "included", "read-visible"] as const) {
  for (const reason of ["not sent", "rejected"] as const) {
    it(`keeps the ${mode} lease fenced after broadcast was ${reason} until late inclusion`, async () => {
      const f = await liveWrite();
      if (reason === "not sent") {
        f.broadcast.mockResolvedValue({ result: 500, response: new TransactionPostNotSentError("offline") });
      }
      const job = await f.start(mode);
      await assert.rejects(job.result, (error) => {
        assert.ok(error instanceof AnchorWaitError);
        assert.equal(error.code, "broadcast-failed");
        assert.equal(error.receipt.txRef, hash);
        return true;
      });
      assert.equal(f.release.mock.calls.length, 0);
      assert.equal(f.lease.snapshot.records[0]?.stage, "broadcast-intent");
      assert.equal(f.lease.snapshot.records[0]?.failureProof, undefined);

      // Simulate a competing write before inclusion is observed.
      await vi.waitFor(() => assert.equal(f.adapter["heldBroadcastError"]?.code, "demos-write-unresolved"), { interval: 5 });
      assert.equal(f.adapter["heldBroadcastError"]?.receipt.state, "broadcast-unknown");
      assert.equal(f.adapter["heldBroadcastError"]?.receipt.txRef, hash);
      assert.equal(f.release.mock.calls.length, 0);

      f.include();
      await job.safe;
      const saved = f.lease.snapshot.records[0]!;
      assert.equal(saved.stage, "native-visible");
      assert.equal(saved.txRef, hash);
      assert.ok(saved.finalityProofHash);
      assert.equal(f.release.mock.calls.length, 1);
      f.sentOnce();
    });
  }
}

it("releases a rejected broadcast only after full never-executed proof across gaps", async () => {
  const { start, node, lease, release, sentOnce } = await liveWrite();
  node.head = 113;
  node.gap = 113;
  const job = await start("included");
  await assert.rejects(job.result, { code: "broadcast-failed" });
  await vi.waitFor(() => assert.ok(node.blocks.includes(113)), { interval: 5 });
  assert.equal(lease.snapshot.records[0]?.closingBlock, undefined);
  assert.equal(release.mock.calls.length, 0);

  node.gap = 125;
  await vi.waitFor(() => assert.equal(lease.snapshot.records[0]?.closingBlock?.number, 113), { interval: 5 });
  node.head = 129;
  await vi.waitFor(() => assert.ok(node.blocks.includes(125)), { interval: 5 });
  assert.equal(release.mock.calls.length, 0);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);

  node.gap = -1;
  await job.safe;
  const saved = lease.snapshot.records[0]!;
  assert.equal(saved.failureProof?.kind, "never-executed");
  assert.ok(hasWriteFailureProof(saved, key.chainIdentity));
  assert.equal(release.mock.calls.length, 1);
  sentOnce();
});

it("releases a saved pre-contact confirmation refusal without broadcasting", async () => {
  const { adapter, confirm, broadcast, start, lease, node, release } = await liveWrite();
  const transport = adapter.raw as unknown as { _doPost(url: string, body: object, code: string): Promise<never> };
  confirm.mockImplementation(() => transport._doPost("offline", { method: "execute" }, "ECONNREFUSED"));
  await assert.rejects(start("included"), { code: "prepare-failed" });
  assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "not-sent");
  assert.equal(release.mock.calls.length, 1);
  assert.equal(broadcast.mock.calls.length, 0);
  assert.deepEqual(node.blocks, []);
});

it("keeps the lease fenced when broadcast throws synchronously after confirmation", async () => {
  const { broadcast, start, release, sentOnce, include } = await liveWrite();
  broadcast.mockImplementation(() => { throw new Error("offline"); });
  const job = await start("accepted");
  await assert.rejects(job.result, { code: "broadcast-failed" });
  assert.equal(release.mock.calls.length, 0);
  include();
  await job.safe;
  assert.equal(release.mock.calls.length, 1);
  sentOnce();
});

const walletKey = { ...key, wallet: signer.address };
/** A write whose broadcast reply never comes: its caller times out, and later callers wait on their own deadlines. */
async function silentWrite(acquire: () => Promise<DemosWriteJournalLease>) {
  const f = await liveWrite();
  f.broadcast.mockImplementation(() => new Promise(() => {}));
  const startProxy = vi.fn(async () => ({ status: 200, body: "ok" }));
  const createDahr = vi.fn(async () => ({ startProxy }));
  Object.assign(f.adapter, { acquireWriteLease: acquire });
  Object.assign(f.adapter.raw, { web2: { createDahr } });
  const write = (timeoutMs: number) => f.adapter.anchorAndWait("entry", entry, { completion: "accepted", timeoutMs, pollMs: 5 });
  return { ...f, createDahr, write };
}

// Only the Phase 1 journal says that a lease is lost for good. The Phase 0 journal gives no code, and each caller waits on its own deadline.
async function loseLease(phaseOneWire: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "dacs-held-lease-"));
  revision.phaseOneWire = phaseOneWire;
  try {
    const mine = await (await createFsDemosWriteJournal({ dir })).acquire(walletKey);
    const f = await silentWrite(async () => mine);
    await assert.rejects(f.write(2_000), { code: "timeout" });
    f.sentOnce();
    const outcomes: unknown[] = [];
    const waiting = [f.write(15_000), f.adapter.proxyFetch({ url: "https://service.invalid" })];
    for (const call of waiting) void call.catch((error: unknown) => outcomes.push(error));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(outcomes.length, 0);

    // Another process takes the wallet over: the old lock is gone and a newer generation is saved.
    const locks = join(dir, "locks");
    for (const name of await readdir(locks)) if (name.endsWith(".lock")) await rm(join(locks, name), { recursive: true });
    const other = await (await createFsDemosWriteJournal({ dir })).acquire(walletKey);
    await vi.waitFor(() => assert.equal(outcomes.length, 2), { timeout: 2_000, interval: 5 });
    for (const error of outcomes) {
      assert.ok(error instanceof AnchorWaitError);
      assert.equal(error.code, "demos-write-unresolved");
      assert.deepEqual([error.receipt.state, error.receipt.txRef], ["broadcast-unknown", hash]);
    }
    f.sentOnce();
    assert.equal(f.createDahr.mock.calls.length, 0);

    // The in-process queue goes on and the next caller reaches the journal, where the undecided row still waits.
    Object.assign(f.adapter, { acquireWriteLease: async () => { throw new Error("asked the journal"); } });
    await assert.rejects(f.write(1_000), /asked the journal/);
    // The other owner still holds the undecided write.
    await other.assertCurrent();
    assert.equal(other.snapshot.records[0]?.stage, "broadcast-intent");
    assert.equal(other.snapshot.records[0]?.failureProof, undefined);
    f.sentOnce();
    await other.release();
  } finally {
    revision.phaseOneWire = false;
    await rm(dir, { recursive: true, force: true });
  }
}

it("Phase 1: ends the waiting callers as unknown when the lease of a held write is lost, and leaves the new owner's lease",
  () => loseLease(true), 30_000);

it("keeps a held write when its lease only could not be checked", async () => {
  const f = await liveWrite();
  const job = await f.start("accepted");
  await assert.rejects(job.result, { code: "broadcast-failed" });
  const check = vi.spyOn(f.lease, "assertCurrent").mockRejectedValue(new Error("the disk did not answer"));
  await vi.waitFor(() => assert.ok(check.mock.calls.length >= 3), { interval: 5 });
  assert.equal(f.release.mock.calls.length, 0);
  check.mockRestore();
  f.include();
  await job.safe;
  assert.equal(f.release.mock.calls.length, 1);
  f.sentOnce();
});

it("gives up a proxy after 120 seconds behind a held write, and the write keeps the wallet", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    let first: DemosWriteJournalLease | undefined;
    const f = await silentWrite(async () => {
      if (first) return f.journal.acquire(walletKey);
      return first = f.lease;
    });
    const lost = assert.rejects(f.write(1_000), { code: "timeout" });
    await vi.advanceTimersByTimeAsync(1_000);
    await lost;
    const outcomes: unknown[] = [];
    void f.adapter.proxyFetch({ url: "https://service.invalid" }).then((value) => outcomes.push(value), (error: unknown) => outcomes.push(error));
    await vi.advanceTimersByTimeAsync(119_999);
    assert.equal(outcomes.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    const [outcome] = outcomes;
    assert.ok(outcome instanceof AnchorWaitError);
    assert.deepEqual([outcome.code, outcome.receipt.state], ["timeout", "not-broadcast"]);
    assert.equal(f.createDahr.mock.calls.length, 0);
    assert.equal(f.release.mock.calls.length, 0);

    // Once the write is decided the next proxy runs, and the one that gave up does not.
    f.include();
    const next = f.adapter.proxyFetch({ url: "https://service.invalid/next" });
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal((await next).body, "ok");
    assert.equal(f.createDahr.mock.calls.length, 1);
    assert.equal(f.release.mock.calls.length, 1);
    f.sentOnce();
  } finally { vi.useRealTimers(); }
});

it("does not count a proxy's time behind a write that is not held", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    let first: DemosWriteJournalLease | undefined;
    const f = await silentWrite(async () => {
      if (first) return f.journal.acquire(walletKey);
      return first = f.lease;
    });
    let confirmed!: () => void;
    const answer = await f.confirm();
    f.confirm.mockReset().mockImplementation(async () => {
      await new Promise<void>((resolve) => { confirmed = resolve; });
      return answer;
    });
    f.include();
    f.broadcast.mockResolvedValue({ result: 200, response: { hash } });
    const write = f.write(400_000);
    void write.catch(() => undefined);
    const proxy = f.adapter.proxyFetch({ url: "https://service.invalid" });
    let settled = false;
    void proxy.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(200_000);
    assert.equal(settled, false);
    confirmed();
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal((await proxy).body, "ok");
    assert.equal(f.createDahr.mock.calls.length, 1);
  } finally { vi.useRealTimers(); }
});

it("Phase 0: ends the waiting callers as unknown when the lease of a held write is lost, and leaves the new owner's lease",
  () => loseLease(false), 30_000);


const reviewed = { version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false };
const reviewedId = reviewed.version + "@" + reviewed.commit;

it.each([
  ["reviewed", reviewed, true],
  ["tag commit", { ...reviewed, commit: "e2523ed9a5298ee029936853de2e8e9d44994301" }, false],
  ["no commit", { ...reviewed, commit: undefined }, false],
  ["short commit", { ...reviewed, commit: reviewed.commit.slice(0, 8) }, false],
  ["dirty", { ...reviewed, dirty: true }, false],
  ["no dirty flag", { ...reviewed, dirty: undefined }, false],
] as const)("checks the %s build before closing or proving a held write", async (_, build, known) => {
  const { node, lease, recover } = await setup();
  const original = record(lease.generation);
  await lease.put(original);
  Object.assign(node, build);
  await assert.rejects(recover(), held);
  const closed = lease.snapshot.records[0]!;
  assert.equal(closed.failureProof, undefined);
  node.head = 127;
  if (known) {
    assert.equal(closed.closingBuild, reviewedId);
    node.blocks = [];
    await recover();
    assert.deepEqual(node.blocks, Array.from({ length: 28 }, (_, i) => 100 + i));
    assert.ok(hasWriteFailureProof(lease.snapshot.records[0]!, key.chainIdentity));
  } else {
    assert.deepEqual(closed, original);
    const prior = { ...original, closingBlock: { number: 111, hash: blockHash(111) }, closingBuild: "1.0.0-rc.33" };
    await lease.put(prior);
    await assert.rejects(recover(), held);
    assert.deepEqual(lease.snapshot.records[0], prior);
    assert.deepEqual(node.blocks, []);
  }
  assert.equal(node.posts, 0);
  await lease.release();
});

it("replaces a known close under its lease and waits for a new margin even after restart", async () => {
  const { node, journal, lease, recover, saved } = await interruptedOnRc33();
  Object.assign(node, reviewed);
  await assert.rejects(recover(), held);
  const next = lease.snapshot.records[0]!;
  assert.deepEqual(node.blocks, [216]);
  assert.equal(next.closingBuild, reviewedId);
  assert.deepEqual(next.closingBlock, { number: 216, hash: blockHash(216) });
  const { binding, ...prefix } = saved.proofProgress!;
  assert.deepEqual(next.proofProgress, { ...prefix, rescan: true, binding: next.proofProgress?.binding });
  assert.match(next.proofProgress!.binding, /^[a-f0-9]{64}$/);
  assert.notEqual(next.proofProgress!.binding, binding);
  assert.equal(next.failureProof, undefined);
  assert.equal(next.generation, saved.generation);
  assert.equal(next.signedTransaction, saved.signedTransaction);
  assert.equal(next.confirmedReference, 102);
  await lease.release();

  const fresh = await setup();
  const resumed = await journal.acquire(key);
  Object.assign(fresh.node, reviewed, { head: 231 });
  await assert.rejects(fresh.adapter.reconcileWalletJournal(resumed), held);
  assert.deepEqual(resumed.snapshot.records[0], next);
  fresh.node.head++;
  fresh.node.blocks = [];
  await fresh.adapter.reconcileWalletJournal(resumed);
  assert.deepEqual(fresh.node.blocks, Array.from({ length: 133 }, (_, i) => 100 + i));
  const final = resumed.snapshot.records[0]!;
  assert.ok(hasWriteFailureProof(final, key.chainIdentity));
  assert.equal(hasWriteFailureProof({ ...final, closingBuild: saved.closingBuild }, key.chainIdentity), false);
  assert.equal(hasWriteFailureProof({ ...final, txRef: blockHash(1) }, key.chainIdentity), false);
  assert.equal(node.posts + fresh.node.posts, 0);
  await resumed.release();
  await fresh.lease.release();
});

it("holds across a change during the scan, then starts over from the signed height", async () => {
  const { node, lease, recover } = await setup();
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  await lease.put({ ...lease.snapshot.records[0]!, closingBuild: "1.0.0-rc.33" });
  node.head = 127;
  node.onRead = message => {
    if (message === "getBlockByNumber" && node.blocks.includes(105)) Object.assign(node, reviewed);
  };
  await assert.rejects(recover(), held);
  assert.equal(node.version, reviewed.version);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  node.blocks = [];
  await assert.rejects(recover(), held);
  assert.deepEqual(node.blocks, []);
  assert.equal(lease.snapshot.records[0]?.closingBuild, reviewedId);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  node.head = 143;
  node.blocks = [];
  await recover();
  assert.deepEqual(node.blocks, Array.from({ length: 44 }, (_, i) => 100 + i));
  assert.ok(hasWriteFailureProof(lease.snapshot.records[0]!, key.chainIdentity));
  assert.equal(node.posts, 0);
  await lease.release();
});

it.each(["missing version", "commit", "short commit", "dirty", "version", "chain", "endpoint"])(
  "holds the refused write on signed deployment disagreement (%s)", reason => signedProfile(
    reason === "chain" ? hash : key.chainIdentity, async rig => {
      const { lease, recover, node } = await setup(key.wallet, reason === "endpoint" ? undefined : endpoint);
      const kept = record(lease.generation);
      await lease.put(kept);
      node.head = 200;
      const changes: Record<string, object> = {
        "missing version": { version: undefined }, commit: { commit: "00".repeat(20) },
        "short commit": { commitShort: rig.deployment.payload.commit.slice(0, 6) },
        dirty: { dirty: true }, version: { version: "0.9.8" },
      };
      Object.assign(node.build, changes[reason]);
      await assert.rejects(recover(), held);
      assert.deepEqual(lease.snapshot.records, [kept]);
      assert.equal(node.posts, 0);
      await lease.release();
    }));

for (const missing of [["commit"], ["dirty"], ["commit", "dirty"]]) {
  it(`keeps the original closing block and write held without ${missing.join(" and ")} under a signed profile`, () =>
    signedProfile(key.chainIdentity, async () => {
      const { lease, recover, node } = await setup(key.wallet, endpoint);
      const kept = record(lease.generation);
      await lease.put(kept);
      const complete = { ...node.build };
      for (const field of missing) delete node.build[field];
      await assert.rejects(recover(), held);
      assert.deepEqual(lease.snapshot.records, [kept]);
      node.build = complete;
      await assert.rejects(recover(), held);
      const saved = structuredClone(lease.snapshot.records);
      assert.deepEqual(saved[0]?.closingBlock, { number: 111, hash: blockHash(111) });
      node.head += 16;
      for (const field of missing) delete node.build[field];
      await assert.rejects(recover(), held);
      assert.deepEqual(lease.snapshot.records, saved);
      assert.equal(node.posts, 0);
      await lease.release();
    }));

  it(`closes an ordinary write without ${missing.join(" and ")}`, async () => {
    const { lease, recover, node } = await setup();
    const unflagged = missing.join() === "dirty";
    Object.assign(node.build, { commit: unflagged ? reviewed.commit : "ab".repeat(20), dirty: false });
    for (const field of missing) delete node.build[field];
    if (unflagged) node.dirty = undefined;
    const kept = record(lease.generation);
    await lease.put(kept);
    await assert.rejects(recover(), held);
    node.head += 16;
    if (unflagged) {
      // Without the flag the reviewed commit is not shown to be a clean build, so the write stays held and no window is closed.
      await assert.rejects(recover(), { ...held, message: /needs a known node build/ });
      assert.deepEqual(lease.snapshot.records, [kept]);
      assert.deepEqual([node.blocks, node.posts], [[], 0]);
      await lease.release();
      return;
    }
    await recover();
    assert.equal(lease.snapshot.records[0]?.failureProof?.kind, "never-executed");
    assert.equal(node.posts, 0);
    await lease.release();
  });
}

it("holds an answer change during the scan and resumes on a new connection to the same signed deployment", () =>
  signedProfile(key.chainIdentity, async () => {
    const { lease, recover, node } = await setup(key.wallet, endpoint);
    await lease.put(record(lease.generation));
    node.head = 200;
    await assert.rejects(recover(), held);
    node.head += 16;
    node.gap = 135;
    await assert.rejects(recover(), held);
    assert.ok(lease.snapshot.records[0]?.proofProgress);
    node.gap = -1;
    node.onRead = message => { if (message === "getBlockByNumber") node.build.builtAt = "changed"; };
    await assert.rejects(recover(), held);
    assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
    const boundary = lease.snapshot.records[0]?.proofProgress?.number;
    assert.equal(boundary, 119);
    const fresh = await setup(key.wallet, endpoint);
    fresh.node.head = node.head;
    await fresh.adapter.reconcileWalletJournal(lease);
    assert.deepEqual(fresh.node.blocks, Array.from({ length: 217 - boundary }, (_, i) => boundary + i));
    assert.equal(lease.snapshot.records[0]?.proofProgress, undefined);
    assert.equal(lease.snapshot.records.at(0)?.failureProof?.kind, "never-executed");
    assert.equal(node.posts + fresh.node.posts, 0);
    await fresh.lease.release();
    await lease.release();
  }));

it("rechecks the signed node answer inside journal publication", () => signedProfile(key.chainIdentity, async () => {
  const { lease, recover, node } = await setup(key.wallet, endpoint);
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head += 16;
  const before = { ...node.build };
  const put = lease.put.bind(lease);
  lease.put = (row, guard) => {
    if (row.failureProof) node.build.builtAt = "changed";
    return put(row, guard);
  };
  await assert.rejects(recover(), held);
  assert.deepEqual(node.build, { ...before, builtAt: "changed" });
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
}));

async function interruptedWrite(rpc?: string, close = 200) {
  const { lease, recover, node, journal } = await setup(key.wallet, rpc);
  await lease.put(record(lease.generation));
  node.head = close;
  await assert.rejects(recover(), held);
  node.head = close + 16;
  node.gap = 135;
  await assert.rejects(recover(), held);
  const saved = lease.snapshot.records[0]!;
  assert.equal(saved.proofProgress?.number, 119);
  assert.equal(saved.failureProof, undefined);
  assert.equal(node.posts, 0);
  await lease.release();
  return { journal, saved };
}

/** A close from rc.33 is not proven on: at head 216 rc.35 saves its own close there and the write stays held. */
async function closeAgain(adapter: DemosAdapter, node: Awaited<ReturnType<typeof setup>>["node"], lease: DemosWriteJournalLease) {
  Object.assign(node, { head: 216, blocks: [] });
  await assert.rejects(adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 }), { ...held, message: /after closing block 216/ });
  const row = lease.snapshot.records[0]!;
  assert.deepEqual([row.failureProof, row.closingBuild, row.closingBlock], [undefined, reviewedId, { number: 216, hash: blockHash(216) }]);
  assert.deepEqual(node.blocks, [216]);
  node.blocks = [];
}

async function finishWrite(journal: ReturnType<typeof createInMemoryDemosWriteJournal>, from: number, rpc?: string, head = 216, closedOnRc33 = false) {
  const { adapter, node, lease } = await setup(key.wallet, rpc);
  await lease.release();
  const next = await journal.acquire(key);
  if (closedOnRc33) {
    await closeAgain(adapter, node, next);
    node.head = head - 1;
    await assert.rejects(adapter.reconcileWalletJournal(next), { ...held, message: new RegExp("once block " + head + " is confirmed") });
    assert.equal(next.snapshot.records[0]?.failureProof, undefined);
    node.blocks = [];
  }
  node.head = head;
  await adapter.reconcileWalletJournal(next);
  assert.deepEqual(node.blocks, Array.from({ length: head + 1 - from }, (_, i) => i + from));
  assert.equal(next.snapshot.records[0]?.proofProgress, undefined);
  assert.equal(next.snapshot.records[0]?.failureProof?.kind, "never-executed");
  assert.equal(node.posts, 0);
  await next.release();
}

it("resumes an ordinary journal at the saved block with a new adapter and lease", async () => {
  const { journal, saved } = await interruptedWrite();
  await finishWrite(journal, saved.proofProgress!.number);
});

it("resumes the e796241c journal prefix without a closingRoute", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const lease = await journal.acquire(key);
  await lease.put({ ...record(lease.generation), stage: "broadcast-intent", closingBuild: "1.0.0-rc.33",
    closingBlock: { number: 200, hash: blockHash(200) },
    proofProgress: { build: "referenceBlockRoom10:[true,null]:[true,0]", head: 216, number: 119,
      hash: blockHash(119), listed: null, binding: "294984486ad0eb510574ea5c780ca9212abe163dc02cc4ba05fcf46e506bb103" },
  });
  await lease.release();
  await finishWrite(journal, 100, undefined, 232, true);
});

it("keeps an e796241c row held through an interrupted reread and gives its saved range no credit", async () => {
  const { node, lease, recover, saved } = await interruptedScan();
  const old = olderCheckpoint(saved);
  assert.equal(old.closingRoute, undefined);
  await lease.put(old);
  // Block 103 cannot be read, so not even one new block is saved. The close and the hold stay.
  node.gap = 103;
  for (let attempt = 0; attempt < 2; attempt++) {
    node.blocks = [];
    await assert.rejects(recover(), held);
    assert.deepEqual(node.blocks.slice(0, 2), [100, 101]);
    const row = lease.snapshot.records[0]!;
    assert.equal(row.failureProof, undefined);
    assert.deepEqual([row.closingBlock, row.closingBuild], [saved.closingBlock, saved.closingBuild]);
  }
  node.gap = -1;
  node.blocks = [];
  await recover();
  assert.deepEqual(node.blocks, Array.from({ length: 117 }, (_, i) => 100 + i));
  assert.ok(hasWriteFailureProof(lease.snapshot.records[0]!, key.chainIdentity));
  assert.equal(node.posts, 0);
  await lease.release();
});

it("ends a write whose node changed inside its closing window, then settles the wallet's next payment there", async () => {
  const { adapter, node, lease, recover } = await interruptedOnRc33();
  Object.assign(node, reviewed);
  await assert.rejects(recover(), held);
  node.head = 231;
  await assert.rejects(recover(), held);
  const waiting = lease.snapshot.records[0]!;
  assert.deepEqual([waiting.failureProof, waiting.closingBuild, waiting.closingBlock?.number], [undefined, reviewedId, 216]);
  node.head = 232;
  node.blocks = [];
  await recover();
  assert.deepEqual(node.blocks, Array.from({ length: 133 }, (_, i) => 100 + i));
  const ended = lease.snapshot.records[0]!;
  assert.ok(hasWriteFailureProof(ended, key.chainIdentity));

  const payee = "56".repeat(32), txRef = blockHash(4_000);
  await lease.put({
    writeId: "payment", generation: lease.generation, stage: "broadcast-intent",
    kind: "native-transfer", operation: "transfer", owner: key.wallet, logicalName: "payment",
    nativeAddress: payee, programName: "native-dem-transfer", nonce: 4, txRef, valueHash: txRef,
    transfer: { payer: key.wallet, payee, amountOs: "1", denomination: "os", network: "demos" }, updatedAt: 1,
  });
  node.status = { state: "included", blockNumber: 230 };
  node.row = { hash: txRef, status: "confirmed", blockNumber: 230, content: { type: "native", from: key.wallet, to: payee,
    amount: "1", nonce: 4, data: ["native", { nativeOperation: "send", args: [payee, "1"] }] } };
  Object.assign(adapter.raw, {
    getAddressNonce: async () => 4,
    getBlockByNumber: async () => ({ number: 230, hash: blockHash(230), status: "confirmed",
      content: { ordered_transactions: [txRef], timestamp: 1_750_000_000_000 }, validation_data: { signatures: ["fixture"] } }),
  });
  await recover();
  assert.deepEqual(lease.snapshot.records.map(row => row.stage), [ended.stage, "canonical-confirmed"]);
  assert.deepEqual(lease.snapshot.records[0], ended);
  assert.equal(node.posts, 0);
  await lease.release();
});

it.each([
  ["https://node.invalid", "https://node.invalid/"],
  ["https://node.invalid/", "https://node.invalid"],
])("resumes ordinary progress from %s at the saved block on %s", async (first, next) => {
  const { journal, saved } = await interruptedWrite(first);
  await finishWrite(journal, saved.proofProgress!.number, next);
});

// Rows as 19584300 saved them, when an ordinary route was bound to the address exactly as it was typed.
it.each([
  ["https://node.invalid", "bc0f7a0a84fb22248614c57d6b0ca10ea010a66543da5db95300f7ffb31b4d8c",
    "d3bcc47a4d76153d49f9b56adac3b22954813eb969b9f18a1f4823fb47dcea21", "faa0e3e58c29c76c5aaf944bcde49c224f1d184d2dd29a1d6ba07e4a24faeb66"],
  ["HTTPS://NODE.invalid:443", "fab1c5aadc10d56e23e0585cb203bdab90a1e656f4cfb394568f402ac8dbbe55",
    "b202afaa555ae34399a9938bd86b97934c790c52557963f530fc6c346b434dc7", "606efee94d3c85472a59068aa41534f8cb26f3bbb4f4fd5986bd12fadbb6eeb7"],
])("scans once more and finishes an ordinary write saved with the address form %s", async (rpc, closingRoute, progressBinding, proofBinding) => {
  const saved = (generation: number): DemosWriteJournalRecord => ({ ...record(generation), closingRoute, closingBuild: "1.0.0-rc.33",
    closingBlock: { number: 200, hash: blockHash(200) } });
  const interrupted = (generation: number): DemosWriteJournalRecord => ({ ...saved(generation), stage: "broadcast-intent",
    proofProgress: { build: "referenceBlockRoom10:[true,null]:[true,0]", head: 216, number: 119,
      hash: blockHash(119), listed: null, binding: progressBinding } });
  const keep = async (row: (generation: number) => DemosWriteJournalRecord) => {
    const journal = createInMemoryDemosWriteJournal(), lease = await journal.acquire(key);
    await lease.put(row(lease.generation));
    await lease.release();
    return journal;
  };
  await finishWrite(await keep(interrupted), 100, rpc, 232, true);
  await finishWrite(await keep(generation => ({ ...saved(generation), stage: "broadcast-intent" })), 100, rpc, 232, true);

  // An interruption of that one repeated scan is resumed. The range is not read from its start each time.
  const again = await keep(interrupted), first = await setup(key.wallet, rpc), lease = await again.acquire(key);
  await closeAgain(first.adapter, first.node, lease);
  Object.assign(first.node, { head: 232, gap: 135 });
  await assert.rejects(first.adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 }), held);
  assert.equal(first.node.blocks[0], 100);
  assert.equal(first.node.posts, 0);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(lease.snapshot.records[0]?.proofProgress?.number, 119);
  const progress = lease.snapshot.records[0]?.proofProgress;
  await first.lease.release();
  await lease.release();
  await finishWrite(again, 119, rpc, 232);
  assert.deepEqual(progress, (await interruptedWrite(rpc, 216)).saved.proofProgress);

  const longer = await keep(interrupted), resumed = await longer.acquire(key);
  await closeAgain(first.adapter, first.node, resumed);
  Object.assign(first.node, { head: 232, gap: 155 });
  await assert.rejects(first.adapter.reconcileWalletJournal(resumed, 1_000, { pollMs: 1 }), held);
  assert.equal(first.node.blocks[0], 100);
  assert.equal(first.node.posts, 0);
  assert.equal(resumed.snapshot.records[0]?.failureProof, undefined);
  assert.equal(resumed.snapshot.records[0]?.proofProgress?.number, 139);
  await resumed.release();
  await finishWrite(longer, 139, rpc, 232);

  // A finished end stays finished, with no block read and no new save.
  const ended = await keep(generation => ({ ...saved(generation), failureProof: { kind: "never-executed", binding: proofBinding } }));
  const last = await setup(key.wallet, rpc), next = await ended.acquire(key), before = next.snapshot.records;
  last.node.head = 216;
  await last.adapter.reconcileWalletJournal(next);
  assert.deepEqual(next.snapshot.records, before);
  assert.deepEqual([last.node.blocks, last.node.posts], [[], 0]);
  await last.lease.release();
  await next.release();
});

it("rereads the whole range on another ordinary endpoint", async () => {
  const { journal } = await interruptedWrite();
  await finishWrite(journal, 100, "https://other.invalid");
});

it("rereads the whole range after the signed profile changes on the same endpoint and chain", async () => {
  let saved!: Awaited<ReturnType<typeof interruptedWrite>>;
  await signedProfile(key.chainIdentity, async () => { saved = await interruptedWrite(endpoint); });
  await signedProfile(key.chainIdentity, async () => finishWrite(saved.journal, 100, endpoint));
});

it.each(["listing", "boundary", "interrupted", "consistent"])(
  "carries an intact prefix across a new closing build and restart (%s)", async mode => {
    const { journal, node, lease, recover, saved } = await interruptedOnRc33();
    Object.assign(node, reviewed);
    await assert.rejects(recover(), held);
    const renewed = lease.snapshot.records[0]!;
    assert.equal(renewed.closingBuild, reviewedId);
    assert.equal(renewed.proofProgress?.hash, saved.proofProgress!.hash);
    assert.equal(renewed.proofProgress?.number, saved.proofProgress!.number);
    assert.equal(renewed.proofProgress?.listed, saved.proofProgress!.listed);
    assert.equal(renewed.proofProgress?.head, 216);
    assert.notEqual(renewed.proofProgress?.binding, saved.proofProgress!.binding);
    await lease.release();

    const fresh = await setup();
    const resumed = await journal.acquire(key);
    Object.assign(fresh.node, reviewed, { head: 232 });
    if (mode === "listing") fresh.node.listed = 105;
    if (mode === "boundary") fresh.node.changed = saved.proofProgress!.number;
    if (mode === "interrupted") fresh.node.gap = 135;
    const savedAt = renewed.updatedAt + 1_000;
    const clock = mode === "interrupted" ? vi.spyOn(Date, "now").mockReturnValue(savedAt) : undefined;
    try {
      const reread = fresh.adapter.reconcileWalletJournal(resumed);
      if (mode === "consistent") {
        await reread;
        assert.ok(hasWriteFailureProof(resumed.snapshot.records[0]!, key.chainIdentity));
      } else {
        await assert.rejects(reread, held);
        const row = resumed.snapshot.records[0]!;
        assert.equal(row.failureProof, undefined);
        // The interrupted read saves the part it checked again, now as read on this build. Nothing else of the row changes.
        if (mode === "interrupted") {
          const { build } = (await interruptedWrite()).saved.proofProgress!;
          const prefix = { build, head: 232, number: 119, hash: blockHash(119), listed: null };
          const writeBinding = sha256Hex(canonicalize({
            kind: "never-executed", chain: key.chainIdentity, writeId: renewed.writeId, owner: renewed.owner, nonce: renewed.nonce,
            txRef: renewed.txRef, signed: renewed.signedTransaction, digest: renewed.signedTransactionHash,
            build: renewed.closingBuild ?? null, ...(renewed.closingRoute === undefined ? {} : { route: renewed.closingRoute }),
            reference: renewed.confirmedReference ?? null, closing: renewed.closingBlock ?? null,
          }));
          const binding = sha256Hex(canonicalize({ writeBinding, prefix }));
          assert.deepEqual(row, { ...renewed, generation: renewed.generation + 1, updatedAt: savedAt,
            proofProgress: { ...prefix, binding } });
          assert.notEqual(binding, renewed.proofProgress!.binding);
        } else assert.deepEqual(row, renewed);
      }
    } finally {
      clock?.mockRestore();
    }
    assert.equal(fresh.node.blocks[0], 100);
    assert.equal(node.posts + fresh.node.posts, 0);
    await resumed.release();
    await fresh.lease.release();
  },
);

async function checkpointRetry(boundary: 119 | 199, upgrade = true, listed = -1) {
  const { adapter, lease, node, recover } = await setup();
  const sign = vi.spyOn(adapter.raw.storagePrograms, "sign");
  const confirm = vi.spyOn(adapter.raw.tx, "confirm");
  const broadcast = vi.spyOn(adapter.raw.tx, "broadcast");
  const transfer = vi.fn(async () => assert.fail("unexpected payment"));
  Object.assign(adapter.raw, { transfer });
  node.head = 200;
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  Object.assign(node, { head: 216, gap: boundary + 2, listed });
  await assert.rejects(recover(), held);
  const current = lease.snapshot.records[0]!;
  assert.equal(current.proofProgress?.number, boundary);
  if (upgrade) {
    const build = "storage-proof-v2:" + sha256Hex(JSON.stringify(["https://node.invalid", current.proofProgress.build]));
    await lease.put(olderCheckpoint(current, build));
  }
  const old = lease.snapshot.records[0]!;
  const publish = lease.put.bind(lease);
  const put = vi.spyOn(lease, "put");

  async function attempt(gap: number, from: number, through: number, saves: number[], finish = false) {
    node.gap = gap;
    node.blocks = [];
    put.mockClear();
    if (finish) await recover();
    else await assert.rejects(recover(), held);
    assert.deepEqual(node.blocks, Array.from({ length: through - from + 1 }, (_, index) => from + index));
    assert.deepEqual(put.mock.calls.map(([row]) => row.proofProgress?.number ?? row.failureProof?.kind),
      finish ? [...saves, "never-executed"] : saves);
    assert.deepEqual([sign.mock.calls.length, confirm.mock.calls.length, broadcast.mock.calls.length,
      transfer.mock.calls.length, node.posts], [0, 0, 0, 0, 0]);
    const [row] = lease.snapshot.records;
    assert.ok(row);
    assert.equal(hasWriteFailureProof(row, key.chainIdentity), finish);
    if (finish) {
      assert.equal(row.failureProof?.kind, "never-executed");
      assert.equal(row.proofProgress, undefined);
    } else {
      assert.equal(row.failureProof, undefined);
      assert.equal(row.stage, old.stage);
    }
    return row;
  }
  return { old, current, node, put, publish, lease, attempt };
}

it("finishes across two partial reads by saving the repeated predecessor of closing", async () => {
  const { current, lease, attempt } = await checkpointRetry(199);
  const repeated = await attempt(201, 100, 216, [199]);
  assert.deepEqual(repeated.proofProgress, current.proofProgress);
  await attempt(-1, 199, 216, [], true);
  await lease.release();
});

it.each([
  [105, 120, []], [119, 120, []], [120, 120, []], [121, 140, [119]],
  [155, 160, [119, 139]], [200, 200, [119, 139, 159, 179]],
  [201, 216, [119, 139, 159, 179, 199]], [216, 216, [119, 139, 159, 179, 199]],
] as const)("holds an upgraded scan interrupted at block %i", async (gap, through, saves) => {
  const { old, current, lease, attempt } = await checkpointRetry(119);
  const row = await attempt(gap, 100, through, [...saves]);
  const last = saves.at(-1);
  if (last === undefined) assert.equal(JSON.stringify(row), JSON.stringify(old));
  else {
    assert.equal(row.proofProgress?.number, last);
    assert.equal(row.proofProgress?.hash, blockHash(last));
    assert.equal(row.proofProgress?.build, current.proofProgress?.build);
    assert.equal(row.proofProgress?.rescan, undefined);
  }
  await lease.release();
});

it("keeps the original bytes if publishing the repeated checkpoint fails", async () => {
  const { old, lease, put, publish, attempt } = await checkpointRetry(199);
  put.mockImplementationOnce((row, guard) => publish(row, async () => {
    await guard?.();
    throw new Error("interrupted during publication");
  }));
  const row = await attempt(-1, 100, 200, [199]);
  assert.equal(JSON.stringify(row), JSON.stringify(old));
  await lease.release();
});

it("starts from the first block after another build change following a repeated save", async () => {
  const { node, lease, attempt } = await checkpointRetry(199);
  const repeated = await attempt(201, 100, 216, [199]);
  // Another commit proves no end, so no block is read there. The reviewed commit in another build starts from the first block.
  node.commit = "next-build";
  const refused = await attempt(105, 100, 99, []);
  assert.equal(JSON.stringify(refused), JSON.stringify(repeated));
  Object.assign(node, { commit: reviewed.commit, build: { builtAt: "another build" } });
  const row = await attempt(105, 100, 120, []);
  assert.equal(JSON.stringify(row), JSON.stringify(repeated));
  await lease.release();
});

it.each([
  ["saved hash", 119, -1, -1], ["saved listing", -1, 119, -1],
  ["older listing", -1, -1, 105], ["older listing hash", 105, 105, 105],
] as const)("preserves the hold and original bytes on a changed %s", async (_, changed, listed, previous) => {
  const { old, node, lease, attempt } = await checkpointRetry(119, true, previous);
  Object.assign(node, { changed, listed });
  const row = await attempt(-1, 100, 120, []);
  assert.equal(JSON.stringify(row), JSON.stringify(old));
  await lease.release();
});

it("keeps ordinary resume reads and saves unchanged for the same build", async () => {
  const { lease, attempt } = await checkpointRetry(119, false);
  await attempt(165, 119, 179, [138, 158]);
  await attempt(-1, 158, 216, [177, 197], true);
  await lease.release();
});

it("keeps a write held when rc.33 supplied the whole window", async () => {
  const { lease, node, recover } = await setup();
  node.version = "1.0.0-rc.33";
  await lease.put(record(lease.generation));
  await assert.rejects(recover(), held);
  node.head = 127;
  await assert.rejects(recover(), held);
  assert.equal(lease.snapshot.records[0]?.failureProof, undefined);
  assert.equal(node.posts, 0);
});

function signedProfile(...[genesis, run, select, build]: Parameters<typeof profile>) {
  return profile(genesis, run, select, build ?? { reportedVersion: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a" });
}
