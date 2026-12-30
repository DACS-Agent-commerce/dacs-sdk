import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { admitRawJson, canonicalize } from "@kynesyslabs/dacs/canonical";
import { PLUGIN_PACKAGE_MAX_BYTES, QualificationEvidenceError } from "./produce-qualification-manifest.mjs";
import { admittedArchivesOf, CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, lockEntryName } from "./qualification-manifest.mjs";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
import { PLUGIN_GIT_OUTPUT_MAX_BYTES } from "./qualification-plugin.mjs";
import { readNoFollowEvidence } from "./qualification-result-records.mjs";
import { parseQualificationSuite, QUALIFICATION_SUITE_MAX_BYTES } from "./qualification-test-run.mjs";
import { packages } from "./release-checks.mjs";
import { isRecord } from "./release-policy-rules.mjs";

/** Repository folder whose contents form each plugin's candidate tree. */
export const PLUGIN_FOLDERS = Object.freeze({ "http-mcp": "http-mcp", stdio: "stdio-mcp" });
const TREE_MAX_ENTRIES = 20_000;
const TREE_FILE_MAX_BYTES = 16 * 1024 * 1024;
const SDK_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const SDK_NAMES = new Set(packages.map(entry => entry.name));
const MANIFEST = "package.json", LOCK = "package-lock.json", SUITE = "qualification-suite.json";

function mismatch(reason, message, extra, cause) {
  return new QualificationRunError("plugin_tree_source_mismatch", `${reason}: ${message}`, { detail: { reason, ...extra }, cause });
}
const graphFault = (cause, detail) => new QualificationRunError("plugin_graph_mismatch",
  cause?.message ?? "candidate graph differs from its receipt", { cause, detail });

/** Returns the Git object id of the supplied file bytes, including Git's blob header in the hash. */
export function gitBlobId(bytes) {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** Returns the real candidate directory. Throws plugin_tree_not_isolated for missing, invalid or overlapping paths. */
export async function assertIsolatedTree(checkout, tree) {
  const invalid = (detail, cause) => new QualificationRunError("plugin_tree_not_isolated",
    `expected separate checkout and candidate directories (${detail})`, { detail, cause });
  async function directory(path, label) {
    try {
      const resolved = await realpath(path);
      if ((await lstat(path)).isDirectory()) return resolved;
    } catch (cause) { throw invalid(label, cause); }
    throw invalid(label);
  }
  const source = await directory(checkout, "checkout"), candidate = await directory(tree, "tree");
  const contains = (a, b) => relative(a, b).split(sep)[0] !== "..";
  if (contains(source, candidate) || contains(candidate, source)) throw invalid("overlap");
  return candidate;
}

/** Reads the bounded suite and its bytes. Throws a source or suite error for an unsafe, malformed or wrong suite. */
export async function readPluginSuite(fs, tree, plugin) {
  let suiteBytes;
  try { suiteBytes = await readNoFollowEvidence(fs, join(tree, SUITE), QUALIFICATION_SUITE_MAX_BYTES + 1); }
  catch (cause) {
    if (cause.code === "evidence_oversized") {
      const error = new QualificationEvidenceError("suite_invalid", "the plugin suite is oversized", { cause });
      error.reason = "oversized";
      throw error;
    }
    throw mismatch(cause.code === "evidence_unsafe" ? "not-regular" : "suite-file-missing", SUITE, {}, cause);
  }
  const suite = parseQualificationSuite(suiteBytes);
  if (suite.kind !== `plugin-regression:${plugin}`)
    throw new QualificationRunError("suite_invalid", "suite names a different regression", { detail: "kind-mismatch" });
  return { suite, suiteBytes };
}

/** Admits the manifest and lock as the graph recorder does. Throws a source or graph refusal on invalid roots. */
export async function readTreeRoots(fs, tree) {
  let manifest;
  try {
    manifest = admitRawJson(await readNoFollowEvidence(fs, join(tree, MANIFEST), PLUGIN_PACKAGE_MAX_BYTES));
    if (!isRecord(manifest)) throw new Error("expected a plugin manifest object");
  } catch (cause) {
    throw mismatch(cause.code === "evidence_oversized" ? "limit-exceeded" : "manifest-differs", MANIFEST, {}, cause);
  }
  try {
    const lock = admitRawJson(await readNoFollowEvidence(fs, join(tree, LOCK), CONSUME_RECEIPT_LOCK_MAX_BYTES));
    if (!isRecord(lock) || !isRecord(lock.packages) || !Object.values(lock.packages).every(entry =>
      isRecord(entry) && (entry.link === undefined || entry.link === false))) throw new Error("expected lock entries without links");
    return { manifest, lock };
  } catch (cause) { throw graphFault(cause); }
}

async function listTracked(git, folder, revision) {
  const text = await git(["ls-tree", "-r", "-z", revision, "--", folder], { maxBytes: PLUGIN_GIT_OUTPUT_MAX_BYTES });
  const invalid = () => mismatch("listing-failed", "invalid Git tree listing");
  if (!text.endsWith("\0") || text.includes("\uFFFD")) throw invalid();
  const tracked = new Map(), prefix = folder + "/";
  for (const [row] of text.matchAll(/[^\0]*\0/g)) {
    if (tracked.size >= TREE_MAX_ENTRIES) throw mismatch("limit-exceeded", "too many Git entries");
    const fields = /^(\d{6}) (\w+) ([a-f0-9]{40})\t(.*)\0$/s.exec(row);
    if (!fields) throw invalid();
    const [, mode, type, oid, path] = fields;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw mismatch("not-regular", path);
    const name = path.slice(prefix.length);
    if (!path.startsWith(prefix) || name.includes("\\") || tracked.has(name)
      || name.split("/").some(part => !part || part === "." || part === "..")) throw invalid();
    tracked.set(name, oid);
  }
  return tracked;
}

function assertBuildOutputs(outputs, tracked) {
  const protectedPaths = new Set(["node_modules", MANIFEST, LOCK, SUITE, ...tracked.keys()]);
  const conflicts = (path, paths) => {
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
      if (paths.has(path.slice(0, end))) return true;
    }
    return false;
  };
  for (const path of outputs) if (conflicts(path, protectedPaths)) throw mismatch("build-output-invalid", path);
  for (const path of protectedPaths) if (conflicts(path, outputs)) throw mismatch("build-output-invalid", path);
}

