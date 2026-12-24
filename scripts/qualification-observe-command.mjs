import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createEvidencePublisher, nodeEvidenceFs, PLUGIN_NAMES, publishRunRecord, QualificationEvidenceError,
} from "./produce-qualification-manifest.mjs";
import { assertReviewedR1R2Suite, observeRunner } from "./qualification-observer.mjs";
import { UNMARKED_FILES } from "./qualification-plugin.mjs";
import { gitBlobId } from "./qualification-plugin-tree.mjs";
import { qualificationGraphIdentities, readFrozenIdentities, recordBindings } from "./qualification-producer.mjs";
import { assertCompleteTestRun, parseQualificationSuite } from "./qualification-test-run.mjs";
import { publishTestRunFile } from "./qualification-test-run-files.mjs";
import { runReleaseCommand, withoutCredentials } from "./release-command.mjs";

const GIT_COMMAND_SECONDS = 30;
const GIT_OUTPUT_MAX_BYTES = 64 * 1024;
const SOURCE_FILE_MAX_BYTES = 16 * 1024 * 1024;
const SUPPORT_FILES = ["scripts/qualification-test-reporter.mjs", "scripts/qualification-observer.mjs",
  "scripts/qualification-observation.mjs", "scripts/release-policy.json"];

function refuse(code, reason, message, cause) {
  const error = new QualificationEvidenceError(code, message, { cause });
  error.reason = reason;
  throw error;
}

function parsePluginRevisions(values) {
  const revisions = {};
  for (const value of values) {
    const [name, revision, extra] = value.split("=");
    if (!PLUGIN_NAMES.includes(name) || Object.hasOwn(revisions, name) || extra !== undefined || !/^[0-9a-f]{40}$/.test(revision))
      refuse("qualification_usage", "plugin-revision", "Give each plugin revision once as name=<40 lower-case hex digits>");
    revisions[name] = revision;
  }
  if (values.length !== PLUGIN_NAMES.length) refuse("qualification_usage", "plugin-revision", "Give both plugin revisions");
  return revisions;
}

