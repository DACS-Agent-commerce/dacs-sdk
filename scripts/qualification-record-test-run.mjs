// The qualification runner's `record-test-run` command. It checks one regression test run (the reviewed suite
// definition, the report the run wrote and the exit code the runner returned) and records it as a run record bound to
// the frozen release evidence. The suite and the report are published first under `<evidence>/test-runs/`, named by
// their SHA-256 digests, and the record last, so a record never names a file that is not on disk.
//
// The static imports are Node built-ins and the publication module only, so the command list and usage errors need no
// built SDK; the checker and the evidence readers are loaded when the command runs.
import { resolve } from "node:path";
import { createEvidencePublisher, publishRunRecord, QualificationEvidenceError } from "./produce-qualification-manifest.mjs";

const KINDS = Object.freeze(["r1", "r2"]);
// The run id rule `publishRunRecord` applies, checked here so a bad id is a usage error before any file is read.
const RUN_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
// A canonical integer of at most 10 digits: no sign on zero, no leading zero.
const EXIT_CODE = /^(0|-?[1-9][0-9]{0,9})$/;
const REVISION = /^[0-9a-f]{40}$/;
// The command cannot tell who ran the suite, so its records never claim production authority.
const RECORD_AUTHORITY = "fixture";

const usageError = (message) => new QualificationEvidenceError("qualification_usage", message);

// A refusal with a `reason`, named first in its message as the checker's refusals are.
function refusal(code, reason, message, cause) {
  const error = new QualificationEvidenceError(code, `${reason}: ${message}`, cause === undefined ? undefined : { cause });
  error.reason = reason;
  return error;
}

// The `--plugin-revision <name>=<40 hex>` values as `{ <name>: <revision> }`. Throws `qualification_usage` for a value
// without `=`, a revision that is not 40 lower-case hex digits, or a name given twice. The name set is checked by the
// identity reader.
function pluginRevisionMap(values) {
  const revisions = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    const name = value.slice(0, separator), revision = value.slice(separator + 1);
    if (separator === -1 || !REVISION.test(revision)) throw usageError(`--plugin-revision ${value} is not <name>=<40 lower-case hex digits>`);
    if (Object.hasOwn(revisions, name)) throw usageError(`--plugin-revision names ${name} more than once`);
    revisions[name] = revision;
  }
  return revisions;
}

// The option values the dispatcher does not check, refused as usage errors before any file is read.
function checkedOptions(options) {
  const { kind } = options, runId = options["run-id"], exitCode = options["exit-code"];
  if (!KINDS.includes(kind)) throw usageError(`--kind ${kind} is not ${KINDS.join(" or ")}`);
  if (!RUN_ID.test(runId)) throw usageError(`--run-id ${runId} is not 1 to 64 letters, digits, dots, dashes or underscores, or is . or ..`);
  if (!EXIT_CODE.test(exitCode)) throw usageError(`--exit-code ${exitCode} is not an integer of at most 10 digits`);
  return { kind, runId, exitCode: Number(exitCode), pluginRevisions: pluginRevisionMap(options["plugin-revision"]) };
}

// Reads at most `maxBytes` of `path`; a failed read is thrown as `failure(cause)`.
async function readInput(fs, path, maxBytes, failure) {
  try { return await fs.readFile(path, maxBytes); } catch (cause) { throw failure(cause); }
}

async function recordTestRun(options, context) {
  const { kind, runId, exitCode, pluginRevisions } = checkedOptions(options);
  const testRun = await import("./qualification-test-run.mjs");
  const { publishTestRunFile } = await import("./qualification-test-run-files.mjs");
  const { qualificationGraphIdentities, readFrozenIdentities, recordBindings } = await import("./qualification-producer.mjs");
  const evidenceDirectory = resolve(options.evidence), suitePath = resolve(options.suite), reportPath = resolve(options.report);

  // One byte over each limit, so the parsers refuse an oversized file with their own reasons.
  const suiteBytes = await readInput(context.fs, suitePath, testRun.QUALIFICATION_SUITE_MAX_BYTES + 1,
    (cause) => refusal("suite_invalid", "not-json", `${suitePath} cannot be read`, cause));
  const reportBytes = await readInput(context.fs, reportPath, testRun.QUALIFICATION_TEST_REPORT_MAX_BYTES + 1,
    (cause) => refusal("test_run_incomplete", "report-missing", `${reportPath} cannot be read`, cause));
  const suite = testRun.parseQualificationSuite(suiteBytes);
  if (suite.kind !== kind) throw refusal("test_run_incomplete", "suite-kind-mismatch", `the suite is of ${suite.kind}, --kind is ${kind}`);
  const { requiredChecks, passedRequired } = testRun.assertCompleteTestRun({ suite, reportBytes, exitCode });
  const identities = await readFrozenIdentities({ provenancePath: resolve(options.provenance), nodeRecordPath: resolve(options["node-record"]), pluginRevisions }, context.fs);
  const graphs = await qualificationGraphIdentities({ provenance: identities.provenance, receiptsDirectory: resolve(options.receipts), evidenceDirectory }, context.fs);

  // Nothing is written before this point. The record goes last, after the two files it names are durable.
  const publisher = createEvidencePublisher(context.fs);
  const suiteFile = await publishTestRunFile(publisher, evidenceDirectory, suiteBytes, ".json");
  const reportFile = await publishTestRunFile(publisher, evidenceDirectory, reportBytes, ".jsonl");
  const id = `${kind}:${runId}`;
  const record = {
    id, kind, status: "passed", authority: RECORD_AUTHORITY, bindings: recordBindings(identities, graphs), evidence: [], cause: null,
    testRun: { suiteSha256: suiteFile.sha256, reportSha256: reportFile.sha256, requiredChecks, passedRequired },
  };
  const { contentSha256 } = await publishRunRecord(publisher, evidenceDirectory, runId, record);
  context.stdout.write(`${JSON.stringify({ kind, id, recordSha256: contentSha256, suiteSha256: suiteFile.sha256, reportSha256: reportFile.sha256, requiredChecks })}\n`);
  return 0;
}

/**
 * The `record-test-run` entry of the qualification command table. `run(options, context)` checks the run, publishes
 * the suite and the report under `<evidence>/test-runs/`, then the `fixture` authority record
 * `<evidence>/runs/<run-id>/<kind>.json`, and prints `{"kind","id","recordSha256","suiteSha256","reportSha256",
 * "requiredChecks"}`. Resolves 0. Throws `qualification_usage` for a bad option value, `suite_invalid` and
 * `test_run_incomplete` with a `reason`, the evidence readers' codes, `run_record_conflict` when the run id already holds
 * another record of the kind, and the publisher's codes. It writes nothing before the run and its evidence pass.
 */
export const recordTestRunCommand = {
  usage: "record-test-run --evidence <dir> --run-id <id> --kind <r1|r2> --suite <file> --report <file> --exit-code <n> "
    + "--provenance <file> --receipts <dir> --node-record <file> --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>",
  options: {
    required: ["evidence", "run-id", "kind", "suite", "report", "exit-code", "provenance", "receipts", "node-record", "plugin-revision"],
    optional: [],
    repeatable: ["plugin-revision"],
  },
  run: recordTestRun,
};
