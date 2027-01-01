import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KnownBlock } from "../../../src/substrate/evidence/index.js";
import { catchUp } from "../../../src/substrate/evidence/index.js";
import { FIXTURE_TX_B } from "../fixtures/evidence-state/builder.js";
import { FIRST, PASS, recordChain, WALK } from "../fixtures/seller-record-chain.js";
import type { Reply } from "../fixtures/seller-record-chain.js";

// Only this test process has a release block. As in a release, a saved block counts once it is above that one.
const at = vi.hoisted(() => ({ release: null as unknown as KnownBlock }));
vi.mock("@kynesyslabs/dacs/evidence", async importOriginal => {
  const sdk = await importOriginal<typeof import("../../../src/substrate/evidence/index.js")>();
  return { ...sdk, startFor: (...[chain, signing, own]: Parameters<typeof sdk.startFor>) =>
    sdk.startFor(chain, signing, own && own.height > at.release.height ? own : at.release) };
});

const near = FIRST + PASS + 1, beside = near - 100;
const { scenario, point, writes, cleanup } = recordChain([near, beside], PASS + 400);
beforeEach(() => { at.release = point(FIRST); });
afterEach(cleanup);
vi.setConfig({ testTimeout: 120_000 });

it("proves a record 10,201 blocks after the release in the pass after the first full one", async () => {
  const s = scenario(near + 5), w = s.open();
  expect(await s.passes(w, near)).toEqual([
    { from: FIRST, saved: FIRST + PASS, proven: false }, { from: FIRST + PASS, saved: FIRST + PASS, proven: true }]);
  expect(w.log).toEqual(["two_sided_record_unproven: evidence-unavailable"]);
  expect(s.publish).not.toHaveBeenCalled();
});

it("cuts a segment that is too large only together with its validator lists", async () => {
  at.release = point(near - 600);
  const s = scenario(near + 40), w = s.open();
  Object.assign(s.node, { padPerBlock: 5_000, pad: 450_000 });
  expect(await s.passes(w, near, 1)).toMatchObject([{ proven: true }]);
});

it("a cut segment that lists the record without its state block does not end the walk there", async () => {
  at.release = point(near - 40);
  const s = scenario(near + 80), w = s.open();
  s.node.most = 85;
  expect(await s.passes(w, near, 1)).toMatchObject([{ saved: near - 1, proven: true }]);
});

it("proves a record 10,201 blocks after the release when each segment is cut in half", async () => {
  const s = scenario(near + 60), w = s.open();
  s.node.most = 150;
  const seen = await s.passes(w, near);
  expect(seen.map(({ proven }) => proven)).toEqual([false, false, true]);
  for (const [i, pass] of seen.entries()) if (i) expect(pass.from).toBe(seen[i - 1]!.saved);
});

it("a stop in the middle of a walk keeps the proven part and the restart ends the proof", async () => {
  at.release = point(near - 1_500);
  const s = scenario(near + 5), w = s.open(), stopAt = at.release.height + 3 * WALK;
  s.node.onSegment = from => { if (from === stopAt) w.stop.abort(); };
  expect(await w.check(near)).toBe(false);
  expect(w.saved()).toBe(stopAt);
  await w.close();
  s.node.onSegment = () => {};
  expect(await s.passes(s.open(), near)).toMatchObject([{ from: stopAt, proven: true }]);
});

it.each([
  ["unsigned", (b: Reply) => ({ ...b, signatures: {} })],
  ["replaced", (b: Reply) => ({ ...b, hash: FIXTURE_TX_B })],
  ["unreadable", (b: Reply) => ({ ...b, contentBytes: "{" })],
])("a node that serves an %s block never moves the start past the last proven one", async (_, lie) => {
  at.release = point(near - 1_500);
  const s = scenario(near + 5), w = s.open(), proven = at.release.height + 3 * WALK, bad = proven + 7;
  s.node.change = b => b.number === bad ? lie(b) : b;
  for (let i = 0; i < 2; i += 1) expect(await w.check(near)).toBe(false);
  expect(w.saved()).toBe(proven);
  expect(w.log).toHaveLength(2);
  expect(w.log[0]).toMatch(/^two_sided_record_unproven: [a-z-]+$/);
  s.node.change = b => b;
  expect(await s.passes(w, near)).toMatchObject([{ from: proven, proven: true }]);
});

it("an unreachable node and a claimed height leave the start alone, and the order ends once the node answers", async () => {
  at.release = point(near - 600);
  const s = scenario(near + 5), w = s.open(), { hash } = writes.get(near)!.tx;
  s.node.down = true;
  expect(await w.check(near)).toBe(false);
  s.node.down = false;
  for (const height of [FIRST - 1, near * 9]) {
    s.claimed.get(hash)!.height = height;
    expect(await w.check(near)).toBe(false);
  }
  expect(w.saved()).toBeUndefined();
  expect(w.log).toHaveLength(3);
  s.claimed.get(hash)!.height = near;
  expect((await s.passes(w, near)).at(-1)!.proven).toBe(true);
});

