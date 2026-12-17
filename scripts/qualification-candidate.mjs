import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs } from "./produce-qualification-manifest.mjs";
import { MAX_ARCHIVE_BYTES, readPackedArchive } from "./publish-exact-local-registry.mjs";
import { admitConsumedGraphs, admittedArchivesOf } from "./qualification-manifest.mjs";
import { cleanChildEnvironment, QualificationRunError } from "./qualification-mode-guard.mjs";
import { readNoFollowEvidence } from "./qualification-result-records.mjs";
import { consume, loadPolicy, readBoundedFile } from "./release-checks.mjs";
import { runReleaseCommand, withoutCredentials } from "./release-command.mjs";
import { isRecord } from "./release-policy-rules.mjs";

const GIT_COMMAND_TIMEOUT_SECONDS = 30, phases = ["without-native", "with-native"];
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const integrityOf = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");
function refuse(reason, detail, cause) {
  throw new QualificationRunError("candidate_" + reason, "release candidate: " + reason.replaceAll("_", " "), { detail, cause });
}

async function assertCheckoutMatches(cwd, source, env, run) {
  const options = { cwd, env: withoutCredentials(cleanChildEnvironment(env)), seconds: GIT_COMMAND_TIMEOUT_SECONDS };
  async function git(...args) {
    try {
      const result = await run("git", args, options);
      if (result.exitCode !== 0 || result.signal || result.timedOut || result.cause) throw result.cause ?? result;
      return result.stdout;
    } catch (cause) { refuse("source_mismatch", { field: "git" }, cause); }
  }
  const [commit, tree] = (await git("rev-parse", "HEAD", "HEAD^{tree}")).trimEnd().split("\n");
  const status = await git("status", "--porcelain=v1", "--untracked-files=no");
  const lock = await readBoundedFile(cwd, "package-lock.json").catch(cause => refuse("source_mismatch", { field: "lockfile" }, cause));
  for (const [field, value, expected] of [["commit", commit, source?.commit], ["tree", tree, source?.tree],
    ["lockfile", sha256Hex(lock), source?.lockfileSha256], ["tracked", status, ""]]) {
    if (typeof value !== "string" || value !== expected) refuse("source_mismatch", { field });
  }
}

async function archiveBytes(path, name, size) {
  try {
    if (await realpath(path) !== path) throw new Error("archive path changed");
    return await readNoFollowEvidence(nodeEvidenceFs, path, size ?? MAX_ARCHIVE_BYTES);
  } catch (cause) {
    if (cause.code === "evidence_oversized") refuse("archive_mismatch", { name, field: size ? "bytes" : "integrity" }, cause);
    refuse("archive_unreadable", { name }, cause);
  }
}

async function readFrozenArchive(directory, definition, { packages, version }) {
  const { name } = definition, entry = packages[name], filename = entry?.filename;
  if (!isRecord(entry)) refuse("provenance_invalid", { name });
  if (typeof filename !== "string" || !filename.endsWith(".tgz") || /[\\/\0]/.test(filename)) refuse("archive_path_invalid", { name });
  if (!Number.isInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > MAX_ARCHIVE_BYTES || !digest(entry.sha256) ||
      typeof entry.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) refuse("provenance_invalid", { name });
  const tarball = join(directory, filename), bytes = await archiveBytes(tarball, name, entry.bytes);
  for (const [field, value] of [["bytes", bytes.length], ["sha256", sha256Hex(bytes)], ["integrity", integrityOf(bytes)]])
    if (entry[field] !== value) refuse("archive_mismatch", { name, field });
  let packed;
  try { packed = readPackedArchive(bytes); } catch (cause) { refuse("archive_mismatch", { name, field: "manifest" }, cause); }
  const { manifest, files } = packed;
  if (manifest.name !== name || manifest.version !== version) refuse("archive_mismatch", { name, field: "manifest" });
  return { definition, manifest, tarball, files: [...files.keys()].map(file => file.slice("package/".length)), releasable: true };
}
/** Returns the frozen release candidate or rejects a checkout, policy or archive mismatch. */
export async function loadFrozenArtifacts({ releaseSetDirectory, provenance, sourceRoot, env = process.env }, ports = {}) {
  let root, policy;
  try { root = await realpath(sourceRoot); policy = await (ports.loadPolicy ?? loadPolicy)(root); }
  catch (cause) { refuse("policy_invalid", undefined, cause); }
  const directory = await realpath(releaseSetDirectory).catch(cause => refuse("archive_unreadable", undefined, cause));
  if (!isRecord(provenance)) refuse("provenance_invalid");
  await assertCheckoutMatches(root, provenance.source, env, ports.runCommand ?? runReleaseCommand);
  const names = policy.packages.map(p => p.name), { packages, version } = provenance;
  if (provenance.admission !== "strict-five" || typeof version !== "string" || !equal(provenance.order, names) ||
      !isRecord(packages) || !equal(Object.keys(packages), names)) refuse("provenance_invalid");
  const artifacts = [];
  for (const definition of policy.packages) artifacts.push(await readFrozenArchive(directory, definition, provenance));
  const archives = admittedArchivesOf({ packages: names.map(name => ({ name, version, sha256: packages[name].sha256, integrity: packages[name].integrity })) });
  return Object.freeze({ artifacts, archives, policy, policyDigest: sha256Hex(canonicalize(policy)) });
}

