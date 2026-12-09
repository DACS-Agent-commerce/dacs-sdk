import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import { RELEASE_COMMAND_OUTPUT_MAX_BYTES } from "../../scripts/release-command.mjs";
import {
  assertCompleteTestRun, parseQualificationSuite, parseTestReport, QUALIFICATION_SUITE_MAX_BYTES,
  QUALIFICATION_SUITE_MAX_ENTRIES, QUALIFICATION_TEST_REPORT_MAX_BYTES, QUALIFICATION_TEST_REPORT_SCHEMA,
  SUITE_INVALID_REASONS, TEST_PATH_SEPARATOR, TEST_RUN_INCOMPLETE_REASONS,
} from "../../scripts/qualification-test-run.mjs";

const REPOSITORY = join(import.meta.dirname, "../..");
const REPORTER = join(REPOSITORY, "scripts/qualification-test-reporter.mjs");
const FIXTURES = "test/scripts/fixtures/qualification-suites";
const WORK = mkdtempSync(join(tmpdir(), "qualification-test-run-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const RUNNER_TEST_OPTIONS = { timeout: 60_000 };
const fixtureFile = (name) => `${FIXTURES}/${name}.fixture-suite.mjs`;
const bytesOf = (text) => Buffer.from(text, "utf8");
const jsonBytes = (value) => bytesOf(JSON.stringify(value));

const BASE_SUITE = Object.freeze({
  kind: "r1", runner: "node-test", files: ["test/a.test.mjs", "test/b.test.mjs"],
  required: [{ file: "test/a.test.mjs", test: "group > checks one" }, { file: "test/b.test.mjs", test: "checks two" }],
});
const suiteWith = (changes) => ({ ...structuredClone(BASE_SUITE), ...changes });
const SUITE = parseQualificationSuite(jsonBytes(BASE_SUITE));

function assertRefused(action, code, reason) {
  const reasons = code === "suite_invalid" ? SUITE_INVALID_REASONS : TEST_RUN_INCOMPLETE_REASONS;
  assert.ok(reasons.includes(reason), `${reason} is in the closed reason set`);
  assert.throws(action, (error) => {
    assert.ok(error instanceof QualificationEvidenceError);
    assert.equal(error.code, code);
    assert.equal(error.reason, reason);
    return true;
  });
}
const assertSuiteRefused = (bytes, reason) => assertRefused(() => parseQualificationSuite(bytes), "suite_invalid", reason);

const passed = (file, name) => ({ file, test: name, outcome: "passed" });
const exited = (file, exitCode = 0, signal = null) => ({ file, exitCode, signal });
const COMPLETE_LINES = Object.freeze([
  passed("test/a.test.mjs", "group > checks one"),
  { file: "test/a.test.mjs", test: "not required", outcome: "skipped" },
  passed("test/b.test.mjs", "checks two"),
  exited("test/a.test.mjs"),
  exited("test/b.test.mjs"),
]);

function summaryOf(lines) {
  const tests = lines.filter((line) => "outcome" in line);
  const count = (outcome) => tests.filter((line) => line.outcome === outcome).length;
  return {
    files: lines.length - tests.length, tests: tests.length, passed: count("passed"), failed: count("failed"),
    cancelled: count("cancelled"), skipped: count("skipped"), todo: count("todo"),
  };
}
const reportText = (lines, summary = summaryOf(lines)) =>
  [...lines, { schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary }].map((line) => `${JSON.stringify(line)}\n`).join("");
const reportOf = (lines, summary) => bytesOf(reportText(lines, summary));

const assertRunRefused = (reportBytes, reason, { suite = SUITE, exitCode = 0 } = {}) =>
  assertRefused(() => assertCompleteTestRun({ suite, reportBytes, exitCode }), "test_run_incomplete", reason);

let runCount = 0;
// Runs the built-in test runner from the repository root over the named fixture files, with the
// qualification reporter writing to a new report file. Resolves with the runner's exit and the report bytes.
// `absolutePaths` passes the files to the runner as absolute paths instead of relative ones.
async function runWithReporter(names, { extraEnv = {}, absolutePaths = false } = {}) {
  runCount += 1;
  const destination = join(WORK, `report-${runCount}.jsonl`);
  const env = { ...process.env, ...extraEnv };
  // This file runs under the test runner, which marks its children as nested runs; the run below is a top-level one.
  delete env.NODE_TEST_CONTEXT;
  const files = names.map(fixtureFile);
  const paths = absolutePaths ? files.map((file) => join(REPOSITORY, file)) : files;
  const args = ["--test", `--test-reporter=${REPORTER}`, `--test-reporter-destination=${destination}`, ...paths];
  const exit = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: REPOSITORY, env, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  const reportBytes = existsSync(destination) ? readFileSync(destination) : Buffer.alloc(0);
  return { ...exit, files, reportBytes };
}

test("the suite format admits exactly kind, runner, files, required and optional paired build/buildOutput, with no schema; an unknown key (including schema), a missing key, an unknown runner or kind, an unlisted required file, a duplicate, a bad path, build without its output, and a suite over either limit are each refused with their reason", () => {
  const minimal = parseQualificationSuite(jsonBytes(BASE_SUITE));
  assert.deepEqual(minimal, BASE_SUITE);
  assert.ok(Object.isFrozen(minimal) && Object.isFrozen(minimal.files) && Object.isFrozen(minimal.required[0]));
  const built = parseQualificationSuite(jsonBytes(suiteWith({ build: "build:test", buildOutput: ["dist", "lib/out"] })));
  assert.deepEqual(built.buildOutput, ["dist", "lib/out"]);
  assert.equal(parseQualificationSuite(jsonBytes(suiteWith({ runner: "tsx-test", kind: "plugin-regression:stdio" }))).runner, "tsx-test");

  const exact = JSON.stringify(BASE_SUITE);
  assertSuiteRefused(bytesOf(exact.padEnd(QUALIFICATION_SUITE_MAX_BYTES + 1, " ")), "oversized");
  assert.equal(parseQualificationSuite(bytesOf(exact.padEnd(QUALIFICATION_SUITE_MAX_BYTES, " "))).kind, "r1");
  assertSuiteRefused(bytesOf(`{"kind":"r1",${exact.slice(1)}`), "not-json");
  assertSuiteRefused(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), jsonBytes(BASE_SUITE)]), "not-json");
  assertSuiteRefused(Buffer.concat([jsonBytes(BASE_SUITE).subarray(0, 10), Buffer.from([0xff]), jsonBytes(BASE_SUITE).subarray(10)]), "not-json");
  assertSuiteRefused(bytesOf("[]"), "not-json");
  assertSuiteRefused(bytesOf("{\"kind\":"), "not-json");

  assertSuiteRefused(jsonBytes(suiteWith({ schema: "dacs-qualification-suite/v1" })), "unknown-key");
  assertSuiteRefused(jsonBytes(suiteWith({ environment: {} })), "unknown-key");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/a.test.mjs", test: "checks one", outcome: "passed" }] })), "unknown-key");
  const withoutRequired = suiteWith({});
  delete withoutRequired.required;
  assertSuiteRefused(jsonBytes(withoutRequired), "missing-key");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/a.test.mjs" }] })), "missing-key");
  assertSuiteRefused(jsonBytes(suiteWith({ files: "test/a.test.mjs" })), "wrong-type");
  assertSuiteRefused(jsonBytes(suiteWith({ files: ["test/a.test.mjs", 7] })), "wrong-type");
  assertSuiteRefused(jsonBytes(suiteWith({ required: ["test/a.test.mjs"] })), "wrong-type");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/a.test.mjs", test: "" }] })), "wrong-type");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/a.test.mjs", test: "x".repeat(1025) }] })), "wrong-type");
  assertSuiteRefused(jsonBytes(suiteWith({ kind: "plugin-regression:other" })), "kind-unknown");
  assertSuiteRefused(jsonBytes(suiteWith({ runner: "vitest" })), "runner-unknown");

  for (const path of ["/abs/a.test.mjs", "test/../a.test.mjs", "test//a.test.mjs", "./a.test.mjs", "test\\a.test.mjs", "test/a\0.mjs", "", `a/${"x".repeat(511)}`]) {
    assertSuiteRefused(jsonBytes(suiteWith({ files: [path], required: [{ file: path, test: "t" }] })), "path-invalid");
  }
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/../a.test.mjs", test: "t" }] })), "path-invalid");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "build", buildOutput: ["dist/../etc"] })), "path-invalid");
  assertSuiteRefused(jsonBytes(suiteWith({ files: [...BASE_SUITE.files, "test/a.test.mjs"] })), "path-duplicated");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "build", buildOutput: ["dist", "dist"] })), "path-duplicated");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [{ file: "test/c.test.mjs", test: "t" }] })), "required-file-unlisted");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [...BASE_SUITE.required, { file: "test/b.test.mjs", test: "checks two" }] })), "required-duplicated");
  assertSuiteRefused(jsonBytes(suiteWith({ files: [], required: [] })), "empty");
  assertSuiteRefused(jsonBytes(suiteWith({ required: [] })), "empty");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "build", buildOutput: [] })), "empty");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "build" })), "build-incomplete");
  assertSuiteRefused(jsonBytes(suiteWith({ buildOutput: ["dist"] })), "build-incomplete");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "npm run build", buildOutput: ["dist"] })), "build-invalid");
  assertSuiteRefused(jsonBytes(suiteWith({ build: "b".repeat(65), buildOutput: ["dist"] })), "build-invalid");

  const many = Array.from({ length: QUALIFICATION_SUITE_MAX_ENTRIES }, (_, index) => `t/${index}.mjs`);
  assertSuiteRefused(jsonBytes(suiteWith({ files: many, required: [{ file: "t/0.mjs", test: "t" }] })), "too-many-entries");
  const atLimit = many.slice(0, QUALIFICATION_SUITE_MAX_ENTRIES - 1);
  assert.equal(parseQualificationSuite(jsonBytes(suiteWith({ files: atLimit, required: [{ file: "t/0.mjs", test: "t" }] }))).files.length, atLimit.length);
});

