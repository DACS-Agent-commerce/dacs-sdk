import assert from "node:assert/strict";
import { it, vi } from "vitest";
import type { StorageWriteFateInput } from "../../src/substrate/storageWriteFate.js";

const id = (n: number) => n.toString(16).padStart(64, "0");
const target = id(500);
const other = id(501);
const reference = 98;
const closing = 111;
const end = 127;
const through = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const full = through(reference, end);
const pins = { network: "testnet", chainIdentity: id(0) };
const proof = { numberUsedBy: null, sameLogicalAddress: false };
const held = { code: "storage_write_fate_unproven" };
const ok = (response: unknown) => ({ result: 200, response, require_reply: false, extra: null });
const info = {
  nodeVersion: { version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false },
  forks: { l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true }, nonceEnforcement: { activated: true, activationHeight: 0 } },
};
const linked = (n: number, transactions: string[] = []) => ({
  number: n, hash: id(n), status: "confirmed",
  content: { previousHash: id(n - 1), ordered_transactions: transactions },
});

async function freshProof() {
  vi.resetModules();
  return (await import("../../src/substrate/storageWriteFate.js")).proveNeverExecuted;
}

type Prove = Awaited<ReturnType<typeof freshProof>>;
interface Scenario {
  budget?: number;
  delay?: number;
  onRead?: (message: string, count: number, stop: AbortController) => unknown;
  block?: (height: number) => unknown;
  networkInfo?: (read: number) => unknown;
  status?: unknown;
  body?: unknown;
  account?: number;
  head?: unknown;
  accountAfter?: number;
  lastHead?: unknown;
  connection?: () => Promise<string>;
  input?: Partial<StorageWriteFateInput>;
}

// One serial reader. The clock stops at the deadline, including partway
// through an answer. Reads queued behind it receive the same cancellation.
function attempt(prove: Prove, scenario: Scenario = {}) {
  const stop = new AbortController();
  const checkedThroughBlock = scenario.head ?? end;
  const submitted: string[] = [];
  const answered: string[] = [];
  const blocks: number[] = [];
  const hashes: unknown[] = [];
  let started = 0;
  let queue = Promise.resolve();
  function call(message: string, data: Record<string, unknown>, signal: AbortSignal) {
    const delay = scenario.delay ?? 2_000;
    const queuedAt = started * delay;
    submitted.push(message);
    const answer = queue.then(() => {
      signal.throwIfAborted();
      const elapsed = ++started * delay;
      const budget = scenario.budget ?? Infinity;
      if (elapsed > budget || (scenario.delay !== undefined && elapsed === budget)) {
        stop.abort(new Error("deadline"));
        signal.throwIfAborted();
      }
      if (elapsed - queuedAt >= 10_000) throw Object.assign(new Error("request timed out"), { kind: "timeout" });
      const override = scenario.onRead?.(message, started, stop);
      if (override !== undefined) return override;
      answered.push(message);
      switch (message) {
        case "getNetworkInfo":
          return ok(scenario.networkInfo?.(answered.filter((m) => m === message).length) ?? info);
        case "getLastBlockNumber": return ok(started > 3 && "lastHead" in scenario ? scenario.lastHead : scenario.head ?? end);
        case "getAddressNonce": return ok(started > 1 && "accountAfter" in scenario ? scenario.accountAfter : scenario.account ?? 4);
        case "getBlockByNumber": {
          const n = Number(data.blockNumber);
          blocks.push(n);
          return ok(scenario.block ? scenario.block(n) : linked(n));
        }
        case "getTransactionHistory": return { ...ok(null), result: 503 };
        case "getTransactionStatus":
          hashes.push(data.hash);
          return scenario.status !== undefined ? ok(scenario.status) :
            { result: 404, response: { state: "unknown", checkedThroughBlock }, extra: { reason: "not_found" }, require_reply: false };
        case "getTxByHash":
          hashes.push(data.hash);
          return scenario.body ?? { result: 404, response: null, extra: { reason: "not_found", checkedThroughBlock }, require_reply: false };
        default: throw new Error(message);
      }
    });
    queue = answer.then(() => {}, () => {});
    return answer;
  }
  const result = prove({
    hash: target, address: "0x" + id(600), nonce: 5, pins, signedReference: reference,
    closingBlock: { number: closing, hash: id(closing) }, signal: stop.signal,
    reads: { call, connection: scenario.connection ?? (async () => "one"), failedMatches: () => true },
    ...scenario.input,
  });
  return { result, submitted, answered, blocks, hashes, counts: () => [submitted.length, started, answered.length] };
}

// A serialized copy of the seller's per-hash cache, independent of the prover.
function savedWindow() {
  const key = "dacs/block-progress/v1/" + target;
  type Row = { checked?: { number: number; hash: string; binding: string } };
  let row: Row | undefined;
  const writes: Row[] = [];
  const run = (prove: Prove, block?: Scenario["block"], connection?: Scenario["connection"]) => attempt(prove, {
    connection,
    head: 2516, delay: 1, block,
    input: {
      signedReference: 100, closingBlock: { number: 2500, hash: id(2500) },
      progressJournal: {
        async get(k) { assert.equal(k, key); return structuredClone(row); },
        async put(k, value) {
          assert.equal(k, key);
          row = JSON.parse(JSON.stringify(value)) as Row;
          writes.push(row);
        },
      },
    },
  });
  return { run, writes, checked: () => row?.checked };
}

const wrongHash = "f".repeat(64);
const wrong119 = (n: number) => n === 119 ? { ...linked(n), hash: wrongHash } : linked(n);

for (const restart of [false, true]) {
  it(`never saves an unlinked block 119 and finishes on a healthy node (restart=${restart})`, async () => {
    const cache = savedWindow();
    const prove = await freshProof();
    const bad = cache.run(prove, wrong119);
    await assert.rejects(bad.result, { ...held, cause: new Error("block 120 does not follow its predecessor") });
    assert.deepEqual(bad.hashes, []);
    assert.ok(!cache.writes.some(row => row.checked?.hash === wrongHash));
    const retry = cache.run(restart ? await freshProof() : prove);
    assert.deepEqual(await retry.result, proof);
    assert.deepEqual(retry.blocks, through(100, 2516));
    assert.deepEqual(retry.hashes, [target, target]);
  });
}

