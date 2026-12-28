import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { createEvidencePublisher, resultFileName } from "../../scripts/produce-qualification-manifest.mjs";
import { QUALIFICATION_GRAPH_NAMES, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import { produceQualificationManifestForTests, qualificationGraphIdentities, readFrozenIdentities } from "../../scripts/qualification-producer.mjs";
import { recordTestRunCommand } from "../../scripts/qualification-record-test-run.mjs";
import {
  assertCompleteTestRun, parseQualificationSuite, QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_TEST_REPORT_MAX_BYTES,
} from "../../scripts/qualification-test-run.mjs";
import { publishTestRunFile, TEST_RUNS_DIRECTORY } from "../../scripts/qualification-test-run-files.mjs";
import { main, parseQualificationOptions, QUALIFICATION_COMMANDS } from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet, REQUIRED_TEST_RUN_CHECK, testRunReport, testRunSuite } from "./fixtures/qualification-fixtures.mjs";

const execute = promisify(execFile);
const REPOSITORY = join(import.meta.dirname, "../..");

const EVIDENCE = "/work/evidence";
const RETAINED = `${EVIDENCE}/${TEST_RUNS_DIRECTORY}`;
const SUITE = "/work/suite.json";
const REPORT = "/work/report.jsonl";
const RUN_ID = "run-7";
const TEST_RUN_KINDS = ["r1", "r2", "plugin-regression:http-mcp", "plugin-regression:stdio"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonicalBytes = (value) => Buffer.from(canonicalize(value), "utf8");
const SUITE_BYTES = testRunSuite("r1");
const REPORT_BYTES = testRunReport();
const OTHER_TEST = { file: REQUIRED_TEST_RUN_CHECK.file, test: "group > other check" };
// A complete run of the same suite whose report has other bytes: one more test, skipped.
const SKIPPED_OTHER_REPORT = testRunReport([{ ...REQUIRED_TEST_RUN_CHECK, outcome: "passed" }, { ...OTHER_TEST, outcome: "skipped" }]);
const suiteFile = (bytes) => `${RETAINED}/${sha256(bytes)}.json`;
const reportFile = (bytes) => `${RETAINED}/${sha256(bytes)}.jsonl`;
const runDirectory = (runId = RUN_ID) => `${EVIDENCE}/runs/${runId}`;
const recordPath = (runId = RUN_ID, kind = "r1") => `${runDirectory(runId)}/${resultFileName(kind)}`;

const WRITE_OPERATIONS = new Set(["mkdir", "write", "link", "unlink", "fsync"]);
const isWrite = ({ operation, flags }) => WRITE_OPERATIONS.has(operation) || (operation === "open" && flags === "wx");
const writesOf = (operations) => operations.filter(isWrite);
const refused = (promise) => promise.then((value) => assert.fail(`resolved ${String(value)}`), (error) => error);

// A fresh model holding a frozen set, the suite at SUITE and the report at REPORT (left out when `null`). The operation
// log is empty.
async function modelRun({ suite = SUITE_BYTES, report = REPORT_BYTES } = {}) {
  const model = createEvidenceFsModel();
  const set = await frozenSet({ model });
  if (suite !== null) model.seedFile(SUITE, suite);
  if (report !== null) model.seedFile(REPORT, report);
  model.operations.length = 0;
  return { model, set };
}

const revisionValues = (revisions) => Object.entries(revisions).map(([name, revision]) => `${name}=${revision}`);

function commandArgs(set, { kind = "r1", runId = RUN_ID, exitCode = "0", revisions = revisionValues(set.pluginRevisions) } = {}) {
  return ["record-test-run", "--evidence", set.evidenceDirectory, "--run-id", runId, "--kind", kind, "--suite", SUITE, "--report", REPORT,
    "--exit-code", exitCode, "--provenance", set.provenancePath, "--receipts", set.receiptsDirectory, "--node-record", set.nodeRecordPath,
    ...revisions.flatMap((value) => ["--plugin-revision", value])];
}
const withoutOption = (args, name) => args.filter((token, index) => token !== name && args[index - 1] !== name);

function capture(onWrite = () => {}) {
  const chunks = [];
  return { chunks, write: (text) => { onWrite(); chunks.push(text); return true; } };
}

// Runs `main` over `fs` (by default the model's) with captured standard output and error.
async function runCommand(model, argv, fs = model.fs) {
  const stdout = capture(), stderr = capture();
  const code = await main(argv, { stdout, stderr, fs });
  return { code, stdout: stdout.chunks.join(""), stderr: stderr.chunks.join("") };
}

// Calls the command's own `run` with the options the dispatcher parses from `argv` and resolves the error it throws.
function runError(model, argv, fs = model.fs) {
  const options = parseQualificationOptions(recordTestRunCommand, argv.slice(1));
  return refused(recordTestRunCommand.run(options, { stdout: capture(), stderr: capture(), fs, env: {}, now: () => 0 }));
}

// The refusal `main` wrote: exit 1, nothing on standard output, one JSON line with exactly a code and a message.
function refusalOf(result) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  const lines = result.stderr.split("\n");
  assert.equal(lines.length, 2, result.stderr);
  assert.equal(lines[1], "");
  const line = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(line), ["code", "message"]);
  return line;
}

