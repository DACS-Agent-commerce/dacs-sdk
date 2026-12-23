import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
import { credentialFreeNpmEnvironment, RELEASE_COMMAND_OUTPUT_MAX_BYTES, runReleaseCommand, withoutCredentials } from "./release-command.mjs";

/** Deadline for each Git read, in seconds. */
export const PLUGIN_GIT_TIMEOUT_SECONDS = 60;
/** Maximum bytes per output stream for a revision or listing. */
export const PLUGIN_GIT_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

const usage = message => new QualificationRunError("qualification_usage", message);
function pluginRevisionsOf(values) {
  const revisions = Object.create(null);
  for (const value of values) {
    const index = value.indexOf("="), name = value.slice(0, index);
    if (index < 1 || index === value.length - 1 || Object.hasOwn(revisions, name))
      throw usage("give each --plugin-revision once as name=revision");
    revisions[name] = value.slice(index + 1);
  }
  return revisions;
}

/** Returns a bounded Git reader for the real checkout. Failed reads throw plugin_git_failed with the original cause. */
export function createGit({ runCommand = runReleaseCommand, env, checkout }) {
  const child = Object.fromEntries(Object.entries(withoutCredentials(env)).filter(([key]) => !key.startsWith("GIT_")));
  child.GIT_CONFIG_NOSYSTEM = "1";
  child.GIT_CONFIG_GLOBAL = "/dev/null";
  const failed = (detail, cause) => new QualificationRunError("plugin_git_failed", `Git read failed (${detail})`, { detail, cause });
  return async (args, { maxBytes }) => {
    let result;
    try {
      result = await runCommand("git", ["-C", checkout, ...args], {
        cwd: checkout, env: child, seconds: PLUGIN_GIT_TIMEOUT_SECONDS, maxOutputBytes: maxBytes,
      });
    } catch (cause) { throw failed("spawn", cause); }
    const { exitCode, timedOut, cause, stdout } = result;
    if (timedOut) throw failed("timeout", cause);
    if (cause) throw failed(cause.code === "output_oversized" ? "output-oversized" : "spawn", cause);
    if (exitCode !== 0) throw failed(`exit-${exitCode}`, cause);
    return stdout;
  };
}

async function assertAdapterRevision(git, expected) {
  const stdout = await git(["rev-parse", "HEAD"], { maxBytes: PLUGIN_GIT_OUTPUT_MAX_BYTES });
  if (stdout !== expected + "\n") throw new QualificationRunError("plugin_revision_mismatch",
    "checkout HEAD differs from the frozen plugin revision", { detail: { expected, observed: stdout.replace(/\n$/, "") } });
}

/** Returns the checked inputs and Git reader. Throws a coded refusal at the first failed check. */
export async function preflightPlugin(options, context) {
  const { PLUGIN_NAMES } = await import("./produce-qualification-manifest.mjs");
  const { plugin } = options, { fs, env, runCommand } = context;
  if (!PLUGIN_NAMES.includes(plugin)) throw usage("unknown plugin");
  const id = options["run-id"];
  if (typeof id !== "string" || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/.test(id)) throw usage("invalid --run-id");
  const pluginRevisions = pluginRevisionsOf(options["plugin-revision"]);
  const { readFrozenIdentities } = await import("./qualification-producer.mjs");
  const identities = await readFrozenIdentities({
    provenancePath: resolve(options.provenance), nodeRecordPath: resolve(options["node-record"]), pluginRevisions,
  }, fs);
  const { assertIsolatedTree, readPluginSuite, readTreeRoots, assertSourceBound, assertRecordedGraph } =
    await import("./qualification-plugin-tree.mjs");
  const checkoutPath = resolve(options.checkout);
  const tree = await assertIsolatedTree(checkoutPath, resolve(options.tree));
  const checkout = await realpath(checkoutPath).catch(cause => {
    throw new QualificationRunError("plugin_tree_not_isolated", "cannot resolve checkout", { detail: "checkout", cause });
  });
  const git = createGit({ runCommand, env, checkout });
  const revision = identities.pluginRevisions[plugin], { archives } = identities;
  await assertAdapterRevision(git, revision);
  const { suite, suiteBytes } = await readPluginSuite(fs, tree, plugin);
  const roots = await readTreeRoots(fs, tree);
  await assertSourceBound({ git, fs, tree, plugin, suite, roots, archives, revision });
  const graphIdentity = await assertRecordedGraph({ fs, evidence: resolve(options.evidence), plugin, roots, archives });
  const { assertQualifiedNode } = await import("./qualification-node-identity.mjs");
  const node = await assertQualifiedNode({
    nodeRecord: identities.nodeRecord, node: identities.node, env, clock: { now: () => context.now() },
  }, context.nodePorts);
  return { plugin, identities, tree, checkout, git, suite, suiteBytes, roots, graphIdentity, node };
}

