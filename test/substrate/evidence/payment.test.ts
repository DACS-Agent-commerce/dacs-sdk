import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { deepStrictEqual } from "node:assert";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { catchUp, paymentInCheckedBlock, paymentProgressStatus, provePayment, trustFrom } from "../../../src/substrate/evidence/index.js";
import type { PaymentInclusion, ProofStart } from "../../../src/substrate/evidence/index.js";
import type { KnownBlock } from "../../../src/substrate/evidence/start.js";
import type { CheckedBlock } from "../../../src/substrate/evidence/history.js";
import { sha256Hex } from "../../../src/canonical/hash.js";
import * as evidence from "../../../src/substrate/evidence/state.js";
import { buildSignedChain, FIXTURE_TX_A as txHash, FIXTURE_TX_B as other, resignBlock } from "../fixtures/evidence-state/builder.js";

const genesisHash = "ab".repeat(32);
const chain = { genesisHash };
const signing = { shardSize: 1, commitLock: true, widePoolFrom: null };
const lists = [[other], [txHash], [], [txHash, other, txHash], [other, txHash]];
const transactions = (height: number) => lists[height % lists.length]!;

function randomCourses(seed: number) {
  let state = seed;
  const pick = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(n * state / 2 ** 32);
  };
  return () => ({
    saved: 100 + pick(3), local: pick(10) !== 0,
    progress: 100 + pick(12), sameChain: pick(4) !== 0, release: 100 + pick(12),
    target: 101 + pick(10), hash: pick(3) ? txHash : other,
    gap: 101 + pick(18), tip: 103 + pick(14), span: 1 + pick(5),
  });
}

// Reference ledger. Every height except gap has a quorum. The node serves at most span new blocks.
function model(c: ReturnType<ReturnType<typeof randomCourses>>) {
  const reads: number[][] = [], reached: number[] = [];
  if (!c.local) return { state: "not-checked", reads, reached };
  if (c.target <= c.saved) return { state: "not-listed", reads, reached };
  const eligible = [c.saved, c.release, ...(c.sameChain ? [c.progress] : [])].filter(h => h < c.target);
  const start = Math.max(...eligible);
  const end = Math.min(c.target, c.tip);
  for (let h = start; h < c.target; h += c.span) {
    reads.push([h, c.target - h + 1]);
    const next = Math.min(h + c.span, end);
    if (next <= h || (h < c.gap && c.gap <= next)) return { state: "not-checked", reads, reached };
    if (next < c.target) reached.push(next);
    if (next < h + c.span && next < c.target) {
      reads.push([next, c.target - next + 1]);
      return { state: "not-checked", reads, reached };
    }
  }
  const entries = transactions(c.target);
  const unique = entries.includes(c.hash) && entries.indexOf(c.hash) === entries.lastIndexOf(c.hash);
  return { state: unique ? "listed" : "not-listed", reads, reached };
}

const releases = vi.hoisted(() => [] as ProofStart[]);
vi.mock("../../../src/substrate/evidence/releaseBlocks.js", () => ({ RELEASE_BLOCKS: releases }));
afterEach(() => {
  releases.length = 0;
  vi.restoreAllMocks();
});

const ledger = buildSignedChain({
  genesisHash, ...signing, validatorCount: 1, blockCount: 12, transactionsFor: (_, h) => transactions(h),
});
const pair = (block: { number: number; hash: string }) => ({ height: block.number, hash: block.hash });
const point = (height: number) => ({ ...pair(ledger.blocks[height - 100]!), genesisHash });
function record(block: KnownBlock, refreshBlocks: readonly KnownBlock[] = []) {
  const digest = sha256Hex(JSON.stringify([
    "dacs-saved-start-v1", genesisHash, block.height, block.hash, refreshBlocks.map(b => [b.height, b.hash]),
  ]));
  return { height: block.height, hash: block.hash, genesisHash, refreshBlocks, digest };
}
const foreign = "de".repeat(32);
const nextCourse = randomCourses(0x5e771e);
const courses = Array.from({ length: 20_000 }, nextCourse);