/** Returns a credential-free environment with repository selectors removed and external Git config and replacements disabled. */
export function sourceGitEnvironment(env) {
  const child = withoutCredentials(env);
  for (const key of Object.keys(child)) if (key.startsWith("GIT_")) delete child[key];
  return { ...child, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" };
}

async function checkedSuite(kind, commit, fs, { env, runCommand = runReleaseCommand }) {
  const cwd = realpathSync(resolve(import.meta.dirname, ".."));
  const options = { cwd, env: sourceGitEnvironment(env), seconds: GIT_COMMAND_SECONDS };
  async function checkGit(args, expected, maxOutputBytes = GIT_OUTPUT_MAX_BYTES) {
    const result = await runCommand("git", args, { ...options, maxOutputBytes });
    if (result.cause || result.timedOut || result.signal || result.exitCode !== 0
      || !(expected instanceof RegExp ? expected.test(result.stdout) : result.stdout === expected))
      throw result.cause ?? new Error(`Git ${args.join(" ")} did not confirm the frozen source`, { cause: result });
  }
  async function readBlob(path) {
    const bytes = await fs.readFile(join(cwd, path), SOURCE_FILE_MAX_BYTES + 1);
    if (bytes.length > SOURCE_FILE_MAX_BYTES) throw new Error(`${path} exceeds the source file limit`);
    await checkGit(["rev-parse", commit + ":" + path], gitBlobId(bytes) + "\n");
    return bytes;
  }
  const path = `scripts/qualification-suites/${kind}.json`;
  let suiteBytes;
  try {
    await checkGit(["rev-parse", "HEAD"], commit + "\n");
    await checkGit(["status", "--porcelain", "--untracked-files=all"], "");
    suiteBytes = await readBlob(path);
  } catch (cause) {
    refuse("test_run_unobserved", "suite-source", "Cannot confirm the frozen SDK checkout", cause);
  }
  const suite = parseQualificationSuite(suiteBytes);
  assertReviewedR1R2Suite(kind, suite);
  try {
    for (const file of [...suite.files, ...SUPPORT_FILES]) await readBlob(file);
    await checkGit(...UNMARKED_FILES);
  } catch (cause) {
    refuse("test_run_unobserved", "suite-source", "Cannot confirm a reviewed SDK file", cause);
  }
  return { suite, suiteBytes, suiteSource: { repository: "sdk", revision: commit, path } };
}

/** Publishes retained bytes before the record and returns its digest and path. Throws on changed bytes or publication failure. */
export async function publishObservedRun({ fs, evidenceDirectory, kind, runId, bindings, observed, counts }) {
  const publisher = createEvidencePublisher(fs);
  const { observation, suiteBytes, reportBytes, stderrBytes, resolutionBytes, proofBytes } = observed;
  async function retain(bytes, extension, expected) {
    const { sha256 } = await publishTestRunFile(publisher, evidenceDirectory, bytes, extension);
    if (sha256 !== expected) refuse("test_run_unobserved", "report-swap", "Retained bytes differ from the observation");
    return sha256;
  }
  const suiteSha256 = await retain(suiteBytes, ".json", observation.suiteSha256);
  const reportSha256 = await retain(reportBytes, ".jsonl", observation.reportSha256);
  const stderr = await retain(stderrBytes, ".log", observation.stderrSha256);
  const evidence = [{ name: "runner-stderr", sha256: stderr }];
  if (kind.startsWith("plugin-regression:")) {
    const sha256 = await retain(resolutionBytes, ".jsonl", observation.resolutionSha256);
    evidence.unshift({ name: "resolution-log", sha256 });
  }
  const proof = await publishTestRunFile(publisher, evidenceDirectory, proofBytes, ".json");
  evidence.unshift({ name: "observed-run", sha256: proof.sha256 });
  const { requiredChecks, passedRequired } = counts;
  const { path, contentSha256 } = await publishRunRecord(publisher, evidenceDirectory, runId, {
    id: kind + ":" + runId, kind, status: "passed", authority: "production", bindings, evidence, cause: null,
    testRun: { suiteSha256, reportSha256, requiredChecks, passedRequired },
  });
  return { recordSha256: contentSha256, recordPath: path };
}

async function run(options, context, fs, observe) {
  const { kind, "run-id": runId } = options;
  if (kind !== "r1" && kind !== "r2") refuse("qualification_usage", "kind", "Choose r1 or r2");
  if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/.test(runId)) refuse("qualification_usage", "run-id", "Invalid --run-id");
  const frozen = {
    provenancePath: resolve(options.provenance), nodeRecordPath: resolve(options["node-record"]),
    receiptsDirectory: resolve(options.receipts), evidenceDirectory: resolve(options.evidence),
    pluginRevisions: parsePluginRevisions(options["plugin-revision"]),
  };
  const { evidenceDirectory, receiptsDirectory } = frozen;
  const identities = await readFrozenIdentities(frozen, fs);
  const graphs = await qualificationGraphIdentities({ provenance: identities.provenance, receiptsDirectory, evidenceDirectory }, fs);
  const bindings = recordBindings(identities, graphs);
  const { suite, suiteBytes, suiteSource } = await checkedSuite(kind, identities.source.commit, fs, context);
  const observed = await observe({ kind, runId, suiteBytes, suiteSource, bindings, plugin: null, frozen });
  const counts = assertCompleteTestRun({ suite, reportBytes: observed.reportBytes, exitCode: 0 });
  const { recordSha256, recordPath } = await publishObservedRun({ fs, evidenceDirectory, kind, runId, bindings, observed, counts });
  context.stdout.write(`${recordSha256}  ${recordPath}\n`);
  return 0;
}

/** Observes the reviewed SDK suite and returns zero after publication. Propagates input, observer and storage refusals. */
export function observeTestRunCommand(options, context) {
  return run(options, context, context.fs, observeRunner);
}

/** Runs the same command for tests. Rejects missing ports or the production filesystem before any read. */
export async function observeTestRunCommandForTests(options, context, { observe, fs } = {}) {
  if (typeof observe !== "function") refuse("test_entry_requires_observer", "observer", "Provide a test observer");
  if (!fs || fs === nodeEvidenceFs) refuse("test_entry_requires_injected_fs", "fs", "Provide a test filesystem");
  return run(options, context, fs, observe);
}