test("there is no way to declare a known failure or an expected skip", () => {
  for (const key of ["known", "knownFailures", "allowSkip", "skip"]) {
    assertSuiteRefused(jsonBytes(suiteWith({ [key]: [{ file: "test/a.test.mjs", test: "group > checks one" }] })), "unknown-key");
  }
  assertRefused(() => assertCompleteTestRun({ suite: SUITE, reportBytes: reportOf([
    { file: "test/a.test.mjs", test: "group > checks one", outcome: "failed" }, ...COMPLETE_LINES.slice(1),
  ]), exitCode: 0, knownFailures: ["group > checks one"] }), "test_run_incomplete", "test-failed");
});

test("a suite or a report that claims production authority is refused", () => {
  for (const authority of ["production", "fixture"]) {
    assertSuiteRefused(jsonBytes(suiteWith({ authority })), "unknown-key");
  }
  const lines = COMPLETE_LINES;
  const summary = summaryOf(lines);
  const TEST_LINE = 0;
  const FILE_LINE = 3;
  for (const index of [TEST_LINE, FILE_LINE]) {
    const changed = lines.map((line, at) => (at === index ? { ...line, authority: "production" } : line));
    assertRunRefused(reportOf(changed, summary), "report-malformed");
  }
  const summaryLine = `${JSON.stringify({ schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary, authority: "production" })}\n`;
  assertRunRefused(bytesOf(lines.map((line) => `${JSON.stringify(line)}\n`).join("") + summaryLine), "report-malformed");
  assertRunRefused(reportOf(lines, { ...summary, authority: "production" }), "report-malformed");

  const result = assertCompleteTestRun({ suite: SUITE, reportBytes: reportOf(lines), exitCode: 0 });
  assert.deepEqual(Object.keys(result).sort(), ["passedRequired", "requiredChecks", "summary"]);
});

