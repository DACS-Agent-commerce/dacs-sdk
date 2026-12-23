// The release qualification commands, behind one dispatcher: `main` parses a command's options, runs it, and turns a
// refusal into one JSON line on standard error and an exit code.
//
// Only Node built-ins, the publication layer and command modules that import nothing else are imported here, so the
// command list and usage errors need no built SDK. A command imports the modules that read the built SDK when it runs.
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createEvidencePublisher, PLUGIN_NAMES, PLUGIN_PACKAGE_MAX_BYTES, QualificationEvidenceError, resolveQualificationContext,
} from "./produce-qualification-manifest.mjs";
import { assertProductionMode } from "./qualification-mode-guard.mjs";
// The plugin command loads only Node, the release command and the mode guard here.
// It loads modules that need built output inside preflight, so usage works before a build.
import { observedPluginCommand } from "./qualification-plugin.mjs";
import { recordTestRunCommand } from "./qualification-record-test-run.mjs";
import { twoProcessCommand } from "./qualification-two-process.mjs";

export { PLUGIN_NAMES, PLUGIN_PACKAGE_MAX_BYTES };

/** The largest plugin `package-lock.json` the graph command reads, in bytes. A lock is admitted only up to the 1 MiB raw
 * JSON default, so a larger lock within this bound is refused as malformed. */
export const PLUGIN_LOCK_MAX_BYTES = 8 * 1024 * 1024;

const USAGE_CODE = "qualification_usage";
const REVISION = /^[0-9a-f]{40}$/;
const EXIT_CODES = new Set([0, 1, 2]);
const RECEIPT_FILES = ["package.json", "package-lock.json"];

const usageError = (message) => new QualificationEvidenceError(USAGE_CODE, message);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Parses `args`, a list of `--name value` pairs, against `entry.options` (`required`, `optional` and `repeatable`
 * lists of long names). Returns an object keyed by name: one string per option, and for a repeatable name an array of
 * its values in argument order. Reads no file. Throws `qualification_usage` for any other token, a missing, empty or
 * `--`-leading value, a repeated name that is not repeatable, and a missing required name.
 */
export function parseQualificationOptions(entry, args) {
  const { required, optional, repeatable } = entry.options;
  const known = new Set([...required, ...optional]);
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const token = args[index];
    const name = token.startsWith("--") ? token.slice(2) : undefined;
    if (!known.has(name)) throw usageError(`${token} is not an option of this command`);
    const value = args[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) throw usageError(`--${name} needs a value`);
    if (repeatable.includes(name)) options[name] = [...(options[name] ?? []), value];
    else if (Object.hasOwn(options, name)) throw usageError(`--${name} is given more than once`);
    else options[name] = value;
  }
  const missing = required.find((name) => !Object.hasOwn(options, name));
  if (missing !== undefined) throw usageError(`--${missing} is required`);
  return options;
}

// Refuses a `--plugin` value, or a `--plugin-revision` name before its first `=`, that names no known plugin.
function assertKnownPlugins(options) {
  const named = [options.plugin, ...(options["plugin-revision"] ?? []).map((value) => value.split("=")[0])];
  const unknown = named.find((name) => name !== undefined && !PLUGIN_NAMES.includes(name));
  if (unknown !== undefined) throw usageError(`${unknown} is not a plugin; the plugins are ${PLUGIN_NAMES.join(" and ")}`);
}

// Reads a plugin's candidate tree, computes its graph identity from the strict provenance's five archives, publishes
// the exact bytes read as `<evidence>/graphs/plugin-<name>/`, and only then prints the identity.
async function recordPluginGraph(options, context) {
  const { readNoFollowEvidence } = await import("./qualification-result-records.mjs");
  const { readStrictProvenance } = await import("./qualification-producer.mjs");
  const { admittedArchivesOf, dependencyGraphIdentity, QualificationManifestError } = await import("./qualification-manifest.mjs");
  const { admitRawJson } = await import("@kynesyslabs/dacs/canonical");
  const { plugin } = options;
  const tree = resolve(options.tree), evidence = resolve(options.evidence);
  const { archives } = await readStrictProvenance(resolve(options.provenance), context.fs);
  const packagePath = join(tree, "package.json"), lockPath = join(tree, "package-lock.json");
  const packageBytes = await readNoFollowEvidence(context.fs, packagePath, PLUGIN_PACKAGE_MAX_BYTES);
  const lockBytes = await readNoFollowEvidence(context.fs, lockPath, PLUGIN_LOCK_MAX_BYTES);
  let manifest;
  try { manifest = admitRawJson(packageBytes); } catch (cause) {
    throw new QualificationEvidenceError("plugin_graph_input_invalid", `${packagePath} is not admissible JSON`, { cause });
  }
  if (!isPlainObject(manifest)) throw new QualificationEvidenceError("plugin_graph_input_invalid", `${packagePath} is not a JSON object`);
  let lock;
  // Admitted at core's 1 MiB default: a larger lock is refused here rather than read back by the producer.
  try { lock = admitRawJson(lockBytes); } catch (cause) {
    throw new QualificationManifestError("graph_lock_malformed", `${lockPath} is not admissible JSON`, { detail: { path: lockPath }, cause });
  }
  const graphIdentity = dependencyGraphIdentity(lock, admittedArchivesOf({ packages: archives }));

  const directory = join(evidence, "graphs", `plugin-${plugin}`);
  const publisher = createEvidencePublisher(context.fs);
  for (const path of [evidence, join(evidence, "graphs"), directory]) await publisher.ensureDirectory(path);
  const receipt = { "package.json": packageBytes, "package-lock.json": lockBytes };
  for (const name of RECEIPT_FILES) {
    const { outcome } = await publisher.publishExclusive(directory, name, receipt[name]);
    if (outcome === "different") {
      throw new QualificationEvidenceError("graph_receipt_conflict", `${join(directory, name)} already holds other bytes; they are left as they are`);
    }
  }
  context.stdout.write(`${JSON.stringify({ plugin, graphIdentity })}\n`);
  return 0;
}