function expectedRecord(set, { kind = "r1", runId = RUN_ID, suite = SUITE_BYTES, report = REPORT_BYTES } = {}) {
  return { id: `${kind}:${runId}`, kind, status: "passed", authority: "fixture", bindings: set.bindings, evidence: [], cause: null,
    testRun: { suiteSha256: sha256(suite), reportSha256: sha256(report), requiredChecks: 1, passedRequired: 1 } };
}

const expectedLine = (record) => `${JSON.stringify({ kind: record.kind, id: record.id, recordSha256: sha256(canonicalBytes(record)),
  suiteSha256: record.testRun.suiteSha256, reportSha256: record.testRun.reportSha256, requiredChecks: record.testRun.requiredChecks })}\n`;

// The names in `directory` without staging files; none when the directory is missing.
function visibleNames(model, directory) {
  try { return model.listVisible(directory).filter((name) => !name.startsWith(".staging-")); } catch { return []; }
}

// A path with the run's random invocation id taken out of a staging file name, so two runs' operations compare.
const placeOf = (path) => path.replace(/\/\.staging-[0-9a-f-]+-(\d+)$/, "/.staging-$1");
const assertSameOperation = (reached, target, label) =>
  assert.deepEqual({ operation: reached.operation, path: placeOf(reached.path) }, { operation: target.operation, path: placeOf(target.path) }, label);

// Throws `injected` at the operation with index `index` of the next operations of `model` and records it in `reached`.
function failAt(model, index, injected) {
  const reached = {};
  let seen = -1;
  model.intercept = (operation, path) => {
    seen += 1;
    if (seen === index) { Object.assign(reached, { operation, path }); throw injected; }
  };
  return reached;
}

// The operations of one successful run on a fresh model; `firstWrite` is the first `mkdir`, `recordLink` the link of the
// final record name.
async function successfulRunOperations() {
  const { model, set } = await modelRun();
  const result = await runCommand(model, commandArgs(set));
  assert.equal(result.code, 0, result.stderr);
  const operations = model.operations.map(({ operation, path, flags }) => ({ operation, path, flags }));
  const firstWrite = operations.findIndex(({ operation }) => operation === "mkdir");
  const recordLink = operations.findIndex(({ operation, path }) => operation === "link" && path === recordPath());
  assert.ok(firstWrite > 0 && recordLink > firstWrite);
  return { operations, firstWrite, recordLink, line: result.stdout, recordBytes: model.read(recordPath()) };
}

test("record-test-run publishes the suite, then the report, then the run record, and prints one success line after the record is durable", async () => {
  const { model, set } = await modelRun();
  let printedAt;
  const stdout = capture(() => { printedAt = model.operations.length; }), stderr = capture();
  assert.equal(await main(commandArgs(set), { stdout, stderr, fs: model.fs }), 0, stderr.chunks.join(""));
  const record = expectedRecord(set);
  assert.deepEqual(stdout.chunks, [expectedLine(record)]);
  assert.deepEqual(Object.keys(JSON.parse(stdout.chunks[0])), ["kind", "id", "recordSha256", "suiteSha256", "reportSha256", "requiredChecks"]);
  assert.deepEqual(model.readDurable(recordPath()), canonicalBytes(record));
  assert.deepEqual(model.readDurable(suiteFile(SUITE_BYTES)), SUITE_BYTES);
  assert.deepEqual(model.readDurable(reportFile(REPORT_BYTES)), REPORT_BYTES);

  const operations = model.operations;
  assert.deepEqual(writesOf(operations)[0], { operation: "mkdir", path: EVIDENCE });
  let position = 0;
  const next = (label, matches) => {
    const index = operations.findIndex((entry, at) => at >= position && matches(entry));
    assert.ok(index !== -1, label);
    position = index + 1;
    return operations[index];
  };
  for (const [directory, finalPath] of [[RETAINED, suiteFile(SUITE_BYTES)], [RETAINED, reportFile(REPORT_BYTES)], [runDirectory(), recordPath()]]) {
    const staged = next(`${finalPath} staged`, ({ operation, flags, path }) => operation === "open" && flags === "wx" && path.startsWith(`${directory}/.staging-`)).path;
    next(`${finalPath} written`, ({ operation, path }) => operation === "write" && path === staged);
    next(`${finalPath} synchronized`, ({ operation, path }) => operation === "fsync" && path === staged);
    next(`${finalPath} linked`, ({ operation, path, existing }) => operation === "link" && path === finalPath && existing === staged);
    next(`${directory} opened`, ({ operation, flags, path }) => operation === "open" && flags === "r" && path === directory);
    next(`${directory} synchronized`, ({ operation, path }) => operation === "fsync" && path === directory);
  }
  assert.ok(printedAt >= position, "the line is printed after the record's directory is synchronized");
  assert.equal(printedAt, operations.length);
});