for (const mismatch of ["hash", "listing"]) {
  it(`drops an old saved boundary on a ${mismatch} mismatch and waits for a new attempt`, async () => {
    const cache = savedWindow();
    const seed = cache.run(await freshProof(), n => {
      if (n === 121) return null;
      if (mismatch === "listing") return linked(n, n === 119 ? [target] : []);
      if (n === 120) return { ...linked(n), content: { ...linked(n).content, previousHash: wrongHash } };
      return wrong119(n);
    });
    await assert.rejects(seed.result, held);
    assert.equal(cache.checked()?.number, 119);
    const conflict = cache.run(await freshProof());
    await assert.rejects(conflict.result, { ...held, cause: new Error("the saved block 119 cannot be verified on this chain") });
    assert.equal(conflict.blocks[0], 119);
    assert.deepEqual(conflict.hashes, []);
    assert.equal(cache.checked(), undefined);
    const retry = cache.run(await freshProof());
    assert.deepEqual(await retry.result, proof);
    assert.deepEqual(retry.blocks, through(100, 2516));
  });
}

it("keeps a changed chain held and discards all progress on every closing mismatch", async () => {
  const cache = savedWindow();
  for (let i = 0; i < 2; i++) {
    const run = cache.run(await freshProof(), n => n === 2500 ? { ...linked(n), hash: wrongHash } : linked(n));
    await assert.rejects(run.result, { ...held, cause: new Error("the saved closing block 2500 cannot be verified on this chain") });
    assert.equal(run.blocks[0], 100);
    assert.deepEqual(run.hashes, []);
    assert.equal(cache.checked(), undefined);
  }
});

it("rescans damaged progress and cannot replace it with an unlinked block", async () => {
  const cache = savedWindow();
  const prove = await freshProof();
  await assert.rejects(cache.run(prove, n => n === 165 ? null : linked(n)).result, held);
  const checked = cache.checked()!;
  assert.ok(checked.number > 119);
  checked.binding = id(1234);
  const damaged = cache.run(prove, wrong119);
  await assert.rejects(damaged.result, held);
  assert.equal(damaged.blocks[0], 100);
  assert.ok(!cache.writes.some(row => row.checked?.hash === wrongHash));
  const retry = cache.run(prove);
  assert.deepEqual(await retry.result, proof);
  assert.equal(retry.blocks[0], 100);
});

async function interrupted(prove: Prove, scenario: Scenario = {}) {
  const run = attempt(prove, { budget: 45_000, ...scenario });
  await assert.rejects(run.result, /deadline/);
  return run;
}

it("resumes through exact parent hashes between freshly confirmed boundaries", async () => {
  const prove = await freshProof();
  const first = await interrupted(prove);
  assert.deepEqual(first.blocks, through(reference, 117));
  const next = attempt(prove);
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(await next.result, await attempt(await freshProof()).result);
  assert.deepEqual(next.blocks, [reference, closing, ...through(117, end)]);
});

it("refuses both attempts without parent links and saves no proven range", async () => {
  const prove = await freshProof();
  const block = (n: number) => ({ ...linked(n), content: { ordered_transactions: [] } });
  for (let count = 0; count < 2; count++) {
    const run = attempt(prove, { block });
    await assert.rejects(run.result, held);
    assert.deepEqual(run.blocks.slice(0, 2), [reference, reference + 1]);
    assert.deepEqual(run.hashes, []);
  }
  const linkedRun = attempt(prove);
  assert.deepEqual(await linkedRun.result, proof);
  assert.deepEqual(linkedRun.blocks, full);
});

it("retains at most 64 full transaction lists across connections", async () => {
  const prove = await freshProof();
  const list = Array<string>(10_000).fill(other);
  const write = { input: { signedReference: 20 }, block: (n: number) => linked(n, list) };
  const first = await interrupted(prove, { ...write, budget: 220_000 });
  assert.deepEqual(first.blocks, through(20, end));
  const resumed = attempt(prove, write);
  assert.deepEqual(await resumed.result, await attempt(await freshProof(), write).result);
  assert.deepEqual(resumed.blocks, [20, ...through(83, end)]);
  await interrupted(prove, { connection: async () => "two" });
  const evicted = attempt(prove, write);
  assert.deepEqual(await evicted.result, proof);
  assert.deepEqual(evicted.blocks, through(20, end));
});

it("requires a fresh window after any disagreement about the chain, build or confirmed blocks", async () => {
  const atBoundary = (change: object) => (n: number) => n === 117 ? { ...linked(n), ...change } : linked(n);
  const changes: Record<string, Scenario> = {
    version: { networkInfo: () => ({ ...info, nodeVersion: { ...info.nodeVersion, version: "0.9.8" } }) },
    build: { networkInfo: () => ({ ...info, nodeVersion: { ...info.nodeVersion, commit: id(801) } }) },
    rule: { networkInfo: () => ({ ...info, forks: { ...info.forks, nonceEnforcement: { activated: false } } }) },
    closingBuild: { networkInfo: (read) => read === 1 ? info : { ...info, nodeVersion: { version: "0.9.8" } } },
    unknownBuild: { networkInfo: () => ({ nodeVersion: { version: "0.9.8" }, forks: {} }) },
    head: { head: end - 1 },
    blockNetwork: { block: atBoundary({ network: "second" }) },
    hash: { block: atBoundary({ hash: id(802) }) },
    parent: { block: atBoundary({ content: { ...linked(117).content, previousHash: id(803) } }) },
    height: { block: atBoundary({ number: 116 }) },
    transactions: { block: atBoundary({ content: linked(117, [other]).content }) },
    closingHash: { input: { closingBlock: { number: closing, hash: id(804) } } },
  };
  for (const [name, change] of Object.entries(changes)) {
    const prove = await freshProof();
    await interrupted(prove);
    await assert.rejects(attempt(prove, change).result, held, name);
    const next = attempt(prove);
    assert.deepEqual(await next.result, proof, name);
    assert.deepEqual(await next.result, await attempt(await freshProof()).result, name);
    assert.deepEqual(next.blocks, full, name);
  }
});