test("the checker passes a complete report and returns the required count", () => {
  const result = assertCompleteTestRun({ suite: SUITE, reportBytes: reportOf(COMPLETE_LINES), exitCode: 0 });
  assert.equal(result.requiredChecks, 2);
  assert.equal(result.passedRequired, 2);
  assert.deepEqual(result.summary, summaryOf(COMPLETE_LINES));
  assert.ok(Object.isFrozen(result));
});

test("exit 0 with every test skipped does not pass", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["skipped"]);
  assert.equal(run.code, 0, "the runner itself exits 0 when its only test is skipped");
  const suite = parseQualificationSuite(jsonBytes({
    kind: "r2", runner: "node-test", files: run.files, required: [{ file: run.files[0], test: "is skipped" }],
  }));
  assertRunRefused(run.reportBytes, "required-not-passed", { suite, exitCode: run.code });
});

test("each incomplete report is refused with its own reason, in the documented order", () => {
  const a = "test/a.test.mjs";
  const b = "test/b.test.mjs";
  const complete = reportOf(COMPLETE_LINES);
  const replaceLine = (index, line) => COMPLETE_LINES.map((each, at) => (at === index ? line : each));

  assertRunRefused(complete, "exit-nonzero", { exitCode: 1 });
  assertRunRefused(complete, "exit-nonzero", { exitCode: null });
  assertRunRefused(complete, "exit-nonzero", { exitCode: "0" });
  assertRunRefused(undefined, "report-missing");
  assertRunRefused(Buffer.alloc(0), "report-missing");
  const oversized = Buffer.alloc(QUALIFICATION_TEST_REPORT_MAX_BYTES + 1, 0x20);
  assert.equal(QUALIFICATION_TEST_REPORT_MAX_BYTES, RELEASE_COMMAND_OUTPUT_MAX_BYTES);
  assertRunRefused(oversized, "report-oversized");

  const text = reportText(COMPLETE_LINES);
  const malformed = [
    text.slice(0, -1),
    `${text}\n`,
    `\n${text}`,
    text.replace(QUALIFICATION_TEST_REPORT_SCHEMA, "dacs-qualification-test-report/v2"),
    reportText(COMPLETE_LINES) + reportText([]),
    `${JSON.stringify({ schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary: summaryOf([]) })}\n${text}`,
    reportText(replaceLine(0, { file: a, test: "group > checks one", outcome: "ok" })),
    reportText(replaceLine(0, { file: a, test: "group > checks one" })),
    reportText(replaceLine(0, { file: a, test: "group > checks one", outcome: "passed", exitCode: 0 })),
    reportText(replaceLine(0, { file: "/abs/a.test.mjs", test: "group > checks one", outcome: "passed" })),
    reportText(replaceLine(3, { file: a, exitCode: 0.5, signal: null })),
    reportText(replaceLine(3, { file: a, exitCode: 0, signal: 9 })),
    reportText(COMPLETE_LINES, { ...summaryOf(COMPLETE_LINES), passed: -1 }),
    text.replace("{\"file\":\"test/a.test.mjs\",", "{\"file\":\"test/a.test.mjs\",\"file\":\"test/a.test.mjs\","),
    "[1]\n",
  ];
  for (const report of malformed) assertRunRefused(bytesOf(report), "report-malformed");
  assertRunRefused(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), complete]), "report-malformed");
  assertRunRefused(Buffer.concat([Buffer.from([0xc3]), complete]), "report-malformed");

  for (const key of ["files", "tests", "passed", "failed", "cancelled", "skipped", "todo"]) {
    const summary = summaryOf(COMPLETE_LINES);
    assertRunRefused(reportOf(COMPLETE_LINES, { ...summary, [key]: summary[key] + 1 }), "summary-mismatch");
  }

  assertRunRefused(reportOf(replaceLine(1, { file: a, test: "not required", outcome: "failed" })), "test-failed");
  assertRunRefused(reportOf(replaceLine(1, { file: a, test: "not required", outcome: "cancelled" })), "test-cancelled");
  assertRunRefused(reportOf(COMPLETE_LINES.filter((line) => !("exitCode" in line && line.file === b))), "file-not-reported");
  assertRunRefused(reportOf([...COMPLETE_LINES, exited(b)]), "file-not-reported");
  assertRunRefused(reportOf(replaceLine(4, exited(b, 1))), "file-exit-nonzero");
  assertRunRefused(reportOf(replaceLine(4, exited(b, null))), "file-exit-nonzero");
  assertRunRefused(reportOf(replaceLine(4, exited(b, 0, "SIGTERM"))), "file-exit-nonzero");
  assertRunRefused(reportOf([...COMPLETE_LINES, exited("test/c.test.mjs")]), "file-unlisted");
  assertRunRefused(reportOf([{ file: "test/c.test.mjs", test: "extra", outcome: "passed" }, ...COMPLETE_LINES]), "file-unlisted");
  assertRunRefused(reportOf(COMPLETE_LINES.filter((line) => line.test !== "checks two")), "required-missing");
  assertRunRefused(reportOf(replaceLine(2, passed(b, "checks two > nested"))), "required-missing");
  assertRunRefused(reportOf([passed(b, "checks two"), ...COMPLETE_LINES]), "required-duplicated");
  for (const outcome of ["skipped", "todo"]) {
    assertRunRefused(reportOf(replaceLine(2, { file: b, test: "checks two", outcome })), "required-not-passed");
  }

  // Two faults at once: the earlier row's reason is the one reported.
  const failedAndMissing = reportOf([{ file: a, test: "other", outcome: "failed" }, ...COMPLETE_LINES.slice(2)]);
  assertRunRefused(failedAndMissing, "exit-nonzero", { exitCode: 1 });
  assertRunRefused(failedAndMissing, "test-failed");
  assertRunRefused(reportOf([{ file: a, test: "other", outcome: "cancelled" }, exited(a, 2), ...COMPLETE_LINES.slice(1, 3), exited(b)]), "test-cancelled");
  assertRunRefused(reportOf([...COMPLETE_LINES.slice(0, 3), exited(a, 2), exited("test/c.test.mjs")]), "file-not-reported");
  assertRunRefused(reportOf([...replaceLine(4, exited(b, 1)), exited("test/c.test.mjs")]), "file-exit-nonzero");
  assertRunRefused(reportOf([...COMPLETE_LINES.filter((line) => line.test !== "checks two"), exited("test/c.test.mjs")]), "file-unlisted");
  assertRunRefused(reportOf([...COMPLETE_LINES.filter((line) => line.test !== "checks two"), passed(a, "group > checks one")]), "required-missing");
  assertRunRefused(reportOf([...replaceLine(2, { file: b, test: "checks two", outcome: "todo" }), passed(a, "group > checks one")]), "required-duplicated");
});

