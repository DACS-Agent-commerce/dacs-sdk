// The test runner reporter that writes the qualification test report (docs/release-qualification.md, "Test
// reports"). Use it as `--test-reporter=<absolute path of this file> --test-reporter-destination=<report file>`.
// It reads no option, argument or environment variable.
//
// The runner reports a file's own exit as a pass or fail event at nesting 0 named by the file's path. Such an
// event becomes the file's line, never a test line. File lines and the summary are written only when the
// runner's end-of-run summary arrives, so a run that ends early leaves a report without a summary.
// Node 20's runner sends no summary events and reports only a failed file's exit. There the run-level plan, which
// that runner sends last, marks the end of the run, and a file with no exit event of its own exited 0.
import { relative, resolve, sep } from "node:path";
import { QUALIFICATION_TEST_REPORT_SCHEMA, TEST_PATH_SEPARATOR } from "./qualification-test-run.mjs";

const CANCELLED_FAILURE_TYPES = new Set(["cancelledByParent", "testAborted"]);
const OUTCOMES = ["passed", "failed", "cancelled", "skipped", "todo"];

const reportPath = (file) => relative(process.cwd(), file).split(sep).join("/");
// The runner names a file-level event by the file's path as it was given, which may be relative.
const isFileEvent = (data) => data.nesting === 0 && resolve(data.name) === data.file;
const line = (value) => `${JSON.stringify(value)}\n`;

function outcomeOf(type, data) {
  if (data.todo !== undefined) return "todo";
  if (data.skip !== undefined) return "skipped";
  if (type === "test:pass") return "passed";
  return CANCELLED_FAILURE_TYPES.has(data.details?.error?.failureType) ? "cancelled" : "failed";
}

// A file's exit as the runner reported it: a file-level fail event's code (never 0) and signal, 0 and null for a
// file-level pass event.
function reportedExit(type, error) {
  if (type === "test:pass") return { exitCode: 0, signal: null };
  const exitCode = Number.isSafeInteger(error?.exitCode) && error.exitCode !== 0 ? error.exitCode : null;
  return { exitCode, signal: typeof error?.signal === "string" ? error.signal : null };
}

// A suite gets a line of its own only when it failed for a reason other than a failed child.
const isReportedSuite = (type, data) => type === "test:fail" && data.details?.error?.failureType !== "subtestsFailed";

/** Reads the runner's events and yields the report's lines: one per test outcome, then, at the end of the run,
 * one per file and the summary. */
export default async function* qualificationTestReporter(source) {
  const openTests = new Map(); // file → the names of its open tests and suites, outermost first
  const fileEvents = new Map(); // file → the exit its file-level event reported
  const fileSummaries = new Map(); // file → whether the runner's summary of the file says success
  const failedFiles = new Set(); // files with a failed or cancelled test
  const counts = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0]));
  let summarySeen = false;
  let runPlanSeen = false;
  function* finish(unreportedFilesPassed) {
    const files = [...new Set([...openTests.keys(), ...fileSummaries.keys(), ...fileEvents.keys()])];
    for (const file of files) {
      const passed = fileSummaries.get(file) ?? (unreportedFilesPassed && !failedFiles.has(file));
      const exit = fileEvents.get(file) ?? (passed ? { exitCode: 0, signal: null } : { exitCode: null, signal: null });
      yield line({ file: reportPath(file), ...exit });
    }
    const tests = OUTCOMES.reduce((total, outcome) => total + counts[outcome], 0);
    yield line({ schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary: { files: files.length, tests, ...counts } });
  }
  for await (const { type, data } of source) {
    if (type === "test:summary") {
      summarySeen = true;
      if (data.file !== undefined) {
        fileSummaries.set(data.file, data.success === true);
        continue;
      }
      yield* finish(false);
    } else if (type === "test:plan" && data.nesting === 0 && data.file === undefined) {
      runPlanSeen = true;
    } else if (type === "test:start" && !isFileEvent(data)) {
      const enclosing = (openTests.get(data.file) ?? []).slice(0, data.nesting);
      openTests.set(data.file, [...enclosing, data.name]);
    } else if ((type === "test:pass" || type === "test:fail") && isFileEvent(data)) {
      fileEvents.set(data.file, reportedExit(type, data.details?.error));
    } else if ((type === "test:pass" || type === "test:fail") && (data.details?.type !== "suite" || isReportedSuite(type, data))) {
      const enclosing = (openTests.get(data.file) ?? []).slice(0, data.nesting);
      const outcome = outcomeOf(type, data);
      counts[outcome] += 1;
      if (outcome === "failed" || outcome === "cancelled") failedFiles.add(data.file);
      yield line({ file: reportPath(data.file), test: [...enclosing, data.name].join(TEST_PATH_SEPARATOR), outcome });
    }
  }
  if (runPlanSeen && !summarySeen) yield* finish(true);
}