const USAGE_CASES = [
  ...["plugin-regression:stdio", "two-process-run", "R1"].map((kind) => [`kind ${kind}`, { kind }]),
  ...[".", "..", "a".repeat(65), "a/b", "a b"].map((runId) => [`run id ${runId}`, { runId }]),
  ...["1.5", "abc", "007", "-0", "12345678901"].map((exitCode) => [`exit code ${exitCode}`, { exitCode }]),
  ...[["http-mcp=zz"], [`http-mcp=${"A".repeat(40)}`], [`http-mcp=${"a".repeat(39)}`], [`http-mcp=${"a".repeat(41)}`], ["http-mcp"],
    [`stdio=${"b".repeat(40)}`, `stdio=${"c".repeat(40)}`]].map((revisions) => [`revisions ${revisions.join(" ")}`, { revisions }]),
];

test("record-test-run refuses a bad kind, run id, exit code or plugin revision with the usage text and 2, reading nothing", async () => {
  const { model, set } = await modelRun();
  for (const [label, change] of USAGE_CASES) {
    const result = await runCommand(model, commandArgs(set, change));
    assert.equal(result.code, 2, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, "", label);
    const [message, usage, end] = result.stderr.split("\n");
    assert.ok(message.length > 0, label);
    assert.throws(() => JSON.parse(message), SyntaxError, label);
    assert.equal(usage, `usage: ${QUALIFICATION_COMMANDS["record-test-run"].usage}`, label);
    assert.equal(end, "", label);
    assert.deepEqual(model.operations, [], label);
  }
});

test("record-test-run is in the command table and the dispatcher hands it every option, with plugin revisions in argument order", async () => {
  const entry = QUALIFICATION_COMMANDS["record-test-run"];
  assert.equal(entry, recordTestRunCommand);
  assert.deepEqual(entry.options, {
    required: ["evidence", "run-id", "kind", "suite", "report", "exit-code", "provenance", "receipts", "node-record", "plugin-revision"],
    optional: [], repeatable: ["plugin-revision"],
  });
  const { model, set } = await modelRun();
  const args = commandArgs(set, { revisions: revisionValues(set.pluginRevisions).reverse() });
  const result = await runCommand(model, args);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(model.read(recordPath())).bindings.pluginRevisions, set.pluginRevisions);

  const fresh = await modelRun();
  const refusedArgs = [
    ["an unknown option", [...args, "--bogus", "x"]],
    ["an authority option", [...args, "--authority", "production"]],
    ["a second run id", [...args, "--run-id", "other"]],
    ["a missing value", [...args, "--kind"]],
    ["a missing required option", withoutOption(args, "--receipts")],
    ["an unknown plugin", [...args, "--plugin-revision", `nope=${"c".repeat(40)}`]],
  ];
  for (const [label, argv] of refusedArgs) {
    const refusal = await runCommand(fresh.model, argv);
    assert.equal(refusal.code, 2, `${label}: ${refusal.stderr}`);
    assert.equal(refusal.stdout, "", label);
    assert.ok(refusal.stderr.includes(entry.usage), `${label}: ${refusal.stderr}`);
    assert.deepEqual(fresh.model.operations, [], label);
  }
});

const reportWith = (outcome) => testRunReport([{ ...REQUIRED_TEST_RUN_CHECK, outcome }]);
const INCOMPLETE_RUNS = [
  ["a missing report", null, "0", "report-missing"],
  ["an empty report", Buffer.alloc(0), "0", "report-missing"],
  ["a truncated report", REPORT_BYTES.subarray(0, REPORT_BYTES.length - 10), "0", "report-malformed"],
  ["a failed required test", reportWith("failed"), "0", "test-failed"],
  ["a cancelled test", testRunReport([{ ...REQUIRED_TEST_RUN_CHECK, outcome: "passed" }, { ...OTHER_TEST, outcome: "cancelled" }]), "0", "test-cancelled"],
  ["an absent required check", testRunReport([{ ...OTHER_TEST, outcome: "passed" }]), "0", "required-missing"],
  ["a skipped required check", reportWith("skipped"), "0", "required-not-passed"],
  ["a todo required check", reportWith("todo"), "0", "required-not-passed"],
  ["a runner exit code of 1", REPORT_BYTES, "1", "exit-nonzero"],
];

// Asserts that the run wrote nothing and left no retained file or record.
function assertNothingWritten(model, label) {
  assert.deepEqual(writesOf(model.operations), [], label);
  assert.ok(!model.listVisible(EVIDENCE).includes("runs"), label);
  assert.ok(!model.listVisible(EVIDENCE).includes(TEST_RUNS_DIRECTORY), label);
}

test("record-test-run refuses each incomplete report with its own reason, writes nothing and prints one line with a code and a message", async () => {
  for (const [label, report, exitCode, reason] of INCOMPLETE_RUNS) {
    const printed = await modelRun({ report });
    const line = refusalOf(await runCommand(printed.model, commandArgs(printed.set, { exitCode })));
    assert.equal(line.code, "test_run_incomplete", label);
    assert.ok(line.message.includes(reason), `${label}: ${line.message}`);
    assertNothingWritten(printed.model, label);

    const thrown = await modelRun({ report });
    const error = await runError(thrown.model, commandArgs(thrown.set, { exitCode }));
    assert.equal(error.code, "test_run_incomplete", label);
    assert.equal(error.reason, reason, label);
    assertNothingWritten(thrown.model, label);
  }
});

