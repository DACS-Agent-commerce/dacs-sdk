// Test-run evidence for release qualification: the reviewed suite definition, the JSONL report that
// scripts/qualification-test-reporter.mjs writes, and the one check that a run completed its suite.
//
// A test runner exits 0 when every test is skipped, so an exit code never passes a run by itself. A run
// passes only when its report shows that every listed file exited 0, no test failed or was cancelled, and
// every required check of the suite passed exactly once. The formats are described in
// docs/release-qualification.md. Nothing here reads or writes a file.
import { admitRawJson } from "@kynesyslabs/dacs/canonical";
import { QualificationEvidenceError } from "./produce-qualification-manifest.mjs";
import { RELEASE_COMMAND_OUTPUT_MAX_BYTES } from "./release-command.mjs";
import { isRecord } from "./release-policy-rules.mjs";

/** The format name of a test report; the report's last line carries it as `schema`. */
export const QUALIFICATION_TEST_REPORT_SCHEMA = "dacs-qualification-test-report/v1";
/** The largest suite definition, in bytes. */
export const QUALIFICATION_SUITE_MAX_BYTES = 1024 * 1024;
/** The most files, required checks and build-output folders one suite definition may list, together. */
export const QUALIFICATION_SUITE_MAX_ENTRIES = 10_000;
/** The largest test report, in bytes: the release command output limit. */
export const QUALIFICATION_TEST_REPORT_MAX_BYTES = RELEASE_COMMAND_OUTPUT_MAX_BYTES;
/** The result kinds a test run can record. */
export const TEST_RUN_KINDS = Object.freeze(["r1", "r2", "plugin-regression:http-mcp", "plugin-regression:stdio"]);
/** The test runners a suite may name. */
export const TEST_RUNNERS = Object.freeze(["node-test", "tsx-test"]);
/** Joins the enclosing suite names and the test's own name into a test's full path. */
export const TEST_PATH_SEPARATOR = " > ";
/** Every `reason` a `suite_invalid` refusal can carry. */
export const SUITE_INVALID_REASONS = Object.freeze([
  "oversized", "not-json", "unknown-key", "missing-key", "wrong-type", "kind-unknown", "runner-unknown", "path-invalid",
  "path-duplicated", "required-file-unlisted", "required-duplicated", "empty", "build-incomplete", "build-invalid",
  "too-many-entries",
]);
/** Every `reason` a `test_run_incomplete` refusal can carry. The `retained-*`, `suite-kind-mismatch` and
 * `counts-mismatch` reasons belong to the re-check of a recorded run against its retained files. */
export const TEST_RUN_INCOMPLETE_REASONS = Object.freeze([
  "exit-nonzero", "report-missing", "report-oversized", "report-malformed", "summary-mismatch", "test-failed",
  "test-cancelled", "file-not-reported", "file-exit-nonzero", "file-unlisted", "required-missing", "required-duplicated",
  "required-not-passed", "retained-file-missing", "retained-file-oversized", "retained-file-digest-mismatch",
  "retained-suite-invalid", "suite-kind-mismatch", "counts-mismatch",
]);

const SUITE_KEYS = ["kind", "runner", "files", "required"];
const BUILD_KEYS = ["build", "buildOutput"];
const REQUIRED_CHECK_KEYS = ["file", "test"];
const BUILD_SCRIPT = /^[A-Za-z0-9:._-]{1,64}$/;
const PATH_MAX_LENGTH = 512;
const TEST_PATH_MAX_LENGTH = 1024;
const OUTCOMES = ["passed", "failed", "skipped", "todo", "cancelled"];
const TEST_LINE_KEYS = ["file", "test", "outcome"];
const FILE_LINE_KEYS = ["file", "exitCode", "signal"];
const SUMMARY_LINE_KEYS = ["schema", "summary"];
const SUMMARY_KEYS = ["files", "tests", ...OUTCOMES];
const NEWLINE = 0x0a;