async function stageVerifiedArchives({ artifacts, archives }, scratch) {
  const directory = join(scratch, "archives"), staged = [];
  await mkdir(directory, { mode: 0o700 });
  for (const [index, artifact] of artifacts.entries()) {
    const { name } = artifact.manifest, bytes = await archiveBytes(artifact.tarball, name);
    if (name !== archives[index]?.name || integrityOf(bytes) !== archives[index].integrity) refuse("archive_mismatch", { name, field: "integrity" });
    const tarball = join(directory, basename(artifact.tarball));
    await writeFile(tarball, bytes, { flag: "wx", mode: 0o600 });
    staged.push({ ...artifact, tarball });
  }
  return staged;
}
/** Installs verified copies and returns both consumers and their disposer. Rejects unsafe options or failed installs. */
export async function installCandidateConsumers(input, ports = {}) {
  const { candidate, frozenGraphs, sourceRoot, scratchParent, authority, log } = input;
  if (authority === "production" && Object.hasOwn(input, "execute")) refuse("execute_refused");
  if (!["production", "fixture"].includes(authority) || typeof scratchParent !== "string" || !isAbsolute(scratchParent)) refuse("option_invalid");
  let scratch;
  const dispose = async () => scratch && rm(scratch, { recursive: true, force: true }).catch(cause => refuse("install_failed", undefined, cause));
  try {
    const parent = await realpath(scratchParent).catch(cause => refuse("option_invalid", undefined, cause));
    const path = relative(await realpath(sourceRoot), parent);
    if (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)) refuse("scratch_in_checkout");
    if (!(await stat(parent)).isDirectory()) refuse("option_invalid");
    scratch = await mkdtemp(join(parent, "dacs-qualify-"));
    const staged = await stageVerifiedArchives(candidate, scratch), receiptsDirectory = join(scratch, "receipts");
    const options = { policy: candidate.policy, sourceRoot, outputDirectory: receiptsDirectory };
    if (authority === "fixture") options.execute = input.execute;
    try { await (ports.consume ?? consume)(staged, scratch, log ?? (() => {}), options); }
    catch (cause) { refuse("install_failed", undefined, cause); }
    const graphs = await assertCandidateGraphs({ candidate, frozenGraphs, receiptsDirectory });
    const consumers = Object.fromEntries(phases.map(phase => [phase, join(scratch, "consumer-" + phase)]));
    return { scratch, consumers, receiptsDirectory, graphs, dispose };
  } catch (cause) {
    await dispose();
    if (cause instanceof QualificationRunError) throw cause;
    refuse("install_failed", undefined, cause);
  }
}
/** Returns the two admitted graph identities or rejects changed or unreadable receipts. */
export async function assertCandidateGraphs({ candidate, receiptsDirectory, frozenGraphs }) {
  if (!isRecord(frozenGraphs) || Object.keys(frozenGraphs).length !== phases.length ||
      !phases.every(phase => digest(frozenGraphs["consume:" + phase]))) refuse("graph_mismatch");
  try { return await admitConsumedGraphs({ manifest: { packages: candidate.archives, dependencyGraphs: frozenGraphs }, receiptsDirectory }); }
  catch (cause) {
    if (cause.code === "qualification_dependency_graph_changed") refuse("graph_mismatch", cause.detail, cause);
    refuse("graph_unreadable", undefined, cause);
  }
}
