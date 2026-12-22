import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import npa from "npm-package-arg";
import semver from "semver";
import { MAX_ARCHIVE_BYTES, readArchive, readPackedArchive } from "./publish-exact-local-registry.mjs";
import { withoutCredentials } from "./release-command.mjs";
import { admittedNativeDriver, consumerPackages, externalPeers, runConsumerCommand } from "./release-consumer-commands.mjs";
import { validateReleaseIdentity } from "./release-identity.mjs";
import { isRecord as record, pathPattern, validateExactExports, validatePackedContent, validatePolicy } from "./release-policy-rules.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const POLICY_PATH = "scripts/release-policy.json";
const READ_CHUNK_BYTES = 64 * 1024;
// The largest consumer lock read; the qualification checks read the kept receipt locks under the same bound.
const RECEIPT_LOCK_MAX_BYTES = 8 * 1024 * 1024;
const REBUILD_LOG_CHARACTERS = 65_536;
// The checked-in policy, for the readers that are not yet handed one; every release check takes a validated policy.
const checkedInPolicy = JSON.parse(readFileSync(new URL("./release-policy.json", import.meta.url)));
export const { packages, plannedVersion } = checkedInPolicy;

// Refuses a policy that fails the policy rules, before the caller checks anything else.
function requirePolicy(policy) {
  try { validatePolicy(policy); }
  catch (error) { throw new Error(`release policy refused: invalid: ${error.message.split("\n").join("; ")}`, { cause: error }); }
}

const readCause = error => (error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "missing" : "unreadable");

async function readAtMost(handle, limit) {
  const chunks = [];
  let total = 0;
  while (total <= limit) {
    const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit + 1 - total));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

/**
 * Reads the regular file at `relativePath` under the directory `base` through one descriptor, at most MAX_ARCHIVE_BYTES
 * bytes. Resolves the bytes. Rejects `source read refused: <cause>: <path>`, where the cause is absolute, parent,
 * out-of-artifact, symlinked (any component under the base), missing, unreadable, not-regular or too-large.
 */