function refusal(code, reason, message, cause) {
  const error = new QualificationEvidenceError(code, `${reason}: ${message}`, cause === undefined ? undefined : { cause });
  error.reason = reason;
  return error;
}
const suiteInvalid = (reason, message, cause) => refusal("suite_invalid", reason, message, cause);
const runIncomplete = (reason, message, cause) => refusal("test_run_incomplete", reason, message, cause);

const hasExactKeys = (value, keys) =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isRelativePath = (value) => typeof value === "string" && value.length <= PATH_MAX_LENGTH && !/[\\\0]/.test(value)
  && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
const isTestPath = (value) => typeof value === "string" && value.length >= 1 && value.length <= TEST_PATH_MAX_LENGTH;
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const checkKey = (file, test) => JSON.stringify([file, test]);

function assertClosedKeys(value, required, optional, where) {
  const unknown = Object.keys(value).find((key) => !required.includes(key) && !optional.includes(key));
  if (unknown !== undefined) throw suiteInvalid("unknown-key", `${where} has the unknown key ${JSON.stringify(unknown)}`);
  const missing = required.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) throw suiteInvalid("missing-key", `${where} has no ${missing}`);
}

function assertPathList(paths, name) {
  if (paths.length === 0) throw suiteInvalid("empty", `${name} is empty`);
  const invalid = paths.find((path) => !isRelativePath(path));
  if (invalid !== undefined) throw suiteInvalid("path-invalid", `${name} holds the path ${JSON.stringify(invalid)}`);
  if (new Set(paths).size !== paths.length) throw suiteInvalid("path-duplicated", `${name} lists a path twice`);
}

function assertSuiteShape(suite) {
  if (!isRecord(suite)) throw suiteInvalid("not-json", "the suite is not a JSON object");
  assertClosedKeys(suite, SUITE_KEYS, BUILD_KEYS, "the suite");
  const typed = typeof suite.kind === "string" && typeof suite.runner === "string" && isStringList(suite.files)
    && Array.isArray(suite.required) && (suite.build === undefined || typeof suite.build === "string")
    && (suite.buildOutput === undefined || isStringList(suite.buildOutput));
  if (!typed) throw suiteInvalid("wrong-type", "a suite member has the wrong type");
  for (const check of suite.required) {
    if (!isRecord(check)) throw suiteInvalid("wrong-type", "a required check is not an object");
    assertClosedKeys(check, REQUIRED_CHECK_KEYS, [], "a required check");
    if (typeof check.file !== "string" || !isTestPath(check.test)) throw suiteInvalid("wrong-type", "a required check has the wrong type");
  }
  if (!TEST_RUN_KINDS.includes(suite.kind)) throw suiteInvalid("kind-unknown", `the kind ${JSON.stringify(suite.kind)} is not a test-run kind`);
  if (!TEST_RUNNERS.includes(suite.runner)) throw suiteInvalid("runner-unknown", `the runner ${JSON.stringify(suite.runner)} is unknown`);
  const entries = suite.files.length + suite.required.length + (suite.buildOutput?.length ?? 0);
  if (entries > QUALIFICATION_SUITE_MAX_ENTRIES) throw suiteInvalid("too-many-entries", `the suite lists ${entries} entries`);
}

function assertRequiredChecks(files, required) {
  if (required.length === 0) throw suiteInvalid("empty", "required is empty");
  const listed = new Set(files);
  const seen = new Set();
  for (const { file, test } of required) {
    if (!isRelativePath(file)) throw suiteInvalid("path-invalid", `a required check names the path ${JSON.stringify(file)}`);
    if (!listed.has(file)) throw suiteInvalid("required-file-unlisted", `the required file ${file} is not in files`);
    if (seen.has(checkKey(file, test))) throw suiteInvalid("required-duplicated", `the check ${test} in ${file} is listed twice`);
    seen.add(checkKey(file, test));
  }
}

function assertBuild({ build, buildOutput }) {
  if ((build === undefined) !== (buildOutput === undefined)) throw suiteInvalid("build-incomplete", "build and buildOutput come together");
  if (build === undefined) return;
  if (!BUILD_SCRIPT.test(build)) throw suiteInvalid("build-invalid", `build ${JSON.stringify(build)} is not a script name`);
  assertPathList(buildOutput, "buildOutput");
}

