import { afterEach, expect, it, vi } from "vitest";
import type { KnownBlock } from "../../../src/substrate/evidence/index.js";
import { catchUp } from "../../../src/substrate/evidence/index.js";
import { FIRST, recordChain } from "../fixtures/seller-record-chain.js";

// As in seller-record-start.test.ts: only this test process has a release block.
const at = vi.hoisted(() => ({ release: null as unknown as KnownBlock }));
vi.mock("@kynesyslabs/dacs/evidence", async importOriginal => {
  const sdk = await importOriginal<typeof import("../../../src/substrate/evidence/index.js")>();
  return { ...sdk, startFor: (...[chain, signing, own]: Parameters<typeof sdk.startFor>) =>
    sdk.startFor(chain, signing, own && own.height > at.release.height ? own : at.release) };
});

// One pass walks 40 segments. A node that serves 16 blocks at a time makes that 600 blocks, so a short chain needs several.
const CUT = 16, near = FIRST + 40 * (CUT - 1) + 1, beside = near - 100, late = near + 300, HOUR = 3_600_000;
const { scenario, point, writes, cleanup } = recordChain([near, beside, late], 1_400, { [late]: "fail" }, true);
type Scenario = ReturnType<typeof scenario>;
type World = ReturnType<Scenario["open"]>;
afterEach(async () => { vi.useRealTimers(); await cleanup(); });
vi.setConfig({ testTimeout: 120_000 });

const starts = (w: World): number[] => w.db.prepare("SELECT height FROM checked_blocks WHERE instr(genesis_hash, '/') > 0 ORDER BY height")
  .all().map((row: { height: number }) => row.height);
const old = (w: World) => starts(w).filter(height => height < near);
/** The start that a record at `height` would walk from now. A finished pass leaves one above the release. */
function newest(w: World, height: number) {
  const start = Math.max(...starts(w).filter(saved => saved <= height));
  expect(start).toBeGreaterThan(FIRST + 200);
  return start;
}
const held = (w: World): number[] => w.db.prepare("SELECT first FROM checked_record_starts ORDER BY first")
  .all().map((row: { first: number }) => row.first);

/** A database of the earlier version: one saved start above the records, and no row below it. */
async function upgraded() {
  const s = scenario(near + 30);
  at.release = point(near - 500);
  const before = s.open({ catchUp });
  await walkTo(s, before, near + 30);
  before.db.exec("DELETE FROM checked_blocks WHERE instr(genesis_hash, '/') > 0; DROP TABLE IF EXISTS checked_record_starts");
  await before.close();
  at.release = point(FIRST);
  s.node.state = near + 5;
  return s;
}

/** The immediate refresh of recover(), as at each start of the host. */
async function walkTo(s: Scenario, w: World, tip: number) {
  s.node.tip = tip;
  await w.wire.recover();
  await w.work.drain();
  expect(w.saved()).toBe(tip);
}

/** One pass of the rebuild, over a node that serves at most `most` blocks at a time. */
async function cutPass(s: Scenario, w: World, most = CUT) {
  s.node.most = most;
  const [pass] = await s.passes(w, near, 1);
  s.node.most = 256;
  return pass!;
}

/** A read that learns the height of the record, and then gets no block. */
async function unread(s: Scenario, w: World, height: number) {
  s.node.onSegment = () => { throw new Error("offline"); };
  expect(await w.check(height)).toBe(false);
  s.node.onSegment = () => {};
}

it.each<[string, (s: Scenario, w: World) => Promise<World>]>([
  ["the hourly refresh", async (s, w) => {
    s.node.tip = near + 390;
    vi.advanceTimersByTime(HOUR);
    await w.work.drain();
    expect(w.saved()).toBe(near + 390);
    return w;
  }],
  ["a restart with recover()", async (s, w) => {
    await w.close();
    const next = s.open({ catchUp });
    await walkTo(s, next, near + 390);
    return next;
  }],
  ["the progress of a newer order", async (s, w) => {
    Object.assign(s.node, { tip: near + 390, state: near + 380 });
    expect(await w.check(late)).toBe(true);
    expect(w.saved()).toBe(near + 285);
    s.node.state = near + 5;
    return w;
  }],
])("%s keeps the progress of a rebuild below the only start of an upgraded database", async (_, disturb) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const s = await upgraded(), first = s.open({ catchUp });
  await walkTo(s, first, near + 30);
  expect(await cutPass(s, first)).toEqual({ from: FIRST, saved: near + 30, proven: false });
  const progress = newest(first, near);
  const w = await disturb(s, first);
  expect(await cutPass(s, w)).toMatchObject({ from: progress, proven: true });
  expect(await w.check(near)).toBe(true);
  // The next order was never read here, so its own walk can start at the release again.
  expect((await s.passes(w, beside)).at(-1)!.proven).toBe(true);
  expect(s.publish).not.toHaveBeenCalled();
});