it.each(Array.from({ length: 20 }, (_, i) => i))("agrees with the ledger for 1,000 courses in batch %i", async batch => {
  for (const c of courses.slice(batch * 1000, (batch + 1) * 1000)) {
    const expected = model(c);
    releases[0] = point(c.release);
    const saved = { ...point(c.saved), genesisHash: c.local ? genesisHash : foreign };
    const progress = { ...point(c.progress), genesisHash: c.sameChain ? genesisHash : foreign };
    const start = trustFrom(chain, signing, saved, progress, c.target);
    const reads: number[][] = [], reached: number[] = [];
    const result: PaymentInclusion = await provePayment({
      start, txHash: c.hash, blockNumber: c.target, onReached: b => reached.push(b.height),
      read: async (from, count) => {
        reads.push([from, count]);
        const end = Math.min(from + count - 1, from + c.span, c.tip);
        const blocks = ledger.blocks.slice(from - 100, end - 99).map(b =>
          b.number === c.gap ? { ...b, signatures: {} } : b);
        return { blocks, validatorLists: ledger.validatorLists };
      },
    });
    deepStrictEqual({ state: result.state, reads, reached }, expected, JSON.stringify(c));
    if (result.state === "listed") {
      deepStrictEqual(result, { state: "listed", txHash: c.hash, block: pair(ledger.blocks[c.target - 100]!) });
    }
  }
}, 15_000);

it("requires a quorum on the entire path to the payment", async () => {
  const full = buildSignedChain({ blockCount: 4, transactionsFor: () => [txHash] });
  const check = (blocks: unknown[]) => paymentInCheckedBlock({
    raw: { blocks, validatorLists: full.validatorLists }, trust: full.trust, txHash, blockNumber: 103,
  });
  for (const index of [1, 3]) {
    const blocks = full.blocks.slice();
    const block = blocks[index]!;
    blocks[index] = { ...block, signatures: Object.fromEntries(Object.entries(block.signatures!).slice(0, 2)) };
    expect(await check(blocks)).toEqual({ state: "not-checked", verdict: "unknown", reason: "proof-unverified" });
  }
  expect(await check(full.blocks)).toEqual({ state: "listed", txHash, block: pair(full.blocks[3]!) });
});

it("counts the hash exactly once in the signed list at the requested height", async () => {
  const raw = { ...ledger.raw, transactions: [txHash], blocks: ledger.blocks.map(b => ({ ...b, transactions: [txHash] })) };
  for (const blockNumber of [102, 103, 105]) {
    expect(await paymentInCheckedBlock({ raw, trust: ledger.trust, txHash, blockNumber })).toEqual({ state: "not-listed" });
  }
  expect(await paymentInCheckedBlock({ raw, trust: ledger.trust, txHash, blockNumber: 104 }))
    .toEqual({ state: "listed", txHash, block: pair(ledger.blocks[4]!) });
  const changed = { ...raw, blocks: [{ ...raw.blocks[0]!, hash: foreign }, raw.blocks[1]!] };
  expect(await paymentInCheckedBlock({ raw: changed, trust: ledger.trust, txHash, blockNumber: 101 }))
    .toEqual({ state: "not-checked", verdict: "invalid", reason: "evidence-contradictory" });
});

