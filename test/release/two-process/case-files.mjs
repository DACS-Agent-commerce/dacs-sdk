// The files that `npm run release:qualification:test` runs. run.mjs takes them from here, and so does the test-selection check.
/** The two files of the fixture purchases, each with its own time limit. */
export const FILE_DEADLINES_MS = Object.freeze({ "two-process.test.mjs": 720_000, "two-process-cuts.test.mjs": 480_000 });
/** The two inputs of the deadline probe, which only the probe runs. The first one stalls; the second one must never start. */
export const PROBE_CASES = Object.freeze({ "deadline-probe-case.mjs": Object.freeze({ stalled: "a stalled case ends at the whole-run deadline" }),
  "deadline-probe-tail.mjs": Object.freeze({ tail: "this file does not start after the whole-run deadline" }) });