it("reads the final five blocks, status and transaction again after a complete block scan", async () => {
  for (const change of [
    { status: { state: "pending" } },
    { body: ok({ hash: target, status: "confirmed" }) },
    { block: (n: number) => linked(n, n === end - 4 ? [target] : []) },
  ]) {
    const prove = await freshProof();
    const first = await interrupted(prove, { budget: 68_000 });
    assert.deepEqual(first.hashes, [target, target]);
    const next = attempt(prove, change);
    await assert.rejects(next.result, held);
    assert.deepEqual(next.blocks, [reference, closing, ...through(end - 5, end)]);
    assert.deepEqual(next.hashes, [target, target]);
    const cold = attempt(await freshProof(), change);
    await assert.rejects(cold.result, held);
    assert.deepEqual(cold.blocks, full);
  }
});

it("checks a recorded failure against fresh reads of its block and the closing block", async () => {
  const prove = await freshProof();
  const number = 102;
  const block = (n: number) => linked(n, n === number ? [target] : []);
  await interrupted(prove, { block });
  const failed = {
    block, status: { state: "failed", blockNumber: number },
    body: ok({ status: "failed", hash: target, blockNumber: number }),
  };
  const result = attempt(prove, failed);
  assert.deepEqual(await result.result, proof);
  assert.deepEqual(await result.result, await attempt(await freshProof(), failed).result);
  assert.deepEqual(result.blocks, [reference, closing, ...through(117, end), number, closing]);
});

it("checks the account again on the window without signed bytes", async () => {
  const prove = await freshProof();
  const input = { signedReference: undefined, hash: null };
  await interrupted(prove, { input, budget: 40_000 });
  await assert.rejects(attempt(prove, { input, account: 5 }).result, held);
  const resumed = attempt(prove, { input });
  assert.deepEqual(await resumed.result, proof);
  assert.deepEqual(await resumed.result, await attempt(await freshProof(), { input }).result);
  assert.deepEqual(resumed.blocks, [closing, ...through(end - 5, end)]);
  assert.equal(resumed.answered.filter((m) => m === "getAddressNonce").length, 2);
  assert.deepEqual(resumed.hashes, []);
});

it("finishes on the second 45 second call at two seconds per read and starts fresh after restart", async () => {
  const prove = await freshProof();
  const first = await interrupted(prove);
  // Submitted, started and answered. The deadline falls in the 23rd read.
  assert.deepEqual(first.counts(), [23, 23, 22]);
  const restarted = await freshProof();
  const afterRestart = await interrupted(restarted);
  assert.deepEqual(afterRestart.counts(), [23, 23, 22]);
  assert.deepEqual(afterRestart.blocks, first.blocks);

  for (const reader of [prove, restarted]) {
    const second = attempt(reader, { budget: 45_000 });
    assert.deepEqual(await second.result, proof);
    assert.deepEqual(second.counts(), [21, 21, 21]);
    assert.deepEqual(second.hashes, [target, target]);
  }
  const uninterrupted = attempt(await freshProof());
  assert.deepEqual(await uninterrupted.result, proof);
  assert.deepEqual(uninterrupted.counts(), [38, 38, 38]);
});

it("uses the verified part of a batch when the interval ends during its reads", async () => {
  const prove = await freshProof();
  const first = await interrupted(prove, { budget: 23_000 });
  assert.deepEqual(first.blocks, through(reference, 106));
  const resumed = attempt(prove);
  assert.deepEqual(await resumed.result, proof);
  assert.deepEqual(await resumed.result, await attempt(await freshProof()).result);
  assert.deepEqual(resumed.blocks, [reference, ...through(106, end)]);
});

it("keeps overlapping calls independent when one deadline expires", async () => {
  const prove = await freshProof();
  await interrupted(prove);
  const early = interrupted(prove, { budget: 9_000 });
  const longer = attempt(prove, { budget: 45_000 });
  const [stopped, complete] = await Promise.all([early, longer.result]);
  assert.deepEqual(stopped.hashes, []);
  assert.deepEqual(complete, proof);
  assert.deepEqual(longer.hashes, [target, target]);
  assert.deepEqual(await attempt(await freshProof()).result, complete);
});

it("checks each purchase against the complete transaction list of each retained block", async () => {
  const prove = await freshProof();
  const block = (n: number) => linked(n, n === 103 ? [other] : []);
  const original = block(103);
  await interrupted(prove, { block: (n) => n === 103 ? original : block(n) });
  original.content.ordered_transactions.length = 0;
  const second = { block, input: { hash: other, nonce: 6 } };
  const a = attempt(prove, { block });
  const b = attempt(prove, second);
  await Promise.all([assert.rejects(b.result, held), a.result.then((value) => assert.deepEqual(value, proof))]);
  assert.deepEqual(a.hashes, [target, target]);
  assert.deepEqual(b.hashes, [other, other]);
  assert.ok(!b.blocks.includes(103));
  const cold = await freshProof();
  assert.deepEqual(await attempt(cold, { block }).result, proof);
  await assert.rejects(attempt(await freshProof(), second).result, held);
});

it("waits for fresh blocks when a transaction reply names a block missing its hash", async () => {
  const timeout = new DOMException("body read timed out", "TimeoutError");
  for (const signedReference of [reference, undefined]) {
    const blockNumber = closing + 2;
    const status = { state: "included", blockNumber };
    const failed = { state: "failed", blockNumber };
    const onRead = (message: string) => { if (message === "getTxByHash") throw timeout; };
    for (const replies of [
      { status },
      { body: ok({ hash: other, status: "confirmed", blockNumber }) },
      { status, onRead },
      { status: failed, onRead },
      { body: ok({ hash: other, status: "failed", blockNumber }) },
    ]) {
      const prove = await freshProof();
      assert.deepEqual(await attempt(prove).result, proof);
      let calls = 0;
      const active = attempt(prove, { connection: async () => {
        if (++calls === 2) {
          const check = attempt(prove, { input: { hash: other, signedReference }, ...replies });
          await assert.rejects(check.result, replies.onRead ? (error: unknown) => error === timeout : held);
          assert.ok(!check.blocks.includes(blockNumber));
        }
        return "one";
      } });
      await assert.rejects(active.result, held);
      assert.equal(calls, 2);
      const next = attempt(prove);
      assert.deepEqual(await next.result, proof);
      assert.deepEqual(next.blocks, full);
    }
  }
});