/** Build deadline in seconds. */
export const PLUGIN_BUILD_TIMEOUT_SECONDS = 1800;
/** Regression deadline in seconds. */
export const PLUGIN_REGRESSION_TIMEOUT_SECONDS = 1800;
const MAX_CAUSE_LENGTH = 512;
const logInvalid = "plugin_regression_resolution_log_invalid";
const removeRun = directory => rm(directory, { recursive: true, force: true }).catch(() => {});

async function createRunDirectory({ tree, checkout }) {
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(), "dacs-plugin-run-"));
    directory = await realpath(directory);
    if ([tree, checkout].some(root => directory === root || directory.startsWith(root + sep))) throw new Error(directory);
    const logPath = join(directory, "resolution.jsonl");
    await (await open(logPath, "wx")).close();
    return { directory, logPath, reportPath: join(directory, "report.jsonl"), failurePath: join(directory, "recorder-failure") };
  } catch (cause) {
    if (directory) await removeRun(directory);
    throw new QualificationRunError("plugin_run_directory_invalid", "cannot prepare a private run directory", { cause });
  }
}

function commandFailure(code, { timedOut, cause, signal, exitCode }) {
  let detail;
  if (timedOut) detail = "timeout";
  else if (cause) detail = cause.code === "output_oversized" ? cause.code : "spawn:" + cause.code;
  else if (signal) detail = "signal:" + signal;
  else if (exitCode !== 0) detail = "exit:" + exitCode;
  if (detail) return new QualificationRunError(code, detail, { detail, cause });
}

async function recheck({ tree, git, plugin, suite, identities, graphIdentity }, evidence, fs) {
  const { readTreeRoots, assertSourceBound, assertRecordedGraph } = await import("./qualification-plugin-tree.mjs");
  const roots = await readTreeRoots(fs, tree), { archives } = identities;
  await assertSourceBound({ git, fs, tree, plugin, suite, roots, archives, revision: identities.pluginRevisions[plugin] });
  const observed = await assertRecordedGraph({ fs, evidence, plugin, roots, archives });
  if (observed !== graphIdentity) throw new QualificationRunError("plugin_graph_mismatch", "graph changed after preflight");
  return roots;
}

async function readRunFile(read, path) {
  try { return { bytes: await read(path, RELEASE_COMMAND_OUTPUT_MAX_BYTES) }; }
  catch (error) {
    if (!["evidence_unreadable", "evidence_unsafe", "evidence_oversized"].includes(error.code)) throw error;
    return { bytes: Buffer.alloc(0), oversized: error.code === "evidence_oversized" };
  }
}