it("a restart and a refresh between all passes of an upgraded database lose no pass", async () => {
  const s = await upgraded(), proven: boolean[] = [];
  let from = FIRST;
  for (const tip of [near + 200, near + 400, near + 600]) {
    const w = s.open({ catchUp });
    await walkTo(s, w, tip);
    const pass = await cutPass(s, w, CUT / 2);
    expect(pass.from).toBe(from);
    proven.push(pass.proven);
    from = Math.max(...old(w));
    await w.close();
  }
  expect(proven).toEqual([false, false, true]);
});

it("two unproven records keep a start each, and each pair of proofs frees only its own", async () => {
  const s = await upgraded(), first = s.open({ catchUp });
  expect((await cutPass(s, first)).proven).toBe(false);
  const progress = newest(first, near), lower = newest(first, beside);
  expect(lower).toBeLessThan(progress);
  await unread(s, first, beside);
  await walkTo(s, first, near + 390);
  expect(old(first)).toEqual(expect.arrayContaining([lower, progress]));
  covered(first);
  expect(held(first)).toEqual([FIRST, FIRST]);
  await first.close();
  const w = s.open({ catchUp });
  await walkTo(s, w, near + 395);
  expect(await s.passes(w, near, 1)).toMatchObject([{ from: progress, proven: true }]);
  expect(held(w)).toEqual([FIRST, FIRST]);
  await walkTo(s, w, near + 400);
  expect(old(w)).toContain(lower);
  covered(w);
  expect(await s.passes(w, beside, 1)).toMatchObject([{ from: lower, proven: true }]);
  expect(held(w)).toEqual([FIRST, FIRST]);
  expect(await w.opposite(near)).toBeTruthy();
  expect(held(w)).toEqual([FIRST]);
  expect(await w.opposite(beside)).toBeTruthy();
  await walkTo(s, w, near + 405);
  expect(old(w)).toEqual([]);
  expect(held(w)).toEqual([]);
});

it.each([["an aborted order", { status: "aborted" }], ["an order with a released place", { released: true }]])(
  "%s frees its start, but a failing record of the seller waits for its proof", async (_, end) => {
    const s = await upgraded(), w = s.open({ catchUp });
    expect((await cutPass(s, w)).proven).toBe(false);
    const progress = newest(w, near);
    s.node.tip = near + 285;
    s.node.state = near + 380;
    await unread(s, w, late);
    w.state.status = "compensating";
    await walkTo(s, w, near + 285);
    await walkTo(s, w, near + 650);
    expect(held(w)).toEqual([FIRST, near + 30]);
    expect(starts(w)).toEqual(expect.arrayContaining([progress, near + 285]));
    Object.assign(w.state, end);
    await walkTo(s, w, near + 660);
    expect(held(w)).toEqual([near + 30]);
    expect(old(w)).toEqual([]);
    expect(await s.passes(w, late, 1)).toMatchObject([{ from: near + 285, proven: true }]);
    await walkTo(s, w, near + 795);
    expect(held(w)).toEqual([]);
    expect(starts(w)).not.toContain(near + 285);
  });

it("an order whose admission cannot be read keeps its start, and the payment start still moves", async () => {
  const s = await upgraded(), w = s.open({ catchUp });
  expect((await cutPass(s, w)).proven).toBe(false);
  const progress = newest(w, near);
  Object.defineProperty(w.state, "status", { configurable: true, get() { throw new Error("damaged"); } });
  await walkTo(s, w, near + 390);
  expect(old(w)).toContain(progress);
  covered(w);
});

