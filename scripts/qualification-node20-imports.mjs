import { constants, realpathSync } from "node:fs";
import { open, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { assertProductionMode, cleanChildEnvironment, QualificationRunError } from "./qualification-mode-guard.mjs";
import { consumeImports, publicEntries } from "./release-checks.mjs";
import { isRecord, validatePolicy } from "./release-policy-rules.mjs";

/** Required version for both parent import passes. */
export const NODE22_VERSION = "22.22.2";
/** Required version for the without-native child. */
export const NODE20_VERSION = "20.19.0";
const NODE20_MANIFEST_MAX_BYTES = 8 * 1024 * 1024, NODE20_OUTPUT_MAX_BYTES = 65_536, NODE20_IMPORTS_TIMEOUT_SECONDS = 300;
const CHILD_SCRIPT = fileURLToPath(import.meta.url), schema = "dacs-node20-imports/v1", LOG_LIMIT = 4096;
const exclude = [{ name: "@kynesyslabs/dacs-node", subpath: "./sqlite" }], rejection = "ERR_UNKNOWN_BUILTIN_MODULE";
const includeEntry = exclusions => (artifact, entry) => !exclusions.some(e => e.name === artifact.manifest.name && e.subpath === entry.subpath);
const keysAre = (value, names) => isRecord(value) && equal(Object.keys(value).sort(), names.split(" "));
const logInto = lines => line => { if (lines.length < LOG_LIMIT) lines.push(String(line)); };
function refuse(code = "node20_imports_failed", cause) { throw new QualificationRunError(code, code.replaceAll("_", " "), { cause }); }

function entriesOf({ artifacts, policy, exclude }) {
  const include = includeEntry(exclude);
  return artifacts.flatMap((artifact, i) => publicEntries(artifact.manifest, artifact.files).filter(entry => include(artifact, entry))
    .map(({ subpath }) => ({ name: artifact.name, subpath, listed: policy.packages[i].node20ImportRejections?.includes(subpath) ?? false })));
}

function checkNode20Result(stdout, manifest) {
  let result;
  try { result = admitRawJson(Buffer.from(stdout), { maxBytes: NODE20_OUTPUT_MAX_BYTES }); }
  catch (cause) { refuse("node20_result_malformed", cause); }
  const expected = entriesOf(manifest);
  if (!keysAre(result, "entries nodeVersion") || !Array.isArray(result.entries) || result.entries.length !== expected.length) refuse("node20_result_malformed");
  if (result.nodeVersion !== NODE20_VERSION) refuse("node20_version_mismatch");
  for (const [i, { name, subpath, listed }] of expected.entries()) {
    const row = result.entries[i], rejected = row?.outcome === "rejected";
    if (!keysAre(row, "code outcome package subpath") || row.package !== name || row.subpath !== subpath ||
        !(rejected ? row.code === rejection : row.outcome === "imported" && row.code === null)) refuse("node20_result_malformed");
    if (rejected !== listed) refuse(rejected ? "node20_rejection_unlisted" : "node20_rejection_missing");
  }
  return { ...result, outputSha256: sha256Hex(stdout) };
}

async function runNode20Imports({ node20Binary, scratch, env, candidate }, root, packages, ports) {
  if (typeof node20Binary !== "string" || !isAbsolute(node20Binary)) refuse("node20_binary_invalid");
  const { runReleaseCommand, withoutCredentials } = await import("./release-command.mjs");
  const consumerRoot = await realpath(root), path = join(scratch, "node20-imports.json");
  const artifacts = packages.map(({ manifest, files }) => ({ name: manifest.name, manifest, files }));
  const manifest = { schema, consumerRoot, artifacts, exclude, policy: candidate.policy, policySha256: candidate.policyDigest };
  const bytes = Buffer.from(JSON.stringify(manifest));
  if (bytes.length > NODE20_MANIFEST_MAX_BYTES) refuse();
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  const result = await (ports.runCommand ?? runReleaseCommand)(node20Binary, [CHILD_SCRIPT, "--manifest", path], {
    cwd: consumerRoot, env: withoutCredentials(cleanChildEnvironment(env)), seconds: NODE20_IMPORTS_TIMEOUT_SECONDS, maxOutputBytes: NODE20_OUTPUT_MAX_BYTES,
  });
  const { cause, exitCode, signal, timedOut, stdout } = result;
  if (cause?.code === "output_oversized" || timedOut || signal || exitCode !== 0 || cause)
    refuse(cause && cause.code !== "output_oversized" && !timedOut && !signal ? "node20_binary_unavailable" : "node20_imports_failed", cause ?? result);
  return checkNode20Result(stdout, manifest);
}

/** Returns import evidence for both runtimes or rejects invalid policy, imports or child output. */
export async function runEmptyDirectoryImports(input, ports = {}) {
  const { candidate, installed: { consumers } } = input, nodeVersion = ports.nodeVersion ?? process.versions.node;
  try { (ports.validatePolicy ?? validatePolicy)(candidate.policy); } catch (cause) { refuse("imports_policy_missing", cause); }
  if (sha256Hex(canonicalize(candidate.policy)) !== candidate.policyDigest) refuse("imports_policy_mismatch");
  if (nodeVersion !== NODE22_VERSION) refuse("node22_version_mismatch");
  const { consumerPackages } = await import("./release-consumer-commands.mjs");
  const plain = consumerPackages(candidate.artifacts, "without-native"), log = logInto([]);
  try {
    const check = ports.consumeImports ?? consumeImports;
    await check(consumers["without-native"], plain, log, includeEntry(exclude), candidate.policy);
    await check(consumers["with-native"], consumerPackages(candidate.artifacts, "with-native"), log, includeEntry([]), candidate.policy);
  } catch (cause) { refuse("imports_failed", cause); }
  try { return { node22: { nodeVersion }, node20: await runNode20Imports(input, consumers["without-native"], plain, ports) }; }
  catch (cause) { if (cause instanceof QualificationRunError) throw cause; refuse("node20_imports_failed", cause); }
}

async function readManifest(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > NODE20_MANIFEST_MAX_BYTES) refuse();
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) refuse();
      offset += bytesRead;
    }
    return admitRawJson(bytes, { maxBytes: NODE20_MANIFEST_MAX_BYTES });
  } finally { await file.close(); }
}