/** Parses suite definition bytes. Returns the frozen suite `{kind, runner, files, required[, build, buildOutput]}`.
 * Throws `QualificationEvidenceError` with code `suite_invalid` and a `reason` from `SUITE_INVALID_REASONS`. */
export function parseQualificationSuite(bytes) {
  if (bytes?.byteLength > QUALIFICATION_SUITE_MAX_BYTES) throw suiteInvalid("oversized", `the suite is over ${QUALIFICATION_SUITE_MAX_BYTES} bytes`);
  let suite;
  try {
    suite = admitRawJson(bytes, { maxBytes: QUALIFICATION_SUITE_MAX_BYTES });
  } catch (cause) {
    throw suiteInvalid("not-json", "the suite is not one UTF-8 JSON value without duplicate keys", cause);
  }
  assertSuiteShape(suite);
  assertPathList(suite.files, "files");
  assertRequiredChecks(suite.files, suite.required);
  assertBuild(suite);
  const build = suite.build === undefined ? {} : { build: suite.build, buildOutput: Object.freeze([...suite.buildOutput]) };
  return Object.freeze({
    kind: suite.kind, runner: suite.runner, files: Object.freeze([...suite.files]),
    required: Object.freeze(suite.required.map(({ file, test }) => Object.freeze({ file, test }))), ...build,
  });
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isTestLine = (line) => hasExactKeys(line, TEST_LINE_KEYS) && isRelativePath(line.file) && isTestPath(line.test)
  && OUTCOMES.includes(line.outcome);
const isFileLine = (line) => hasExactKeys(line, FILE_LINE_KEYS) && isRelativePath(line.file)
  && (line.exitCode === null || Number.isSafeInteger(line.exitCode)) && (line.signal === null || typeof line.signal === "string");
const isSummaryLine = (line) => hasExactKeys(line, SUMMARY_LINE_KEYS) && line.schema === QUALIFICATION_TEST_REPORT_SCHEMA
  && hasExactKeys(line.summary, SUMMARY_KEYS) && SUMMARY_KEYS.every((key) => isCount(line.summary[key]));

function reportLines(bytes) {
  const lines = [];
  for (let start = 0; start < bytes.byteLength;) {
    const end = bytes.indexOf(NEWLINE, start);
    try {
      lines.push(admitRawJson(bytes.subarray(start, end)));
    } catch (cause) {
      throw runIncomplete("report-malformed", `line ${lines.length + 1} is not one UTF-8 JSON value`, cause);
    }
    start = end + 1;
  }
  return lines;
}

/** Parses test report bytes. Returns the frozen `{tests: [{file, test, outcome}], files: [{file, exitCode, signal}],
 * summary}`. Throws `QualificationEvidenceError` with code `test_run_incomplete` and reason `report-missing`,
 * `report-oversized`, `report-malformed` or `summary-mismatch`. */
export function parseTestReport(bytes) {
  if (bytes === undefined || bytes === null || bytes.byteLength === 0) throw runIncomplete("report-missing", "there is no report");
  if (bytes.byteLength > QUALIFICATION_TEST_REPORT_MAX_BYTES) throw runIncomplete("report-oversized", `the report is over ${QUALIFICATION_TEST_REPORT_MAX_BYTES} bytes`);
  if (bytes[bytes.byteLength - 1] !== NEWLINE) throw runIncomplete("report-malformed", "the report does not end with a newline");
  const lines = reportLines(bytes);
  const last = lines.pop();
  if (!isSummaryLine(last)) throw runIncomplete("report-malformed", "the last line is not the summary");
  const tests = [];
  const files = [];
  for (const [index, line] of lines.entries()) {
    if (isTestLine(line)) tests.push(Object.freeze({ file: line.file, test: line.test, outcome: line.outcome }));
    else if (isFileLine(line)) files.push(Object.freeze({ file: line.file, exitCode: line.exitCode, signal: line.signal }));
    else throw runIncomplete("report-malformed", `line ${index + 1} is not a test line or a file line`);
  }
  const counted = { files: files.length, tests: tests.length };
  for (const outcome of OUTCOMES) counted[outcome] = tests.filter((line) => line.outcome === outcome).length;
  const differing = SUMMARY_KEYS.find((key) => counted[key] !== last.summary[key]);
  if (differing !== undefined) throw runIncomplete("summary-mismatch", `the summary counts ${last.summary[differing]} ${differing}, the lines ${counted[differing]}`);
  return Object.freeze({ tests: Object.freeze(tests), files: Object.freeze(files), summary: Object.freeze(counted) });
}

function assertFilesExited(suite, report) {
  const listed = new Set(suite.files);
  const fileLines = new Map();
  for (const { file } of report.files) fileLines.set(file, (fileLines.get(file) ?? 0) + 1);
  for (const file of suite.files) {
    const lines = fileLines.get(file) ?? 0;
    if (lines !== 1) throw runIncomplete("file-not-reported", `${file} has ${lines} file lines, not 1`);
  }
  const unclean = report.files.find((line) => listed.has(line.file) && (line.exitCode !== 0 || line.signal !== null));
  if (unclean !== undefined) throw runIncomplete("file-exit-nonzero", `${unclean.file} ended with code ${unclean.exitCode} and signal ${unclean.signal}`);
  const unlisted = [...report.tests, ...report.files].find((line) => !listed.has(line.file));
  if (unlisted !== undefined) throw runIncomplete("file-unlisted", `the report names ${unlisted.file}, which the suite does not list`);
}

function assertRequiredPassed(suite, report) {
  const outcomes = new Map();
  for (const line of report.tests) {
    const key = checkKey(line.file, line.test);
    outcomes.set(key, [...(outcomes.get(key) ?? []), line.outcome]);
  }
  const found = suite.required.map((check) => ({ ...check, outcomes: outcomes.get(checkKey(check.file, check.test)) ?? [] }));
  const missing = found.find((check) => check.outcomes.length === 0);
  if (missing !== undefined) throw runIncomplete("required-missing", `the required check ${missing.test} in ${missing.file} did not run`);
  const repeated = found.find((check) => check.outcomes.length > 1);
  if (repeated !== undefined) throw runIncomplete("required-duplicated", `the required check ${repeated.test} in ${repeated.file} is reported more than once`);
  const notPassed = found.find((check) => check.outcomes[0] !== "passed");
  if (notPassed !== undefined) throw runIncomplete("required-not-passed", `the required check ${notPassed.test} in ${notPassed.file} was ${notPassed.outcomes[0]}`);
}

/** Checks that a test run completed `suite` (as returned by `parseQualificationSuite`): the exit code is 0, the
 * report is complete, no test failed or was cancelled, every listed file exited 0 and no other file appears, and
 * every required check passed exactly once. Returns the frozen `{requiredChecks, passedRequired, summary}`.
 * Throws `QualificationEvidenceError` with code `test_run_incomplete` and the first reason that applies. */
export function assertCompleteTestRun({ suite, reportBytes, exitCode }) {
  if (exitCode !== 0) throw runIncomplete("exit-nonzero", `the run exited with ${JSON.stringify(exitCode)}`);
  const report = parseTestReport(reportBytes);
  const failed = report.tests.find((line) => line.outcome === "failed");
  if (failed !== undefined) throw runIncomplete("test-failed", `${failed.test} in ${failed.file} failed`);
  const cancelled = report.tests.find((line) => line.outcome === "cancelled");
  if (cancelled !== undefined) throw runIncomplete("test-cancelled", `${cancelled.test} in ${cancelled.file} was cancelled`);
  assertFilesExited(suite, report);
  assertRequiredPassed(suite, report);
  const requiredChecks = suite.required.length;
  return Object.freeze({ requiredChecks, passedRequired: requiredChecks, summary: report.summary });
}