test("record-test-run reads the suite and the report with one byte more than their limits and maps an unreadable file to its own refusal with the read error as cause", async () => {
  const { model, set } = await modelRun();
  assert.equal((await runCommand(model, commandArgs(set))).code, 0);
  const limits = model.operations.filter(({ operation, path }) => operation === "readFile" && (path === SUITE || path === REPORT)).map(({ path, limit }) => [path, limit]);
  assert.deepEqual(limits, [[SUITE, QUALIFICATION_SUITE_MAX_BYTES + 1], [REPORT, QUALIFICATION_TEST_REPORT_MAX_BYTES + 1]]);

  const oversized = await modelRun({ suite: Buffer.alloc(QUALIFICATION_SUITE_MAX_BYTES + 1, 0x20) });
  const tooLarge = await runError(oversized.model, commandArgs(oversized.set));
  assert.equal(tooLarge.code, "suite_invalid");
  assert.equal(tooLarge.reason, "oversized");
  assertNothingWritten(oversized.model, "oversized suite");

  const unreadable = [
    ["a missing report", { report: null }, () => {}, "test_run_incomplete", "report-missing"],
    ["a directory in place of the report", { report: null }, (target) => target.seedDirectory(REPORT), "test_run_incomplete", "report-missing"],
    ["a missing suite", { suite: null }, () => {}, "suite_invalid", "not-json"],
  ];
  for (const [label, files, prepare, code, reason] of unreadable) {
    const run = await modelRun(files);
    prepare(run.model);
    const readErrors = [];
    const fs = { ...run.model.fs, readFile: (path, limit) => run.model.fs.readFile(path, limit).catch((error) => { readErrors.push(error); throw error; }) };
    const error = await runError(run.model, commandArgs(run.set), fs);
    assert.equal(error.code, code, label);
    assert.equal(error.reason, reason, label);
    assert.equal(readErrors.length, 1, label);
    assert.equal(error.cause, readErrors[0], label);
    assertNothingWritten(run.model, label);
  }
});

test("record-test-run refuses a suite whose kind differs from --kind and publishes nothing", async () => {
  const printed = await modelRun();
  const line = refusalOf(await runCommand(printed.model, commandArgs(printed.set, { kind: "r2" })));
  assert.equal(line.code, "test_run_incomplete");
  assert.ok(line.message.includes("suite-kind-mismatch"), line.message);
  assertNothingWritten(printed.model, "printed");

  const thrown = await modelRun();
  const error = await runError(thrown.model, commandArgs(thrown.set, { kind: "r2" }));
  assert.equal(error.reason, "suite-kind-mismatch");
  assertNothingWritten(thrown.model, "thrown");
});

test("record-test-run refuses a suite or report that claims production authority and always writes fixture authority", async () => {
  const suite = Buffer.from(JSON.stringify({ ...JSON.parse(SUITE_BYTES), authority: "production" }));
  const report = testRunReport([{ ...REQUIRED_TEST_RUN_CHECK, outcome: "passed", authority: "production" }]);
  for (const [label, files, code, reason] of [["suite", { suite }, "suite_invalid", "unknown-key"], ["report", { report }, "test_run_incomplete", "report-malformed"]]) {
    const run = await modelRun(files);
    const error = await runError(run.model, commandArgs(run.set));
    assert.equal(error.code, code, label);
    assert.equal(error.reason, reason, label);
    assertNothingWritten(run.model, label);
  }
  const { model, set } = await modelRun();
  assert.equal((await runCommand(model, commandArgs(set))).code, 0);
  assert.equal(JSON.parse(model.read(recordPath())).authority, "fixture");
});

test("record-test-run refuses a failing file operation while publishing with the original cause and no success line, and a failure after the record link is completed by a rerun", async () => {
  const { operations, firstWrite, recordLink, line, recordBytes } = await successfulRunOperations();
  assert.deepEqual(writesOf(operations.slice(0, firstWrite)), [], "only reads come before the first mkdir");
  const SYNC = (operation, flags) => operation === "fsync" || (operation === "open" && flags === "r");

  for (let index = firstWrite; index < operations.length; index += 1) {
    const target = operations[index];
    const label = `operation ${index}: ${target.operation} ${target.path}`;
    const injected = new Error("injected file operation failure");

    const thrown = await modelRun();
    const thrownReached = failAt(thrown.model, index, injected);
    const printed = await modelRun();
    const reached = failAt(printed.model, index, injected);
    const result = await runCommand(printed.model, commandArgs(printed.set));
    assertSameOperation(reached, target, label);

    if (target.operation === "unlink") {
      const name = reached.path.split("/").at(-1);
      assert.ok(name.startsWith(".staging-"), label);
      assert.equal(result.code, 0, `${label}: ${result.stderr}`);
      assert.equal(result.stdout, line, label);
      assert.ok(printed.model.listVisible(reached.path.slice(0, reached.path.lastIndexOf("/"))).includes(name), `${label}: the staging file is left`);
      continue;
    }
    const code = SYNC(target.operation, target.flags) ? "evidence_sync_failed" : "evidence_write_failed";
    assert.equal(refusalOf(result).code, code, label);
    const error = await runError(thrown.model, commandArgs(thrown.set));
    assertSameOperation(thrownReached, target, label);
    assert.equal(error.code, code, label);
    assert.equal(error.cause, injected, label);

    if (index <= recordLink) {
      assert.ok(!visibleNames(printed.model, runDirectory()).includes("r1.json"), label);
      continue;
    }
    assert.equal(code, "evidence_sync_failed", label);
    assert.deepEqual(printed.model.read(recordPath()), recordBytes, label);
    printed.model.intercept = undefined;
    printed.model.operations.length = 0;
    const rerun = await runCommand(printed.model, commandArgs(printed.set));
    assert.equal(rerun.stdout, line, `${label}: ${rerun.stderr}`);
    assert.ok(printed.model.operations.some(({ operation, path }) => operation === "fsync" && path === runDirectory()), label);
  }
});