it("wrong heights from the node cannot unprotect the true one", async () => {
  const s = await upgraded(), w = s.open({ catchUp }), claim = s.claimed.get(writes.get(near)!.tx.hash)!;
  claim.height = FIRST + 5;
  expect(await w.check(near)).toBe(false);
  claim.height = near;
  expect((await cutPass(s, w)).proven).toBe(false);
  const progress = newest(w, near);
  let tip = near + 390;
  for (const wrong of [near * 9, FIRST + 5]) {
    claim.height = wrong;
    expect(await w.check(near)).toBe(false);
    await walkTo(s, w, tip);
    tip += 260;
  }
  claim.height = near;
  expect(await s.passes(w, near, 1)).toMatchObject([{ from: progress, proven: true }]);
});

it("malformed and unproven heights never replace a checked floor or delete needed starts across prune, restart and two orders", async () => {
  const s = await upgraded(), first = s.open({ catchUp });
  const nearEntry = s.candidates.get(writes.get(near)!.logicalAddress)!;
  const blockRef = nearEntry.receipt.blockRef as { height: unknown };
  const bad = ["", null, false, [], "00", "0103", "1e2", "0x67", Number.MAX_SAFE_INTEGER + 1, "9007199254740992"];
  // Every read retains only the original local floor, even before a usable receipt.
  s.node.txDown = true;
  for (const height of bad) {
    blockRef.height = height;
    expect(await first.check(near)).toBe(false);
    expect(held(first)).toEqual([FIRST]);
  }
  // High unproven first claim does not block the true height once readTransaction works.
  blockRef.height = String(near * 9);
  expect(await first.check(near)).toBe(false);
  expect(held(first)).toEqual([FIRST]);
  s.node.txDown = false;
  blockRef.height = String(near);
  expect((await cutPass(s, first)).proven).toBe(false);
  const progress = newest(first, near), lower = newest(first, beside);
  await unread(s, first, beside);
  expect(held(first)).toEqual([FIRST, FIRST]);
  // Malformed and canonical low/high unproven claims (0 and in between) cannot move the floor or trigger deletion.
  s.node.txDown = true;
  for (const height of [...bad, "0", 0, String(FIRST + 5), FIRST + 5, String(near * 9)]) {
    blockRef.height = height;
    expect(await first.check(near)).toBe(false);
    expect(held(first)).toEqual([FIRST, FIRST]);
  }
  await walkTo(s, first, near + 390);
  expect(old(first)).toEqual(expect.arrayContaining([lower, progress]));
  covered(first);
  await first.close();
  const next = s.open({ catchUp });
  await walkTo(s, next, near + 650);
  expect(held(next)).toEqual([FIRST, FIRST]);
  expect(old(next)).toEqual(expect.arrayContaining([lower, progress]));
  covered(next);
  s.node.txDown = false;
  blockRef.height = String(near);
  expect(await s.passes(next, near, 1)).toMatchObject([{ from: progress, proven: true }]);
  expect(await s.passes(next, beside, 1)).toMatchObject([{ from: lower, proven: true }]);
});

it("a busy database during the first read does not lose the row that keeps the start", async () => {
  const s = await upgraded(), w = s.open({ catchUp }), writer = s.open();
  w.db.pragma("busy_timeout = 0");
  writer.db.exec("BEGIN IMMEDIATE");
  let locked = true;
  s.node.onSegment = () => { if (locked) writer.db.exec("ROLLBACK"); locked = false; };
  expect((await cutPass(s, w)).proven).toBe(false);
  s.node.onSegment = () => {};
  expect(held(w)).toEqual([FIRST]);
  const progress = newest(w, near);
  await writer.close();
  await walkTo(s, w, near + 390);
  expect(await s.passes(w, near, 1)).toMatchObject([{ from: progress, proven: true }]);
});

it("thousands of waiting records keep only the few starts that they share", async () => {
  const s = await upgraded(), w = s.open({ catchUp });
  expect((await cutPass(s, w)).proven).toBe(false);
  const progress = newest(w, near), lower = newest(w, beside);
  const add = w.db.prepare(`INSERT INTO checked_record_starts
    SELECT genesis_hash, 'other-' || ?, NULL, ? FROM checked_record_starts LIMIT 1`);
  w.db.transaction(() => { for (let i = 0; i < 5_000; i += 1) add.run(i, lower + i % 12); })();
  await walkTo(s, w, near + 390);
  expect(old(w)).toEqual(expect.arrayContaining([lower, progress]));
  covered(w);
  expect(starts(w).length).toBeLessThanOrEqual(44);
  expect(held(w)).toHaveLength(5_001);
});

