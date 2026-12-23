import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEvidencePublisher, nodeEvidenceFs, QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import {
  QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_TEST_REPORT_MAX_BYTES, TEST_RUN_INCOMPLETE_REASONS, TEST_RUN_KINDS,
} from "../../scripts/qualification-test-run.mjs";
import { publishTestRunFile, readTestRunFile, recheckTestRunRecord, TEST_RUNS_DIRECTORY } from "../../scripts/qualification-test-run-files.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { REQUIRED_TEST_RUN_CHECK, testRunReport, testRunSuite } from "./fixtures/qualification-fixtures.mjs";

const MODULE_PATH = join(import.meta.dirname, "../../scripts/qualification-test-run-files.mjs");
const EVIDENCE = "/work/evidence";
const RETAINED = `${EVIDENCE}/${TEST_RUNS_DIRECTORY}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const withOutcome = (outcome) => [{ ...REQUIRED_TEST_RUN_CHECK, outcome }];
const operationNames = (model) => model.operations.map(({ operation }) => operation);

const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
function realEvidenceDirectory() {
  const parent = mkdtempSync(join(tmpdir(), "dacs-test-runs-"));
  scratch.push(parent);
  return join(parent, "evidence");
}

function modelWithParent() {
  const model = createEvidenceFsModel();
  model.seedDirectory("/work");
  return model;
}

const publish = (model, bytes, extension, invocation = "test") =>
  publishTestRunFile(createEvidencePublisher(model.fs, invocation), EVIDENCE, bytes, extension);

// A model holding the retained suite and report of a recorded `kind` run, and the record naming them; the operation log is cleared.
async function retainedRun(kind, { suite = testRunSuite(kind), report = testRunReport() } = {}) {
  const model = modelWithParent();
  const suiteFile = await publish(model, suite, ".json");
  const reportFile = await publish(model, report, ".jsonl");
  const record = {
    id: `${kind}:run-1`, kind, status: "passed", authority: "production",
    testRun: { suiteSha256: suiteFile.sha256, reportSha256: reportFile.sha256, requiredChecks: 1, passedRequired: 1 },
  };
  model.operations.length = 0;
  return { model, record, suiteFile, reportFile };
}

async function refusal(promise) {
  return promise.then(() => assert.fail("expected the call to refuse"), (error) => error);
}

async function assertIncomplete(promise, reason) {
  const error = await refusal(promise);
  assert.ok(error instanceof QualificationEvidenceError, String(error));
  assert.equal(error.code, "test_run_incomplete", error.message);
  assert.equal(error.reason, reason, error.message);
  assert.ok(TEST_RUN_INCOMPLETE_REASONS.includes(reason), `${reason} is in the closed reason set`);
  return error;
}

const REPORT_FAULTS = [
  ["empty report", () => Buffer.alloc(0), "report-missing"],
  ["truncated report", () => testRunReport().subarray(0, -12), "report-malformed"],
  ["required check that failed", () => testRunReport(withOutcome("failed")), "test-failed"],
  ["required check that was cancelled", () => testRunReport(withOutcome("cancelled")), "test-cancelled"],
  ["required check that is absent", () => testRunReport([]), "required-missing"],
  ["required check that was skipped", () => testRunReport(withOutcome("skipped")), "required-not-passed"],
  ["required check left todo", () => testRunReport(withOutcome("todo")), "required-not-passed"],
];
const FILE_FAULTS = [
  ["report changed after the record was made", (model, run) => model.seedFile(run.reportFile.path, testRunReport(withOutcome("skipped"))), "retained-file-digest-mismatch"],
  ["suite changed after the record was made", (model, run) => model.seedFile(run.suiteFile.path, Buffer.concat([model.read(run.suiteFile.path), Buffer.from(" ")])), "retained-file-digest-mismatch"],
  ["report file that is absent", (model, run) => { run.record.testRun.reportSha256 = sha256("a report never retained"); }, "retained-file-missing"],
];

for (const kind of TEST_RUN_KINDS) {
  for (const [fault, report, reason] of REPORT_FAULTS) {
    test(`the re-check of a ${kind} record refuses a ${fault} as ${reason}`, async () => {
      const { model, record } = await retainedRun(kind, { report: report() });
      await assertIncomplete(recheckTestRunRecord(kind, record, EVIDENCE, model.fs), reason);
    });
  }
  for (const [fault, change, reason] of FILE_FAULTS) {
    test(`the re-check of a ${kind} record refuses a ${fault} as ${reason}`, async () => {
      const run = await retainedRun(kind);
      change(run.model, run);
      await assertIncomplete(recheckTestRunRecord(kind, run.record, EVIDENCE, run.model.fs), reason);
    });
  }

  test(`a complete retained run passes the re-check for ${kind} and the re-check writes nothing`, async () => {
    const { model, record } = await retainedRun(kind);
    assert.equal(await recheckTestRunRecord(kind, record, EVIDENCE, model.fs), undefined);
    assert.deepEqual(operationNames(model), ["readFile", "readFile"]);
  });
}

test("a published suite and report are read back whole by their digest", async () => {
  const model = modelWithParent();
  const suite = testRunSuite("r1");
  const report = testRunReport();
  const suiteFile = await publish(model, suite, ".json");
  const reportFile = await publish(model, report, ".jsonl");
  assert.deepEqual(suiteFile, { sha256: sha256(suite), path: `${RETAINED}/${sha256(suite)}.json`, outcome: "created" });
  assert.deepEqual(reportFile, { sha256: sha256(report), path: `${RETAINED}/${sha256(report)}.jsonl`, outcome: "created" });
  assert.deepEqual(await readTestRunFile(model.fs, EVIDENCE, suiteFile.sha256, ".json", 4096), suite);
  assert.deepEqual(await readTestRunFile(model.fs, EVIDENCE, reportFile.sha256, ".jsonl", 4096), report);
});

const RETAINED_FILE_FAULTS = [
  ["absent", async () => ({ digest: sha256("never published"), causeCode: "ENOENT" }), "retained-file-missing"],
  ["a directory", async (model) => {
    const digest = sha256("a directory");
    model.seedDirectory(`${RETAINED}/${digest}.json`);
    return { digest, causeCode: "EISDIR" };
  }, "retained-file-missing"],
  ["changed by one byte", async (model, bytes) => {
    const { sha256: digest, path } = await publish(model, bytes, ".json");
    const changed = Buffer.from(bytes);
    changed[0] ^= 1;
    model.seedFile(path, changed);
    return { digest };
  }, "retained-file-digest-mismatch"],
  ["one byte over the limit", async (model, bytes) => ({ digest: (await publish(model, bytes, ".json")).sha256, limit: bytes.length - 1 }), "retained-file-oversized"],
  ["named by a digest that is not 64 lower-case hex", async (model, bytes) => ({ digest: sha256(bytes).toUpperCase(), operations: 0 }), "retained-file-missing"],
];

for (const [fault, arrange, reason] of RETAINED_FILE_FAULTS) {
  test(`a retained file that is ${fault} is refused as ${reason}`, async () => {
    const model = modelWithParent();
    model.seedDirectory(RETAINED);
    const bytes = testRunSuite("r1");
    const { digest, limit = 4096, causeCode, operations } = await arrange(model, bytes);
    model.operations.length = 0;
    const error = await assertIncomplete(readTestRunFile(model.fs, EVIDENCE, digest, ".json", limit), reason);
    if (causeCode !== undefined) assert.equal(error.cause.code, causeCode);
    if (operations !== undefined) assert.equal(model.operations.length, operations);
  });
}

test("a retained file of exactly the limit is read whole and the read asks for one byte more", async () => {
  const model = modelWithParent();
  const exact = Buffer.alloc(16, 0x61);
  const exactFile = await publish(model, exact, ".jsonl");
  model.operations.length = 0;
  assert.deepEqual(await readTestRunFile(model.fs, EVIDENCE, exactFile.sha256, ".jsonl", 16), exact);
  assert.deepEqual(model.operations, [{ operation: "readFile", path: exactFile.path, limit: 17 }]);
  const over = await publish(model, Buffer.alloc(17, 0x61), ".jsonl");
  await assertIncomplete(readTestRunFile(model.fs, EVIDENCE, over.sha256, ".jsonl", 16), "retained-file-oversized");
});

test("the re-check reads the suite and the report at their limits plus one, through the file system it is given", async () => {
  const { model, record, suiteFile, reportFile } = await retainedRun("r1");
  const reads = [];
  const recording = { ...model.fs, readFile: (path, limit) => { reads.push({ path, limit }); return model.fs.readFile(path, limit); } };
  await recheckTestRunRecord("r1", record, EVIDENCE, recording);
  assert.deepEqual(reads, [
    { path: suiteFile.path, limit: QUALIFICATION_SUITE_MAX_BYTES + 1 },
    { path: reportFile.path, limit: QUALIFICATION_TEST_REPORT_MAX_BYTES + 1 },
  ]);
});

test("the re-check reads through the real file operations when no file system is given", async () => {
  const evidence = realEvidenceDirectory();
  const publisher = createEvidencePublisher(nodeEvidenceFs, "real");
  const suite = await publishTestRunFile(publisher, evidence, testRunSuite("r2"), ".json");
  const report = await publishTestRunFile(publisher, evidence, testRunReport(), ".jsonl");
  assert.deepEqual(readFileSync(suite.path), testRunSuite("r2"));
  const record = { id: "r2:run-1", kind: "r2", testRun: { suiteSha256: suite.sha256, reportSha256: report.sha256, requiredChecks: 1, passedRequired: 1 } };
  assert.equal(await recheckTestRunRecord("r2", record, evidence), undefined);
});

test("the largest suite and report sizes the checker accepts are read back whole", async () => {
  const model = modelWithParent();
  const largestSuite = Buffer.alloc(QUALIFICATION_SUITE_MAX_BYTES, 0x20);
  const largestReport = Buffer.alloc(QUALIFICATION_TEST_REPORT_MAX_BYTES, 0x20);
  const suiteFile = await publish(model, largestSuite, ".json");
  const reportFile = await publish(model, largestReport, ".jsonl");
  assert.ok((await readTestRunFile(model.fs, EVIDENCE, suiteFile.sha256, ".json", QUALIFICATION_SUITE_MAX_BYTES)).equals(largestSuite));
  assert.ok((await readTestRunFile(model.fs, EVIDENCE, reportFile.sha256, ".jsonl", QUALIFICATION_TEST_REPORT_MAX_BYTES)).equals(largestReport));
  const oversizedSuite = await publish(model, Buffer.alloc(QUALIFICATION_SUITE_MAX_BYTES + 1, 0x20), ".json");
  const record = { id: "r1:run-1", kind: "r1", testRun: { suiteSha256: oversizedSuite.sha256, reportSha256: reportFile.sha256, requiredChecks: 1, passedRequired: 1 } };
  await assertIncomplete(recheckTestRunRecord("r1", record, EVIDENCE, model.fs), "retained-file-oversized");
});

test("a link in a retained file's place cannot change the bytes that are checked", async () => {
  const evidence = realEvidenceDirectory();
  const retained = join(evidence, TEST_RUNS_DIRECTORY);
  mkdirSync(retained, { recursive: true });
  const expected = testRunSuite("r1");
  const elsewhere = join(evidence, "..", "elsewhere.json");
  writeFileSync(elsewhere, testRunSuite("r2"));
  symlinkSync(elsewhere, join(retained, `${sha256(expected)}.json`));
  await assertIncomplete(readTestRunFile(nodeEvidenceFs, evidence, sha256(expected), ".json", 4096), "retained-file-digest-mismatch");

  writeFileSync(elsewhere, expected);
  assert.deepEqual(await readTestRunFile(nodeEvidenceFs, evidence, sha256(expected), ".json", 4096), expected);
});

test("a retained suite that does not parse is refused as a retained suite that is invalid, keeping the parser's refusal as the cause", async () => {
  const { model, record } = await retainedRun("r1", { suite: Buffer.from(JSON.stringify({ kind: "r1", runner: "node-test" })) });
  const error = await assertIncomplete(recheckTestRunRecord("r1", record, EVIDENCE, model.fs), "retained-suite-invalid");
  assert.ok(error.cause instanceof QualificationEvidenceError);
  assert.equal(error.cause.code, "suite_invalid");
  assert.equal(error.cause.reason, "missing-key");
});

test("a retained suite of another kind is refused as a kind mismatch", async () => {
  const { model, record } = await retainedRun("r1", { suite: testRunSuite("r2") });
  await assertIncomplete(recheckTestRunRecord("r1", record, EVIDENCE, model.fs), "suite-kind-mismatch");
});

test("required-check counts that differ from the retained report are refused as a count mismatch", async () => {
  for (const counts of [{ requiredChecks: 2, passedRequired: 2 }, { requiredChecks: 2, passedRequired: 1 }, { requiredChecks: 1, passedRequired: 2 }]) {
    const { model, record } = await retainedRun("r1");
    record.testRun = { ...record.testRun, ...counts };
    await assertIncomplete(recheckTestRunRecord("r1", record, EVIDENCE, model.fs), "counts-mismatch");
  }
});

test("a record with no test run is refused before any file is read", async () => {
  const model = modelWithParent();
  const record = { id: "two-process-run:run-1", kind: "two-process-run", status: "passed", authority: "production", scope: "full", skipped: 0 };
  await assertIncomplete(recheckTestRunRecord("two-process-run", record, EVIDENCE, model.fs), "retained-file-missing");
  assert.deepEqual(model.operations, []);
});

test("a read with an unsupported extension or a limit that is not a positive integer refuses before any file operation", async () => {
  const model = modelWithParent();
  const digest = sha256("any");
  for (const extension of [".txt", "json", undefined]) {
    await assert.rejects(readTestRunFile(model.fs, EVIDENCE, digest, extension, 16), TypeError, String(extension));
  }
  for (const limit of [0, -1, 1.5, "16", Number.NaN, 2 ** 53, undefined]) {
    await assert.rejects(readTestRunFile(model.fs, EVIDENCE, digest, ".json", limit), TypeError, String(limit));
  }
  for (const [bytes, extension] of [["text", ".json"], [new Uint8Array(1), ".json"], [undefined, ".jsonl"], [Buffer.alloc(1), ".txt"]]) {
    await assert.rejects(publish(model, bytes, extension), TypeError, `${String(bytes)} ${extension}`);
  }
  assert.deepEqual(model.operations, []);

  const stderr = Buffer.from([0xff, 0, 0x0a]);
  const retained = await publish(model, stderr, ".log");
  assert.equal(retained.path, `${RETAINED}/${sha256(stderr)}.log`);
  assert.deepEqual(await readTestRunFile(model.fs, EVIDENCE, retained.sha256, ".log", stderr.length), stderr);
});

// The paths `fsync` reached, in order, and the position of the last `fsync` of `path`.
const syncedPaths = (operations) => operations.filter(({ operation }) => operation === "fsync").map(({ path }) => path);
const lastSyncOf = (operations, path) => operations.findLastIndex((entry) => entry.operation === "fsync" && entry.path === path);

test("a test-run file is published under its digest and an identical repeat is reported as identical", async () => {
  const model = modelWithParent();
  const bytes = testRunSuite("r1");
  const finalPath = `${RETAINED}/${sha256(bytes)}.json`;
  for (const outcome of ["created", "identical"]) {
    model.operations.length = 0;
    assert.deepEqual(await publish(model, bytes, ".json", `${outcome}-run`), { sha256: sha256(bytes), path: finalPath, outcome });
    const synced = syncedPaths(model.operations);
    for (const directory of ["/work", EVIDENCE, RETAINED]) assert.ok(synced.includes(directory), `${outcome}: ${directory} synchronized`);
    assert.ok(synced.some((path) => path.startsWith(`${RETAINED}/.staging-`)), `${outcome}: the file synchronized`);
    const linkAt = model.operations.findIndex(({ operation, path }) => operation === "link" && path === finalPath);
    assert.ok(linkAt >= 0 && lastSyncOf(model.operations, RETAINED) > linkAt, `${outcome}: directory synchronized after the link`);
  }
  assert.deepEqual(model.listDurable(RETAINED).filter((name) => !name.startsWith(".staging-")), [`${sha256(bytes)}.json`]);
});

test("empty bytes are published under the empty digest", async () => {
  const model = modelWithParent();
  const empty = await publish(model, Buffer.alloc(0), ".jsonl");
  assert.equal(empty.sha256, sha256(Buffer.alloc(0)));
  assert.equal(empty.outcome, "created");
  const { model: runModel, record } = await retainedRun("r1", { report: Buffer.alloc(0) });
  assert.equal(record.testRun.reportSha256, empty.sha256);
  await assertIncomplete(recheckTestRunRecord("r1", record, EVIDENCE, runModel.fs), "report-missing");
});

test("bytes stored under another file's digest name refuse as a write failure and leave the stored bytes", async () => {
  const model = modelWithParent();
  model.seedDirectory(RETAINED);
  const bytes = testRunSuite("r1");
  const other = testRunSuite("r2");
  const path = `${RETAINED}/${sha256(bytes)}.json`;
  model.seedFile(path, other);
  const error = await refusal(publish(model, bytes, ".json"));
  assert.ok(error instanceof QualificationEvidenceError);
  assert.equal(error.code, "evidence_write_failed");
  assert.deepEqual(model.read(path), other);
});

const PUBLICATION_CUTS = [
  {
    point: "after the test-runs directory is created and before its parent is synchronized",
    cutAt: (state, operation, path) => {
      if (operation === "mkdir" && path === RETAINED) state.reached = true;
      else if (state.reached && operation === "open" && path === EVIDENCE) return true;
      return false;
    },
    rerunOutcome: { restart: "created", powerLoss: "created" },
  },
  {
    point: "after the file is staged and before it is linked",
    cutAt: (state, operation, path) => operation === "link" && path.startsWith(`${RETAINED}/`),
    rerunOutcome: { restart: "created", powerLoss: "created" },
  },
  {
    point: "after the file is linked and before its directory is synchronized",
    cutAt: (state, operation, path) => {
      if (operation === "link" && path.startsWith(`${RETAINED}/`)) state.reached = true;
      else if (state.reached && operation === "open" && path === RETAINED) return true;
      return false;
    },
    rerunOutcome: { restart: "identical", powerLoss: "created" },
  },
];

for (const { point, cutAt, rerunOutcome } of PUBLICATION_CUTS) {
  test(`a publication cut ${point} is completed by a rerun and survives power loss`, async () => {
    for (const recovery of ["restart", "powerLoss"]) {
      const model = modelWithParent();
      const bytes = testRunReport();
      const state = {};
      model.intercept = (operation, path) => { if (cutAt(state, operation, path)) throw model.kill(); };
      await assert.rejects(publish(model, bytes, ".jsonl", "first"), /process killed/);
      model.intercept = undefined;
      model[recovery]();
      const rerun = await publish(model, bytes, ".jsonl", "rerun");
      assert.equal(rerun.outcome, rerunOutcome[recovery], recovery);
      model.powerLoss();
      assert.deepEqual(model.readDurable(rerun.path), bytes, recovery);
      assert.deepEqual(await readTestRunFile(model.fs, EVIDENCE, rerun.sha256, ".jsonl", 4096), bytes, recovery);
    }
  });
}

test("two publishers of the same bytes: one creates the file and the other reports identical", async () => {
  const model = modelWithParent();
  const bytes = testRunSuite("r1");
  const finalPath = `${RETAINED}/${sha256(bytes)}.json`;
  let reach, release;
  const reached = new Promise((resolve) => { reach = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  model.intercept = async (operation, path) => {
    if (operation !== "link" || path !== finalPath || held) return;
    held = true;
    reach();
    await gate;
  };
  const first = publish(model, bytes, ".json", "first");
  await reached;
  const second = await publish(model, bytes, ".json", "second");
  release();
  assert.deepEqual([(await first).outcome, second.outcome], ["identical", "created"]);
  assert.deepEqual(model.listVisible(RETAINED).filter((name) => !name.startsWith(".staging-")), [`${sha256(bytes)}.json`]);
  assert.deepEqual(model.read(finalPath), bytes);
});

test("the retained-file module statically imports only built-in modules and the publisher module", () => {
  const source = readFileSync(MODULE_PATH, "utf8");
  const staticImports = [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map(([, specifier]) => specifier);
  assert.ok(staticImports.length > 0);
  for (const specifier of staticImports) {
    assert.ok(specifier.startsWith("node:") || specifier === "./produce-qualification-manifest.mjs", specifier);
  }
  assert.deepEqual([...source.matchAll(/import\(\s*"([^"]+)"\s*\)/g)].map(([, specifier]) => specifier), ["./qualification-test-run.mjs"]);
});