async function walkTree(tree, skipped) {
  const files = new Map(), pending = [""];
  let count = 0;
  try {
    while (pending.length) {
      const parent = pending.pop();
      const entries = await readdir(join(tree, parent), { withFileTypes: true });
      count += entries.length;
      if (count > TREE_MAX_ENTRIES) throw mismatch("limit-exceeded", "too many candidate entries");
      for (const entry of entries) {
        const name = parent ? `${parent}/${entry.name}` : entry.name;
        const stat = await lstat(join(tree, name));
        if (!stat.isDirectory() && !stat.isFile()) throw mismatch("not-regular", name);
        if (skipped.has(name)) continue;
        if (stat.isDirectory()) pending.push(name);
        else files.set(name, stat.size);
      }
    }
  } catch (cause) {
    if (cause instanceof QualificationRunError) throw cause;
    throw mismatch("not-regular", "cannot inspect candidate tree", {}, cause);
  }
  return files;
}

const manifestFault = detail => mismatch("manifest-differs", detail, { detail });

function splitManifest(manifest) {
  if (!isRecord(manifest)) throw manifestFault("manifest-member");
  const sdk = [], rest = { ...manifest };
  for (const section of SDK_SECTIONS) {
    if (!Object.hasOwn(manifest, section)) continue;
    if (!isRecord(manifest[section])) throw manifestFault("manifest-member");
    rest[section] = { ...manifest[section] };
    for (const [name, spec] of Object.entries(manifest[section])) {
      if (typeof spec !== "string" || !spec) throw manifestFault("manifest-member");
      if (SDK_NAMES.has(name)) {
        sdk.push(`${section}:${name}`);
        delete rest[section][name];
      }
    }
  }
  return { sdk: sdk.sort(), rest };
}

