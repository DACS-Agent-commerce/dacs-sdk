import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
import { runReleaseCommand, withoutCredentials } from "./release-command.mjs";

/** Deadline for each Git read, in seconds. */
export const PLUGIN_GIT_TIMEOUT_SECONDS = 60;
/** Maximum bytes per output stream for a revision or listing. */
export const PLUGIN_GIT_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
/** Git arguments, expected output and byte limit for a checkout in which no file is marked skip-worktree or
 * assume-unchanged. Git status leaves out changes to such files. */
export const UNMARKED_FILES = [["ls-files", "-v"], /^(?:H [^\n]+\n)+$/, PLUGIN_GIT_OUTPUT_MAX_BYTES];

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
  child.GIT_NO_REPLACE_OBJECTS = "1";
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
const MAX_CAUSE_LENGTH = 512;
const GIT_COMMAND_SECONDS = 30, GIT_OUTPUT_MAX_BYTES = 64 * 1024, SOURCE_FILE_MAX_BYTES = 16 * 1024 * 1024;
const SUPPORT_FILES = ["scripts/qualification-test-reporter.mjs", "scripts/qualification-observer.mjs",
  "scripts/qualification-observation.mjs", "scripts/qualification-resolution-recorder.mjs",
  "scripts/qualification-resolution-socket.mjs", "scripts/qualification-plugin-run.mjs", "scripts/release-policy.json"];

async function checkPluginSdkSource({ runCommand = runReleaseCommand, env, fs, sdkRoot, sourceCommit }) {
  const { QualificationEvidenceError } = await import("./produce-qualification-manifest.mjs");
  const { gitBlobId } = await import("./qualification-plugin-tree.mjs");
  async function check(args, expected, maxOutputBytes = GIT_OUTPUT_MAX_BYTES) {
    const result = await runCommand("git", args, { cwd: sdkRoot, env, seconds: GIT_COMMAND_SECONDS, maxOutputBytes });
    if (result.exitCode !== 0 || result.signal !== null || result.timedOut !== false || result.cause
      || !(expected instanceof RegExp ? expected.test(result.stdout) : result.stdout === expected))
      throw result.cause ?? new Error("Git did not confirm " + step, { cause: { expected, ...result } });
  }
  let step = "HEAD";
  try {
    await check(["rev-parse", "HEAD"], sourceCommit + "\n");
    step = "status";
    await check(["status", "--porcelain", "--untracked-files=all"], "");
    for (const path of SUPPORT_FILES) {
      step = path;
      const bytes = await fs.readFile(join(sdkRoot, path), SOURCE_FILE_MAX_BYTES + 1);
      if (bytes.length > SOURCE_FILE_MAX_BYTES) throw new Error("SDK file exceeds the source limit");
      await check(["rev-parse", sourceCommit + ":" + path], gitBlobId(bytes) + "\n");
    }
    step = "marked files";
    await check(...UNMARKED_FILES);
  } catch (cause) {
    throw Object.assign(new QualificationEvidenceError("test_run_unobserved", "Cannot verify SDK source at " + step, { cause }),
      { reason: "suite-source" });
  }
}

async function recheck({ tree, git, plugin, suite, identities, graphIdentity }, evidence, fs) {
  const { readTreeRoots, assertSourceBound, assertRecordedGraph } = await import("./qualification-plugin-tree.mjs");
  const roots = await readTreeRoots(fs, tree), { archives } = identities;
  await assertSourceBound({ git, fs, tree, plugin, suite, roots, archives, revision: identities.pluginRevisions[plugin] });
  const observed = await assertRecordedGraph({ fs, evidence, plugin, roots, archives });
  if (observed !== graphIdentity) throw new QualificationRunError("plugin_graph_mismatch", "graph changed after preflight");
  return roots;
}

function preflightOptions(options) {
  return Object.fromEntries(pluginCommand.options.required.filter(key => Object.hasOwn(options, key)).map(key => [key, options[key]]));
}