it("waits for a fresh window when a listed write is reported at another height", async () => {
  const prove = await freshProof();
  const listed = 103;
  const blockNumber = closing + 2;
  const block = (n: number) => linked(n, n === listed ? [other] : []);
  assert.deepEqual(await attempt(prove, { block }).result, proof);
  let calls = 0;
  const active = attempt(prove, { block, connection: async () => {
    if (++calls === 2) {
      const check = attempt(prove, { block, input: { hash: other }, status: { state: "included", blockNumber } });
      await assert.rejects(check.result, held);
      assert.ok(!check.blocks.includes(listed));
      assert.ok(!check.blocks.includes(blockNumber));
    }
    return "one";
  } });
  await assert.rejects(active.result, held);
  assert.equal(calls, 2);
  const next = attempt(prove, { block });
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(next.blocks, full);
});

it("waits for a full read when the branch changes below the retained boundary", async () => {
  const prove = await freshProof();
  await interrupted(prove);
  const hash = (n: number) => id(n < 114 ? n : n + 1_000);
  const block = (n: number) => ({
    ...linked(n), hash: hash(n),
    content: { previousHash: hash(n - 1), ordered_transactions: n === 115 ? [target] : [] },
  });
  const changed = attempt(prove, { block });
  await assert.rejects(changed.result, held);
  assert.deepEqual(changed.hashes, []);
  const next = attempt(prove, { block });
  await assert.rejects(next.result, held);
  assert.deepEqual(next.blocks, full);
  await assert.rejects(attempt(await freshProof(), { block }).result, held);
});

it("waits for a new window when another call observes a changed link before completion", async () => {
  const prove = await freshProof();
  await interrupted(prove);
  let ready!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => { ready = resolve; });
  const release = new Promise<void>((resolve) => { resume = resolve; });
  let calls = 0;
  const paused = attempt(prove, { connection: async () => {
    if (++calls === 2) {
      ready();
      await release;
    }
    return "one";
  } });
  await waiting;
  const block = (n: number) => n === 117 ? { ...linked(n), content: { previousHash: id(900), ordered_transactions: [] } } : linked(n);
  await assert.rejects(attempt(prove, { block }).result, held);
  resume();
  await assert.rejects(paused.result, held);
  await assert.rejects(attempt(await freshProof(), { block }).result, held);
  const next = attempt(prove);
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(await next.result, await attempt(await freshProof()).result);
  assert.deepEqual(next.blocks, full);
});

it("keeps verified links on request and transport interruptions", async () => {
  for (const error of [
    Object.assign(new Error("request timed out"), { kind: "timeout" }),
    Object.assign(new Error("request failed"), { kind: "unavailable" }),
    new DOMException("request timed out", "TimeoutError"),
  ]) {
    const prove = await freshProof();
    const first = attempt(prove, { onRead: (_, n) => { if (n === 21) throw error; } });
    await assert.rejects(first.result, (cause) => cause === error);
    const resumed = attempt(prove);
    assert.deepEqual(await resumed.result, await attempt(await freshProof()).result);
    assert.deepEqual(resumed.blocks, [reference, closing, ...through(115, end)]);
  }
});

it("reports the deadline of a qualified build read while the proof still has time", async () => {
  for (const timeout of [
    new DOMException("build read timed out", "TimeoutError"),
    Object.assign(new Error("build read timed out"), { kind: "timeout" }),
  ]) {
    const prove = await freshProof();
    const readBuild: Prove = (input) => prove({
      ...input,
      reads: { ...input.reads, qualifiedBuild: async () => { throw timeout; } },
    });
    const check = attempt(readBuild, { networkInfo: () => ({ nodeVersion: { version: "0.9.8" }, forks: {} }) });
    await assert.rejects(check.result, (cause) => cause === timeout);
    assert.deepEqual(check.blocks, []);
  }
});

it("fits serial replies within each request and resumes an interrupted signed window", async () => {
  // The minimum and calls describe the ordinary scan with all five margin
  // blocks fresh. Only an interrupted signed scan can use the shorter retry.
  const cases = [
    { budget: 45_000, input: {}, before: 0, after: 0, minimum: 15, calls: [1, 2, Infinity], resumed: [1, 2, 5], boundary: { delay: 2_999, expected: 5 } },
    { budget: 30_000, input: {}, before: 0, after: 0, minimum: 15, calls: [2, Infinity, Infinity], resumed: [2, 5, 8], boundary: { delay: 1_999, expected: 5 } },
    // Three identity reads and status precede the proof. The address and head follow.
    // Known limit: at 3,000 ms per read the last reads no longer fit in one request, so the write stays held.
    { budget: 45_000, input: {}, before: 4, after: 2, minimum: 15, calls: [1, 3, Infinity], resumed: [1, 3, Infinity] },
    // A seller line checks identity, account and head before the unused-number proof.
    { budget: 30_000, input: { signedReference: undefined, hash: null }, before: 5, after: 0, minimum: 13, calls: [1, Infinity, Infinity] },
    { budget: 30_000, input: { signedReference: undefined }, before: 0, after: 0, minimum: 15, calls: [1, Infinity, Infinity] },
  ];
  for (const { budget, input, before, after, minimum, calls, boundary, resumed } of cases) {
    const timings = calls.map((ordinary, i) => {
      const delay = (i + 1) * 1_000;
      assert.equal((before + minimum + after) * delay >= budget, ordinary === Infinity);
      return { delay, expected: resumed?.[i] ?? ordinary };
    });
    if (boundary) timings.push(boundary);
    for (const { delay, expected } of timings) {
      const prove = await freshProof();
      const cold = await attempt(await freshProof(), { input }).result;
      assert.deepEqual(cold, proof);
      let finished = Infinity;
      for (let call = 1; call <= 8; call++) {
        const run = attempt(prove, { input, delay, budget: budget - before * delay });
        try {
          assert.deepEqual(await run.result, cold);
          if ((before + run.answered.length + after) * delay < budget) {
            finished = call;
            break;
          }
        } catch (error) {
          assert.match(String(error), /deadline/);
        }
      }
      assert.equal(finished, expected, JSON.stringify({ budget, input, before, after, delay }));
    }
  }
});