test("record-test-run refuses a failing read of any input with that read's own refusal and writes nothing", async () => {
  const { operations, firstWrite } = await successfulRunOperations();
  for (let index = 0; index < firstWrite; index += 1) {
    const target = operations[index];
    const label = `operation ${index}: ${target.operation} ${target.path}`;
    const injected = new Error("injected read failure");

    const printed = await modelRun();
    failAt(printed.model, index, injected);
    const result = await runCommand(printed.model, commandArgs(printed.set));
    assert.equal(result.code, 1, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, "", label);
    assert.deepEqual(writesOf(printed.model.operations), [], label);

    const thrown = await modelRun();
    const reached = failAt(thrown.model, index, injected);
    const error = await runError(thrown.model, commandArgs(thrown.set));
    assertSameOperation(reached, target, label);
    assert.ok(!["evidence_write_failed", "evidence_sync_failed"].includes(error.code), label);
    if (target.path === SUITE || target.path === REPORT) {
      assert.deepEqual([error.code, error.reason], target.path === SUITE ? ["suite_invalid", "not-json"] : ["test_run_incomplete", "report-missing"], label);
      assert.equal(error.cause, injected, label);
      continue;
    }
    // The same failing operation (name, path and occurrence) under a direct call of the readers.
    const occurrence = operations.slice(0, index).filter(({ operation, path }) => operation === target.operation && path === target.path).length;
    const direct = await modelRun();
    let seen = -1;
    direct.model.intercept = (operation, path) => {
      if (operation === target.operation && path === target.path && (seen += 1) === occurrence) throw injected;
    };
    const readerError = await refused((async () => {
      const identities = await readFrozenIdentities(direct.set, direct.model.fs);
      await qualificationGraphIdentities({ provenance: identities.provenance, receiptsDirectory: direct.set.receiptsDirectory, evidenceDirectory: direct.set.evidenceDirectory }, direct.model.fs);
    })());
    assert.equal(error.code, readerError.code, label);
  }
});

test("a record-test-run killed after the suite and report are published and before the record is written completes on rerun with the same retained files", async () => {
  const { operations, line, recordBytes } = await successfulRunOperations();
  const firstRecordOperation = operations.findLastIndex(({ path }) => path.startsWith(RETAINED)) + 1;
  assert.deepEqual(operations[firstRecordOperation], { operation: "mkdir", path: EVIDENCE, flags: undefined });

  const { model, set } = await modelRun();
  let seen = -1;
  model.intercept = () => { seen += 1; if (seen === firstRecordOperation) throw model.kill(); };
  const killed = await runCommand(model, commandArgs(set));
  assert.equal(killed.stdout, "");
  model.restart();
  model.intercept = undefined;
  assert.deepEqual(model.readDurable(suiteFile(SUITE_BYTES)), SUITE_BYTES);
  assert.deepEqual(model.readDurable(reportFile(REPORT_BYTES)), REPORT_BYTES);
  assert.deepEqual(visibleNames(model, runDirectory()), []);

  const rerun = await runCommand(model, commandArgs(set));
  assert.equal(rerun.stdout, line, rerun.stderr);
  assert.deepEqual(model.readDurable(suiteFile(SUITE_BYTES)), SUITE_BYTES);
  assert.deepEqual(model.readDurable(reportFile(REPORT_BYTES)), REPORT_BYTES);
  assert.deepEqual(model.readDurable(recordPath()), recordBytes);
});