async function checkManifest(value) {
  if (!keysAre(value, "artifacts consumerRoot exclude policy policySha256 schema") || value.schema !== schema || !equal(value.exclude, exclude)) refuse();
  const { policy, consumerRoot, artifacts } = value;
  validatePolicy(policy);
  if (sha256Hex(canonicalize(policy)) !== value.policySha256 || !isAbsolute(consumerRoot) || await realpath(consumerRoot) !== consumerRoot ||
      !(await stat(join(consumerRoot, "node_modules"))).isDirectory() || !Array.isArray(artifacts) || artifacts.length !== 3) refuse();
  for (const [i, artifact] of artifacts.entries()) {
    if (!keysAre(artifact, "files manifest name") || artifact.name !== policy.packages[i].name || artifact.manifest.name !== artifact.name ||
        !Array.isArray(artifact.files) || !(await realpath(join(consumerRoot, "node_modules", artifact.name))).startsWith(consumerRoot + sep)) refuse();
  }
}

function loggedEntry({ name, subpath, listed }, lines) {
  const spec = name + (subpath === "." ? "" : subpath.slice(1));
  const imported = lines.includes("imported " + spec), rejected = lines.includes("rejected " + spec + ": node:sqlite is not available on Node 20");
  if (imported === rejected || (rejected && !listed)) refuse();
  return { package: name, subpath, outcome: imported ? "imported" : "rejected", code: imported ? null : rejection };
}

/** Runs the guarded child. Returns zero with one result line or one with a coded stderr refusal. */
export async function main(argv, io = {}) {
  try {
    assertProductionMode({ execArgv: io.execArgv ?? process.execArgv, env: io.env ?? process.env });
    if (argv.length !== 2 || argv[0] !== "--manifest" || !isAbsolute(argv[1])) refuse();
    const manifest = await readManifest(argv[1]), lines = [];
    await checkManifest(manifest);
    const { consumerRoot, artifacts, policy, exclude } = manifest;
    await (io.consumeImports ?? consumeImports)(consumerRoot, artifacts, logInto(lines), includeEntry(exclude), policy);
    const entries = entriesOf(manifest).map(entry => loggedEntry(entry, lines));
    (io.stdout ?? process.stdout).write(JSON.stringify({ nodeVersion: process.versions.node, entries }) + "\n");
    return 0;
  } catch (cause) {
    const { code, message } = cause instanceof QualificationRunError ? cause : new QualificationRunError("node20_imports_failed", "child import check failed", { cause });
    (io.stderr ?? process.stderr).write(JSON.stringify({ code, message }) + "\n");
    return 1;
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === CHILD_SCRIPT) process.exitCode = await main(process.argv.slice(2));