async function runObservedRegression(checked, options, context, { observe, fs }) {
  const { plugin, suite, tree, identities, suiteBytes } = checked;
  const evidence = resolve(options.evidence), runId = options["run-id"];
  const { createEvidencePublisher, publishRunRecord, QualificationEvidenceError } = await import("./produce-qualification-manifest.mjs");
  const { qualificationGraphIdentities, recordBindings } = await import("./qualification-producer.mjs");
  const { publishTestRunFile } = await import("./qualification-test-run-files.mjs");
  const { assertCompleteTestRun } = await import("./qualification-test-run.mjs");
  const tools = await import("./qualification-plugin-run.mjs");
  if (!suite.build) {
    const roots = await recheck(checked, evidence, fs);
    tools.regressionRunner({ suite, tree, rootLock: roots.lock, execPath: process.execPath });
  }
  if (typeof options.receipts !== "string" || !options.receipts) throw usage("the receipts directory option is required");
  const graphs = await qualificationGraphIdentities({ provenance: identities.provenance,
    receiptsDirectory: resolve(options.receipts), evidenceDirectory: evidence }, fs);
  const bindings = recordBindings(identities, graphs);
  const kind = "plugin-regression:" + plugin, id = kind + ":" + runId;
  const publisher = createEvidencePublisher(fs);

  async function publishFailure(error, reportBytes = Buffer.alloc(0), logBytes = Buffer.alloc(0)) {
    const passedRequired = tools.countPassedRequired(suite, reportBytes);
    const requiredChecks = suite.required.length;
    const detail = error.reason ?? error.detail?.reason ?? error.detail;
    const cause = (error.code + (detail ? " (" + detail + ")" : "")).slice(0, MAX_CAUSE_LENGTH);
    try {
      const { sha256: suiteSha256 } = await publishTestRunFile(publisher, evidence, suiteBytes, ".json");
      const { sha256: reportSha256 } = await publishTestRunFile(publisher, evidence, reportBytes, ".jsonl");
      const { sha256: resolutionLogSha256 } = await publishTestRunFile(publisher, evidence, logBytes, ".jsonl");
      await publishRunRecord(publisher, evidence, runId, {
        kind, id, status: "failed", authority: "fixture", cause, bindings,
        evidence: [{ name: "report", sha256: reportSha256 }, { name: "resolution-log", sha256: resolutionLogSha256 },
          { name: "suite", sha256: suiteSha256 }],
        testRun: { suiteSha256, reportSha256, requiredChecks, passedRequired },
      });
    } catch (failure) {
      failure.cause = error;
      throw failure;
    }
    throw error;
  }

  if (suite.build) return publishFailure(new QualificationRunError("plugin_build_refused",
    "this suite declares a build step, and this command does not run one"));
  const { sourceGitEnvironment, publishObservedRun } = await import("./qualification-observe-command.mjs");
  const { PLUGIN_FOLDERS } = await import("./qualification-plugin-tree.mjs");
  await checkPluginSdkSource({ runCommand: context.runCommand, env: sourceGitEnvironment(context.env), fs,
    sdkRoot: await realpath(resolve(import.meta.dirname, "..")), sourceCommit: identities.source.commit });
  const suiteSource = { repository: "plugin", revision: identities.pluginRevisions[plugin],
    path: PLUGIN_FOLDERS[plugin] + "/qualification-suite.json" };
  let observed, counts;
  try {
    observed = await observe({ kind, runId, suiteBytes, suiteSource, bindings, plugin: { options: preflightOptions(options) } });
    counts = assertCompleteTestRun({ suite, reportBytes: observed.reportBytes, exitCode: 0 });
    if (observed.counts?.requiredChecks !== counts.requiredChecks || observed.counts.passedRequired !== counts.passedRequired)
      throw Object.assign(new QualificationEvidenceError("test_run_incomplete", "Observer counts differ from the report"), { reason: "counts-mismatch" });
  } catch (error) {
    return publishFailure(error, observed?.reportBytes, observed?.resolutionBytes);
  }
  return publishObservedRun({ fs, evidenceDirectory: evidence, kind, runId, bindings, observed, counts });
}

function printReceipt(context, receipt) {
  context.stdout.write(`${receipt.recordSha256}  ${receipt.recordPath}\n`);
  return receipt;
}

/** Observes the checked suite and returns its receipt. Publishes regression failures before rethrowing them. */
export async function runPluginRegression(checked, options, context) {
  const { observeRunner } = await import("./qualification-observer.mjs");
  return runObservedRegression(checked, options, context, { observe: observeRunner, fs: context.fs });
}

/** Returns the receipt using test ports. Rejects a missing observer or the real evidence filesystem. */
export async function pluginCommandForTests(options, context, { observe, fs, checked } = {}) {
  const { nodeEvidenceFs, QualificationEvidenceError } = await import("./produce-qualification-manifest.mjs");
  if (typeof observe !== "function") throw Object.assign(
    new QualificationEvidenceError("test_entry_requires_observer", "Provide a test observer"), { reason: "observer" });
  if (!fs || fs === nodeEvidenceFs) throw Object.assign(
    new QualificationEvidenceError("test_entry_requires_injected_fs", "Provide a test filesystem"), { reason: "fs" });
  checked ??= await preflightPlugin(preflightOptions(options), { ...context, fs });
  return printReceipt(context, await runObservedRegression(checked, options, context, { observe, fs }));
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
    const checked = await preflightPlugin(preflightOptions(options), context);
    printReceipt(context, await runPluginRegression(checked, options, context));
    return 0;
  },
};

/** Requires the consume receipts at dispatch. Returns zero on success or throws the plugin refusal. */
export const observedPluginCommand = {
  usage: pluginCommand.usage + " --receipts <dir>",
  options: { ...pluginCommand.options, required: [...pluginCommand.options.required, "receipts"] },
  run: (options, context) => pluginCommand.run(options, context),
};
