import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { OneSide } from "../../../src/agent/directedVet/decide.js";
import type { VetRows } from "../../../src/agent/directedVet/ownRecord.js";
import {
  checkCopy,
  keepCopy,
  otherSide,
  ownSide,
  UNPROVEN_LIMIT,
  type FoundReceipt,
} from "../../../src/agent/directedVet/recordCopies.js";
import { partyVetCompositeAddress } from "../../../src/agent/partyVetPlan.js";
import type { AnchorReceipt } from "../../../src/artifacts/types.js";
import { canonicalize, contentHash } from "../../../src/canonical/index.js";
import { BASE_REQUIREMENT } from "../../../src/credentials/requirement.js";
import { DIRECTIONS } from "../../../src/identity/presentationContract.js";
import type { CopiesWork } from "../../fixtures/record-copies-child.js";
import { OTHER_JOB } from "../../identity/presentationCases.js";
import {
  bytesOf,
  DEPS,
  EMPTY_LIST,
  fetched,
  idOf,
  JOB,
  makeRows,
  makeWorld,
  NO_RECEIPT,
  openRows,
  range,
  REGISTRY,
  STRANGER,
  type Copy,
  type TestRows,
} from "./recordCopiesWorld.js";

vi.mock("../../../src/canonical/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/canonical/index.js")>();
  return { ...actual, canonicalize: vi.fn(actual.canonicalize) };
});

const SLOW_DISK_TIMEOUT_MS = 120_000;
const sent = (record: Copy) => ({ from: "evaluator" as const, record });
const WITHOUT_KEY: typeof DEPS = { ...DEPS, resolvePublicKey: () => null };
/** One warning that makes a record longer by `length` bytes. */
const note = (length: number): Copy =>
  ({ warnings: [{ claimRef: `key:${"a".repeat(64)}`, code: `note${"x".repeat(length)}`, retryable: false }] });
const statuses = (side: OneSide): string[] =>
  fetched(side).copies.map(({ verification, signed }) => signed === null ? verification.status : "signed");

describe("the limit for unproven copies", () => {
  it("is 16 copies and 1,048,576 bytes and can't be changed", () => {
    expect(UNPROVEN_LIMIT).toEqual({ copies: 16, bytes: 1_048_576 });
    expect(Object.isFrozen(UNPROVEN_LIMIT)).toBe(true);
  });
});

