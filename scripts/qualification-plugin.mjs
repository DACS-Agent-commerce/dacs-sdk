import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
import { runReleaseCommand, withoutCredentials } from "./release-command.mjs";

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

/** Checks plugin inputs without running the regression. Returns zero on success or throws the preflight refusal. */
export const pluginCommand = {
  usage: "plugin --evidence <dir> --run-id <id> --plugin <http-mcp|stdio> --checkout <dir> --tree <dir> "
    + "--provenance <file> --node-record <file> --plugin-revision http-mcp=<sha> --plugin-revision stdio=<sha>",
  options: {
    required: ["evidence", "run-id", "plugin", "checkout", "tree", "provenance", "node-record", "plugin-revision"],
    optional: [], repeatable: ["plugin-revision"],
  },
  async run(options, context) {
    const { plugin } = await preflightPlugin(options, context);
    context.stdout.write(JSON.stringify({ plugin, preflight: "checked", regression: "not-run" }) + "\n");
    return 0;
  },
};