it("bogus receipt blockRef heights ('0' first, then '999999') cannot drop the real start across refresh and restart", async () => {
  const s = await upgraded(), w = s.open({ catchUp });
  s.candidates.get(writes.get(near)!.logicalAddress)!.receipt.blockRef.height = "0";
  s.node.txDown = true;
  expect(await w.check(near)).toBe(false);
  s.node.txDown = false;
  s.candidates.get(writes.get(near)!.logicalAddress)!.receipt.blockRef.height = String(near);
  expect((await cutPass(s, w)).proven).toBe(false);
  const progress = newest(w, near);
  s.candidates.get(writes.get(near)!.logicalAddress)!.receipt.blockRef.height = "999999";
  s.node.txDown = true;
  expect(await w.check(near)).toBe(false);
  s.node.txDown = false;
  s.candidates.get(writes.get(near)!.logicalAddress)!.receipt.blockRef.height = String(near);
  await walkTo(s, w, near + 390);
  await w.close();
  const next = s.open({ catchUp });
  expect(starts(next)).toContain(progress);
  expect(await s.passes(next, near, 1)).toMatchObject([{ from: progress, proven: true }]);
});

function covered(w: World, floor = FIRST) {
  const blocks = [floor, ...starts(w).filter(h => h > floor), w.saved()];
  expect(blocks.length - 2).toBeLessThanOrEqual(256);
  for (let i = 1; i < blocks.length; i++) expect(blocks[i]! - blocks[i - 1]!).toBeLessThanOrEqual(255);
}

it.each([false, true])("order floor survives each permutation across restart (transaction %s)", async rpc => {
  const heights = [999999, near, 0];
  for (const a of heights) for (const b of heights.filter(h => h !== a)) {
    const s = await upgraded(), first = s.open({ catchUp });
    const row = writes.get(near)!, ref = s.candidates.get(row.logicalAddress)!.receipt.blockRef;
    const claim = s.claimed.get(row.tx.hash)!;
    expect((await cutPass(s, first)).proven).toBe(false);
    const progress = newest(first, near);
    const writer = s.open();
    first.db.pragma("busy_timeout = 0");
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      s.node.txDown = !rpc;
      for (const h of [a, b, heights.find(h => h !== a && h !== b)!]) {
        if (rpc) claim.height = h;
        else ref.height = String(h);
        await unread(s, first, near);
      }
    } finally { writer.db.exec("ROLLBACK"); await writer.close(); }
    await walkTo(s, first, near + 390);
    covered(first);
    await first.close();
    const next = s.open({ catchUp });
    await walkTo(s, next, near + 650);
    covered(next);
    s.node.txDown = false;
    ref.height = String(near);
    claim.height = near;
    for (let i = 0; i < 2; i++) expect(await s.passes(next, near, 1)).toMatchObject([{ from: progress, proven: true }]);
    expect(await next.check(beside)).toBe(true);
    expect(held(next)).toEqual([FIRST, FIRST]);
    await next.close();
  }
});

it("the seller advances 5000 heights, reopens with a legacy column and proves both directions", async () => {
  const chain = recordChain([near], 5_401, {}, true);
  try {
    at.release = chain.point(FIRST);
    const s = chain.scenario(near + 5), first = s.open({ catchUp });
    await unread(s, first, near);
    await walkTo(s, first, FIRST + 5000);
    covered(first);
    expect(starts(first).length).toBeLessThanOrEqual(20);
    first.db.exec("ALTER TABLE checked_record_starts ADD COLUMN latest INTEGER NOT NULL DEFAULT 999999");
    await first.close();
    const next = s.open({ catchUp });
    s.node.state = near + 5;
    expect(await next.check(near)).toBe(true);
    expect(await next.check(near)).toBe(true);
    expect(held(next)).toEqual([FIRST]);
    expect(await next.opposite(near)).toBeTruthy();
    await walkTo(s, next, FIRST + 5300);
    expect(held(next)).toEqual([]);
    expect(old(next)).toEqual([]);
  } finally { await chain.cleanup(); }
});