it("reconnects an interrupted margin only for the same proof, through an identical confirmed block", async () => {
  async function ready() {
    const prove = await freshProof();
    assert.deepEqual(await attempt(prove).result, proof);
    const stopped = await interrupted(prove, { delay: 3_000 });
    assert.deepEqual(stopped.blocks, [reference, closing, ...through(end - 5, end)]);
    return prove;
  }
  const prove = await ready();
  const retry = attempt(prove);
  assert.deepEqual(await retry.result, proof);
  assert.deepEqual(retry.blocks, [end]);
  assert.deepEqual(retry.answered, ["getNetworkInfo", "getLastBlockNumber", "getBlockByNumber",
    "getTransactionStatus", "getTxByHash", "getLastBlockNumber", "getTransactionHistory", "getAddressNonce", "getNetworkInfo"]);
  const next = attempt(prove);
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(next.blocks, [reference, closing, ...through(end - 5, end)]);
  for (const change of [
    { input: { hash: other } }, { input: { referenceBlock: reference } }, { input: { fresh: true } },
    { connection: async () => "two" },
  ]) {
    const independent = attempt(await ready(), change);
    assert.deepEqual(await independent.result, proof);
    assert.deepEqual(independent.blocks.slice(-5), through(end - 4, end));
  }
  for (const change of [
    { block: (n: number) => ({ ...linked(n), hash: id(900) }) },
    { block: (n: number) => linked(n, [other]) },
    { block: (n: number) => ({ ...linked(n), chainIdentity: id(900) }) },
    { block: (n: number) => ({ ...linked(n), content: { ...linked(n).content, previousHash: id(900) } }) },
    { networkInfo: () => ({ ...info, chainId: 99 }) },
    { head: end - 1 },
  ]) {
    const reader = await ready();
    await assert.rejects(attempt(reader, change).result, held);
    const cold = attempt(reader);
    assert.deepEqual(await cold.result, proof);
    assert.deepEqual(cold.blocks, full);
  }
  const contradiction = attempt(await ready(), {
    onRead: (message) => message === "getTransactionHistory" ? ok([{ hash: target }]) : undefined,
  });
  await assert.rejects(contradiction.result, held);
  assert.deepEqual(contradiction.blocks, [end]);
});