test("a record-test-run cut at every file operation, by process death and by power loss, leaves no partial file and the rerun completes and prints the line once", async () => {
  const { operations, line, recordBytes } = await successfulRunOperations();
  let filesWithoutRecord = 0;
  for (let cut = 1; cut <= operations.length; cut += 1) {
    for (const lostPower of [false, true]) {
      const label = `cut ${cut}, ${lostPower ? "power loss" : "process death"}`;
      const { model, set } = await modelRun();
      let seen = 0;
      model.intercept = () => { seen += 1; if (seen === cut) throw model.kill(); };
      const killed = await runCommand(model, commandArgs(set));
      if (lostPower) model.powerLoss(); else model.restart();
      model.intercept = undefined;

      // Only a cut at the last operation, the removal of the record's staging file, lets the cut run finish and print.
      assert.equal(killed.stdout, cut === operations.length ? line : "", label);
      const retained = visibleNames(model, RETAINED);
      for (const name of retained) assert.equal(name.slice(0, 64), sha256(model.read(`${RETAINED}/${name}`)), `${label}: no partial ${name}`);
      const records = visibleNames(model, runDirectory());
      for (const name of records) assert.deepEqual(model.read(`${runDirectory()}/${name}`), recordBytes, `${label}: no partial record`);
      if (retained.length === 2 && records.length === 0) filesWithoutRecord += 1;

      const rerun = await runCommand(model, commandArgs(set));
      assert.equal(rerun.stdout, line, `${label}: ${rerun.stderr}`);
      assert.deepEqual(model.readDurable(recordPath()), recordBytes, label);
      assert.deepEqual(model.readDurable(suiteFile(SUITE_BYTES)), SUITE_BYTES, label);
      assert.deepEqual(model.readDurable(reportFile(REPORT_BYTES)), REPORT_BYTES, label);
    }
  }
  assert.ok(filesWithoutRecord > 0, "some cut leaves both retained files without a record");
});

test("running record-test-run again with the same inputs and run id is a repeat that prints the same line", async () => {
  const { model, set } = await modelRun();
  const first = await runCommand(model, commandArgs(set));
  assert.equal(first.code, 0, first.stderr);
  const recordBytes = model.read(recordPath());
  const names = [visibleNames(model, RETAINED), visibleNames(model, runDirectory())];

  const second = await runCommand(model, commandArgs(set));
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
  assert.deepEqual(model.read(recordPath()), recordBytes);
  assert.deepEqual(model.read(suiteFile(SUITE_BYTES)), SUITE_BYTES);
  assert.deepEqual(model.read(reportFile(REPORT_BYTES)), REPORT_BYTES);
  assert.deepEqual([visibleNames(model, RETAINED), visibleNames(model, runDirectory())], names);
});

test("record-test-run with the same run id and different content refuses with run_record_conflict and keeps the first record", async () => {
  const { model, set } = await modelRun();
  assert.equal((await runCommand(model, commandArgs(set))).code, 0);
  const firstRecord = model.read(recordPath());
  const reorderedSuite = Buffer.from(JSON.stringify({ runner: "node-test", kind: "r1", files: [REQUIRED_TEST_RUN_CHECK.file], required: [REQUIRED_TEST_RUN_CHECK] }));
  const otherRevisions = [`http-mcp=${set.pluginRevisions["http-mcp"]}`, `stdio=${"c".repeat(40)}`];
  const changes = [
    ["a changed report", () => model.seedFile(REPORT, SKIPPED_OTHER_REPORT), {}],
    ["a changed suite", () => { model.seedFile(REPORT, REPORT_BYTES); model.seedFile(SUITE, reorderedSuite); }, {}],
    ["a changed plugin revision", () => model.seedFile(SUITE, SUITE_BYTES), { revisions: otherRevisions }],
  ];
  for (const [label, change, options] of changes) {
    change();
    const line = refusalOf(await runCommand(model, commandArgs(set, options)));
    assert.equal(line.code, "run_record_conflict", label);
    assert.deepEqual(model.read(recordPath()), firstRecord, label);
  }

  const fresh = await runCommand(model, commandArgs(set, { runId: "run-8", revisions: otherRevisions }));
  assert.equal(fresh.code, 0, fresh.stderr);
  const freshRecord = JSON.parse(model.read(recordPath("run-8")));
  assert.equal(freshRecord.bindings.pluginRevisions.stdio, "c".repeat(40));
  assert.equal(fresh.stdout, expectedLine(freshRecord));

  const retained = visibleNames(model, RETAINED);
  assert.ok(retained.includes(`${sha256(SKIPPED_OTHER_REPORT)}.jsonl`));
  assert.ok(retained.includes(`${sha256(reorderedSuite)}.json`));
  for (const record of [JSON.parse(firstRecord), freshRecord]) {
    assert.notEqual(record.testRun.reportSha256, sha256(SKIPPED_OTHER_REPORT));
    assert.notEqual(record.testRun.suiteSha256, sha256(reorderedSuite));
  }
});