// The `--plugin-revision <name>=<40 hex>` values as `{ <name>: <revision> }`. Throws `qualification_usage` for a value
// without `=`, a revision that is not 40 lower-case hex digits, or a name given twice.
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

// Runs the manifest producer with its own defaults and prints `<sha256>  <path>` of the manifest it read back.
async function produceManifest(options, context) {
  const pluginRevisions = pluginRevisionMap(options["plugin-revision"]);
  const { produceQualificationManifest } = await import("./qualification-producer.mjs");
  const { manifestSha256, manifestPath } = await produceQualificationManifest({
    evidenceDirectory: resolve(options.evidence), provenancePath: resolve(options.provenance), receiptsDirectory: resolve(options.receipts),
    pluginRevisions, nodeRecordPath: resolve(options["node-record"]),
  }, { fs: context.fs });
  context.stdout.write(`${manifestSha256}  ${manifestPath}\n`);
  return 0;
}

/**
 * The qualification commands by name. An entry is `{ usage, options: { required, optional, repeatable }, run }`, where
 * `run(options, context)` resolves the exit code 0, 1 or 2, or throws a refusal with a string `code`.
 */
export const QUALIFICATION_COMMANDS = {
  plugin: observedPluginCommand,
  "record-plugin-graph": {
    usage: "record-plugin-graph --evidence <dir> --plugin <http-mcp|stdio> --tree <dir> --provenance <file>",
    options: { required: ["evidence", "plugin", "tree", "provenance"], optional: [], repeatable: [] },
    run: recordPluginGraph,
  },
  "produce-manifest": {
    usage: "produce-qualification-manifest.mjs --evidence <dir> --provenance <file> --receipts <dir> --node-record <file> "
      + "--plugin-revision <name>=<40 hex> --plugin-revision <name>=<40 hex>",
    options: { required: ["evidence", "provenance", "receipts", "node-record", "plugin-revision"], optional: [], repeatable: ["plugin-revision"] },
    run: produceManifest,
  },
  "observe-test-run": {
    usage: "observe-test-run --kind <r1|r2> --run-id <id> --evidence <dir> --provenance <file> --node-record <file> "
      + "--receipts <dir> --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>",
    options: { required: ["kind", "run-id", "evidence", "provenance", "node-record", "receipts", "plugin-revision"],
      optional: [], repeatable: ["plugin-revision"] },
    run: async (options, context) => (await import("./qualification-observe-command.mjs")).observeTestRunCommand(options, context),
  },
  "record-test-run": recordTestRunCommand,
  "two-process": twoProcessCommand,
};

const writeRefusal = (context, code, message) => context.stderr.write(`${JSON.stringify({ code, message })}\n`);

/**
 * Runs the command `argv[0]` with the options `argv.slice(1)`. `context` holds `stdout`, `stderr`, `fs`, `env` and
 * `now`; a missing member defaults to the process's own and any other member reaches the command unchanged. Resolves
 * 2 after writing the usage for an unknown command or a usage refusal, the command's own 0, 1 or 2, or 1 after writing
 * `{"code","message"}` for any other refusal or result. Never rejects.
 */
export async function main(argv, context = {}) {
  try { assertProductionMode({ execArgv: context.execArgv ?? process.execArgv, env: context.env ?? process.env }); }
  catch (error) {
    writeRefusal({ stderr: context.stderr ?? process.stderr }, error.code, error.message);
    return 1;
  }
  context = resolveQualificationContext(context);
  const name = argv[0];
  if (name === undefined || !Object.hasOwn(QUALIFICATION_COMMANDS, name)) {
    context.stderr.write(`usage: run-qualification.mjs <command> --<option> <value> ...; the commands are ${Object.keys(QUALIFICATION_COMMANDS).join(", ")}\n`);
    return 2;
  }
  const entry = QUALIFICATION_COMMANDS[name];
  try {
    const options = parseQualificationOptions(entry, argv.slice(1));
    assertKnownPlugins(options);
    const code = await entry.run(options, context);
    if (EXIT_CODES.has(code)) return code;
    writeRefusal(context, "qualification_exit_invalid", `${name} ended with ${String(code)}, not 0, 1 or 2`);
    return 1;
  } catch (error) {
    if (error?.code === USAGE_CODE) {
      context.stderr.write(`${error.message}\nusage: ${entry.usage}\n`);
      return 2;
    }
    writeRefusal(context, typeof error?.code === "string" ? error.code : "qualification_failed", error?.message ?? String(error));
    return 1;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