describe.each(DIRECTIONS)("copies of the other party's record, %s", (direction) => {
  const world = makeWorld(direction);
  const { question, genuine, forged, list, key } = world;
  const labeled = { jobId: JOB, evaluatedParty: world.subject.claim, signature: { signer: world.evaluator.claim } };
  const ask = (rows: VetRows, arrived: readonly Copy[] = [], receipts = NO_RECEIPT as Parameters<typeof otherSide>[4]) =>
    otherSide(rows, arrived.map(sent), question, DEPS, receipts);
  const keepAll = async (rows: VetRows, copies: readonly Copy[]): Promise<boolean[]> => {
    const kept: boolean[] = [];
    for (const copy of copies) kept.push(await keepCopy(rows, copy, question, DEPS));
    return kept;
  };

  it("a genuine record is kept and read when the limit for unproven copies is reached and passed", async () => {
    const rows = makeRows();
    await keepAll(rows, range(19).map((at) => forged(at)));
    expect(await keepCopy(rows, genuine(), question, DEPS)).toBe(true);
    expect(list(rows)).toMatchObject({ proven: [{ id: idOf(genuine()) }], leftOut: true, notKept: [] });
    expect(list(rows).unproven).toHaveLength(16);
    const side = await ask(makeRows(rows.saved));
    expect(statuses(side)).toEqual(["valid", ...range(16).map(() => "invalid")]);
    expect((await world.decide(await ask(rows, [], world.chain()))).kind).toBe("passed");
  });

  it("the seventeenth unproven copy is not kept, and the direction is then unavailable", async () => {
    const rows = makeRows();
    expect(await ask(rows)).toEqual({ for: question.evaluation, state: "absent" });
    expect(await keepAll(rows, range(16).map((at) => forged(at)))).toEqual(range(16).map(() => true));
    expect(list(rows).leftOut).toBe(false);
    expect(statuses(await ask(rows))).toEqual(range(16).map(() => "invalid"));
    for (const at of [16, 17]) {
      expect(await keepCopy(rows, forged(at), question, DEPS)).toBe(false);
      expect(list(rows)).toMatchObject({ unproven: range(16).map((kept) => ({ id: idOf(forged(kept)) })), leftOut: true });
      expect(rows.saved.has(`${key}/${idOf(forged(at))}`)).toBe(false);
      expect(await ask(makeRows(rows.saved))).toEqual({ for: question.evaluation, state: "unavailable" });
    }
  });

  it("unproven copies fill 1,048,576 bytes and not one more, and a genuine record still has room", async () => {
    const rows = makeRows();
    const sized = (at: number, bytes: number): Copy => ({
      ...labeled, at, text: "x".repeat(bytes - bytesOf({ ...labeled, at, text: "" })),
    });
    const four = range(4).map((at) => sized(at, 262_144));
    expect(await keepAll(rows, four)).toEqual([true, true, true, true]);
    expect(list(rows).unproven.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(1_048_576);
    expect(list(rows).leftOut).toBe(false);
    expect(await keepAll(rows, [forged(0), genuine(), genuine({ generatedAt: 700_001 })])).toEqual([false, true, true]);
    expect(list(rows)).toMatchObject({ proven: [{}, {}], unproven: [{}, {}, {}, {}], leftOut: true, notKept: [] });
    expect(fetched(await ask(rows)).copies).toHaveLength(6);
  });

  it("a copy above the byte limit is left out before anything in it is checked", async () => {
    const rows = makeRows();
    const asked = { key: vi.fn(DEPS.resolvePublicKey), verify: vi.fn(DEPS.verify) };
    const watched = { ...DEPS, resolvePublicKey: asked.key, verify: asked.verify };
    const spare = 1_048_576 - bytesOf(genuine(note(0)));
    expect(await keepCopy(rows, genuine(note(spare + 1)), question, watched)).toBe(false);
    expect([asked.key.mock.calls.length, asked.verify.mock.calls.length]).toEqual([0, 0]);
    expect(list(rows)).toEqual({ ...EMPTY_LIST, leftOut: true });
    expect(rows.written).toEqual([key]);
    expect((await ask(rows)).state).toBe("unavailable");
    const exact = { ...labeled, text: "x".repeat(1_048_576 - bytesOf({ ...labeled, text: "" })) };
    expect(await keepCopy(rows, exact, question, watched)).toBe(true);
    expect(list(rows).unproven).toMatchObject([{ bytes: 1_048_576 }]);
    expect(await keepCopy(rows, genuine(), question, watched)).toBe(true);
    expect([asked.key.mock.calls.length, asked.verify.mock.calls.length]).toEqual([1, 1]);
  });

  it("checks size, depth and both parties before serializing or verifying a candidate", async () => {
    const rows = makeRows();
    const verify = vi.fn(DEPS.verify);
    const resolvePublicKey = vi.fn(DEPS.resolvePublicKey);
    const watched = { ...DEPS, resolvePublicKey, verify };
    const exact = { ...labeled, text: "" };
    const space = 1_048_576 - bytesOf(exact);
    const deep = range(128).reduce<unknown>((inner) => [inner], 0);
    const wrong = [
      { ...exact, text: "x".repeat(space + 1) },
      { ...exact, text: "€".repeat(Math.ceil((space + 1) / 3)) },
      { ...exact, text: "\u0001".repeat(Math.ceil((space + 1) / 6)) },
      { ...labeled, deep },
      genuine({ jobId: OTHER_JOB.job }),
      genuine({ evaluatedParty: STRANGER.claim }),
      world.recordOf(question, STRANGER),
      { ...genuine(), signature: {} },
    ];
    const serialize = vi.mocked(canonicalize);
    serialize.mockClear();
    for (const record of wrong) {
      expect(await keepCopy(rows, record, question, watched)).toBe(false);
      expect((await checkCopy(record, null, question, watched)).signed).toBeNull();
    }
    expect((await otherSide(rows, wrong.map(sent), question, watched, NO_RECEIPT)).state).toBe("unavailable");
    for (const args of serialize.mock.calls) expect(args).toEqual([[world.evaluator.claim, JOB]]);
    expect(verify).not.toHaveBeenCalled();
    expect(resolvePublicKey).not.toHaveBeenCalled();
    expect(list(rows)).toEqual({ ...EMPTY_LIST, leftOut: true });
    expect(rows.saved.size).toBe(1);
    const real = genuine();
    const mixed = [...range(16).map(() => wrong[4]!), real];
    expect(statuses(await otherSide(rows, mixed.map(sent), question, watched, NO_RECEIPT))).toEqual(["valid"]);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("checks the chain copy first and at most sixteen of ten thousand full-size arrivals", async () => {
    const rows = makeRows();
    const real = genuine();
    const fake = forged(7, note(1_048_576 - bytesOf(forged(7, note(0)))));
    expect(bytesOf(fake)).toBe(1_048_576);
    const arrivals = [...range(10_000).map(() => sent(fake)), { from: "chain" as const, record: real }];
    const verify = vi.fn(DEPS.verify);
    const serialize = vi.mocked(canonicalize);
    serialize.mockClear();
    const side = await otherSide(rows, arrivals, question, { ...DEPS, verify }, world.chain());
    const inputs = serialize.mock.calls.filter(([record]) => record === real || record === fake);
    expect(inputs).toHaveLength(17);
    expect(inputs[0]![0]).toBe(real);
    expect(verify).toHaveBeenCalledTimes(17);
    expect(list(rows).proven).toEqual([{ id: idOf(real), content: contentHash(real), receipt: world.receiptOf(real) }]);
    expect(list(rows).unproven).toEqual([{ id: idOf(fake), bytes: 1_048_576 }]);
    expect(side.state).toBe("unavailable");
    expect((await ask(makeRows(rows.saved))).state).toBe("unavailable");
    const second = genuine({ generatedAt: 700_001 });
    expect(statuses(await ask(rows, [second]))).toEqual(["valid", "valid", "invalid"]);
    serialize.mockClear();
  }, SLOW_DISK_TIMEOUT_MS);

  it("two genuine records that differ leave the direction undecided in either order, and no other copy does", async () => {
    const first = genuine();
    const others = [
      first,
      genuine({}, `${world.evaluator.claim}?jurisdiction=GB`),
      forged(1),
      world.recordOf(question, STRANGER),
      genuine({ jobId: OTHER_JOB.job }),
      genuine({ evaluatedParty: STRANGER.claim }),
    ];
    for (const change of [{ bundleHash: "1".repeat(64) }, { requirementHash: "2".repeat(64) }]) {
      const second = genuine(change);
      for (const order of [[first, second], [second, first]]) {
        const rows = makeRows();
        if (order[0] === first) {
          const beside = await ask(rows, others, world.chain());
          expect(list(rows).proven).toHaveLength(1);
          expect(await world.decide(beside)).toMatchObject({ kind: "passed", job: "goes-on", mutual: {} });
        }
        await keepAll(rows, order);
        for (const again of [rows, makeRows(rows.saved)]) {
          const decision = await world.decide(await ask(again, [], world.chain()));
          expect(decision).toMatchObject({ kind: "indeterminate", mutual: null, refusal: null });
          expect(decision.result?.state).toBe("undecided");
        }
      }
    }
  });

  it("two genuine records that differ are both kept, and neither a third nor a repeat is added", async () => {
    const rows = makeRows();
    const second = genuine({ bundleHash: "1".repeat(64) });
    expect(await keepAll(rows, [
      genuine(),
      genuine({}, `${world.evaluator.claim}?jurisdiction=GB`),
      second,
      genuine({ bundleHash: "3".repeat(64) }),
      second,
    ])).toEqual([true, true, true, false, true]);
    expect(list(rows)).toEqual({
      ...EMPTY_LIST,
      proven: [genuine(), second].map((record) => ({ id: idOf(record), content: contentHash(record) })),
    });
    expect(statuses(await ask(rows))).toEqual(["valid", "signed"]);
  });

  it("a record that somebody else signed, or about another job or party, is not proven", async () => {
    const ours = world.recordOf(world.ownQuestion, world.subject);
    for (const record of [
      world.recordOf(question, STRANGER),
      world.recordOf(question, STRANGER, {}, world.evaluator.claim),
      genuine({ jobId: OTHER_JOB.job }),
      genuine({ evaluatedParty: STRANGER.claim }),
      ours,
      world.recordOf(world.ownQuestion, world.evaluator),
    ]) {
      const copy = await checkCopy(record, null, question, DEPS);
      expect(copy).toMatchObject({ verification: { status: "invalid" }, signed: null, receipt: null });
      const side = await ask(makeRows(), [record], world.chain());
      expect(await world.decide(side)).toMatchObject({ kind: "unavailable", mutual: null, refusal: null });
    }
  });

  it("a genuine record of another question is proven and refused, never taken as the answer to this one", async () => {
    for (const [change, why] of [
      [{ requirementHash: "2".repeat(64) }, "record-other-requirement"],
      [{ bundleHash: "1".repeat(64) }, "record-other-presentation"],
    ] as const) {
      const side = await ask(makeRows(), [genuine(change)], world.chain());
      expect(statuses(side)).toEqual(["signed"]);
      expect(await world.decide(side)).toMatchObject({ result: { state: "refused", why }, mutual: null });
    }
  });

  it("a presence-only requirement is met only under the recipe registry of this session", async () => {
    const asked = makeWorld(direction, BASE_REQUIREMENT);
    const record = asked.genuine();
    for (const [hash, status] of [[REGISTRY, "valid"], [null, "signed"], ["4".repeat(64), "signed"]] as const) {
      const under = { ...asked.question, sessionRecipeRegistrySnapshotHash: hash };
      const side = await otherSide(makeRows(), [sent(record)], under, DEPS, asked.chain());
      expect(statuses(side)).toEqual([status]);
      expect((await asked.decide(side)).kind).toBe(status === "valid" ? "passed" : "unavailable");
    }
  });

  it("a copy whose key could not be read is kept, checked again and then counts", async () => {
    const rows = makeRows();
    const side = await otherSide(rows, [sent(genuine())], question, WITHOUT_KEY, NO_RECEIPT);
    expect(statuses(side)).toEqual(["unresolved"]);
    expect(list(rows)).toMatchObject({ proven: [], unproven: [{ id: idOf(genuine()) }], leftOut: false });
    expect(statuses(await ask(makeRows(rows.saved)))).toEqual(["valid"]);
    expect(await keepCopy(rows, genuine(), question, DEPS)).toBe(true);
    expect(list(rows)).toMatchObject({ proven: [{ id: idOf(genuine()) }], unproven: [] });
    // Proven once, it is waited for while its key can't be read.
    expect((await otherSide(rows, [], question, WITHOUT_KEY, NO_RECEIPT)).state).toBe("unavailable");
  });

  it("a genuine record that is too large for one row counts in the call that brings it and is waited for later", async () => {
    const wide = (make: (change: Copy) => Copy, bytes: number): Copy => {
      return make(note(bytes - bytesOf(make(note(0)))));
    };
    const large = wide(genuine, 262_145);
    const largeForged = wide((change) => forged(1, change), 262_145);
    const rows = makeRows();
    rows.mostBytes = 262_144;
    expect((await ask(rows, [largeForged])).state).toBe("unavailable");
    expect(list(rows)).toEqual({
      ...EMPTY_LIST, leftOut: true, unproven: [{ id: idOf(largeForged), bytes: 262_145, pending: true }],
    });

    const fresh = makeRows();
    fresh.mostBytes = 262_144;
    expect(statuses(await ask(fresh, [large]))).toEqual(["valid"]);
    expect(list(fresh)).toEqual({
      ...EMPTY_LIST, notKept: [contentHash(large)],
      proven: [{ id: idOf(large), content: contentHash(large), bytes: 262_145, pending: true }],
    });
    expect((await ask(fresh)).state).toBe("unavailable");
    expect(statuses(await ask(fresh, [large]))).toEqual(["valid"]);

    expect((await world.decide(await ask(fresh, [genuine(), large]))).result?.state).toBe("undecided");
    expect((await ask(fresh, [genuine()])).state).toBe("unavailable");

    const tiny = makeRows();
    tiny.mostBytes = 10;
    expect(statuses(await ask(tiny, [genuine()]))).toEqual(["valid"]);
    expect(tiny.saved.size).toBe(0);
  });

  it("two copies that arrive at once lose neither one nor the count", async () => {
    const atOnce = async (rows: TestRows, copies: readonly Copy[]): Promise<boolean[]> => {
      let waiting = copies.length;
      let release = (): void => {};
      const all = new Promise<void>((resolve) => { release = resolve; });
      rows.afterRead = async () => {
        waiting -= 1;
        if (waiting === 0) release();
        await all;
      };
      const kept = await Promise.all(copies.map((copy) => keepCopy(rows, copy, question, DEPS)));
      rows.afterRead = () => {};
      return kept;
    };
    const both = makeRows();
    expect(await atOnce(both, [genuine(), genuine({ generatedAt: 700_001 })])).toEqual([true, true]);
    expect(list(both).proven).toHaveLength(2);

    const last = makeRows();
    await keepAll(last, range(15).map((at) => forged(at)));
    expect((await atOnce(last, [forged(15), forged(16)])).sort()).toEqual([false, true]);
    expect(list(last)).toMatchObject({ leftOut: true });
    expect(list(last).unproven).toHaveLength(16);
    for (const { id } of [...list(last).unproven, ...list(both).proven]) {
      expect(last.saved.has(`${key}/${id}`) || both.saved.has(`${key}/${id}`)).toBe(true);
    }
  });

  it("a pending copy stays unavailable until its row is confirmed", async () => {
    const rows = makeRows();
    const stops: Map<string, string>[] = [];
    rows.afterWrite = () => stops.push(new Map(rows.saved));
    await keepCopy(rows, genuine(), question, DEPS);
    expect(rows.written).toEqual([key, `${key}/${idOf(genuine())}`, key]);
    for (const [at, saved] of stops.entries()) {
      const again = makeRows(saved);
      const named = list(again).proven.filter(({ pending }) => !pending).map(({ id }) => id);
      expect(named).toHaveLength(at === 2 ? 1 : 0);
      expect(saved.size).toBe(at === 0 ? 1 : 2);
      expect(named.every((id) => saved.has(`${key}/${id}`))).toBe(true);
      expect((await ask(again)).state).toBe(at === 2 ? "fetched" : "unavailable");
      expect(statuses(await ask(again, [genuine()]))).toEqual(["valid"]);
      expect(again.saved).toEqual(rows.saved);
    }
  });

  it("a copy that can't be written down is left out and stops no decision", async () => {
    const deep = range(200).reduce<unknown>((inner) => [inner], 0);
    for (const broken of [{ number: Number.NaN }, { half: "\ud800" }, { deep }, null, "text", [genuine()]] as Copy[]) {
      const rows = makeRows();
      expect(await keepCopy(rows, broken, question, DEPS)).toBe(false);
      expect((await ask(rows, [broken])).state).toBe("unavailable");
      expect(statuses(await ask(rows, [broken, genuine()]))).toEqual(["valid"]);
      expect(rows.saved.size).toBe(2);
    }
  });

  it("no member of a stranger's copy stops a decision, and none of its text reaches an error or a log", async () => {
    const marker = "TEXT-OF-A-STRANGER";
    const odd = { toString: 1, valueOf: 1, [marker]: marker };
    const log = (["log", "info", "warn", "error", "debug"] as const)
      .map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const copies = [
      ...["jobId", "evaluatedParty", "signature", "generatedAt", "warnings", "freshness", marker]
        .flatMap((name) => [odd, marker, [odd], null].map((value) => ({ ...genuine(), [name]: value }))),
      { ...genuine(), signature: { algorithm: marker, signer: marker, value: marker } },
      { ...genuine(), signature: { ...genuine().signature as Copy, [marker]: marker } },
      { ...genuine(), signatures: [marker] },
      { [marker]: marker },
    ];
    for (const copy of copies) {
      expect(JSON.stringify(await checkCopy(copy, null, question, DEPS))).not.toContain(marker);
      const rows = makeRows();
      // Also check a stranger's copy already on disk, including one with no usable signer.
      const id = idOf(copy);
      rows.saved.set(key, JSON.stringify({ ...EMPTY_LIST, unproven: [{ id, bytes: bytesOf(copy) }] }));
      rows.saved.set(`${key}/${id}`, JSON.stringify(copy));
      expect(statuses(await ask(rows, [copy, genuine()]))).toEqual(["valid", "invalid"]);
      rows.saved.delete(`${key}/${idOf(copy)}`);
      const error = await ask(rows).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ message: "a saved copy of the other party's Vet record is missing" });
      expect(`${String(error)} ${(error as Error).stack}`).not.toContain(marker);
    }
    expect(log.flatMap((spy) => spy.mock.calls)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("an error of the store stops no arrival, and rows that can't be read are never read as none", async () => {
    const broken = new Error("the store can't be read");
    const rows = makeRows();
    await keepCopy(rows, genuine(), question, DEPS);
    for (const unread of [key, `${key}/${idOf(genuine())}`]) {
      rows.afterRead = (asked) => { if (asked === unread) throw broken; };
      if (unread === key) expect(await keepCopy(rows, genuine(), question, DEPS)).toBe(false);
      await expect(ask(rows, [genuine()])).rejects.toBe(broken);
    }
  });

  it("a receipt found on the chain counts only for the evaluator's own write, one it sent is always handed on", async () => {
    const own = world.receiptOf(genuine());
    const other = world.receiptOf(genuine(), question, { writer: STRANGER.claim });
    for (const [found, receipt] of [
      [{ from: "chain", receipt: own }, own],
      [{ from: "chain", receipt: other }, null],
      [{ from: "evaluator", receipt: other }, other],
      [null, null],
    ] as [FoundReceipt | null, AnchorReceipt | null][]) {
      expect((await checkCopy(genuine(), found, question, DEPS)).receipt).toEqual(receipt);
      expect(fetched(await ask(makeRows(), [genuine()], async () => found)).copies[0]!.receipt).toEqual(receipt);
    }
  });

  it("what the chain answers is handed on as it is, and an answer that can't be had is an error", async () => {
    for (const [change, kind] of [
      [{}, "passed"],
      [{ contentHash: "6".repeat(64) }, "refused"],
      [{ observationDisposition: "indeterminate", preservedReceiptHash: "7".repeat(64) }, "passed-unproved"],
      [{ state: "submitted" }, "passed-unproved"],
      [{ state: "reorged" }, "passed-unproved"],
    ] as [Partial<AnchorReceipt>, string][]) {
      const side = await ask(makeRows(), [genuine()], world.chain(change));
      expect(fetched(side).copies[0]!.receipt).toEqual(world.receiptOf(genuine(), question, change));
      expect((await world.decide(side)).kind).toBe(kind);
    }
    expect((await world.decide(await ask(makeRows(), [genuine()]))).kind).toBe("passed-unproved");
    const unread = new Error("the chain can't be read");
    await expect(ask(makeRows(), [genuine()], async () => { throw unread; })).rejects.toBe(unread);
  });

  it("the chain is asked about proven copies only", async () => {
    const asked: Copy[] = [];
    const receipts = async (record: Copy) => {
      asked.push(record);
      return world.chain()(record);
    };
    const side = await ask(makeRows(), [forged(1), genuine(), world.recordOf(question, STRANGER, {}, world.evaluator.claim)], receipts);
    expect(asked).toEqual([genuine()]);
    expect(fetched(side).copies.map(({ receipt }) => receipt?.state ?? null)).toEqual(["finalized", null, null]);
  });

  it("a finalized receipt that fits is kept beside its copy and not cleared by a weaker reading", async () => {
    const rows = makeRows();
    const receipt = world.receiptOf(genuine());
    await ask(rows, [genuine()], world.chain());
    expect(list(rows).proven[0]!.receipt).toEqual(receipt);
    for (const later of [
      NO_RECEIPT,
      world.chain({ state: "included" }),
      world.chain({ observedAt: 720_000 }),
    ]) {
      await ask(makeRows(rows.saved), [], later);
      expect(list(rows).proven[0]!.receipt).toEqual(receipt);
    }
    for (const change of [
      { state: "included" },
      { writer: STRANGER.claim },
      { contentHash: "6".repeat(64) },
      { logicalAddress: partyVetCompositeAddress(JOB, STRANGER.claim) },
      { observationDisposition: "indeterminate", preservedReceiptHash: "7".repeat(64) },
    ] as Partial<AnchorReceipt>[]) {
      const other = makeRows();
      await ask(other, [genuine()], async (record) =>
        ({ from: "evaluator", receipt: world.receiptOf(record, question, change) }));
      expect(list(other).proven).toEqual([{ id: idOf(genuine()), content: contentHash(genuine()) }]);
    }
  });

  it("only fitting chain receipts are saved and the largest pair fills the list exactly", async () => {
    const limit = 129_988;
    const sized = (record: Copy, bytes: number) => {
      const receipt = world.receiptOf(record, question, { finalityProfile: "" });
      return { ...receipt, finalityProfile: "x".repeat(bytes - Buffer.byteLength(JSON.stringify(receipt))) };
    };
    const first = genuine();
    const second = genuine({ generatedAt: 700_001 });
    const rows = makeRows();
    rows.mostBytes = 262_144;
    await ask(rows, [first, second], async (record) => ({ from: "chain", receipt: sized(record, limit) }));
    expect(list(rows).proven.map((entry) => entry.receipt)).toEqual([sized(first, limit), sized(second, limit)]);
    // Nine six-digit sizes and seven five-digit sizes have the most digits possible in one MiB.
    const full = {
      ...list(rows),
      unproven: range(16).map((at) => ({ id: idOf(forged(at)), bytes: at < 9 ? 100_000 : 10_000, pending: true })),
      notKept: ["1".repeat(64), "2".repeat(64)],
    };
    expect(Buffer.byteLength(JSON.stringify(full))).toBe(rows.mostBytes);
    for (const found of [
      { from: "evaluator", receipt: sized(first, limit) },
      { from: "chain", receipt: sized(first, limit + 1) },
    ] as const) {
      const fresh = makeRows();
      const side = await ask(fresh, [first], async () => found);
      expect(fetched(side).copies[0]!.receipt).toEqual(found.receipt);
      expect((await world.decide(side)).kind).toBe("passed");
      expect(list(fresh).proven[0]!.receipt).toBeUndefined();
      await ask(fresh, [second], world.chain());
      expect((await world.decide(await ask(makeRows(fresh.saved)))).result?.state).toBe("undecided");
    }
    const wrong = makeRows();
    await ask(wrong, [first], world.chain({ contentHash: contentHash(second) }));
    expect(list(wrong).proven[0]!.receipt).toBeUndefined();
    const partial: Partial<AnchorReceipt> = { ...world.receiptOf(first) };
    delete partial.evidence;
    const incomplete = makeRows();
    await ask(incomplete, [first], async () => ({ from: "chain", receipt: partial as AnchorReceipt }));
    expect(list(incomplete).proven[0]!.receipt).toBeUndefined();
  });

  it("a receipt that can't be saved still counts in its call", async () => {
    const rows = makeRows();
    await keepCopy(rows, genuine(), question, DEPS);
    rows.mostBytes = Buffer.byteLength(rows.saved.get(key)!);
    const side = await ask(rows, [], world.chain());
    expect((await world.decide(side)).kind).toBe("passed");
    expect(list(rows).proven[0]!.receipt).toBeUndefined();
  });

  it("an unsigned error or indeterminate decision keeps our direction unavailable", async () => {
    for (const decision of ["error", "indeterminate"]) {
      const unsigned = { ...world.ownRow(decision), signature: null };
      expect(await ownSide(unsigned, world.ownQuestion, DEPS))
        .toEqual({ for: world.ownQuestion.evaluation, state: "unavailable" });
    }
  });

  it("our own record is absent, then a failure to be signed, then a checked copy with exactly three members", async () => {
    const { ownQuestion } = world;
    expect(await ownSide(null, ownQuestion, DEPS)).toEqual({ for: ownQuestion.evaluation, state: "absent" });
    for (const [decision, state] of [["pass", "absent"], ["fail", "failed-unsigned"]] as const) {
      const row = world.ownRow(decision);
      expect(await ownSide({ ...row, signature: null }, ownQuestion, DEPS)).toEqual({ for: ownQuestion.evaluation, state });
      for (const receipt of [row.receipt, null]) {
        const side = fetched(await ownSide({ ...row, receipt }, ownQuestion, DEPS));
        expect(side.presented).toEqual(ownQuestion.presented);
        expect(side.copies).toHaveLength(1);
        expect(Object.keys(side.copies[0]!).sort()).toEqual(["receipt", "signed", "verification"]);
        expect(side.copies[0]!.receipt).toEqual(receipt);
      }
    }
    expect(statuses(await ownSide(world.ownRow(), ownQuestion, DEPS))).toEqual(["valid"]);
  });
});

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CHILDREN_AT_A_TIME = 4;

/** Runs `work` in its own Node process and answers how that process ended. */
function runChild(work: CopiesWork, ready?: () => Promise<void>): Promise<{ signal: NodeJS.Signals | null; errors: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--no-warnings",
      "--loader",
      join(ROOT, "test/fixtures/wire-typescript-loader.mjs"),
      join(ROOT, "test/fixtures/record-copies-child.ts"),
      JSON.stringify(work),
    ], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    if (ready) child.once("message", () => { void ready().then(() => child.send("go")); });
    let errors = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    child.once("error", reject);
    child.once("close", (_code, signal) => resolve({ signal, errors }));
  });
}

describe.each(DIRECTIONS)("a process that is killed while it saves copies, %s", (direction) => {
  it("reserves at most sixteen unproven rows across a hundred simultaneous arrivals", async () => {
    const { question, forged, genuine, list } = makeWorld(direction);
    const folder = mkdtempSync(join(tmpdir(), "dacs-concurrent-copies-"));
    const file = join(folder, "shared.sqlite");
    const rows = openRows(file);
    try {
      let release = (): void => {};
      const all = new Promise<void>((resolve) => { release = resolve; });
      let waiting = CHILDREN_AT_A_TIME;
      const ready = () => {
        if (--waiting === 0) release();
        return all;
      };
      const ended = await Promise.all(range(CHILDREN_AT_A_TIME).map((child) =>
        runChild({
          file, question, killAfter: 0, receipts: {},
          arrived: range(25).map((at) => forged(child * 25 + at)),
        }, ready)));
      expect(ended).toEqual(range(4).map(() => ({ signal: null, errors: "" })));
      expect(rows.entries()).toHaveLength(17);
      expect(list(rows).unproven).toHaveLength(16);
      expect(list(rows).leftOut).toBe(true);
      const both = [genuine(), genuine({ generatedAt: 700_001 })];
      expect(await Promise.all(both.map((copy) => keepCopy(rows, copy, question, DEPS)))).toEqual([true, true]);
      expect(rows.entries()).toHaveLength(19);
      expect(list(rows).proven.map(({ content }) => content).sort()).toEqual(both.map(contentHash).sort());
      expect(fetched(await otherSide(rows, [], question, DEPS, NO_RECEIPT)).copies).toHaveLength(18);
    } finally {
      rows.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, SLOW_DISK_TIMEOUT_MS);

  it("keeps the same copies and gives the same answer after each saving step", async () => {
    const world = makeWorld(direction);
    const { question, forged, genuine } = world;
    const arrived = [forged(1), genuine(), genuine({ generatedAt: 700_001 })];
    const receipts = { [contentHash(genuine())]: await world.chain()(genuine()) };
    const folder = mkdtempSync(join(tmpdir(), "dacs-record-copies-"));
    const answer = (rows: VetRows, copies: readonly Copy[]): Promise<OneSide> =>
      otherSide(rows, copies.map(sent), question, DEPS, async (record) => receipts[contentHash({ ...record })] ?? null);
    try {
      let commits = 0;
      const whole = openRows(join(folder, "whole.sqlite"), (count) => { commits = count; });
      const side = await answer(whole, arrived);
      expect((await world.decide(side)).result?.state).toBe("undecided");
      expect(world.list(whole).proven[0]!.receipt).toEqual(world.receiptOf(genuine()));
      const saved = whole.entries();
      whole.close();
      // Each of the three copies: a reservation, its row, then confirmation. Last, the receipt in the list.
      expect(commits).toBe(10);

      const steps = range(commits).map((at) => at + 1);
      const results: unknown[] = [];
      await Promise.all(range(CHILDREN_AT_A_TIME).map(async () => {
        for (let step = steps.shift(); step !== undefined; step = steps.shift()) {
          const file = join(folder, `step-${step}.sqlite`);
          const ended = await runChild({ file, question, arrived, receipts, killAfter: step });
          const restarted = openRows(file);
          const count = restarted.entries().length - 1;
          const found = await answer(restarted, []);
          const again = [await answer(restarted, arrived), await answer(restarted, [])];
          const named = found.state === "fetched" ? found.copies.length : found.state;
          results[step - 1] = { ended, count, named, again, saved: restarted.entries() };
          restarted.close();
        }
      }));
      const counts = [0, 1, 1, 1, 2, 2, 2, 3, 3, 3];
      const wait = "unavailable";
      expect(results).toEqual([wait, wait, 1, wait, wait, 2, wait, wait, 3, 3].map((named, at) =>
        ({ ended: { signal: "SIGKILL", errors: "" }, count: counts[at], named, again: [side, side], saved })));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, SLOW_DISK_TIMEOUT_MS);
});