test("a report cut at any line boundary, or inside a line, is refused", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["nested"]);
  const suite = parseQualificationSuite(jsonBytes({
    kind: "r1", runner: "node-test", files: run.files, required: [{ file: run.files[0], test: "outer > inner > same name" }],
  }));
  assert.equal(assertCompleteTestRun({ suite, reportBytes: run.reportBytes, exitCode: run.code }).passedRequired, 1);
  const lineEnds = [...run.reportBytes.entries()].filter(([, byte]) => byte === 0x0a).length;
  assert.ok(lineEnds >= 5);
  for (let length = 0; length < run.reportBytes.length; length += 1) {
    const cut = run.reportBytes.subarray(0, length);
    assert.throws(() => assertCompleteTestRun({ suite, reportBytes: cut, exitCode: 0 }), (error) =>
      error instanceof QualificationEvidenceError && error.code === "test_run_incomplete"
      && ["report-missing", "report-malformed"].includes(error.reason), `a report cut to ${length} bytes is refused`);
  }
});

test("a test outside the required list may be skipped; a failed one anywhere fails the run", () => {
  const a = "test/a.test.mjs";
  const optional = [{ file: a, test: "optional skipped", outcome: "skipped" }, { file: a, test: "optional todo", outcome: "todo" }];
  const result = assertCompleteTestRun({ suite: SUITE, reportBytes: reportOf([...optional, ...COMPLETE_LINES]), exitCode: 0 });
  assert.equal(result.summary.skipped, 2);
  assert.equal(result.summary.todo, 1);
  assertRunRefused(reportOf([{ file: a, test: "optional", outcome: "failed" }, ...COMPLETE_LINES]), "test-failed");
});

