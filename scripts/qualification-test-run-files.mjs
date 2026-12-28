// The retained files of a recorded test run: its suite definition and its JSONL report, each published once under
// `<evidence>/test-runs/` and named by the SHA-256 of its bytes. A recorded run names those files only by digest, so the
// producer reads them back and checks again that they prove a complete run of the suite before it admits the record.
//
// The static imports are Node built-ins and the publisher module only; the suite parser and the completeness checker
// need the built SDK and are loaded when a record is re-checked.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { nodeEvidenceFs, QualificationEvidenceError } from "./produce-qualification-manifest.mjs";

/** The directory under the evidence directory that holds the retained test-run files. */
export const TEST_RUNS_DIRECTORY = "test-runs";
// `.json` holds a suite or an observed run’s proof, `.jsonl` a report or resolution log, and `.log` the runner’s stderr.
const EXTENSIONS = Object.freeze([".json", ".jsonl", ".log"]);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

function runIncomplete(reason, message, cause) {
  const error = new QualificationEvidenceError("test_run_incomplete", `${reason}: ${message}`, cause === undefined ? undefined : { cause });
  error.reason = reason;
  return error;
}

function assertExtension(extension) {
  if (!EXTENSIONS.includes(extension)) throw new TypeError(`a test-run file extension is one of ${EXTENSIONS.join(", ")}, not ${String(extension)}`);
}

/** Publishes `bytes` (a Buffer, empty allowed) once, durably, as `<evidenceDirectory>/test-runs/<sha256><extension>`.
 * Resolves `{sha256, path, outcome}`, outcome `created` or, after a directory sync, `identical`. Throws `TypeError`
 * before any file operation when `bytes` is not a Buffer or `extension` is not `.json`, `.jsonl` or `.log`;
 * `evidence_write_failed` when the name holds other bytes, which are left as they are; and the publisher's codes. */
export async function publishTestRunFile(publisher, evidenceDirectory, bytes, extension) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError("test-run file bytes must be a Buffer");
  assertExtension(extension);
  const directory = join(evidenceDirectory, TEST_RUNS_DIRECTORY);
  await publisher.ensureDirectories(evidenceDirectory);
  await publisher.ensureDirectory(directory);
  const sha256 = sha256Of(bytes);
  const name = `${sha256}${extension}`;
  const path = join(directory, name);
  const { outcome } = await publisher.publishExclusive(directory, name, bytes);
  if (outcome === "different") throw new QualificationEvidenceError("evidence_write_failed", `${path} holds bytes that do not hash to its name; they are left as they are`);
  return { sha256, path, outcome };
}

/** Reads `<evidenceDirectory>/test-runs/<sha256><extension>` through `fs`, asking for `maxBytes + 1` bytes. Returns the
 * bytes when there are at most `maxBytes` of them and they hash to `sha256`. Throws `TypeError` before any file operation
 * for an extension other than `.json`, `.jsonl` or `.log` or a limit that is not a positive safe integer, and
 * `test_run_incomplete` with reason `retained-file-missing` (also for a digest that is not 64 lower-case hex digits; the
 * file operation's error is the cause), `retained-file-oversized` or `retained-file-digest-mismatch`. */
export async function readTestRunFile(fs, evidenceDirectory, sha256, extension, maxBytes) {
  assertExtension(extension);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError(`a test-run file read limit is a positive safe integer, not ${String(maxBytes)}`);
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) throw runIncomplete("retained-file-missing", `${String(sha256)} is not the SHA-256 digest of a retained file`);
  const path = join(evidenceDirectory, TEST_RUNS_DIRECTORY, `${sha256}${extension}`);
  let bytes;
  try { bytes = await fs.readFile(path, maxBytes + 1); } catch (cause) { throw runIncomplete("retained-file-missing", `${path} cannot be read`, cause); }
  if (bytes.length > maxBytes) throw runIncomplete("retained-file-oversized", `${path} is over ${maxBytes} bytes`);
  if (sha256Of(bytes) !== sha256) throw runIncomplete("retained-file-digest-mismatch", `${path} does not hash to its name`);
  return bytes;
}

/** Re-checks the test run `record` of result `kind` against its retained files, read through `fs`: the suite and the
 * report named by `record.testRun`, each within its byte limit and hashing to its digest, must show a complete run of a
 * suite of `kind` with the record's counts. Reads only. Resolves `undefined`. Throws `test_run_incomplete` with reason
 * `retained-file-missing` (also for a record with no `testRun`), `retained-file-oversized`, `retained-file-digest-mismatch`,
 * `retained-suite-invalid` (the parser's `suite_invalid` refusal as cause), `suite-kind-mismatch`, `counts-mismatch`, or
 * a reason of `assertCompleteTestRun`. */
export async function recheckTestRunRecord(kind, record, evidenceDirectory, fs = nodeEvidenceFs) {
  const testRun = await import("./qualification-test-run.mjs");
  const { suiteSha256, reportSha256, requiredChecks, passedRequired } = record.testRun ?? {};
  const suiteBytes = await readTestRunFile(fs, evidenceDirectory, suiteSha256, ".json", testRun.QUALIFICATION_SUITE_MAX_BYTES);
  const reportBytes = await readTestRunFile(fs, evidenceDirectory, reportSha256, ".jsonl", testRun.QUALIFICATION_TEST_REPORT_MAX_BYTES);
  let suite;
  try { suite = testRun.parseQualificationSuite(suiteBytes); } catch (error) {
    if (error instanceof QualificationEvidenceError && error.code === "suite_invalid") throw runIncomplete("retained-suite-invalid", `the retained suite ${suiteSha256} is invalid`, error);
    throw error;
  }
  if (suite.kind !== kind) throw runIncomplete("suite-kind-mismatch", `the retained suite is of ${suite.kind}, the record of ${kind}`);
  // A record stores no exit status of the run; the report's file lines carry each file's, and the checker requires them.
  const counted = testRun.assertCompleteTestRun({ suite, reportBytes, exitCode: 0 });
  if (counted.requiredChecks !== requiredChecks || counted.passedRequired !== passedRequired) {
    throw runIncomplete("counts-mismatch", `the record counts ${requiredChecks} required and ${passedRequired} passed, the retained report ${counted.requiredChecks} and ${counted.passedRequired}`);
  }
}