/** Runs the checked suite and returns its evidence digests. Publishes run failures before rethrowing them. */
export async function runPluginRegression(checked, options, context) {
  const { plugin, suite, tree, identities, graphIdentity, suiteBytes } = checked;
  const { fs, env, runCommand = runReleaseCommand } = context;
  const evidence = resolve(options.evidence), runId = options["run-id"];
  const { createEvidencePublisher, nodeEvidenceFs, publishRunRecord, QualificationEvidenceError } = await import("./produce-qualification-manifest.mjs");
  const { readNoFollowEvidence } = await import("./qualification-result-records.mjs");
  const { recordBindings } = await import("./qualification-producer.mjs");
  const { publishTestRunFile } = await import("./qualification-test-run-files.mjs");
  const { assertCompleteTestRun } = await import("./qualification-test-run.mjs");
  const tools = await import("./qualification-plugin-run.mjs");
  const publisher = createEvidencePublisher(fs);

  async function publish(error, reportBytes, logBytes, passedRequired = tools.countPassedRequired(suite, reportBytes)) {
    const kind = "plugin-regression:" + plugin, id = kind + ":" + runId;
    const requiredChecks = suite.required.length;
    const detail = error?.reason ?? error?.detail;
    const cause = error ? (error.code + (detail ? " (" + detail + ")" : "")).slice(0, MAX_CAUSE_LENGTH) : null;
    try {
      const { sha256: suiteSha256 } = await publishTestRunFile(publisher, evidence, suiteBytes, ".json");
      const { sha256: reportSha256 } = await publishTestRunFile(publisher, evidence, reportBytes, ".jsonl");
      const { sha256: resolutionLogSha256 } = await publishTestRunFile(publisher, evidence, logBytes, ".jsonl");
      const { contentSha256: recordSha256 } = await publishRunRecord(publisher, evidence, runId, {
        kind, id, status: error ? "failed" : "passed", authority: "fixture", cause,
        bindings: recordBindings(identities, { ["plugin:" + plugin]: graphIdentity }),
        evidence: [{ name: "report", sha256: reportSha256 }, { name: "resolution-log", sha256: resolutionLogSha256 },
          { name: "suite", sha256: suiteSha256 }],
        testRun: { suiteSha256, reportSha256, requiredChecks, passedRequired },
      });
      return { kind, id, recordSha256, suiteSha256, reportSha256, resolutionLogSha256, requiredChecks };
    } catch (failure) {
      if (error) failure.cause = error;
      throw failure;
    }
  }

  if (suite.build) {
    await tools.resetBuildOutput(tree, suite.buildOutput);
    const result = await runCommand("npm", ["run", suite.build], { cwd: tree, seconds: PLUGIN_BUILD_TIMEOUT_SECONDS,
      env: credentialFreeNpmEnvironment(tools.pluginChildEnvironment(env)) });
    const error = commandFailure("plugin_build_failed", result);
    if (error) {
      await publish(error, Buffer.alloc(0), Buffer.alloc(0));
      throw error;
    }
  }
  const roots = await recheck(checked, evidence, fs);
  const runner = tools.regressionRunner({ suite, tree, rootLock: roots.lock, execPath: process.execPath });
  const { directory, reportPath, logPath, failurePath } = await createRunDirectory(checked);
  try {
    const { command, args } = tools.regressionCommand({ suite, runner, tree, reportPath });
    const result = await runCommand(command, args, { cwd: tree, seconds: PLUGIN_REGRESSION_TIMEOUT_SECONDS,
      env: tools.regressionEnvironment({ env, tree, logPath, failurePath, runner }), maxOutputBytes: RELEASE_COMMAND_OUTPUT_MAX_BYTES });
    const read = readNoFollowEvidence.bind(null, nodeEvidenceFs);
    const report = await readRunFile(read, reportPath), log = await readRunFile(read, logPath);
    const reportBytes = report.bytes, logBytes = log.bytes;
    let passedRequired, admitted;
    try {
      const marker = await lstat(failurePath).catch(error => error.code !== "ENOENT");
      if (marker) throw new QualificationRunError(logInvalid, "recorder refused", { detail: "recorder-refused" });
      const failure = commandFailure("plugin_regression_failed", result);
      if (failure) throw failure;
      if (report.oversized) throw Object.assign(new QualificationEvidenceError("test_run_incomplete", "report-oversized"),
        { reason: "report-oversized" });
      if (log.oversized) throw new QualificationRunError(logInvalid, "oversized", { detail: "oversized" });
      passedRequired = assertCompleteTestRun({ suite, reportBytes, exitCode: 0 }).passedRequired;
      admitted = tools.assertResolutionsAdmitted({ logBytes, tree, rootManifest: roots.manifest, rootLock: roots.lock,
        admittedArchives: identities.archives, suiteFiles: suite.files });
    } catch (error) {
      await publish(error, reportBytes, logBytes, passedRequired);
      throw error;
    }
    return { ...await publish(null, reportBytes, logBytes, passedRequired), ...admitted };
  } finally { await removeRun(directory); }
}

/** Runs a plugin qualification. Returns zero on success or throws the refusal. */
export const pluginCommand = {
  usage: "plugin --evidence <dir> --run-id <id> --plugin <http-mcp|stdio> --checkout <dir> --tree <dir> "
    + "--provenance <file> --node-record <file> --plugin-revision http-mcp=<sha> --plugin-revision stdio=<sha>",
  options: {
    required: ["evidence", "run-id", "plugin", "checkout", "tree", "provenance", "node-record", "plugin-revision"],
    optional: [], repeatable: ["plugin-revision"],
  },
  async run(options, context) {
    const checked = await preflightPlugin(options, context);
    context.stdout.write(JSON.stringify(await runPluginRegression(checked, options, context)) + "\n");
    return 0;
  },
};