test("nested suites give full paths joined by the separator, and two tests with the same name in different suites are distinct", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["nested"]);
  assert.equal(run.code, 0);
  const report = parseTestReport(run.reportBytes);
  const file = fixtureFile("nested");
  assert.deepEqual(report.tests, [
    { file, test: ["outer", "inner", "same name"].join(TEST_PATH_SEPARATOR), outcome: "passed" },
    { file, test: ["outer", "same name"].join(TEST_PATH_SEPARATOR), outcome: "passed" },
    { file, test: "same name", outcome: "passed" },
  ]);
  assert.deepEqual(report.files, [{ file, exitCode: 0, signal: null }]);
});

test("skipped, todo, failed and cancelled tests each get their outcome", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["outcomes"]);
  assert.notEqual(run.code, 0);
  const report = parseTestReport(run.reportBytes);
  const outcomes = Object.fromEntries(report.tests.map((line) => [line.test, line.outcome]));
  assert.deepEqual(outcomes, {
    "passes": "passed",
    "is skipped": "skipped",
    "is left todo": "todo",
    "fails": "failed",
    "returns before its subtest ends > is cancelled": "cancelled",
    "returns before its subtest ends": "failed",
  });
  assert.deepEqual(report.files, [{ file: fixtureFile("outcomes"), exitCode: null, signal: null }]);
});