function assertSdkResolutions({ manifest, lock }, archives) {
  for (const section of SDK_SECTIONS) {
    for (const name of Object.keys(manifest[section] ?? {})) {
      const location = `node_modules/${name}`, entry = lock.packages[location];
      let resolved;
      try { if (entry) resolved = lockEntryName(location, entry); }
      catch (cause) { throw graphFault(cause); }
      if (SDK_NAMES.has(name)) {
        const archive = archives.find(item => item.name === name);
        if (!archive || resolved !== name || entry.version !== archive.version || entry.integrity !== archive.integrity)
          throw manifestFault("sdk-set");
      } else if (SDK_NAMES.has(resolved)) throw manifestFault("sdk-alias");
    }
  }
}

async function assertManifestBound(git, oid, roots, archives) {
  if (!oid) throw mismatch("manifest-differs", "no reviewed manifest");
  const bytes = Buffer.from(await git(["cat-file", "blob", oid], { maxBytes: PLUGIN_PACKAGE_MAX_BYTES + 1 }));
  if (bytes.length > PLUGIN_PACKAGE_MAX_BYTES || gitBlobId(bytes) !== oid) throw mismatch("manifest-differs", "invalid manifest blob");
  let reviewed;
  try { reviewed = splitManifest(admitRawJson(bytes)); }
  catch (cause) { throw mismatch("manifest-differs", "invalid reviewed manifest", {}, cause); }
  const candidate = splitManifest(roots.manifest);
  if (!candidate.sdk.length || canonicalize(candidate.sdk) !== canonicalize(reviewed.sdk)) throw manifestFault("sdk-set");
  assertSdkResolutions(roots, archives);
  if (canonicalize(candidate.rest) !== canonicalize(reviewed.rest)) throw manifestFault("manifest-member");
}

async function checkBlob(fs, path, oid) {
  let bytes;
  try { bytes = await readNoFollowEvidence(fs, path, TREE_FILE_MAX_BYTES); }
  catch (cause) {
    const reasons = { evidence_oversized: "limit-exceeded", evidence_unsafe: "not-regular" };
    throw mismatch(reasons[cause.code] ?? "blob-differs", path, {}, cause);
  }
  if (gitBlobId(bytes) !== oid) throw mismatch("blob-differs", path);
}

/** Checks candidate files against the given commit. Throws on unsafe paths, changed source or unreviewed dependencies. */
export async function assertSourceBound({ git, fs, tree, plugin, suite, roots, archives, revision }) {
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision))
    throw mismatch("listing-failed", "revision is not a 40-hex commit");
  const tracked = await listTracked(git, PLUGIN_FOLDERS[plugin], revision);
  const outputs = new Set(suite.buildOutput);
  assertBuildOutputs(outputs, tracked);
  const files = await walkTree(tree, new Set(["node_modules", LOCK, ...outputs]));
  for (const [name, size] of files) {
    if (name === MANIFEST) continue;
    if (!tracked.has(name)) throw mismatch("untracked", name);
    if (size > TREE_FILE_MAX_BYTES) throw mismatch("limit-exceeded", name);
    await checkBlob(fs, join(tree, name), tracked.get(name));
  }
  for (const name of [SUITE, ...suite.files]) {
    if (!files.has(name)) throw mismatch("suite-file-missing", name);
  }
  for (const name of tracked.keys()) {
    if (name !== LOCK && !files.has(name)) throw mismatch("tracked-file-missing", name);
  }
  await assertManifestBound(git, tracked.get(MANIFEST), roots, archives);
}

/** Returns the recorded identity or throws plugin_graph_mismatch if either graph or the receipt fails verification. */
export async function assertRecordedGraph({ fs, evidence, plugin, roots, archives }) {
  let expected, observed;
  try {
    const receipt = await readTreeRoots(fs, join(evidence, "graphs", `plugin-${plugin}`));
    const triples = admittedArchivesOf({ packages: archives });
    expected = dependencyGraphIdentity(receipt.lock, triples);
    observed = dependencyGraphIdentity(roots.lock, triples);
    if (canonicalize(splitManifest(receipt.manifest).sdk) !== canonicalize(splitManifest(roots.manifest).sdk))
      throw manifestFault("sdk-set");
    assertSdkResolutions(receipt, archives);
  } catch (cause) {
    throw graphFault(cause.cause ?? cause, { expected, observed });
  }
  if (expected !== observed) throw graphFault(undefined, { expected, observed });
  return expected;
}