it.each([
  ["no list", undefined],
  ["a list that is no array", txHash],
  ["an entry in capital letters", [txHash.toUpperCase()]],
  ["an unreadable entry beside the payment", [txHash, null]],
])("never says not listed for a signed block with %s", async (_, list) => {
  const { validators, blocks, validatorLists, trust } = buildSignedChain({ blockCount: 4 });
  const last = blocks[3]!;
  const { ordered_transactions: _removed, ...content } = JSON.parse(last.contentBytes);
  const signed = resignBlock(last, list === undefined ? content : { ...content, ordered_transactions: list }, validators, trust.signing);
  const raw = { blocks: [...blocks.slice(0, 3), signed], validatorLists };
  const unknown = { state: "not-checked", verdict: "unknown", reason: "proof-unverified" };
  expect(await paymentInCheckedBlock({ raw, trust, txHash, blockNumber: 103 })).toEqual(unknown);
  expect(await provePayment({ read: async () => raw, start: trust, txHash, blockNumber: 103 })).toEqual(unknown);
});

it("requires a local saved start even with a release and newer progress", async () => {
  releases.push(point(101));
  const read = vi.fn(async (from: number) => ({ ...ledger.raw, blocks: ledger.blocks.slice(from - 100, 5) }));
  for (const bad of [null, "text", { genesisHash, height: 100 }, { ...point(100), hash: other.toUpperCase() },
    { ...point(100), height: -1 }, { ...point(100), height: 0.5 }, { ...point(100), hash: [txHash] },
    { ...point(100), genesisHash: foreign }]) {
    const start = trustFrom(chain, signing, bad as ProofStart | null, point(102), 104);
    expect(await provePayment({ start, read, txHash, blockNumber: 104 }))
      .toEqual({ state: "not-checked", verdict: "unknown", reason: "proof-unverified" });
    expect(read).not.toHaveBeenCalled();
  }
  const start = trustFrom(chain, signing, point(100), point(102), 104);
  expect(await provePayment({ start, read, txHash, blockNumber: 104 }))
    .toEqual({ state: "listed", txHash, block: pair(ledger.blocks[4]!) });
  expect(read).toHaveBeenCalledExactlyOnceWith(102, 3);
});

it("keeps the original start when progress or a release cannot precede the payment", async () => {
  releases.push({ ...point(101), height: 5000 });
  for (const progress of [{ ...point(101), height: 900 }, point(103), { ...point(101), hash: other.toUpperCase() },
    { ...point(101), genesisHash: foreign }]) {
    const start = trustFrom(chain, signing, point(100), progress, 103);
    expect(start.checkpoint).toEqual(pair(ledger.blocks[0]!));
    const read = vi.fn(async () => ledger.raw);
    expect((await provePayment({ start, read, txHash: other, blockNumber: 103 })).state).toBe("listed");
    expect(read).toHaveBeenCalledWith(100, 4);
  }
});

it("distinguishes absent progress, local checkpoints and damaged records", () => {
  for (const empty of [null, undefined]) expect(paymentProgressStatus(chain, empty)).toBe("none");
  const block = point(101);
  const whole = record(block);
  for (const value of [block, whole]) expect(paymentProgressStatus(chain, value)).toBe("whole");
  for (const value of ["text", {}, { ...block, genesisHash: foreign }, { ...block, hash: other.toUpperCase() },
    { ...block, height: -1 }, { ...block, digest: whole.digest }, { ...block, refreshBlocks: [] },
    { ...whole, digest: null }, { ...whole, digest: foreign }]) {
    expect(paymentProgressStatus(chain, value)).toBe("damaged");
  }
});

const at = (height: number) => ({ height, hash: txHash });
it.each([
  ["null", null], ["text", "text"], ["object", {}], ["null entry", [null]], ["off interval", [at(721)]],
  ["above the checkpoint", [at(720)]], ["short hash", [{ height: 720, hash: "ab" }]],
  ["four pairs", [at(2880), at(2160), at(1440), at(720)]],
] as const)("checks from the payment start with an unreadable refresh list (%s)", async (_, refreshBlocks) => {
  const damaged = { ...record(point(102)), refreshBlocks } as ProofStart;
  expect(paymentProgressStatus(chain, damaged)).toBe("damaged");
  const start = trustFrom(chain, signing, record(point(100)), damaged, 104);
  const read = vi.fn(async () => ledger.raw);
  expect(await provePayment({ start, read, txHash, blockNumber: 104 }))
    .toEqual({ state: "listed", txHash, block: pair(ledger.blocks[4]!) });
  expect(read).toHaveBeenCalledExactlyOnceWith(100, 5);
});