it("two orders at once both end, from one start and when the later one has already moved it past the earlier one", async () => {
  const s = scenario(near + 5), w = s.open();
  expect(await w.check(near)).toBe(false);
  expect(w.saved()).toBeGreaterThan(beside);
  expect(await Promise.all([w.check(beside), w.check(near)])).toEqual([true, true]);
  await w.close();
  at.release = point(near - 600);
  const other = scenario(near + 5).open();
  expect(await Promise.all([other.check(beside), other.check(near)])).toEqual([true, true]);
});

it("the hourly walk moves the same start, and a record it has passed is still proven after a restart", async () => {
  at.release = point(near - 600);
  const s = scenario(near + 3);
  for (const tip of [near + 3, near + 200]) {
    s.node.tip = tip;
    const w = s.open({ catchUp });
    await w.wire.recover();
    await w.work.drain();
    expect(w.saved()).toBe(tip);
    expect(w.db.prepare("SELECT count(*) AS n FROM checked_blocks").get().n).toBeLessThan(6);
    await w.close();
  }
  // The full walks from the release end at 345 and 90 below the record. The last of them is still kept.
  expect(await s.passes(s.open(), near, 1)).toEqual([{ from: near - 90, saved: near + 200, proven: true }]);
});

it("a record too old for any state proof waits with that reason and writes nothing", async () => {
  at.release = point(near - 600);
  const s = scenario(near + 160), w = s.open();
  expect(await w.check(beside)).toBe(false);
  expect(w.log).toEqual(["two_sided_record_unproven: history-too-long"]);
  expect(await w.check(near)).toBe(true);
  expect(s.publish).not.toHaveBeenCalled();
});

it.each([1, 255])("a one-block gap can join a cut walk to the state proof %i blocks later", async distance => {
  at.release = point(near - 1);
  const s = scenario(near + distance), w = s.open();
  s.node.most = distance + 1;
  s.node.change = b => b.number === near ? { ...b, signatures: {} } : b;
  expect(await w.check(near)).toBe(false);
  s.node.change = b => b;
  expect(await w.check(near)).toBe(true);
  expect(w.saved()).toBeUndefined();
  await w.close();
  const next = s.open();
  expect(await next.check(near)).toBe(true);
  at.release = point(beside - 1);
  s.node.tip = beside + distance;
  const other = s.open();
  expect(await other.check(beside)).toBe(true);
  expect(s.publish).not.toHaveBeenCalled();
});

it("rebuilds missing record history below a newer payment start across a stop and a lagging state reply", async () => {
  const s = scenario(near + 200);
  at.release = point(near - 600);
  const old = s.open({ catchUp });
  await old.wire.recover();
  await old.work.drain();
  expect(old.saved()).toBe(near + 200);
  old.db.exec("DELETE FROM checked_blocks WHERE instr(genesis_hash, '/') > 0");
  await old.close();
  at.release = point(FIRST);
  s.node.tip = near + 5;
  const first = s.open();
  expect(await first.check(near)).toBe(false);
  expect(first.saved()).toBe(near + 200);
  await first.close();
  const next = s.open();
  expect(await s.passes(next, near, 1)).toEqual([{ from: near - 1, saved: near + 200, proven: true }]);
  expect(await next.check(near)).toBe(true);
  expect(await next.check(beside)).toBe(true);
  expect(next.saved()).toBe(near + 200);
  expect(s.publish).not.toHaveBeenCalled();
});

it("a damaged extra row cannot authorize pruning a good seller start", async () => {
  at.release = point(near - 600);
  const s = scenario(near + 5), w = s.open({ catchUp });
  await w.wire.recover();
  await w.work.drain();
  const bad = near - 70;
  w.db.prepare(`INSERT INTO checked_blocks SELECT genesis_hash || '/' || ?, ?, hash, checked_at, refresh_blocks
    FROM checked_blocks WHERE instr(genesis_hash, '/') = 0`).run(String(bad), bad);
  expect(w.db.prepare(`SELECT count(*) AS n FROM checked_blocks WHERE height = ? AND
    genesis_hash LIKE '%/' || height`).get(bad).n).toBe(1);
  await w.close();
  s.node.tip = near + 195;
  const later = s.open({ catchUp });
  await later.wire.recover();
  await later.work.drain();
  expect(later.saved()).toBe(near + 195);
  await later.close();
  const next = s.open();
  expect(await s.passes(next, near, 1)).toMatchObject([{ from: near - 90, proven: true }]);
  expect(await next.check(near)).toBe(true);
  s.node.tip = near + 5;
  expect(await next.check(beside)).toBe(true);
});

it("a second writer can hold the seller checkpoint lock during a valid record walk", async () => {
  at.release = point(near - 300);
  const s = scenario(near + 5), w = s.open(), writer = s.open();
  w.db.pragma("busy_timeout = 0");
  s.node.onSegment = from => writer.db.exec(from === near - 300 ? "BEGIN IMMEDIATE" : "ROLLBACK");
  try {
    expect(await w.check(near)).toBe(true);
    expect(w.saved()).toBeUndefined();
  } finally { await writer.close(); }
  s.node.onSegment = () => {};
  await w.close();
  const next = s.open();
  expect(await next.check(near)).toBe(true);
  expect(await next.check(beside)).toBe(true);
  expect(s.publish).not.toHaveBeenCalled();
});