test("record-test-run records the frozen source, the five archives, all nine graph identities, both plugin revisions and the node record digest", async () => {
  const { model, set } = await modelRun();
  assert.equal((await runCommand(model, commandArgs(set))).code, 0);
  const record = JSON.parse(model.read(recordPath()));
  const provenance = JSON.parse(model.read(set.provenancePath));
  assert.equal(record.kind, "r1");
  assert.equal(record.bindings.sourceCommit, provenance.source.commit);
  assert.deepEqual(record.bindings.archives, Object.entries(provenance.packages).map(([name, { integrity }]) => ({ name, version: provenance.version, integrity })));
  // The record is canonical JSON, so its keys are sorted.
  assert.deepEqual(Object.keys(record.bindings.graphs), [...QUALIFICATION_GRAPH_NAMES].sort());
  const graphs = await qualificationGraphIdentities({ provenance, receiptsDirectory: set.receiptsDirectory, evidenceDirectory: set.evidenceDirectory }, model.fs);
  assert.deepEqual(record.bindings.graphs, graphs);
  assert.deepEqual(record.bindings.pluginRevisions, set.pluginRevisions);
  assert.equal(record.bindings.nodeRecordSha256, JSON.parse(model.read(set.nodeRecordPath)).liveProof.evidenceDigest);
});

// Retains a complete one-file suite and report for each test-run kind and points each staged result at them, as the
// producer's default re-check needs. The operation log is cleared.
async function retainStagedTestRuns(model, set) {
  const publisher = createEvidencePublisher(model.fs, "retain");
  for (const kind of TEST_RUN_KINDS) {
    const suiteBytes = testRunSuite(kind), reportBytes = testRunReport();
    const { requiredChecks, passedRequired } = assertCompleteTestRun({ suite: parseQualificationSuite(suiteBytes), reportBytes, exitCode: 0 });
    const suite = await publishTestRunFile(publisher, set.evidenceDirectory, suiteBytes, ".json");
    const report = await publishTestRunFile(publisher, set.evidenceDirectory, reportBytes, ".jsonl");
    const path = `${set.evidenceDirectory}/results/${resultFileName(kind)}`;
    const record = JSON.parse(model.read(path));
    model.seedFile(path, canonicalBytes({ ...record, testRun: { suiteSha256: suite.sha256, reportSha256: report.sha256, requiredChecks, passedRequired } }));
  }
  model.operations.length = 0;
}

// A fresh model with every staged test run retained, where the command recorded an r1 run whose report differs from the
// staged ones, and `results/r1.json` holds the command's record bytes, or the canonical bytes of `change(record)`.
async function commandRecordStaged(change) {
  const { model, set } = await modelRun({ report: SKIPPED_OTHER_REPORT });
  await retainStagedTestRuns(model, set);
  const result = await runCommand(model, commandArgs(set));
  assert.equal(result.code, 0, result.stderr);
  const published = model.read(recordPath());
  const record = JSON.parse(published);
  model.seedFile(`${set.evidenceDirectory}/results/r1.json`, change === undefined ? published : canonicalBytes(change(structuredClone(record))));
  model.operations.length = 0;
  return { model, set, record };
}

const produce = (model, set) => produceQualificationManifestForTests(set, { fs: model.fs, invocationId: "producer" });
const asProduction = (record) => ({ ...record, authority: "production" });

test("a record written by record-test-run reaches the producer: unchanged it is refused as fixture authority, and with its authority label raised inside the test it is admitted with all nine graph claims", async () => {
  const control = await modelRun();
  await retainStagedTestRuns(control.model, control.set);
  assert.equal((await produce(control.model, control.set)).outcome, "created");

  const unchanged = await commandRecordStaged();
  const authority = await refused(produce(unchanged.model, unchanged.set));
  assert.equal(authority.code, "result_authority_refused");
  assert.ok(!unchanged.model.operations.some(({ path }) => path.startsWith(`${RETAINED}/`)), "the re-check is not reached");
  assert.deepEqual(writesOf(unchanged.model.operations), []);

  const relabelled = await commandRecordStaged(asProduction);
  const produced = await produce(relabelled.model, relabelled.set);
  assert.equal(produced.outcome, "created");
  const { testRun } = relabelled.record;
  const reads = relabelled.model.operations.filter(({ operation }) => operation === "readFile").map(({ path }) => path);
  assert.ok(reads.includes(`${RETAINED}/${testRun.suiteSha256}.json`) && reads.includes(`${RETAINED}/${testRun.reportSha256}.jsonl`));
  const manifest = validateQualificationManifest(relabelled.model.read(produced.manifestPath));
  const entry = manifest.results.find(({ record }) => record.kind === "r1");
  assert.equal(entry.record.id, `r1:${RUN_ID}`);
  assert.equal(canonicalize(entry.record.bindings), canonicalize(relabelled.record.bindings));
});

test("a record written by record-test-run with one graph claim removed is refused by the producer as incomplete before any write", async () => {
  const control = await commandRecordStaged(asProduction);
  assert.equal((await produce(control.model, control.set)).outcome, "created");

  const { model, set } = await commandRecordStaged((record) => {
    delete record.bindings.graphs["plugin:stdio"];
    return asProduction(record);
  });
  const results = `${set.evidenceDirectory}/results`;
  const staged = model.listVisible(results).map((name) => [name, model.read(`${results}/${name}`)]);
  const error = await refused(produce(model, set));
  assert.equal(error.code, "result_graph_incomplete");
  assert.deepEqual(writesOf(model.operations), []);
  assert.deepEqual(model.listVisible(results).map((name) => [name, model.read(`${results}/${name}`)]), staged);
});