test("a file that exits non-zero after passing tests gets that exit code in its file line and the run does not pass", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["exit-code"]);
  const file = fixtureFile("exit-code");
  const report = parseTestReport(run.reportBytes);
  assert.deepEqual(report.tests, [{ file, test: "passes", outcome: "passed" }]);
  assert.deepEqual(report.files, [{ file, exitCode: 3, signal: null }]);
  const suite = parseQualificationSuite(jsonBytes({ kind: "r1", runner: "node-test", files: [file], required: [{ file, test: "passes" }] }));
  assertRunRefused(run.reportBytes, "exit-nonzero", { suite, exitCode: run.code });
  assertRunRefused(run.reportBytes, "file-exit-nonzero", { suite, exitCode: 0 });
});

test("a file killed by a signal gets a file line with the signal and no test line", RUNNER_TEST_OPTIONS, async () => {
  for (const absolutePaths of [false, true]) {
    const run = await runWithReporter(["killed"], { absolutePaths });
    const report = parseTestReport(run.reportBytes);
    assert.deepEqual(report.tests, [], `no test line when the file is given as ${absolutePaths ? "an absolute" : "a relative"} path`);
    assert.deepEqual(report.files, [{ file: fixtureFile("killed"), exitCode: null, signal: "SIGKILL" }]);
  }
});