it("refuses malformed hints and heights at or below the start without reading", async () => {
  const read = vi.fn(async () => ledger.raw);
  for (const blockNumber of [99, 100, 101.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    expect(await provePayment({ start: ledger.trust, read, txHash, blockNumber })).toEqual({ state: "not-listed" });
  }
  expect(await provePayment({ start: ledger.trust, read, txHash: txHash.toUpperCase(), blockNumber: 101 }))
    .toEqual({ state: "not-listed" });
  expect(read).not.toHaveBeenCalled();
});

it("excludes heights at and below the checkpoint from a single walk", async () => {
  for (const blockNumber of [100, 99]) {
    expect(await paymentInCheckedBlock({ raw: ledger.raw, trust: ledger.trust, txHash: other, blockNumber }))
      .toEqual({ state: "not-listed" });
  }
});

const samples = [2160, 1440, 720].map(number => {
  const contentBytes = JSON.stringify({ number, peerlist: [] });
  return { number, contentBytes, hash: sha256Hex(contentBytes) };
});

const wide = buildSignedChain({
  genesisHash, startHeight: 2877, blockCount: 10, widePoolFrom: 0, shardSize: 1, validatorCount: 1,
  transactionsFor: (_, h) => transactions(h),
});
const wideBlock = (h: number) => pair(wide.blocks[h - 2877]!);
const wideRaw = (from: number, to: number) => ({
  blocks: wide.blocks.slice(from - 2877, to - 2876), validatorLists: wide.validatorLists, refreshBlocks: samples,
});
const savedWide = record(wideBlock(2877), samples.map(pair));

it("starts from the saved payment block for out-of-order, incomplete or mixed progress", () => {
  const block = wideBlock(2879);
  const pairs = samples.map(pair);
  const whole = record(block, pairs);
  const different = record(block, [{ ...pairs[0]!, hash: other }, ...pairs.slice(1)]);
  const start = (reached: ProofStart) => trustFrom(chain, wide.signing, savedWide, reached, 2881);
  for (const damaged of [
    record(block, [...pairs].reverse()), record(block, [pairs[0]!, pairs[2]!]), record(block, pairs.slice(1)),
    record(block, [pairs[0]!, pairs[0]!]), record(wideBlock(2880), [{ height: 2880, hash: other }]),
    { ...whole, refreshBlocks: different.refreshBlocks }, { ...whole, digest: savedWide.digest },
    { ...whole, digest: undefined }, { ...whole, refreshBlocks: undefined },
  ]) {
    expect(paymentProgressStatus(chain, damaged)).toBe("damaged");
    expect(start(damaged).checkpoint).toEqual(wideBlock(2877));
    expect(start(damaged).refreshBlocks).toEqual(pairs);
  }
  expect(paymentProgressStatus(chain, whole)).toBe("whole");
  expect(start(whole).checkpoint).toEqual(block);
  const upper = pairs.map(b => ({ height: b.height, hash: b.hash.toUpperCase() }));
  expect(start({ ...whole, refreshBlocks: upper }).refreshBlocks).toEqual(pairs);
});

it("keeps a checked start with damaged pairs and requires the wider pool at the refresh", async () => {
  const damaged = { ...savedWide, digest: foreign };
  const reached = record(wideBlock(2879), savedWide.refreshBlocks);
  const check = (progress: ProofStart | null, blockNumber: number) => provePayment({
    start: trustFrom(chain, wide.signing, damaged, progress, blockNumber), txHash: other, blockNumber,
    read: async from => wideRaw(from, blockNumber),
  });
  const start = trustFrom(chain, wide.signing, damaged, null, 2881);
  expect(start.checkpoint).toEqual(wideBlock(2877));
  expect(start.refreshBlocks).toBeUndefined();
  expect(await check(null, 2879)).toEqual({ state: "listed", txHash: other, block: wideBlock(2879) });
  expect(await check(null, 2884)).toEqual({ state: "not-checked", verdict: "unknown", reason: "validator-pool-unverified" });
  expect(trustFrom(chain, wide.signing, damaged, reached, 2884).checkpoint).toEqual(wideBlock(2879));
  expect(await check(reached, 2884)).toEqual({ state: "listed", txHash: other, block: wideBlock(2884) });
  expect(trustFrom(chain, wide.signing, { ...damaged, hash: "bad" }, reached, 2884).checkpoint).toBeNull();
});

it("saves the same complete advance for catch-up, a partial proof and the next walk", async () => {
  const start = trustFrom(chain, wide.signing, savedWide, null, 2881);
  const raw = wideRaw(2877, 2880);
  const texts: string[] = [];
  await catchUp({ start, read: async () => ({ ...raw, reachedTip: true }), save: async b => { texts.push(JSON.stringify(b)); } });
  const partial = await paymentInCheckedBlock({ raw, trust: start, txHash, blockNumber: 2881 });
  if (partial.state !== "further") throw new Error(partial.state);
  texts.push(JSON.stringify(partial.last));
  const result = await provePayment({
    start, txHash, blockNumber: 2881, read: async from => from === 2877 ? raw : wideRaw(from, 2881),
    onReached: b => texts.push(JSON.stringify(b)),
  });
  const refresh = wideBlock(2880);
  const expected = JSON.stringify(record(refresh, [refresh, ...savedWide.refreshBlocks.slice(0, 2)]));
  expect(texts).toEqual([expected, expected, expected]);
  expect(result).toEqual({ state: "listed", txHash, block: wideBlock(2881) });
  expect(trustFrom(chain, wide.signing, savedWide, JSON.parse(texts[1]!), 2881).checkpoint).toEqual(refresh);
});

it("only adds refresh blocks after the first block of a walk", async () => {
  const trust = trustFrom(chain, wide.signing, { ...chain, ...wideBlock(2880) }, null, 2882);
  const raw = wideRaw(2880, 2881);
  expect(await paymentInCheckedBlock({ trust, raw, txHash, blockNumber: 2882 }))
    .toEqual({ state: "further", last: record(wideBlock(2881)) });
});

it("agrees with the ledger after interrupted wide-pool walks and a retry with complete evidence", async () => {
  const trust = trustFrom(chain, wide.signing, savedWide, null, 2881);
  for (const stop of [2878, 2879, 2880]) {
    const partial = await paymentInCheckedBlock({ trust, txHash, blockNumber: 2881, raw: wideRaw(2877, stop) });
    if (partial.state !== "further") throw new Error(partial.state);
    const last = partial.last;
    const cases = [
      { reached: last, from: stop }, { reached: null, from: 2877 },
      { reached: { ...last, refreshBlocks: [null] }, from: 2877 },
      { reached: record(last, [...last.refreshBlocks].reverse()), from: 2877 },
      { reached: { ...last, digest: savedWide.digest }, from: 2877 },
    ];
    for (const { reached, from } of cases) {
      for (let blockNumber = 2881; blockNumber <= 2886; blockNumber++) {
        const start = trustFrom(chain, wide.signing, savedWide, JSON.parse(JSON.stringify(reached)), blockNumber);
        expect(start.checkpoint).toEqual(wideBlock(from));
        for (const hash of [txHash, other]) {
          const lookup = { start, blockNumber, txHash: hash };
          const raw = wideRaw(from, blockNumber);
          const blocks = raw.blocks.map(b => b.number === blockNumber ? { ...b, signatures: {} } : b);
          const interrupted = await provePayment({ ...lookup, read: async () => ({ ...raw, blocks }) });
          expect(interrupted.state).toBe("not-checked");
          const result = await provePayment({
            ...lookup, read: async h => wideRaw(h, Math.min(h + blockNumber % 3 + 1, blockNumber)),
          });
          const listed = transactions(blockNumber).filter(t => t === hash).length === 1;
          expect(result).toEqual(listed
            ? { state: "listed", txHash: hash, block: wideBlock(blockNumber) } : { state: "not-listed" });
        }
      }
    }
  }
});

it("binds the wider validator pool to the selected checkpoint and carries checked refresh blocks forward", async () => {
  const full = buildSignedChain({
    genesisHash, startHeight: 2878, blockCount: 4, widePoolFrom: 0, transactionsFor: () => [txHash],
  });
  const refreshBlocks = samples;
  const raw = { ...full.raw, refreshBlocks };
  const saved = { genesisHash, ...pair(full.blocks[0]!) };
  const pinned = record(saved, refreshBlocks.map(pair));
  const read = async (from: number) => ({ ...raw, blocks: full.blocks.slice(from - 2878, from === 2878 ? 3 : 4) });
  const check = (s: ProofStart) => provePayment({
    read, start: trustFrom(chain, full.signing, s, null, 2881), txHash, blockNumber: 2881,
  });
  releases.push({ ...pinned, height: 3600 });
  expect(await check(saved)).toEqual({ state: "not-checked", verdict: "unknown", reason: "validator-pool-unverified" });
  expect((await check(pinned)).state).toBe("listed");
  releases[0] = pinned;
  const start = trustFrom(chain, full.signing, point(100), null, 2881);
  const onReached = vi.fn();
  expect(await provePayment({ read, start, txHash, blockNumber: 2881, onReached }))
    .toEqual({ state: "listed", txHash, block: pair(full.blocks[3]!) });
  const refresh = pair(full.blocks[2]!);
  expect(onReached).toHaveBeenCalledWith(record(refresh, [refresh, ...pinned.refreshBlocks.slice(0, 2)]));
});

it("stops at the tip, a read failure or a failed progress callback", async () => {
  for (const stop of ["tip", "read", "callback"]) {
    const read = vi.fn(async (from: number) => {
      if (from > 100 && stop === "read") throw new Error("unavailable");
      return { ...ledger.raw, blocks: ledger.blocks.slice(from - 100, 2) };
    });
    const onReached = vi.fn(() => { if (stop === "callback") throw new Error("unavailable"); });
    expect(await provePayment({ start: ledger.trust, read, txHash, blockNumber: 104, onReached }))
      .toEqual({ state: "not-checked", verdict: "unknown", reason: "evidence-unavailable" });
    expect(onReached).toHaveBeenCalledExactlyOnceWith(record(point(101)));
    expect(read).toHaveBeenCalledTimes(stop === "callback" ? 1 : 2);
  }
});

it("propagates a stop before a read, during a read and after progress", async () => {
  for (const stop of ["before", "during", "after"]) {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const onReached = vi.fn(() => controller.abort(reason));
    const read = vi.fn(async () => {
      if (stop === "during") controller.abort(reason);
      return { ...ledger.raw, blocks: ledger.blocks.slice(0, stop === "after" ? 2 : 5) };
    });
    if (stop === "before") controller.abort(reason);
    await expect(provePayment({ start: ledger.trust, read, txHash, blockNumber: 104, onReached, signal: controller.signal }))
      .rejects.toBe(reason);
    expect(read).toHaveBeenCalledTimes(stop === "before" ? 0 : 1);
    expect(onReached).toHaveBeenCalledTimes(stop === "after" ? 1 : 0);
  }
});

const known = (height: number) => ({ height, hash: height.toString(16).padStart(64, "0") });
function savedHeight(height: number) {
  const latest = height - height % 720;
  return record(known(height), [latest, latest - 720, latest - 1440].filter(h => h > 0).map(known));
}
const local = (height: number) => ({ genesisHash, ...known(height) });

// Large ranges exercise scheduling independently of the cost of verifying each signature.
function longWalk(gap?: number) {
  vi.spyOn(evidence, "checkedBlocks").mockImplementation(async (raw, trust) => {
    const blocks = raw.blocks as CheckedBlock[];
    if (blocks[0]?.hash !== trust.checkpoint?.hash || blocks.some(b => b.number === gap)) {
      return { verdict: "unknown", reason: "proof-unverified" };
    }
    return blocks;
  });
  return async (blockNumber: number, reached: ProofStart | null = null, span = 255, saved = local(100)) => {
    const start = trustFrom(chain, signing, saved, reached, blockNumber);
    const reads: number[][] = [], progress: KnownBlock[] = [];
    const result = await provePayment({
      start, txHash, blockNumber, onReached: b => progress.push(b),
      read: async (from, count) => {
        reads.push([from, count]);
        const blocks = Array.from({ length: Math.min(count, span + 1) }, (_, i) => ({
          number: from + i, hash: known(from + i).hash, transactions: [txHash],
        }));
        return { blocks, validatorLists: [] };
      },
    });
    return { result, reads, progress };
  };
}

it("bounds overlapping walks and resumes at each saved boundary", async () => {
  const run = longWalk();
  for (const [target, walks] of [[101, 1], [355, 1], [356, 2], [10300, 40]] as const) {
    const { result, reads } = await run(target);
    expect(result).toEqual({ state: "listed", txHash, block: known(target) });
    expect(reads).toHaveLength(walks);
    expect(reads[0]).toEqual([100, Math.min(256, target - 99)]);
  }
  for (const target of [10301, 30000]) {
    const first = await run(target);
    expect(first.result).toEqual({ state: "further", last: savedHeight(10300) });
    expect(first.progress).toEqual(Array.from({ length: 40 }, (_, i) => savedHeight(355 + i * 255)));
    const second = await run(target, savedHeight(10300));
    if (target === 10301) {
      expect(second.reads).toEqual([[10300, 2]]);
      expect(second.result.state).toBe("listed");
    } else {
      expect(second.result).toEqual({ state: "further", last: savedHeight(20500) });
      expect((await run(target, savedHeight(20500))).result.state).toBe("listed");
    }
  }
});

it("uses a newer release below the payment to start beyond a gap", async () => {
  const run = longWalk(300);
  expect((await run(5000)).result.state).toBe("not-checked");
  releases.push(local(400));
  const { result, reads } = await run(5000);
  expect(result.state).toBe("listed");
  expect(reads[0]).toEqual([400, 256]);
});

it("limits short replies and can resume below a corrected block hint", async () => {
  const run = longWalk();
  expect((await run(9000000, null, 1)).result).toEqual({ state: "further", last: savedHeight(140) });
  expect((await run(103, local(140))).result.state).toBe("listed");
  let reached: ProofStart | null = null;
  for (const [height, end] of [[9000000, 10300], [9000000, 20500], [15000, 10300]] as const) {
    const { result } = await run(height, reached);
    expect(result).toEqual({ state: "further", last: savedHeight(end) });
    reached = savedHeight(end);
  }
  expect((await run(15000, reached)).result.state).toBe("listed");
});

it("keeps the start of each concurrent lookup", async () => {
  const run = longWalk();
  const [a, b] = await Promise.all([run(150, null, 5), run(250, null, 5, local(200))]);
  expect([a.reads[0], b.reads[0]]).toEqual([[100, 51], [200, 51]]);
  expect([a.result.state, b.result.state]).toEqual(["listed", "listed"]);
});

const dir = mkdtempSync(join(tmpdir(), "payment-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
await build({
  configFile: false, publicDir: false, logLevel: "silent",
  build: {
    outDir: dir, emptyOutDir: false, minify: false, reportCompressedSize: false,
    lib: { entry: resolve(import.meta.dirname, "../../../src/substrate/evidence/payment.ts"), formats: ["es"], fileName: () => "proof.mjs" },
  },
});

it("resumes once after a process dies at each saved start, advance and result", () => {
  const input = JSON.stringify({ chain, signing, saved: point(100), txHash, raw: ledger.raw });
  const child = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { provePayment, trustFrom } from "./proof.mjs";
    const { chain, signing, saved, txHash, raw } = JSON.parse(readFileSync(0, "utf8"));
    function save(data) {
      writeFileSync("state", JSON.stringify(data), { flush: true });
      process.kill(process.pid, "SIGKILL");
    }
    if (!existsSync("state")) save({ saved, reads: [] });
    const state = JSON.parse(readFileSync("state", "utf8"));
    if (!state.result) {
      const start = trustFrom(chain, signing, state.saved, state.reached ?? null, 104);
      const result = await provePayment({
        start, txHash, blockNumber: 104,
        read: async from => {
          state.reads.push(from);
          return { ...raw, blocks: raw.blocks.slice(from - 100, from - 98) };
        },
        onReached: block => save({ ...state, reached: block }),
      });
      save({ ...state, result });
    }
    console.log(JSON.stringify(state));
  `;
  const run = () => spawnSync(process.execPath, ["--input-type=module", "-e", child], { cwd: dir, input, encoding: "utf8" });
  for (let step = 0; step < 5; step++) {
    const stopped = run();
    expect(stopped.signal, stopped.stderr).toBe("SIGKILL");
  }
  const final = run();
  expect(final.status, final.stderr).toBe(0);
  expect(JSON.parse(final.stdout)).toEqual({
    saved: point(100), reached: record(point(103)), reads: [100, 101, 102, 103],
    result: { state: "listed", txHash, block: pair(ledger.blocks[4]!) },
  });
});

it("checks a recorded payment from its own start after a process dies with mixed progress", () => {
  const input = JSON.stringify({ chain, signing: wide.signing, raw: wideRaw(2877, 2881), saved: savedWide, txHash });
  const child = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { paymentProgressStatus, provePayment, trustFrom } from "./proof.mjs";
    const { chain, signing, raw, saved, txHash } = JSON.parse(readFileSync(0, "utf8"));
    const payment = existsSync("payment") ? JSON.parse(readFileSync("payment", "utf8")) : { saved, txHash, blockNumber: 2881 };
    const status = paymentProgressStatus(chain, payment.reached);
    const start = trustFrom(chain, signing, payment.saved, payment.reached, payment.blockNumber);
    const reads = [];
    const result = await provePayment({
      start, txHash: payment.txHash, blockNumber: payment.blockNumber,
      read: async from => {
        reads.push(from);
        return { ...raw, blocks: raw.blocks.slice(from - 2877, from === 2877 ? 4 : 5) };
      },
      onReached: block => {
        if (payment.reached) return;
        payment.reached = { ...block, digest: payment.saved.digest };
        writeFileSync("payment", JSON.stringify(payment), { flush: true });
        process.kill(process.pid, "SIGKILL");
      },
    });
    console.log(JSON.stringify({ status, start, reads, result }));
  `;
  const run = () => spawnSync(process.execPath, ["--input-type=module", "-e", child], { cwd: dir, input, encoding: "utf8" });
  const stopped = run();
  expect(stopped.signal, stopped.stderr).toBe("SIGKILL");
  const resumed = run();
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(JSON.parse(resumed.stdout)).toEqual({
    status: "damaged", start: { chain, signing: wide.signing, checkpoint: wideBlock(2877), refreshBlocks: savedWide.refreshBlocks },
    reads: [2877, 2880], result: { state: "listed", txHash, block: wideBlock(2881) },
  });
});
