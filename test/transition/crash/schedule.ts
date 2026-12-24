import { deepStrictEqual } from "node:assert";
import { isBuiltin } from "node:module";
import { points, type Point } from "./stops.js";

/** The worker's barriers around the pilot calls, in the order a finishing owner signals them. */
export const cuts = [
  "BEFORE_COMMIT", "COMMITTED", "GRANTED", "BEFORE_DISPATCH", "MARKED", "DISPATCHED", "OBSERVED",
] as const;
export type Cut = typeof cuts[number];
export type Schedule = { id: string; scenario: string; cut: Cut | Point | null; checks: string[] };

/** The pilot function that each scenario with a stop inside a call interrupts. */
export const calls: Record<string, string> = { claim: "commit", takeover: "take", observation: "appendObservation" };

const afterSequence = points.slice(2);
const afterPublication = points.slice(3);

/** True once a stop leaves counter files that the next open must refuse. */
export function refusesReopen(cut: Schedule["cut"]) {
  return afterPublication.some(point => point === cut);
}

function schedule(scenario: string, cut: Schedule["cut"] = null): Schedule {
  const restored = scenario === "Old database returns" || refusesReopen(cut);
  const checks = [];
  if (cut) checks.push("readOnlyRestart");
  checks.push("atMostOneEffect");
  if (!restored) checks.push("resourceSurvival");
  if (scenario === "Different streams compete" || scenario === "Old owner returns" ||
      (scenario === "New owner stops" && cut !== "BEFORE_COMMIT")) checks.push("staleFence");
  if (restored) checks.push("restoredFileBlocked");
  if (cut || restored) checks.push("unresolvedBlocked");
  return { id: cut ? `${scenario} at ${cut}` : scenario, scenario, cut, checks };
}

const rows = [
  ...cuts.map(cut => schedule("First owner stops", cut)),
  ...cuts.map(cut => schedule("New owner stops", cut)),
  schedule("First owner finishes"),
  schedule("Same request repeats"),
  schedule("Request digest changes"),
  schedule("Same stream competes"),
  schedule("Different streams compete"),
  schedule("Old owner returns"),
  schedule("Used slot changes owner"),
  schedule("Old database returns"),
  schedule("claim", "C1"),
  ...Object.keys(calls).map(call => schedule(call, "C2")),
  ...afterSequence.map(point => schedule("claim", point)),
  schedule("takeover", "C1"),
  ...afterSequence.map(point => schedule("takeover", point)),
  schedule("observation", "C1"),
  ...afterSequence.map(point => schedule("observation", point)),
];

/** Throws unless the schedule holds exactly the expected rows, in order, with their checks. */
export function checkSchedule(schedules: Schedule[]) {
  deepStrictEqual(schedules, rows);
}

/** Throws unless the started rows are exactly the expected ones, each once. */
export function checkStarted(ids: string[]) {
  deepStrictEqual([...ids].sort(), rows.map(({ id }) => id).sort());
}

/** Skips on a Node without SQLite. In CI it throws, because a skipped test would leave the job green. */
export function needSqlite(skip: (note: string) => void) {
  if (isBuiltin("node:sqlite")) return;
  const note = "node:sqlite unavailable on this Node";
  if (process.env.CI) throw new Error(note);
  skip(note);
}