test("listed files that register none of the required checks produce a report the checker refuses as required-missing", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["gated"]);
  assert.equal(run.code, 0, "a file that registers no test exits 0");
  const file = fixtureFile("gated");
  const suite = parseQualificationSuite(jsonBytes({ kind: "r1", runner: "node-test", files: [file], required: [{ file, test: "is registered" }] }));
  assertRunRefused(run.reportBytes, "required-missing", { suite, exitCode: run.code });
  const registered = await runWithReporter(["gated"], { extraEnv: { QUALIFICATION_FIXTURE_REGISTER: "1" } });
  assert.equal(assertCompleteTestRun({ suite, reportBytes: registered.reportBytes, exitCode: registered.code }).passedRequired, 1);
});

test("a run ended before the runner's summary leaves a report with no summary line", RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["ends-runner"]);
  assert.equal(run.signal, "SIGKILL");
  assert.ok(!run.reportBytes.toString("utf8").includes(QUALIFICATION_TEST_REPORT_SCHEMA));
  const file = fixtureFile("ends-runner");
  const suite = parseQualificationSuite(jsonBytes({ kind: "r1", runner: "node-test", files: [file], required: [{ file, test: "passes" }] }));
  assert.throws(() => assertCompleteTestRun({ suite, reportBytes: run.reportBytes, exitCode: 0 }), (error) =>
    error instanceof QualificationEvidenceError && ["report-missing", "report-malformed"].includes(error.reason));
});

test("a runner that sends no summary events ends the report at its run-level plan", async () => {
  const { default: reporter } = await import(REPORTER);
  const dir = join(REPOSITORY, "test/scripts/fixtures/qualification-suites");
  const [good, bad, killed] = ["good", "bad", "killed"].map((name) => join(dir, `${name}.fixture-suite.mjs`));
  const event = (type, data) => ({ type, data: { nesting: 0, ...data } });
  const events = [
    event("test:start", { name: "works", file: good }),
    event("test:pass", { name: "works", file: good, details: { type: "test" } }),
    event("test:start", { name: "breaks", file: bad }),
    event("test:fail", { name: "breaks", file: bad, details: { type: "test", error: { failureType: "testCodeFailure" } } }),
    event("test:fail", { name: killed, file: killed, details: { type: "suite", error: { failureType: "testCodeFailure", signal: "SIGKILL" } } }),
  ];
  const collect = async (source) => {
    const lines = [];
    for await (const text of reporter(source)) lines.push(JSON.parse(text));
    return lines;
  };
  const stream = async function* (items) { yield* items; };
  const relative = (file) => file.slice(REPOSITORY.length + 1);
  const finished = await collect(stream([...events, event("test:plan", { count: 3 })]));
  assert.deepEqual(finished.slice(-4), [
    { file: relative(good), exitCode: 0, signal: null },
    { file: relative(bad), exitCode: null, signal: null },
    { file: relative(killed), exitCode: null, signal: "SIGKILL" },
    { schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary: { files: 3, tests: 2, passed: 1, failed: 1, cancelled: 0, skipped: 0, todo: 0 } },
  ]);
  const unfinished = await collect(stream(events));
  assert.ok(unfinished.every((line) => !("summary" in line) && !("exitCode" in line)), "no file lines or summary before the plan");
});

test("the summary's counts equal the counts of its own lines",RUNNER_TEST_OPTIONS, async () => {
  const run = await runWithReporter(["nested", "outcomes", "killed"]);
  const report = parseTestReport(run.reportBytes);
  const count = (outcome) => report.tests.filter((line) => line.outcome === outcome).length;
  assert.deepEqual(report.summary, {
    files: 3, tests: report.tests.length, passed: count("passed"), failed: count("failed"),
    cancelled: count("cancelled"), skipped: count("skipped"), todo: count("todo"),
  });
  assert.deepEqual(report.summary, { files: 3, tests: 9, passed: 4, failed: 2, cancelled: 1, skipped: 1, todo: 1 });
});