export async function readBoundedFile(base, relativePath) {
  const refuse = (cause, error) => { throw new Error(`source read refused: ${cause}: ${relativePath}`, error === undefined ? undefined : { cause: error }); };
  if (typeof relativePath !== "string" || relativePath === "" || relativePath === "." || relativePath.includes("\0")) refuse("out-of-artifact");
  if (/^[\\/]/.test(relativePath) || /^[A-Za-z]:/.test(relativePath)) refuse("absolute");
  if (relativePath.split(/[\\/]/).includes("..")) refuse("parent");
  if (relativePath.includes("\\")) refuse("out-of-artifact");
  let path, stats;
  try { path = await realpath(base); } catch (error) { refuse(readCause(error), error); }
  for (const segment of relativePath.split("/")) {
    path = join(path, segment);
    try { stats = await lstat(path); } catch (error) { refuse(readCause(error), error); }
    if (stats.isSymbolicLink()) refuse("symlinked");
  }
  if (!stats.isFile()) refuse("not-regular");
  if (stats.size > MAX_ARCHIVE_BYTES) refuse("too-large");
  let handle;
  try { handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (error) { refuse(error?.code === "ELOOP" ? "symlinked" : readCause(error), error); }
  try {
    const bytes = await readAtMost(handle, MAX_ARCHIVE_BYTES).catch(error => refuse("unreadable", error));
    if (bytes.length > MAX_ARCHIVE_BYTES) refuse("too-large");
    return bytes;
  } finally { await handle.close(); }
}

/** Returns a reader of a package's source files: `(relativePath) => Promise<Buffer>` through readBoundedFile under the package directory. */
export function createBoundedSourceReader(root, definition) {
  if (typeof root !== "string" || typeof definition?.directory !== "string") throw new TypeError("a source reader needs a root and a package directory");
  const base = resolve(root, definition.directory);
  return relativePath => readBoundedFile(base, relativePath);
}

/**
 * Reads and validates `<root>/scripts/release-policy.json` through readBoundedFile. Resolves the parsed policy. Rejects
 * `release policy refused: <reason>` (root must be a path, root missing, the reader's refusal, unparsable, invalid: <defects>)
 * with the original error as its cause. Runs no command.
 */
export async function loadPolicy(root) {
  if (typeof root !== "string") throw new Error("release policy refused: root must be a path");
  let base, bytes, policy;
  try { base = await realpath(root); } catch (error) { throw new Error("release policy refused: root missing", { cause: error }); }
  try { bytes = await readBoundedFile(base, POLICY_PATH); } catch (error) { throw new Error(`release policy refused: ${error.message}`, { cause: error }); }
  try { policy = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch (error) { throw new Error("release policy refused: unparsable", { cause: error }); }
  requirePolicy(policy);
  return policy;
}

/**
 * The release label of each policy package, in policy order. A package's SBOM is written as `<label>.cdx.json` and made in
 * a consumer directory named `sbom-<label>`; the written SBOM is rooted at the package's own archive, not that consumer.
 */
export const RELEASE_PACKAGE_LABELS = Object.freeze({
  "@kynesyslabs/dacs": "core",
  "@kynesyslabs/dacs-node": "host",
  "@kynesyslabs/dacs-client": "client",
  "@kynesyslabs/dacs-seller": "seller",
  "create-dacs-agent": "generator",
});
/**
 * The labels whose SBOM consumers omit optional packages during install and SBOM generation.
 */
export const SBOM_OMITS_OPTIONAL = new Set(["core"]);
const sections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"];
function registrySpec(value, policy) {
  if (typeof value !== "string") return false;
  try {
    const parsed = npa.resolve("dependency", value);
    const spec = parsed.type === "alias" ? parsed.subSpec : parsed;
    return ["version", "range", "tag"].includes(spec.type) &&
      !(parsed.type === "alias" && policy.packages.some(p => p.name === spec.name));
  } catch { return false; }
}
// Node can load these from an export target; maps, declarations and other files cannot be imported.
const runtimeTarget = /\.(?:[cm]?js|json)$/;
const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fail = message => { throw new Error(message); };

function entryTargets(p) {
  return ["bin", "main", "types"].flatMap(field => {
    if (!Object.hasOwn(p, field)) return [];
    const paths = field === "bin" && record(p[field]) ? Object.values(p[field]) : [p[field]];
    if (paths.some(path => typeof path !== "string" || !path)) fail(`invalid ${field} target`);
    return paths;
  });
}

function exportTargets(value) {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    let decoded;
    try { decoded = decodeURIComponent(value.slice(2)); } catch { fail(`invalid export target: ${value}`); }
    if (!value.startsWith("./") || /[%?#]/.test(value) || decoded.includes("\\") ||
        decoded.split("/").some(segment => /^(\.{1,2}|node_modules)$/i.test(segment))) fail(`invalid export target: ${value}`);
    return [value];
  }
  if (Array.isArray(value) || record(value)) {
    if (Object.hasOwn(value, "module-sync")) fail("unsupported export condition: module-sync");
    if (!Array.isArray(value) && Object.keys(value).some(key => /^\d+$/.test(key))) fail("invalid export condition");
    return Object.values(value).flatMap(exportTargets);
  }
  fail("invalid export target type");
}

function run(command, args, cwd, extraEnv = {}) {
  const env = withoutCredentials({ ...process.env, npm_config_fetch_timeout: "20000", npm_config_fetch_retries: "2",
    npm_config_fetch_retry_mintimeout: "1000", npm_config_fetch_retry_maxtimeout: "5000", ...extraEnv });
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`${command === process.execPath ? "node public-entry import" : `${command} ${args.join(" ")}`} failed (${result.status})\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

function exportMap(value) {
  if (typeof value === "string" || Array.isArray(value) || value === null) return { ".": value };
  if (value && Object.keys(value).length && Object.keys(value).every(key => !key.startsWith("."))) return { ".": value };
  const map = value ?? {};
  for (const key of Object.keys(map)) validateExportSubpath(key);
  return map;
}

function validateExportSubpath(key) {
  if (key !== "." && (!key.startsWith("./") ||
    /[%?#\\]/.test(key) || key.split("*").length > 2 ||
    key.slice(2).split("/").some(segment => /^(|\.{1,2}|node_modules)$/i.test(segment)))) fail(`invalid export subpath: ${key}`);
}

function importTarget(value) {
  if (typeof value === "string" || value === null) return value;
  if (Array.isArray(value)) {
    for (const child of value) { const target = importTarget(child); if (target) return target; }
    return null;
  }
  for (const [condition, child] of Object.entries(value ?? {})) {
    if (["node", "node-addons", "import", "default"].includes(condition)) {
      const target = importTarget(child);
      if (target !== undefined) return target;
    }
  }
}

function dependencyTargets(value, nested, path = "") {
  if (!record(value)) fail(`malformed dependency map: ${path}`);
  return Object.entries(value).flatMap(([key, child]) => {
    const name = path ? `${path}/${key}` : key;
    if (typeof child === "string") return [[name, child]];
    if (nested && record(child)) return dependencyTargets(child, true, name);
    fail(`malformed dependency value: ${name}`);
  });
}

function collectProblems(checks) {
  const errors = [];
  for (const check of checks) try { check(); } catch (error) { errors.push(...error.message.split("\n")); }
  return errors;
}

// The generator check still reads the checked-in policy; every other caller passes the policy it was handed.
function validateDependencies(p, policy = checkedInPolicy) {
  const errors = [];
  for (const section of sections) for (let [path, value] of Object.hasOwn(p, section) ?
    dependencyTargets(p[section], ["overrides", "resolutions"].includes(section), section) : []) {
    if (section === "overrides" && value.startsWith("$")) {
      const name = value.slice(1);
      value = p.dependencies?.[name] ?? p.devDependencies?.[name] ?? p.optionalDependencies?.[name];
    }
    if (!registrySpec(value, policy)) errors.push(`non-registry dependency in ${section}: ${value} (${path.slice(section.length + 1)})`);
  }
  if (errors.length) fail(errors.join("\n"));
}

function validateInternalPins(p, version, policy) {
  const errors = [];
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of policy.packages.map(d => d.name)) if (Object.hasOwn(p[section] ?? {}, name) && p[section][name] !== version) errors.push(`internal dependency must use exact release version: ${name}`);
  }
  if (errors.length) fail(errors.join("\n"));
}

// Checks an artifact set under a validated `policy`; when `planned`, exactly its five valid packages at its planned version.
export function validateArtifactSet(artifacts, planned = false, policy) {
  requirePolicy(policy);
  const { packages: definitions } = policy;
  if (planned) {
    if (artifacts.length !== definitions.length || definitions.some(definition =>
      artifacts.filter(a => a.manifest.name === definition.name && a.releasable).length !== 1))
      fail("strict release requires all five publicly releasable package identities");
    for (const { manifest } of artifacts) validateManifest(manifest, definitions.find(p => p.name === manifest.name), policy);
  }
  const version = planned ? policy.plannedVersion : artifacts[0]?.manifest.version;
  const names = new Set();
  for (const { manifest: p } of artifacts) {
    if (!definitions.some(d => d.name === p.name) || names.has(p.name)) fail(`unknown or duplicate release package identity: ${p.name}`);
    names.add(p.name);
    validateReleaseIdentity(p, p.name);
    if (p.version !== version) fail(`release versions differ: ${p.version} vs ${version}`);
    validateDependencies(p, policy);
    validateInternalPins(p, version, policy);
  }
}

/**
 * The SHA-256 of a package manifest's canonical JSON, with every object's keys sorted, so a formatting change alone does not
 * move it. A policy definition's `preparationManifestSha256` records this value; preparation refuses a manifest that differs from it.
 */
export function manifestSha256(manifest) {
  const json = JSON.stringify(manifest, (_, value) => value && typeof value === "object" && !Array.isArray(value) ?
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash("sha256").update(json).digest("hex");
}

function manifestProblems(p, definition, policy) {
  return collectProblems([
    () => validateDependencies(p, policy),
    () => { if (p.engines?.node !== policy.engines.node) fail(`engines.node must be the release range ${policy.engines.node}`); },
    () => validateExactExports(definition, p),
    () => Object.values(exportMap(p.exports)).flatMap(exportTargets),
    () => entryTargets(p),
    () => { if (Object.hasOwn(p, "private") && p.private !== false) fail("private package is not releasable"); },
    () => validateReleaseIdentity(p, definition.name),
    () => {
      const version = typeof p.version === "string" && semver.parse(p.version);
      if (!version || version.version + (version.build.length ? `+${version.build.join(".")}` : "") !== p.version) fail("invalid package version");
    },
    ...definition.requiredExports.map(key => () => {
      const value = exportMap(p.exports)[key];
      if (!value) fail(`missing public export ${key}`);
      const target = importTarget(value);
      if (!target || !runtimeTarget.test(target)) fail(`runtime target required for public export ${key}`);
    }),
  ]);
}

// Checks one manifest against its `definition` under a validated `policy`; throws one Error with one problem per line.
export function validateManifest(p, definition, policy) {
  requirePolicy(policy);
  const errors = manifestProblems(p, definition, policy);
  if (errors.length) fail(errors.join("\n"));
}

export function publicEntries(p, files) {
  const map = exportMap(p.exports), entries = new Map();
  const keys = Object.keys(map);
  if (keys.some(key => !key.startsWith("."))) fail("unsupported mixed export map");
  const matchKey = (key, subpath) => {
    if (!key.includes("*")) return key === subpath;
    const [prefix, suffix] = key.split("*");
    return subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length > prefix.length + suffix.length;
  };
  const effectiveKey = subpath => keys.includes(subpath) ? subpath : keys.filter(key => key.includes("*") && matchKey(key, subpath))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
  for (const [key, value] of Object.entries(map)) {
    if (value === null) continue;
    const paths = exportTargets(value);
    if (!paths.length) fail(`missing export target ${key}`);
    const captures = new Set();
    if (key.includes("*")) {
      if (key.split("*").length !== 2) fail(`unsupported export pattern ${key}`);
      for (const target of paths.filter(t => t.includes("*"))) {
        const matcher = new RegExp("^" + target.slice(2).split("*").map((part, i) =>
          (i === 0 ? "" : i === 1 ? "(.+)" : "\\1") + escapePattern(part)).join("") + "$");
        for (const file of files) { const match = matcher.exec(file); if (match) captures.add(match[1]); }
      }
      if (!captures.size) fail(`export ${key} has no packed matches`);
    } else captures.add("");
    for (const capture of captures) {
      const subpath = key.replace("*", () => capture);
      if (effectiveKey(subpath) !== key) continue;
      validateExportSubpath(subpath);
      // Node substitutes the capture only for pattern keys; elsewhere a star is a literal filename character.
      const concrete = key.includes("*") ? paths.flatMap(target => exportTargets(target.replaceAll("*", () => capture))) : paths;
      for (const target of concrete) if (!files.includes(target.slice(2))) fail(`missing packed target: ${target} (${subpath})`);
      entries.set(subpath, { subpath, json: concrete.some(t => t.endsWith(".json")) });
    }
  }
  return [...entries.values()];
}

export function validateFiles(definition, p, files) {
  for (const file of files) {
    if (isAbsolute(file) || file.split("/").some(s => s === ".." || s === ".") || file.includes("\\")) fail(`invalid packed path: ${file}`);
    if (!definition.allow.some(glob => pathPattern(glob).test(file))) fail(`outside allow-list: ${file}`);
  }
  const literalExportTargets = Object.entries(exportMap(p.exports)).flatMap(([key, value]) =>
    exportTargets(value).filter(target => !key.includes("*") || !target.includes("*")));
  const required = ["./package.json", ...literalExportTargets, ...entryTargets(p)];
  for (const target of required) {
    const path = target.startsWith("./") ? target.slice(2) : target;
    if (path.split("/").some(s => s === ".." || s === ".") || isAbsolute(path) || path.includes("\\")) fail(`invalid export target: ${target}`);
    // Pattern-key targets containing a star are checked per concrete capture by publicEntries below.
    if (!files.includes(path)) fail(`missing packed target: ${target}`);
  }
  publicEntries(p, files);
}

export function validateLock(lock, artifacts, consumer = ".", omitOptional = false) {
  if (!record(lock?.packages)) fail("lock requires a packages map");
  const allowed = new Map(artifacts.map(({ name, tarball }) => [name, resolve(tarball)]));
  const installed = new Set();
  for (const [name, value] of Object.entries(lock.packages)) {
    if (!record(value)) fail(`invalid lock entry: ${name}`);
    const resolution = typeof value.resolved === "string" ? value.resolved : "";
    // npm does not read a query, fragment or escape in a file path the way a path resolver does.
    if (resolution.startsWith("file:") && /[?#%]/.test(resolution)) fail(`ambiguous local file resolution: ${name}`);
    const path = resolution.startsWith("file:") ? resolve(consumer, resolution.slice(5)) : null;
    const internal = packages.filter(p => value.name === p.name || name === `node_modules/${p.name}` || name.endsWith(`/node_modules/${p.name}`));
    if (internal.some(p => allowed.get(p.name) !== path)) fail(`internal package must resolve to supplied tarball: ${name}`);
    const artifact = internal.length > 0 && internal.every(p => allowed.get(p.name) === path);
    // External install resolutions must be registry tarballs, never links or git/path specs.
    let registry = false;
    try { registry = new URL(resolution).origin === "https://registry.npmjs.org"; } catch {}
    // npm records optional dependency metadata even with --omit=optional.
    // It is not installed; internal identities above must still use our tarballs.
    const omitted = omitOptional && value.optional === true;
    if (artifact && !omitted) for (const p of internal) {
      if (name === `node_modules/${p.name}` || name.endsWith(`/node_modules/${p.name}`)) installed.add(p.name);
    }
    // Bundled children are extracted from a separately qualified parent tarball.
    const parent = name.slice(0, name.lastIndexOf("/node_modules/"));
    const bundled = value.inBundle === true && parent !== name && record(lock.packages[parent]);
    if (value.link || (!omitted && name && !(bundled && !resolution) && !artifact && !registry)) fail(`installed local link or non-registry resolution: ${name}`);
  }
  for (const name of allowed.keys()) if (!installed.has(name)) fail(`missing installed artifact in lock: ${name}`);
}

// Prefixed to every check run in a child process. Code under test may call
// process.exit(0) or print a completion line early; the child must set
// `finished = true` immediately before its own completion line, or it exits 1.
const CHILD_EXIT_GUARD = `let finished = false;
  process.on('exit', () => { if (!finished) { process.exitCode = 1; process.stderr.write('exited before finishing\\n'); } });`;

function requireCompletion(output, accepted, what) {
  const lines = output.trim().split("\n");
  if (!accepted.includes(lines.at(-1))) fail(`${what} did not finish: a zero exit status without its completion line`);
  return output.trim();
}

// Checks each installed artifact in `consumer` under a validated `policy`: inside the consumer, same identity, valid manifest.
export async function checkInstalled(consumer, artifacts, policy) {
  requirePolicy(policy);
  const base = await realpath(consumer);
  for (const { manifest: p } of artifacts) {
    const dir = join(consumer, "node_modules", p.name);
    const actual = await realpath(dir);
    if ((await lstat(dir)).isSymbolicLink() || relative(base, actual).startsWith("..")) fail(`installed package link/outside consumer: ${p.name}`);
    const installed = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    if (installed.name !== p.name || installed.version !== p.version) fail(`installed identity mismatch: ${p.name}`);
    validateManifest(installed, policy.packages.find(d => d.name === p.name), policy);
  }
}

// Loads `root`'s policy before any command, then builds, packs and checks each package. Every problem is an error and a
// not-ready reason; a package with one is packed but left out of `artifacts`. Resolves { artifacts, errors, notReady, policy }.
export async function prepare(root, scratch, log = console.log, execute = run) {
  const policy = await loadPolicy(root);
  await mkdir(scratch, { recursive: true });
  const artifacts = [], errors = [], notReady = [];
  let version;
  log("Dependency graph: all five nodes below; edges are declared manifest dependencies.");
  for (const definition of policy.packages) {
    const dir = resolve(root, definition.directory);
    log(`${definition.name}: planned ${policy.plannedVersion}`);
    const recordProblems = problems => {
      for (const message of new Set(problems)) {
        const reason = message.startsWith(`${definition.name}: `) ? message : `${definition.name}: ${message}`;
        if (!notReady.includes(reason)) notReady.push(reason);
        if (!errors.includes(reason)) errors.push(reason);
      }
    };
    try {
      let source;
      try { source = JSON.parse(await readFile(join(dir, "package.json"), "utf8")); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        notReady.push(`${definition.name}: missing package manifest`);
        errors.push(`${definition.name}: missing package manifest`);
        continue;
      }
      log(`  source ${source.version}${source.private ? " (private)" : ""}`);
      for (const section of sections) for (const [name, spec] of Object.entries(source[section] ?? {})) {
        if (policy.packages.some(d => d.name === name)) log(`  ${section}: ${source.name} -> ${name} (${spec})`);
      }
      version ??= source.version;
      const sourceProblems = [...manifestProblems(source, definition, policy), ...collectProblems([
        () => { if (source.version !== version) fail(`release versions differ: ${source.version} vs ${version}`); },
        () => validateInternalPins(source, version, policy),
        () => {
          if (definition.preparationManifestSha256 !== undefined && manifestSha256(source) !== definition.preparationManifestSha256)
            fail("manifest hash differs from its release policy pin");
        },
      ])];
      recordProblems(sourceProblems);
      if (source.scripts?.build) {
        if (source.scripts.clean) execute("npm", ["run", "clean"], dir);
        log(execute("npm", ["run", "build"], dir));
      } else log("  direct-source package (no compilation)");
      // Each package packs into its own folder so equal archive filenames cannot replace an accepted archive.
      const destination = await mkdtemp(join(scratch, "pack-"));
      const pack = JSON.parse(execute("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", destination], dir));
      if (pack.length !== 1) fail("expected one packed artifact");
      const tarball = join(destination, pack[0].filename);
      const files = execute("tar", ["-tzf", tarball], root).trim().split("\n").map(path => {
        if (!path.startsWith("package/")) fail(`invalid archive path ${path}`);
        return path.slice(8);
      }).filter(path => path && !path.endsWith("/"));
      validateFiles(definition, source, files);
      if (JSON.stringify([...files].sort()) !== JSON.stringify(pack[0].files.map(f => f.path).sort())) fail("archive members disagree with npm pack file list");
      const extracted = await mkdtemp(join(scratch, "extract-")); execute("tar", ["-xzf", tarball, "-C", extracted], root);
      const manifest = JSON.parse(await readFile(join(extracted, "package", "package.json"), "utf8"));
      const readPacked = relativePath => readBoundedFile(join(extracted, "package"), relativePath);
      const contentProblems = await validatePackedContent(definition, files, readPacked, createBoundedSourceReader(root, definition))
        .then(() => [], error => error.message.split("\n"));
      const packedProblems = [...manifestProblems(manifest, definition, policy), ...collectProblems([
        () => { if (manifest.version !== source.version) fail(`packed version changed: ${source.version} -> ${manifest.version}`); },
        () => { if (manifest.version !== version) fail(`release versions differ: ${manifest.version} vs ${version}`); },
        () => validateInternalPins(manifest, version, policy),
      ]), ...contentProblems];
      recordProblems(packedProblems);
      validateFiles(definition, manifest, files);
      const releasable = sourceProblems.length === 0 && packedProblems.length === 0;
      // An archive with any problem is not supplied to dry-runs or consumers.
      if (errors.some(error => error.startsWith(`${definition.name}:`))) continue;
      artifacts.push({ definition, manifest, tarball, files, releasable });
      log(`  packed ${pack[0].filename}: ${files.length} allowed files`);
    } catch (error) { recordProblems([error.message]); }
  }
  return { artifacts, errors, notReady, policy };
}

// The canonical SHA-256 digest of a packed manifest: equal manifests share it even when one carries a property, such as
// an undefined value, that JSON cannot represent. The helpers live in the built package, and a checkout imports this
// module before its build, so they are loaded at the first comparison.
async function packedManifestDigest(manifest) {
  const { canonicalize, sha256Hex } = await import("@kynesyslabs/dacs/canonical");
  try { return sha256Hex(canonicalize(manifest)); }
  catch (cause) { throw new Error(`packed manifest has no canonical form: ${manifest.name}`, { cause }); }
}

// Re-reads one archive and checks it against its artifact and the source under `root`: the same members, the same
// manifest, and the policy's packed-content rule against the source bytes.
async function checkPackedBytes({ manifest, tarball, files }, root, policy) {
  const definition = policy.packages.find(d => d.name === manifest.name);
  const packed = readPackedArchive(readArchive(tarball));
  const members = [...packed.files.keys()].map(path => path.slice("package/".length)).sort();
  if (!isDeepStrictEqual(members, [...files].sort())) fail(`packed members differ from the artifact: ${manifest.name}`);
  const packedDigest = await packedManifestDigest(packed.manifest);
  const artifactDigest = await packedManifestDigest(manifest);
  if (packedDigest !== artifactDigest) fail(`packed manifest differs from the artifact: ${manifest.name}`);
  const readPacked = async path => packed.files.get(`package/${path}`);
  await validatePackedContent(definition, files, readPacked, createBoundedSourceReader(root, definition));
}

// Parses a consumer's lock, which must be a regular file of at most RECEIPT_LOCK_MAX_BYTES.
async function readPhaseLock(consumer, phase) {
  const path = join(consumer, "package-lock.json");
  const refuse = () => fail(`${phase} lock is not a regular file within ${RECEIPT_LOCK_MAX_BYTES} bytes`);
  let stats;
  try { stats = await lstat(path); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") refuse();
    throw error;
  }
  if (!stats.isFile()) refuse();
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const bytes = await readAtMost(handle, RECEIPT_LOCK_MAX_BYTES);
    if (bytes.length > RECEIPT_LOCK_MAX_BYTES) refuse();
    return JSON.parse(bytes.toString("utf8"));
  } finally { await handle.close(); }
}

// Makes the new consumer directory `<scratch>/consumer-<phase>` with its own private manifest; an existing one refuses.
async function openConsumer(scratch, phase) {
  const directory = join(scratch, `consumer-${phase}`);
  await mkdir(directory);
  const consumer = await realpath(directory);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "dacs-release-consumer", version: "1.0.0", private: true, type: "module" }));
  return consumer;
}

// Installs one phase's archives with `args`, then checks its lock against their resolved paths and its installed packages.
async function installPhase(consumer, phase, phaseArtifacts, resolved, args, network, policy) {
  await network("npm", args, consumer);
  validateLock(await readPhaseLock(consumer, phase), phaseArtifacts.map(a => ({ name: a.manifest.name, tarball: resolved.get(a) })), consumer, true);
  await checkInstalled(consumer, phaseArtifacts, policy);
}

/**
 * Installs the strict release set `artifacts` in two new consumers under `scratch` and checks each. `without-native` holds
 * core, dacs-node and the client and proves the native driver absent; `with-native` holds all five through one install
 * from the final install recipe, then rebuilds the seller's exact driver and smoke-tests it before the remaining imports
 * and the generator check. `options.sourceRoot` (required: an existing absolute directory) is the checkout each archive is
 * checked against; `options.policy` is its validated policy, loaded from it when absent. With `options.outputDirectory`,
 * each phase's lock, manifest and receipt are kept in `<outputDirectory>/<phase>` once that phase passes.
 * `options.execute(command, args, cwd, extraEnv)` replaces the registry commands and the native smoke. Every refusal
 * before the first install leaves nothing behind. Rejects on the first refusal.
 */
export async function consume(artifacts, scratch, log = console.log, options = {}) {
  const { sourceRoot, outputDirectory } = options;
  const supplied = options.policy;
  if (!artifacts.length) fail("no release artifacts to install");
  if (typeof sourceRoot !== "string" || !isAbsolute(sourceRoot)) fail("consume requires an existing absolute sourceRoot");
  const root = await realpath(sourceRoot);
  const policy = supplied === undefined ? await loadPolicy(root) : supplied;
  requirePolicy(policy);
  validateArtifactSet(artifacts, true, policy);
  for (const artifact of artifacts) await checkPackedBytes(artifact, root, policy);
  const driver = admittedNativeDriver(artifacts);
  const plainArtifacts = consumerPackages(artifacts, "without-native");
  const peers = externalPeers(plainArtifacts, policy.packages.map(d => d.name));
  const base = await realpath(scratch);
  const resolved = new Map(await Promise.all(artifacts.map(async a => [a, await realpath(a.tarball)])));
  const ordered = policy.packages.map(d => artifacts.find(a => a.manifest.name === d.name));
  const { finalInstallRecipe } = await import("./release-install-recipe.mjs");
  const recipe = finalInstallRecipe(ordered.map(a => a.manifest), ordered.map(a => resolved.get(a)), { cache: join(base, "npm-cache-with-native"), source: "archive" });
  const network = options.execute ?? runConsumerCommand;
  const local = options.execute ?? run;
  // A receipt from an earlier run in the same directory is never left beside this run's outcome.
  if (outputDirectory) for (const phase of ["without-native", "with-native"]) await rm(join(outputDirectory, phase), { recursive: true, force: true });

  const plain = await openConsumer(base, "without-native");
  await installPhase(plain, "without-native", plainArtifacts, resolved, ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional",
    "--cache", join(base, "npm-cache-without-native"), ...plainArtifacts.map(a => resolved.get(a)), ...peers], network, policy);
  try { await lstat(join(plain, "node_modules", driver.name)); fail(`native dependency installed without the seller: ${driver.name}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await consumeImports(plain, plainArtifacts, log, (artifact, entry) => !(artifact.manifest.name === "@kynesyslabs/dacs-node" && entry.subpath === "./sqlite"), policy);
  await retainConsumerReceipt(plain, plainArtifacts, outputDirectory, "without-native");

  const native = await openConsumer(base, "with-native");
  await installPhase(native, "with-native", artifacts, resolved, recipe.args, network, policy);
  const installed = JSON.parse(await readFile(join(native, "node_modules", driver.name, "package.json"), "utf8"));
  if (installed.name !== driver.name || installed.version !== driver.version) fail(`native dependency identity mismatch: ${driver.name}`);
  // Both installs disable every lifecycle hook. Only the admitted driver may build; every other hook stays disabled.
  const rebuilt = await network("npm", ["rebuild", `${driver.name}@${driver.version}`, "--ignore-scripts=false", "--foreground-scripts", "--no-audit", "--no-fund"], native,
    { npm_config_devdir: join(base, "node-gyp"), npm_config_jobs: "2", npm_config_cache: join(base, "npm-cache-with-native") });
  log(rebuilt.slice(-REBUILD_LOG_CHARACTERS));
  const nativeReady = `native sqlite ready: ${driver.name}@${driver.version}`;
  log(requireCompletion(await local(process.execPath, ["--input-type=module", "-e", `
    import Database from 'better-sqlite3';
    ${CHILD_EXIT_GUARD}
    const db = new Database(':memory:');
    try { if (db.prepare('SELECT 1 AS ready').get().ready !== 1) throw Error('native sqlite smoke failed'); }
    finally { db.close(); }
    finished = true;
    console.log(${JSON.stringify(nativeReady)});`], native), [nativeReady], "native sqlite smoke"));
  await consumeImports(native, artifacts, log, undefined, policy);
  await checkGenerator(native, artifacts, log, driver);
  await retainConsumerReceipt(native, artifacts, outputDirectory, "with-native");
}

/**
 * Says whether an import error is the one refusal Node 20 may give a listed subpath: true only when `rejections` is an array
 * holding `subpath`, `node` is a Node 20 version string, and `error` is the ERR_UNKNOWN_BUILTIN_MODULE refusal of node:sqlite.
 * Returns false for anything else and never throws. It reads nothing but its arguments, because the import child runs its
 * source text.
 */
export function expectedNode20Rejection(rejections, subpath, error, node) {
  try {
    return Array.isArray(rejections) && typeof subpath === "string" && rejections.includes(subpath) &&
      typeof node === "string" && node.split(".")[0] === "20" &&
      error?.code === "ERR_UNKNOWN_BUILTIN_MODULE" && error.message === "No such built-in module: node:sqlite";
  } catch { return false; }
}

// Each artifact's Node 20 rejection list from the policy entry of its package, checked for every artifact before any
// import child runs: each listed subpath must be one of that artifact's public entries. Only an absent key means none.
function node20Rejections(artifacts, policy) {
  return artifacts.map(({ manifest, files }) => {
    const entry = policy.packages.find(definition => definition.name === manifest.name);
    const list = entry?.node20ImportRejections === undefined ? [] : entry.node20ImportRejections;
    const subpaths = publicEntries(manifest, files).map(entry => entry.subpath);
    for (const item of list) {
      if (!subpaths.includes(item)) fail(`${manifest.name}: node20ImportRejections item ${JSON.stringify(item)} is not a public export`);
    }
    return list;
  });
}

// Imports each public entry in its own child, which gets its package's Node 20 rejection list from the validated `policy`.
export async function consumeImports(consumer, artifacts, log = console.log, include = () => true, policy) {
  requirePolicy(policy);
  const rejectionLists = node20Rejections(artifacts, policy);
  const base = await realpath(join(consumer, "node_modules"));
  const errors = [];
  for (const [index, artifact] of artifacts.entries()) for (const entry of publicEntries(artifact.manifest, artifact.files)) {
    if (!include(artifact, entry)) continue;
    const spec = artifact.manifest.name + (entry.subpath === "." ? "" : entry.subpath.slice(1));
    const imported = `imported ${spec}`, rejected = `rejected ${spec}: node:sqlite is not available on Node 20`;
    // The child gets the list and the rule's source as literals; a resolve failure or an early exit is never excused.
    const code = `import {fileURLToPath} from 'node:url';
      ${CHILD_EXIT_GUARD}
      const spec = ${JSON.stringify(spec)};
      const rejections = ${JSON.stringify(rejectionLists[index])};
      const expectedNode20Rejection = ${expectedNode20Rejection.toString()};
      const filename = fileURLToPath(import.meta.resolve(spec));
      if (!filename.startsWith(${JSON.stringify(base + "/")})) throw Error('export resolves outside consumer');
      const attributes = filename.endsWith('.json') ? {with:{type:'json'}} : {};
      let completion = ${JSON.stringify(imported)};
      try { await import(spec, attributes); }
      catch (error) {
        if (!expectedNode20Rejection(rejections, ${JSON.stringify(entry.subpath)}, error, process.versions.node)) throw error;
        completion = ${JSON.stringify(rejected)};
      }
      finished = true; console.log(completion);`;
    try { log(requireCompletion(run(process.execPath, ["--input-type=module", "-e", code], consumer), [imported, rejected], spec)); }
    catch (error) { errors.push(`${spec}: ${error.message}`); }
  }
  if (errors.length) fail(errors.join("\n"));
}

export async function retainConsumerReceipt(consumer, artifacts, outputDirectory, phase) {
  if (!outputDirectory) return;
  const lock = await readFile(join(consumer, "package-lock.json"), "utf8");
  const directory = join(outputDirectory, phase);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package-lock.json"), lock);
  await writeFile(join(directory, "package.json"), await readFile(join(consumer, "package.json")));
  const hashes = await Promise.all(artifacts.map(async a => ({ name: a.manifest.name, version: a.manifest.version,
    sha512: createHash("sha512").update(await readFile(a.tarball)).digest("hex") })));
  await writeFile(join(directory, "receipt.json"), JSON.stringify({ node: process.version, npm: run("npm", ["--version"], consumer).trim(),
    platform: process.platform, arch: process.arch, artifacts: hashes,
    resolved: JSON.parse(lock).packages }, null, 2) + "\n");
}

/**
 * Runs the installed generator in `consumer` for its offline and live modes and checks each generated manifest: registry
 * specs only in every dependency section, every internal pin (nested override leaves included) at its artifact's version,
 * and the live project's `better-sqlite3` at `driver.version`, the driver the set admits. Rejects on the first defect.
 */
export async function checkGenerator(consumer, artifacts, log = console.log, driver = admittedNativeDriver(artifacts)) {
  const generator = artifacts.find(a => a.manifest.name === "create-dacs-agent");
  if (!generator) return;
  for (const name of ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node"]) {
    if (!artifacts.some(a => a.manifest.name === name)) fail(`missing packed generator dependency: ${name}`);
  }
  const versions = Object.fromEntries(artifacts.map(a => [a.manifest.name, a.manifest.version]));
  const created = "generator projects created: offline, live-demos";
  log(requireCompletion(run(process.execPath, ["--input-type=module", "-e", `
    import { readFile } from 'node:fs/promises';
    import { createDacsAgentProject, CREATE_DACS_AGENT_VERSION } from 'create-dacs-agent';
    ${CHILD_EXIT_GUARD}
    const versions = ${JSON.stringify(versions)};
    if (CREATE_DACS_AGENT_VERSION !== versions['create-dacs-agent']) throw Error('generator version mismatch');
    for (const mode of ['offline', 'live-demos']) {
      const targetDirectory = process.cwd() + '/generated-' + mode;
      await createDacsAgentProject({ targetDirectory, mode, role: mode === 'offline' ? 'demo-all' : 'buyer', rails: 'both', install: false, run: false });
      const p = JSON.parse(await readFile(targetDirectory + '/package.json', 'utf8'));
      for (const name of ['@kynesyslabs/dacs', '@kynesyslabs/dacs-node']) {
        if (!versions[name] || p.dependencies?.[name] !== versions[name]) throw Error('generated dependency mismatch: ' + mode + ' ' + name);
      }
      if (mode === 'live-demos' && p.dacs?.generatorVersion !== versions['create-dacs-agent']) throw Error('generated metadata version mismatch');
      console.log('generator project created: ' + mode);
    }
    finished = true;
    console.log(${JSON.stringify(created)});`], consumer), [created], "generator project check"));
  for (const mode of ["offline", "live-demos"]) {
    const p = JSON.parse(await readFile(join(consumer, `generated-${mode}`, "package.json"), "utf8"));
    try { validateDependencies(p); }
    catch (error) { fail(`generated ${mode}: ${error.message}`); }
    for (const section of sections.filter(section => Object.hasOwn(p, section))) {
      // An override key may carry a version range (`name@range`) or hold a nested "." leaf for the package itself.
      const names = (path, name) => new RegExp(`/${escapePattern(name)}(@[^/]*)?(/\\.)?$`).test(path);
      for (const [path, spec] of dependencyTargets(p[section], ["overrides", "resolutions"].includes(section), section)) {
        for (const { name } of packages) if (names(path, name) && spec !== versions[name]) fail(`generated dependency mismatch: ${mode} ${name}`);
        if (names(path, driver.name) && spec !== driver.version) fail(`generated native dependency mismatch: ${mode} ${driver.name}`);
      }
    }
    if (mode === "live-demos" && p.dependencies?.[driver.name] !== driver.version) fail(`generated native dependency mismatch: ${mode} ${driver.name}`);
    log(`generator pins verified: ${mode}`);
  }
}

// npm contacts the registry even in an offline dry run (its update check), so the default runs under the bounded transport.
export async function dryRun(artifacts, log = console.log, execute = runConsumerCommand) {
  const errors = [];
  for (const artifact of artifacts) {
    log(`${artifact.manifest.name}: npm publish --dry-run (source ${artifact.manifest.version}; planned ${plannedVersion}, not applied)`);
    try {
      log(await execute("npm", ["publish", artifact.tarball, "--dry-run", "--ignore-scripts", "--provenance=false", "--access=public", "--tag=next"],
        // Run outside the source package so its .npmrc and lifecycle hooks cannot participate.
        resolve(artifact.tarball, ".."), { npm_config_offline: "true" }));
    } catch (error) { errors.push(`${artifact.manifest.name}: ${error.message}`); }
  }
  if (errors.length) fail(errors.join("\n"));
}

export async function release(mode, options = {}) {
  if (!["check", "dry-run"].includes(mode)) fail(`unknown release mode: ${mode}`);
  const { tmpdir } = await import("node:os");
  const root = options.root ?? repositoryRoot;
  const log = options.log ?? console.log;
  const scratch = await mkdtemp(join(tmpdir(), "dacs-release-"));
  let outputDirectory;
  try {
    if (mode === "check") {
      const outputRoot = options.outputDirectory ?? join(root, "package-artifacts/five-package", `node-${process.versions.node}`);
      await mkdir(outputRoot, { recursive: true });
      outputDirectory = await mkdtemp(join(outputRoot, "run-"));
      await writeFile(join(outputDirectory, "result.json"), JSON.stringify({ status: "preparing" }));
    }
    let result;
    try { result = await prepare(root, scratch, log); }
    catch (error) {
      // A refused policy stops preparation before any pack; the run's result must not stay "preparing".
      if (outputDirectory) await writeFile(join(outputDirectory, "result.json"), JSON.stringify({ status: "blocked", errors: [error.message] }, null, 2) + "\n");
      throw error;
    }
    const { policy } = result;
    if (mode === "check") for (const a of result.artifacts) if (a.manifest.version !== policy.plannedVersion)
      result.notReady.push(`${a.manifest.name}: planned release version ${policy.plannedVersion}, got ${a.manifest.version}`);
    for (const reason of result.notReady) log(`not ready: ${reason}`);
    try {
      if (mode === "dry-run") await dryRun(result.artifacts, log);
      else await consume(result.artifacts.filter(a => a.releasable), scratch, log, { outputDirectory, execute: options.execute, policy, sourceRoot: root });
    } catch (error) { result.errors.push(error.message); }
    if (mode === "check") try { validateArtifactSet(result.artifacts, true, policy); }
    catch (error) { result.errors.push(error.message); }
    // Preparation reports source readiness; broken builds/artifacts/dry-runs always fail.
    const blockers = [...result.errors, ...(mode === "check" ? result.notReady : [])];
    const ready = result.notReady.length === 0 && result.errors.length === 0;
    if (outputDirectory) await writeFile(join(outputDirectory, "result.json"), JSON.stringify({
      status: ready ? "passed" : "blocked", plannedVersion: policy.plannedVersion, errors: result.errors, notReady: result.notReady,
      artifacts: result.artifacts.map(a => ({ name: a.manifest.name, version: a.manifest.version })),
    }, null, 2) + "\n");
    if (blockers.length) fail(`Release checks blocked:\n${blockers.join("\n")}`);
    log(ready ? `${mode === "check" ? "Release checks" : "Preparation dry-runs"} passed: all five packages` : "Release not ready: preparation report completed; strict release:check remains blocked");
    return { ...result, ready };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