it("starts fresh when overlapping calls confirm different blocks in an interrupted margin", async () => {
  const head = end + 1;
  const forkHash = (n: number) => id(n < 123 ? n : n + 1_000);
  const block = (n: number) => ({
    ...linked(n), hash: forkHash(n),
    content: { previousHash: forkHash(n - 1), ordered_transactions: n === 123 ? [target] : [] },
  });
  const finishing = { head, block, input: { hash: other, nonce: 6, closingBlock: { number: 112, hash: id(112) } } };
  // Each call takes its snapshot, then waits in its first read.
  async function paused(prove: Prove, scenario: Scenario) {
    let ready!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { ready = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const { result } = attempt(prove, { ...scenario, onRead: (_, count) => {
      if (count !== 1) return undefined;
      ready();
      return released.then(() => ok(info));
    } });
    await waiting;
    return async () => {
      release();
      if (scenario.budget) await assert.rejects(result, /deadline/);
      else assert.deepEqual(await result, proof);
    };
  }
  const margin = { head, budget: 21_000 };
  // The second fork reader stops after 124, below the last block of the other margin.
  for (const fork of [finishing, { head, block, budget: 15_000, input: { hash: other, nonce: 6 } }]) {
    for (const order of [[margin, fork], [fork, margin]]) {
      const prove = await freshProof();
      assert.deepEqual(await attempt(prove, { head }).result, proof);
      const calls = [];
      for (const scenario of order) calls.push(await paused(prove, scenario));
      for (const finish of calls) await finish();
      const retry = attempt(prove, { head });
      assert.deepEqual(await retry.result, proof);
      assert.deepEqual(retry.blocks, full);
    }
  }

  // The saved window is gone before the other blocks arrive. A retry that
  // already borrowed the margin still compares it before returning a proof.
  const prove = await freshProof();
  assert.deepEqual(await attempt(prove, { head }).result, proof);
  await interrupted(prove, margin);
  let calls = 0;
  const retry = attempt(prove, { head, connection: async () => {
    if (++calls === 2) {
      await assert.rejects(attempt(prove, { head, input: { hash: other, nonce: 6 }, status: { state: "pending" } }).result, held);
      assert.deepEqual(await attempt(prove, finishing).result, proof);
    }
    return "one";
  } });
  await assert.rejects(retry.result, held);
  assert.deepEqual(retry.blocks, [end]);
  const next = attempt(prove, { head });
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(next.blocks, full);
});

it("reads a separate full window on each network, identity and connection", async () => {
  for (const change of [
    { input: { pins: { ...pins, network: "second" } } },
    { input: { pins: { ...pins, chainIdentity: id(1) } } },
    { connection: async () => "two" },
  ]) {
    const prove = await freshProof();
    await interrupted(prove);
    const separate = attempt(prove, change);
    assert.deepEqual(await separate.result, await attempt(await freshProof(), change).result);
    assert.deepEqual(separate.blocks, full);
    const resumed = attempt(prove);
    assert.deepEqual(await resumed.result, await attempt(await freshProof()).result);
    assert.deepEqual(resumed.blocks, [reference, closing, ...through(117, end)]);
  }
});

it("finishes a full scan independently of another closing block", async () => {
  const prove = await freshProof();
  const bad = { input: { closingBlock: { number: closing, hash: id(900) } } };
  const fullScan = attempt(prove);
  await assert.rejects(attempt(prove, bad).result, held);
  assert.deepEqual(await fullScan.result, await attempt(await freshProof()).result);
  assert.deepEqual(fullScan.blocks, full);
  await assert.rejects(attempt(await freshProof(), bad).result, held);
});

it("finishes alternating purchases and repeats each proof with fresh checks", async () => {
  const prove = await freshProof();
  const earlier = { input: { hash: other, signedReference: 38, closingBlock: { number: 51, hash: id(51) } } };
  const writes = [earlier, { input: { hash: target } }];
  for (const write of writes) await interrupted(prove, write);
  for (const write of writes) {
    const cold = await attempt(await freshProof(), write).result;
    const second = attempt(prove, { ...write, budget: 45_000 });
    assert.deepEqual(await second.result, cold);
    assert.deepEqual(second.counts(), [21, 21, 21]);
    const repeat = attempt(prove, { ...write, budget: 45_000 });
    assert.deepEqual(await repeat.result, cold);
    assert.deepEqual(repeat.counts(), [16, 16, 16]);
    assert.deepEqual(repeat.hashes, [write.input.hash, write.input.hash]);
  }
});

it("combines verified ranges from overlapping reads in either completion order", async () => {
  const prove = await freshProof();
  const earlier = { input: { signedReference: 38, closingBlock: { number: 51, hash: id(51) } } };
  await Promise.all([interrupted(prove, earlier), interrupted(prove)]);
  for (const write of [earlier, {}]) {
    const run = attempt(prove, { ...write, budget: 45_000 });
    assert.deepEqual(await run.result, await attempt(await freshProof(), write).result);
    assert.deepEqual(run.counts(), [21, 21, 21]);
  }
});

it("finishes a 117-block window in seven calls of 45 seconds", async () => {
  const prove = await freshProof();
  const input = { signedReference: 11 };
  for (const boundary of [30, 48, 66, 84, 102, 120]) {
    const run = await interrupted(prove, { input, delay: 2_000 });
    assert.equal(run.blocks.at(-1), boundary);
  }
  const last = attempt(prove, { input, budget: 45_000, delay: 2_000 });
  assert.deepEqual(await last.result, await attempt(await freshProof(), { input }).result);
  assert.deepEqual(last.blocks, [11, 111, ...through(120, end)]);
});

it("discards a caller disagreement even when the deadline ends on that read", async () => {
  for (const [message, code] of [
    ["getLastBlockNumber", held.code],
    ["getTransactionStatus", "readback_unverified"],
    ["getTxByHash", held.code],
    ["getBlockByNumber", "agreement_handoff_issued"],
  ] as const) {
    for (const abort of [true, false]) {
      const prove = await freshProof();
      await interrupted(prove);
      const error = Object.assign(new Error("reader disagrees"), { code });
      const change = { onRead: (asked: string, count: number, stop: AbortController) => {
        if (asked === message && count > 6) {
          if (abort) stop.abort();
          throw error;
        }
      } };
      for (const reader of [prove, await freshProof()]) {
        await assert.rejects(attempt(reader, change).result, (cause) => cause === error);
      }
      const restart = attempt(prove);
      assert.deepEqual(await restart.result, await attempt(await freshProof()).result);
      assert.deepEqual(restart.blocks, full);
    }
  }
});

it("reports the first block read rejection even when it carries no error object", async () => {
  for (const reason of [undefined, null]) {
    const prove = await freshProof();
    await interrupted(prove);
    // Let 119 reject before the queued reply for 118 reaches its snapshot check.
    const run = attempt(({ reads, ...input }) => prove({
      ...input,
      reads: {
        ...reads,
        async call(message, data, signal) {
          if (message === "getBlockByNumber" && data.blockNumber === 119) throw reason;
          return reads.call(message, data, signal);
        },
      },
    }));
    assert.equal(await run.result.catch((cause: unknown) => cause), reason);
    const next = attempt(prove);
    assert.deepEqual(await next.result, proof);
    assert.deepEqual(next.blocks, full);
  }
});

it("keeps the verified window on a transport interruption during the last reads", async () => {
  for (const message of ["getTransactionStatus", "getTxByHash", "getLastBlockNumber", "getNetworkInfo"]) {
    const prove = await freshProof();
    const error = Object.assign(new Error("request timed out"), { kind: "unavailable" });
    const first = attempt(prove, { onRead: (asked, count) => { if (count > 32 && asked === message) throw error; } });
    await assert.rejects(first.result, (cause) => cause === error);
    const run = attempt(prove);
    assert.deepEqual(await run.result, await attempt(await freshProof()).result);
    assert.deepEqual(run.blocks, [reference, closing, ...through(end - 5, end)]);
  }
});

async function checkDiscard(change: Scenario, initial: Scenario = {}) {
  const prove = await freshProof();
  await interrupted(prove, initial);
  await assert.rejects(attempt(prove, change).result, held);
  await assert.rejects(attempt(await freshProof(), change).result, held);
  const next = attempt(prove);
  assert.deepEqual(await next.result, await attempt(await freshProof()).result);
  assert.deepEqual(next.blocks, full);
}

it("starts fresh after an unreadable head or contradictory record", async () => {
  const absent = { signedReference: undefined };
  for (const change of [
    { head: "127" },
    { lastHead: null },
    { input: absent, lastHead: end - 1 },
    { input: absent, accountAfter: 6 },
    { input: absent, accountAfter: -1 },
    { input: absent, status: { state: "included", blockNumber: closing } },
    { status: { state: "failed", blockNumber: 104 }, body: ok({ status: "failed", hash: target, blockNumber: 104 }) },
    { status: { state: "failed", blockNumber: 104 }, body: ok({ status: "failed", hash: target, blockNumber: 105 }) },
    { body: ok({ hash: target, status: "confirmed" }) },
  ]) await checkDiscard(change);
});

it("reads the unused number window afresh after a block lists the write", async () => {
  const prove = await freshProof();
  const input = { signedReference: undefined };
  const block = (n: number) => linked(n, n === closing + 2 ? [target] : []);
  await interrupted(prove, { block, input, budget: 27_000 });
  const listed = attempt(prove, { block, input });
  await assert.rejects(listed.result, held);
  assert.ok(!listed.blocks.includes(closing + 2));
  assert.deepEqual(listed.hashes, []);
  const next = attempt(prove, { block, input: { ...input, hash: other } });
  assert.deepEqual(await next.result, proof);
  assert.deepEqual(next.blocks, through(closing, end));
});

it("starts a full scan after an HTTP refusal and resumes after an interrupted response body", async () => {
  for (const status of [403, 503, 200]) {
    const prove = await freshProof();
    assert.deepEqual(await attempt(prove).result, proof);
    const error = Object.assign(new Error("read unavailable"), { kind: "unavailable", status });
    const check = attempt(prove, { onRead: (message) => {
      if (message === "getTransactionStatus") throw error;
    } });
    await assert.rejects(check.result, (cause) => cause === error);
    const next = attempt(prove);
    assert.deepEqual(await next.result, proof);
    assert.deepEqual(next.blocks, status === 200 ? [reference, closing, ...through(end - 5, end)] : full);
  }
});

it("reuses only hash lists within the per-block limit", async () => {
  for (const list of [[other], [other.toUpperCase()], ["0x" + other], Array<string>(10_000).fill(other), Array<string>(10_001).fill(other)]) {
    const prove = await freshProof();
    const write = { block: (n: number) => linked(n, n === 103 ? list : []) };
    await interrupted(prove, write);
    const resumed = attempt(prove, write);
    assert.deepEqual(await resumed.result, await attempt(await freshProof(), write).result);
    assert.equal(resumed.blocks.includes(103), list[0] !== other || list.length > 10_000);
    assert.ok(!resumed.blocks.includes(101));
  }
});

it("refuses a short transaction hash before the deadline and discards the entire prefix", async () => {
  const prove = await freshProof();
  const write = { block: (n: number) => linked(n, n === 103 ? ["short"] : []) };
  const failure = { ...held, cause: new Error("block 103 cannot be read") };
  await assert.rejects(attempt(prove, { ...write, budget: 45_000 }).result, failure);
  const resumed = attempt(prove, write);
  await assert.rejects(resumed.result, failure);
  await assert.rejects(attempt(await freshProof(), write).result, failure);
  assert.ok(resumed.blocks.includes(103));
  assert.ok(resumed.blocks.includes(101));
  const repaired = attempt(prove);
  assert.deepEqual(await repaired.result, proof);
  assert.deepEqual(repaired.blocks, full);
});

it("reads the final margin afresh inside a longer confirmed range", async () => {
  const prove = await freshProof();
  const head = 147;
  const longer = { head, input: { closingBlock: { number: 131, hash: id(131) } } };
  assert.deepEqual(await attempt(prove, longer).result, await attempt(await freshProof(), longer).result);
  const resumed = attempt(prove, { head });
  assert.deepEqual(await resumed.result, await attempt(await freshProof(), { head }).result);
  assert.deepEqual(resumed.blocks, [reference, closing, ...through(end - 5, end)]);
});

it("checks network information, block content and both connection observations", async () => {
  for (const field of ["network", "chainIdentity"]) {
    await checkDiscard({ networkInfo: () => ({ ...info, [field]: "second" }) });
    await checkDiscard({ block: (n) => ({ ...linked(n), content: { ...linked(n).content, [field]: "second" } }) });
  }
  await checkDiscard({ onRead: (asked) => asked === "getBlockByNumber" ? { ...ok(null), result: 503 } : undefined });
  let calls = 0;
  await checkDiscard({ connection: async () => ++calls % 2 ? "one" : "two" });
});

it("requires a stable chain id, schedule and node build throughout the call", async () => {
  for (const field of ["chainId", "forkScheduleDigest", "name", "commit", "commitShort", "builtAt", "dirty"]) {
    const changed = field === "chainId" || field === "forkScheduleDigest"
      ? { ...info, [field]: id(802) }
      : { ...info, nodeVersion: { ...info.nodeVersion, [field]: field === "dirty" ? true : id(802) } };
    await checkDiscard({ networkInfo: (i) => i === 1 ? info : changed });
  }
});

it("requires a retained hash to identify one height", async () => {
  const prove = await freshProof();
  await interrupted(prove);
  const hash = (n: number) => n === 50 ? id(103) : id(n);
  const change = {
    input: { signedReference: 38, closingBlock: { number: 51, hash: id(51) } },
    block: (n: number) => ({ ...linked(n), hash: hash(n), content: { ...linked(n).content, previousHash: hash(n - 1) } }),
  };
  await assert.rejects(attempt(prove, change).result, held);
  assert.deepEqual(await attempt(await freshProof(), change).result, proof);
  const next = attempt(prove);
  assert.deepEqual(await next.result, await attempt(await freshProof()).result);
  assert.deepEqual(next.blocks, full);
});

it("requires both fresh confirmations of a recorded failure", async () => {
  for (const changed of [120, closing]) {
    const prove = await freshProof();
    await interrupted(prove, { budget: 23_000 });
    for (const reader of [prove, await freshProof()]) {
      let seen = false;
      const run = attempt(reader, {
        block: (n) => {
          if (n === changed) {
            if (seen) return linked(n, n === closing ? [target] : []);
            seen = true;
          }
          return linked(n, n === 120 ? [target] : []);
        },
        status: { state: "failed", blockNumber: 120 },
        body: ok({ status: "failed", hash: target, blockNumber: 120 }),
      });
      await assert.rejects(run.result, held);
      assert.equal(run.blocks.at(-1), changed);
    }
    const next = attempt(prove);
    assert.deepEqual(await next.result, await attempt(await freshProof()).result);
    assert.deepEqual(next.blocks, full);
  }
});

it("clears retained links when the pins change during a read or a cancellation", async () => {
  for (const abort of [true, false]) {
    const prove = await freshProof();
    await interrupted(prove);
    for (const reader of [prove, await freshProof()]) {
      const current = { ...pins };
      const run = attempt(reader, { input: { pins: current }, onRead: (message, count, stop) => {
        if (message === "getNetworkInfo" && count > 1) {
          current.chainIdentity = id(1234);
          if (abort) {
            stop.abort(new Error("deadline"));
            stop.signal.throwIfAborted();
          }
        }
      } });
      await assert.rejects(run.result, abort ? /deadline/ : held);
    }
    const next = attempt(prove);
    assert.deepEqual(await next.result, await attempt(await freshProof()).result);
    assert.deepEqual(next.blocks, full);
  }
});

it("distinguishes omitted build fields from explicit nulls", async () => {
  for (const change of [
    { ...info, chainId: null },
    { ...info, forkScheduleDigest: null },
    { ...info, nodeVersion: { ...info.nodeVersion, dirty: null } },
    { ...info, forks: { ...info.forks, referenceBlockRoom10: { activated: true, activationHeight: null } } },
  ]) await checkDiscard({ networkInfo: (i) => i === 1 ? info : change });
});

it("uses a full scan when progress arrives during connection lookup", async () => {
  const prove = await freshProof();
  let resolve!: (connection: string) => void;
  const connection = new Promise<string>((done) => { resolve = done; });
  const slow = attempt(prove, { connection: () => connection });
  await interrupted(prove, { networkInfo: () => ({ ...info, chainId: 2 }) });
  resolve("one");
  assert.deepEqual(await slow.result, await attempt(await freshProof()).result);
  assert.deepEqual(slow.blocks, full);
});

it("checks the exact parent and height across separately retained ranges", async () => {
  for (const previousHash of [id(103), id(900)]) {
    const prove = await freshProof();
    const head = 147;
    const closingBlock = { number: 131, hash: id(131) };
    const block = (n: number) => n === 118 ? { ...linked(n), content: { ...linked(n).content, previousHash } } : linked(n);
    await interrupted(prove, { head, block });
    await interrupted(prove, { head, block, input: { signedReference: 118, closingBlock } });
    const combined = { head, block, input: { closingBlock } };
    const joined = attempt(prove, combined);
    await assert.rejects(joined.result, held);
    assert.ok(!joined.blocks.includes(118));
    await assert.rejects(attempt(await freshProof(), combined).result, held);
    const next = attempt(prove, { head });
    assert.deepEqual(await next.result, await attempt(await freshProof(), { head }).result);
    assert.deepEqual(next.blocks, full);
  }
});


it("resumes a serialized prefix at its boundary on a new connection", async () => {
  const cache = savedWindow();
  const first = cache.run(await freshProof(), n => n === 165 ? null : linked(n));
  await assert.rejects(first.result, held);
  const saved = cache.checked();
  assert.ok(saved && saved.number > 100);
  const retry = cache.run(await freshProof(), undefined, async () => "another");
  assert.deepEqual(await retry.result, proof);
  assert.deepEqual(retry.blocks, through(saved.number, 2516));
});

it("refuses a connection replacement inside one proof even with identical block answers", async () => {
  const reads = ["opening", "replacement"];
  const scan = attempt(await freshProof(), { connection: async () => reads.shift()! });
  await assert.rejects(scan.result, { ...held, cause: new Error("the connection changed during the proof") });
  assert.deepEqual(scan.blocks, full);
});

it("resumes a timed out locked scan with a new opaque handle and verifies its boundary", async () => {
  let saved: { prefix: { last: { number: number; hash: string } } } | undefined;
  const timeout = Object.assign(new Error("block timeout"), { kind: "timeout" });
  const run = async (fail: boolean, chainIdentity = pins.chainIdentity, commit = info.nodeVersion.commit) => {
    const handle = {};
    const prove = await freshProof();
    return attempt(input => prove({ ...input, reads: { ...input.reads, connection: async () => handle } }), {
      delay: 1, networkInfo: () => ({ ...info, nodeVersion: { ...info.nodeVersion, commit } }), block(n) { if (fail && n === 107) throw timeout; return linked(n); },
      input: { fresh: true, pins: { ...pins, chainIdentity }, timeoutProgress: {
        previous: structuredClone(saved), close: { number: closing, hash: id(closing) }, context: "locked",
        isTimeout: error => error === timeout, async remember() { assert.fail("no listing"); },
        async save(row) { saved = JSON.parse(JSON.stringify(row)); },
      } },
    });
  };
  await assert.rejects((await run(true)).result, error => error === timeout);
  assert.equal(saved?.prefix.last.number, 101);
  const retry = await run(false);
  assert.deepEqual(await retry.result, proof);
  assert.deepEqual(retry.blocks, through(101, end));
  // A row of another chain or node build, or a damaged one, ends this turn without a result. The caller took the row away
  // before the scan, so the next turn reads every block from the first and finishes.
  const row = structuredClone(saved!);
  for (const change of ["chain", "build", "damage"]) {
    saved = structuredClone(row);
    if (change === "damage") saved.prefix.last.hash = id(9);
    const again = () => run(false, change === "chain" ? id(2) : undefined, change === "build" ? id(801) : undefined);
    const stopped = await again();
    await assert.rejects(stopped.result, held, change);
    assert.deepEqual(stopped.blocks, [], change);
    saved = undefined;
    const next = await again();
    if (change === "build") {
      // Another commit proves no end, whatever was saved.
      await assert.rejects(next.result, { ...held, cause: new Error("only the reviewed clean rc.35 build can prove the end of a write") });
      assert.deepEqual(next.blocks, [], change);
      continue;
    }
    assert.deepEqual(await next.result, proof, change);
    assert.deepEqual(next.blocks, full, change);
  }
});

it("holds an otherwise complete resumed window on rc.33", async () => {
  const prove = await freshProof();
  await assert.rejects(attempt(prove, { networkInfo: () => ({ ...info, nodeVersion: { version: "1.0.0-rc.33" } }) }).result, held);
});
