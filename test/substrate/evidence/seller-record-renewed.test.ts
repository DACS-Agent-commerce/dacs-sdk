import { afterEach, expect, it, vi } from "vitest";
import type { KnownBlock } from "../../../src/substrate/evidence/index.js";
import { catchUp } from "../../../src/substrate/evidence/index.js";
import { FIRST, recordChain } from "../fixtures/seller-record-chain.js";
// @ts-expect-error plain ESM seller kit
import { TALK_CHECK_AGAIN, TALK_CHECK_GONE } from "../../../packages/dacs-seller/src/dacs/two-sided-host.mjs";

// As in seller-record-start.test.ts: only this test process has a release block.
const at = vi.hoisted(() => ({ release: null as unknown as KnownBlock }));
vi.mock("@kynesyslabs/dacs/evidence", async importOriginal => {
  const sdk = await importOriginal<typeof import("../../../src/substrate/evidence/index.js")>();
  return { ...sdk, startFor: (...[chain, signing, own]: Parameters<typeof sdk.startFor>) =>
    sdk.startFor(chain, signing, own && own.height > at.release.height ? own : at.release) };
});

const older = FIRST + 400, newer = older + 200, talk = { pricing: { kind: "negotiable" } };
const { scenario, point, cleanup } = recordChain([older, newer], 1_400, {}, true);
const changed = recordChain([older], 800, {}, true, "ab".repeat(32));
type World = ReturnType<ReturnType<typeof scenario>["open"]>;
at.release = point(FIRST);
afterEach(async () => { await cleanup(); await changed.cleanup(); });
vi.setConfig({ testTimeout: 120_000 });

const both = async (w: World, height: number) => [await w.check(height), Boolean(await w.opposite(height))];
const held = (w: World) => w.db.prepare("SELECT job FROM checked_record_starts").all().length;
const starts = (w: World): number[] => w.db.prepare("SELECT height FROM checked_blocks WHERE instr(genesis_hash, '/') > 0")
  .all().map((row: { height: number }) => row.height);

it("renews both records beyond one walk for talks, keeping two-sided fixed price unchanged", async () => {
  const s = scenario(older + 255), w = s.open({}, talk), fixed = s.open();
  for (const world of [w, fixed]) expect(await both(world, older)).toEqual([true, true]);
  for (const distance of [256, 270, 720]) {
    s.node.tip = older + distance;
    expect(await both(w, older)).toEqual([true, true]);
    expect(await both(fixed, older)).toEqual([false, false]);
  }
  expect(w.log).toEqual([]);
  expect(fixed.log).toEqual(Array(6).fill("two_sided_record_unproven: history-too-long"));
  expect(s.publish).not.toHaveBeenCalled();
});

it("one record outside the reach and one inside it are both proven", async () => {
  const s = scenario(older + 300), w = s.open({}, talk);
  expect(await w.check(older)).toBe(true);
  expect(Boolean(await w.opposite(newer))).toBe(true);
});

it("a node that stops answering proves nothing, and the next question proves the record", async () => {
  const s = scenario(older + 720), w = s.open({}, talk);
  s.node.onSegment = from => { if (from > older + 300) throw new Error("offline"); };
  const told = () => w.log.filter((line: string) => line.startsWith("A check of this price talk"));
  for (let tries = 0; tries < 2; tries += 1) expect(await both(w, older)).toEqual([false, false]);
  // One sentence for each record, not one for each try.
  expect(told().map((line: string) => line.startsWith(TALK_CHECK_AGAIN))).toEqual([true, true]);
  s.node.onSegment = () => {};
  expect(await both(w, older)).toEqual([true, true]);
  expect(told()).toHaveLength(2);
});

it("a replaced record is told to the operator as gone for good, for a talk only", async () => {
  at.release = changed.point(FIRST);
  try {
    const s = changed.scenario(older + 40), w = s.open({}, talk), fixed = s.open();
    for (const world of [w, fixed, w]) expect(await both(world, older)).toEqual([false, false]);
    const told = (world: World) => world.log.filter((line: string) => line.startsWith("A check of this price talk"));
    expect(told(w).map((line: string) => line.startsWith(TALK_CHECK_GONE))).toEqual([true, true]);
    expect(told(fixed)).toEqual([]);
  } finally {
    at.release = point(FIRST);
  }
});

it("a fixed price frees its start after both proofs", async () => {
  const w = scenario(older + 5).open({ catchUp }, { pricing: { kind: "fixed" } });
  expect(await both(w, older)).toEqual([true, true]);
  expect(held(w)).toBe(0);
});

it("keeps the start of an open talk's order over refreshes and a restart until release", async () => {
  const s = scenario(older + 5), first = s.open({ catchUp }, talk);
  expect(await both(first, older)).toEqual([true, true]);
  const start = first.saved();
  expect(start).toBeLessThan(older);
  for (const distance of [300, 600]) {
    s.node.tip = older + distance;
    await first.wire.recover();
    await first.work.drain();
  }
  expect(held(first)).toBe(1);
  expect(starts(first)).toContain(start);
  await first.close();

  // The program stopped after the new proof and before the yes. It proves both records again.
  s.node.tip = older + 720;
  const w = s.open({ catchUp }, talk);
  s.froms.length = 0;
  expect(await both(w, older)).toEqual([true, true]);
  expect(Math.min(...s.froms)).toBe(start);
  w.state.released = true;
  s.node.tip = older + 730;
  await w.wire.recover();
  await w.work.drain();
  expect(held(w)).toBe(0);
});
