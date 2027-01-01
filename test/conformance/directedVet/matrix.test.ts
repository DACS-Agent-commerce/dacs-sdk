import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { resultKind, type DirectedResult, type ResultKind } from "../../../src/agent/directedVet/contract.js";
import { canonicalize, sha256Hex } from "../../../src/canonical/index.js";
import { readCatalog } from "../acceptance/trace.js";
import { joined, unqualifiedClaim } from "./joined.js";
import { judge, recordsOf, reference, runsOf, type Matrix, type Records, type Red } from "./oracle.js";

const read = (path: string): Buffer => readFileSync(new URL(path, import.meta.url));
const matrix = JSON.parse(read("./matrix.json").toString("utf8")) as Matrix;
const shared = JSON.parse(read("../../fixtures/directed-vet/handoffs.json").toString("utf8")) as { records: Records };
const records = recordsOf(matrix, shared.records);
const runs = runsOf(matrix);
const named = runs.filter((run) => run.case !== null);
const pairs = runs.filter((run) => run.case === null);
/** What each wrong version turns red. Computed once for all tests. */
const turnedRed = new Map(matrix.wrong.map(({ id }) => [id, judge(runs, records, (run, all) => reference(run, all, id))] as const));
const short = (red: readonly Red[]) => red.map(({ run, member, expected, got }) => ({ run: run.title, member, expected, got }));

describe("the expected results of both checks", () => {
  it("are the agreed ones", () => {
    expect(sha256Hex(canonicalize(matrix))).toBe("e25711a1d43653434d72aa5528bc837b69084dcb2530877aa1019f37eb9c15d3");
  });

  it("cover the cases that the acceptance list gives to this table, and no other", () => {
    const listed = readCatalog(read("../acceptance/catalog.json")).cases
      .filter(({ needs }) => needs.some(({ kind, by }) => kind === "fixture" && by === "vet-matrix")).map(({ id }) => id);
    expect(matrix.cases.map(({ id }) => id).sort()).toEqual([...listed].sort());
  });

  it("have a row for every kind of result, and one more for two records that differ", () => {
    const kinds: Record<ResultKind, true> = {
      passed: true, "passed-unproved": true, failed: true, indeterminate: true, error: true, absent: true, refused: true,
      unavailable: true,
    };
    const rows = Object.entries(matrix.rows);
    expect(rows.filter(([name]) => name !== "undecided").map(([name, { kind }]) => [name, kind]).sort())
      .toEqual(Object.keys(kinds).map((kind) => [kind, kind]).sort());
    expect(matrix.rows["undecided"]!.kind).toBe(resultKind({ state: "undecided" } as DirectedResult));
    const names = rows.map(([name]) => name).sort();
    expect(matrix.pairs.columns.split(/\s+/).sort()).toEqual(names);
    expect(Object.keys(matrix.pairs.job).sort()).toEqual(names);
    for (const line of Object.values(matrix.pairs.job)) expect(line.split(/\s+/)).toHaveLength(names.length);
  });

  it("open the gate for two proved passes only", () => {
    expect(pairs.filter(({ expect: { gate } }) => gate === "open").map(({ expect: { kinds } }) => kinds))
      .toEqual([["passed", "passed"], ["passed", "passed"]]);
  });
});

describe("the reference", () => {
  it.each(named.map((run) => [`${run.case}: ${run.title}`, run] as const))("%s", async (_title, run) => {
    expect(short(await judge([run], records, reference))).toEqual([]);
  });

  it("answers every pair of results as expected, seen from each side", async () => {
    expect(short(await judge(pairs, records, reference))).toEqual([]);
  });
});

describe("a wrong version", () => {
  it.each(matrix.wrong.map((wrong) => [wrong.id, wrong] as const))("%s turns its own case red and no other", async (_id, wrong) => {
    const red = await turnedRed.get(wrong.id)!;
    expect([...new Set(red.flatMap(({ run }) => run.case ?? []))]).toEqual(wrong.turnsRed === null ? [] : [wrong.turnsRed]);
    expect(new Set(red.filter(({ run }) => run.case === null).map(({ run }) => run)).size).toBe(wrong.pairRuns);
  });

  it("exists for every run", async () => {
    const caught = new Set((await Promise.all(turnedRed.values())).flat().map(({ run }) => run));
    expect(runs.filter((run) => !caught.has(run)).map((run) => `${run.case ?? "pair"}: ${run.title}`)).toEqual([]);
  });
});

it("the merged parts answer every run as expected", async () => {
  expect([matrix.cases.length, named.length, pairs.length, matrix.wrong.length]).toEqual([30, 85, 162, 54]);
  expect(short(await judge(runs, records, joined))).toEqual([]);
}, 30_000);

it("a present claim without the required verification cannot start a real decision on replay", async () => {
  const run = named.find(r => r.case === "claim-present-but-not-qualified")!;
  const store = unqualifiedClaim(run);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(store.attempt()).rejects.toThrow(
      "party Vet attempts must cover every verifiable requirement path in deterministic order",
    );
    expect(await store.saved()).toBeNull();
    expect(store.count).toEqual({ checks: 0, signed: 0, writes: 0, starts: 0 });
  }
});