test("the record-test-run module statically imports only built-in modules and the publication module", async () => {
  const source = readFileSync(join(REPOSITORY, "scripts/qualification-record-test-run.mjs"), "utf8");
  const specifiers = [...source.matchAll(/^(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)"|^import\s+"([^"]+)"/gm)].map(([, from, bare]) => from ?? bare);
  assert.deepEqual(specifiers.sort(), ["./produce-qualification-manifest.mjs", "node:path"]);
  const failure = await execute(process.execPath, ["scripts/run-qualification.mjs", "record-test-run", "--bogus", "x"], { cwd: REPOSITORY }).then(
    () => assert.fail("the runner should exit 2"), (error) => error);
  assert.equal(failure.code, 2, failure.stderr);
  assert.ok(failure.stderr.includes(QUALIFICATION_COMMANDS["record-test-run"].usage), failure.stderr);
});

test("no workflow runs record-test-run and no release policy entry packs its script", () => {
  const workflows = join(REPOSITORY, ".github/workflows");
  for (const entry of readdirSync(workflows, { withFileTypes: true }).filter((item) => item.isFile())) {
    assert.ok(!readFileSync(join(workflows, entry.name), "utf8").includes("record-test-run"), entry.name);
  }
  const policy = JSON.parse(readFileSync(join(REPOSITORY, "scripts/release-policy.json"), "utf8"));
  for (const { name, allow } of policy.packages) assert.deepEqual(allow.filter((path) => path.startsWith("scripts/")), [], name);
});

test("record-test-run publishes a complete r2 run with its own retained suite and report", async () => {
  const suite = testRunSuite("r2");
  const { model, set } = await modelRun({ suite });
  const result = await runCommand(model, commandArgs(set, { kind: "r2", runId: "run-r2" }));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  const expected = expectedRecord(set, { kind: "r2", runId: "run-r2", suite });
  assert.equal(result.stdout, expectedLine(expected));
  const line = JSON.parse(result.stdout);
  assert.deepEqual([line.kind, line.id], ["r2", "r2:run-r2"]);
  assert.deepEqual(JSON.parse(model.readDurable(recordPath("run-r2", "r2"))), expected);
  const checked = assertCompleteTestRun({ suite: parseQualificationSuite(suite), reportBytes: REPORT_BYTES, exitCode: 0 });
  assert.equal(line.requiredChecks, checked.requiredChecks);
  assert.deepEqual(model.readDurable(suiteFile(suite)), suite);
  assert.deepEqual(model.readDurable(reportFile(REPORT_BYTES)), REPORT_BYTES);
  assert.deepEqual(visibleNames(model, runDirectory("run-r2")), ["r2.json"]);
});

test("record-test-run reports an existing-file read fault on a repeat and keeps the first record", async (t) => {
  const probe = await modelRun();
  const first = await runCommand(probe.model, commandArgs(probe.set));
  assert.equal(first.code, 0, first.stderr);
  const recordBytes = probe.model.read(recordPath());
  probe.model.operations.length = 0;
  assert.equal((await runCommand(probe.model, commandArgs(probe.set))).stdout, first.stdout);
  const finals = [suiteFile(SUITE_BYTES), reportFile(REPORT_BYTES), recordPath()];
  const reads = probe.model.operations.map((entry, index) => ({ ...entry, index }))
    .filter(({ operation, path }) => operation === "readFile" && finals.includes(path));
  assert.deepEqual(reads.map(({ path }) => path), finals);
  for (const { index, path } of reads) {
    assert.deepEqual(probe.model.operations[index - 1], { operation: "link", path, existing: probe.model.operations[index - 1].existing });
    t.diagnostic(`repeat operation ${index} of ${probe.model.operations.length}: readFile ${path}`);
  }

  // A model where one run has been published; its operation log is empty.
  const published = async () => {
    const run = await modelRun();
    assert.equal((await runCommand(run.model, commandArgs(run.set))).code, 0);
    run.model.operations.length = 0;
    return run;
  };
  for (const { index, path } of reads) {
    const injected = new Error("injected existing-file read failure");
    const printed = await published();
    const reached = failAt(printed.model, index, injected);
    assert.equal(refusalOf(await runCommand(printed.model, commandArgs(printed.set))).code, "evidence_write_failed", path);
    assert.deepEqual(reached, { operation: "readFile", path });
    assert.deepEqual(printed.model.read(recordPath()), recordBytes, path);

    const thrown = await published();
    failAt(thrown.model, index, injected);
    const error = await runError(thrown.model, commandArgs(thrown.set));
    assert.equal(error.code, "evidence_write_failed", path);
    assert.equal(error.cause, injected, path);

    const names = [visibleNames(printed.model, RETAINED), visibleNames(printed.model, runDirectory())];
    printed.model.intercept = undefined;
    assert.equal((await runCommand(printed.model, commandArgs(printed.set))).stdout, first.stdout, path);
    assert.deepEqual([visibleNames(printed.model, RETAINED), visibleNames(printed.model, runDirectory())], names, path);
    assert.deepEqual(printed.model.read(recordPath()), recordBytes, path);
  }
});
