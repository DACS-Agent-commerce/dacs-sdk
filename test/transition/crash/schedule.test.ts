import { deepStrictEqual, throws } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { calls, checkSchedule, checkStarted, needSqlite, type Schedule } from "./schedule.js";
import { points, watch } from "./stops.js";

// Written out so that no edit to the schedule or to its expected table can rename, drop or add a row unnoticed.
const names = [
  "First owner stops at BEFORE_COMMIT",
  "First owner stops at COMMITTED",
  "First owner stops at GRANTED",
  "First owner stops at BEFORE_DISPATCH",
  "First owner stops at MARKED",
  "First owner stops at DISPATCHED",
  "First owner stops at OBSERVED",
  "New owner stops at BEFORE_COMMIT",
  "New owner stops at COMMITTED",
  "New owner stops at GRANTED",
  "New owner stops at BEFORE_DISPATCH",
  "New owner stops at MARKED",
  "New owner stops at DISPATCHED",
  "New owner stops at OBSERVED",
  "First owner finishes",
  "Same request repeats",
  "Request digest changes",
  "Same stream competes",
  "Different streams compete",
  "Old owner returns",
  "Used slot changes owner",
  "Old database returns",
  "claim at C1",
  "claim at C2",
  "takeover at C2",
  "observation at C2",
  "claim at C3",
  "claim at C4",
  "claim at C5",
  "claim at C6",
  "claim at C7",
  "takeover at C1",
  "takeover at C3",
  "takeover at C4",
  "takeover at C5",
  "takeover at C6",
  "takeover at C7",
  "observation at C1",
  "observation at C3",
  "observation at C4",
  "observation at C5",
  "observation at C6",
  "observation at C7",
];
const schedules: Schedule[] = JSON.parse(readFileSync(new URL("./schedules.json", import.meta.url), "utf8"));
const ids = (rows: Schedule[]) => rows.map(({ id }) => id);

test("the schedule holds the 43 reviewed names in order", () => {
  checkSchedule(schedules);
  deepStrictEqual(ids(schedules), names);
  deepStrictEqual(new Set(names).size, 43);
  checkStarted(names);
});

test("every pilot call is stopped once at every point", () => {
  const stops = schedules.filter(({ scenario }) => scenario in calls);
  const sites = Object.keys(calls).flatMap(call => points.map(point => `${call} at ${point}`));
  deepStrictEqual(ids(stops).sort(), sites.sort());
});

test.each([
  { change: "missing", edit: (rows: Schedule[]) => rows.filter(({ id }) => id !== "claim at C4") },
  {
    change: "duplicated",
    edit: (rows: Schedule[]) => rows.flatMap(row => row.id === "claim at C4" ? [row, row] : [row]),
  },
  {
    change: "renamed",
    edit: (rows: Schedule[]) => rows.map(row => row.id === "claim at C4" ? { ...row, id: "claim at C8" } : row),
  },
])("a $change row is refused", ({ edit }) => {
  checkSchedule(schedules);
  const changed = edit(schedules);
  throws(() => checkSchedule(changed), { code: "ERR_ASSERTION" });
  throws(() => checkStarted(ids(changed)), { code: "ERR_ASSERTION" });
});

test("each pilot call passes the seven points in order", async ({ skip }) => {
  needSqlite(skip);
  const pilot = await import("../../adapters/store/sqlite/pilot/commit.js");
  const dir = mkdtempSync(join(tmpdir(), "pilot-stops-"));
  const path = join(dir, "pilot");
  const counter = path + ".highwater";
  const db = pilot.openPilot(path);
  const traces: unknown[][] = [];

  // Reads the open transaction and both counter files while the call stands at each point.
  function trace<T>(call: () => T): T {
    const seen: unknown[] = [];
    traces.push(seen);
    return watch(db, call, point => {
      const stored = db.prepare(`SELECT seq, (SELECT count(*) FROM requests) + (SELECT count(*) FROM observations)
        AS total FROM pilot_meta`).get();
      const pending = existsSync(counter + ".tmp") ? readFileSync(counter + ".tmp", "utf8") : null;
      seen.push([point, stored?.seq, stored?.total, pending, readFileSync(counter, "utf8")]);
    });
  }

  try {
    pilot.seedTicket(db, "t1");
    pilot.seedTicket(db, "t2");
    const first = { requestKey: "k1", inputDigest: "d1", stream: "s", resource: "wallet:w", newHolder: "A" };
    const claim = trace(() => pilot.commit(db, {
      ...first, expectedHeadRev: null, headTail: "h1", ticket: "t1", expectedResource: null,
    }));
    if (claim.kind !== "fresh") throw new Error("Expected a fresh claim");
    const { right } = claim;
    const observation = trace(() => pilot.appendObservation(db, {
      right, resource: "wallet:w", generation: 1, id: "k1", body: "{}",
    }));
    const takeover = trace(() => pilot.take(db, {
      ...first, requestKey: "k2", inputDigest: "d2", expectedHeadRev: 1, headTail: "h2", ticket: "t2",
      expectedResource: { rev: 1, holder: "A", generation: 1 }, newHolder: "B",
    }));
    deepStrictEqual([observation.kind, takeover.kind], ["observed", "fresh"]);
    pilot.readRecovery(db, "wallet:w");
  } finally {
    pilot.closePilot(db);
    rmSync(dir, { recursive: true, force: true });
  }
  // The point, then the uncommitted sequence and row count, then the pending and the published counter.
  deepStrictEqual(traces, [2, 3, 4].map((seq, total) => {
    const [before, after] = [String(seq), String(seq + 1)];
    return [
      ["C1", seq, total, null, before],
      ["C2", seq, total + 1, null, before],
      ["C3", seq + 1, total + 1, null, before],
      ["C4", seq + 1, total + 1, "", before],
      ["C5", seq + 1, total + 1, after, before],
      ["C6", seq + 1, total + 1, null, after],
      ["C7", seq + 1, total + 1, null, after],
    ];
  }));
});
