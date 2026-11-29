// The qualification manifest's schema and validation, and the dependency graph identity that release
// checks compare. The module reads its inputs, writes nothing and keeps no state; a function returns its
// value or throws QualificationManifestError.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import semver from "semver";
import { QUALIFICATION_OPERATIONS } from "../packages/dacs-seller/src/devnet-demo/qualification-operations.mjs";
import { nodeEvidenceFs } from "./produce-qualification-manifest.mjs";
import { packages } from "./release-checks.mjs";

/** The manifest's `schema` value. */
export const QUALIFICATION_MANIFEST_SCHEMA = "dacs-qualification-manifest/v1";
/** The largest manifest admitted, in bytes; checked before decoding. */
export const QUALIFICATION_MANIFEST_MAX_BYTES = 32 * 1024;
/** The largest strict-consume receipt lock admitted, in bytes. */
export const CONSUME_RECEIPT_LOCK_MAX_BYTES = 8 * 1024 * 1024;

const POLICY_NAMES = packages.map(({ name }) => name);
const CONSUME_PHASES = ["without-native", "with-native"];
const PLUGINS = ["http-mcp", "stdio"];
const TEST_RUN_KINDS = new Set(["r1", "r2", ...PLUGINS.map((plugin) => `plugin-regression:${plugin}`)]);

/** The nine graph names a manifest records: one SBOM consumer per package, both strict-consume phases, both plugins. */
export const QUALIFICATION_GRAPH_NAMES = Object.freeze([
  ...POLICY_NAMES.map((name) => `sbom:${name}`),
  ...CONSUME_PHASES.map((phase) => `consume:${phase}`),
  ...PLUGINS.map((plugin) => `plugin:${plugin}`),
]);

/** The closed list of result kinds; the node-operation kinds follow the seller kit's qualified operation list. */
export const REQUIRED_QUALIFICATION_RESULTS = Object.freeze([
  "r1", "r2", "two-process-run", "empty-directory-install",
  ...PLUGINS.map((plugin) => `plugin-regression:${plugin}`),
  ...QUALIFICATION_OPERATIONS.map((operation) => `node-operation:${operation}`),
]);

const MANIFEST_KEYS = ["schema", "source", "toolchain", "packages", "dependencyGraphs", "pluginRevisions", "node", "results"];
const SOURCE_KEYS = ["repository", "commit", "tree", "lockfileSha256"];
const TOOLCHAIN_KEYS = ["node", "npm"];
const PACKAGE_KEYS = ["name", "version", "sha256", "integrity", "sbomSha256"];
const NODE_KEYS = ["recordSha256", "version", "buildIdentity", "chainIdentity"];
const RESULT_KEYS = ["record", "contentSha256"];
const RECORD_KEYS = ["id", "kind", "status", "authority", "bindings", "evidence", "cause"];
const BINDING_KEYS = ["sourceCommit", "archives", "graphs", "pluginRevisions", "nodeRecordSha256"];
const ARCHIVE_KEYS = ["name", "version", "integrity"];
const EVIDENCE_KEYS = ["name", "sha256"];
const TEST_RUN_KEYS = ["suiteSha256", "reportSha256", "requiredChecks", "passedRequired"];
const KIND_KEYS = { "two-process-run": ["scope", "skipped"], "empty-directory-install": ["nodeVersions"] };
const MAX_EVIDENCE = 16;
const MAX_NAME_LENGTH = 128;
const MAX_CAUSE_LENGTH = 512;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const RECORD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NODE_VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const NPM_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/**
 * A refused manifest, lock or receipt. `code` is one of the refusal codes; `detail` (when given) names the
 * member, location or graph; `cause` (when given) is the underlying error.
 */
export class QualificationManifestError extends Error {
  constructor(code, message, { detail, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "QualificationManifestError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const refuse = (code, message, options) => { throw new QualificationManifestError(code, message, options); };
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const malformed = (path, problem) => refuse("manifest_malformed", `${path} ${problem}`, { detail: { path } });

function expectObject(value, path, keys, code = "manifest_malformed") {
  const fail = (at, problem) => refuse(code, `${at} ${problem}`, { detail: { path: at } });
  if (!isPlainObject(value)) fail(path, "must be an object");
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${path}.${key}`, "is not a member of its object");
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, "is missing");
  return value;
}

function expectString(value, path, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) malformed(path, "has the wrong type or form");
}

function expectText(value, path, maxLength = Infinity) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) malformed(path, "must be a non-empty string within its bound");
}

function expectOneOf(value, path, allowed) {
  if (!allowed.includes(value)) malformed(path, `must be one of ${allowed.join(", ")}`);
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function expectArray(value, path, maxLength) {
  if (!Array.isArray(value) || value.length > maxLength) malformed(path, `must be an array of at most ${maxLength}`);
}

function expectStrictlySorted(keys, path) {
  keys.forEach((key, index) => { if (index > 0 && !(keys[index - 1] < key)) malformed(path, "must be sorted without duplicates"); });
}

function checkVersion(value, path) {
  if (typeof value !== "string" || semver.valid(value) !== value) malformed(path, "must be a release version");
}

function checkPackages(value) {
  if (!Array.isArray(value) || value.length !== POLICY_NAMES.length) malformed("packages", "must list the five policy packages");
  value.forEach((entry, index) => {
    const path = `packages[${index}]`;
    expectObject(entry, path, PACKAGE_KEYS);
    expectOneOf(entry.name, `${path}.name`, [POLICY_NAMES[index]]);
    checkVersion(entry.version, `${path}.version`);
    expectString(entry.sha256, `${path}.sha256`, HEX64);
    expectString(entry.integrity, `${path}.integrity`, INTEGRITY);
    expectString(entry.sbomSha256, `${path}.sbomSha256`, HEX64);
  });
}

function checkGraphMap(value, path) {
  if (!isPlainObject(value)) malformed(path, "must be an object");
  for (const [name, identity] of Object.entries(value)) expectString(identity, `${path}.${name}`, HEX64);
}

function checkPluginRevisions(value, path) {
  expectObject(value, path, PLUGINS);
  for (const plugin of PLUGINS) expectString(value[plugin], `${path}.${plugin}`, HEX40);
}

function checkTestRun(record, path) {
  if (!Object.hasOwn(record, "testRun")) refuse("manifest_test_run_invalid", `${path} needs a testRun`, { detail: { path: `${path}.testRun` } });
  const testRun = expectObject(record.testRun, `${path}.testRun`, TEST_RUN_KEYS, "manifest_test_run_invalid");
  expectString(testRun.suiteSha256, `${path}.testRun.suiteSha256`, HEX64);
  expectString(testRun.reportSha256, `${path}.testRun.reportSha256`, HEX64);
  for (const count of ["requiredChecks", "passedRequired"]) {
    const countPath = `${path}.testRun.${count}`;
    if (!isCount(testRun[count])) refuse("manifest_test_run_invalid", `${countPath} must be a non-negative safe integer`, { detail: { path: countPath } });
  }
  if (record.status === "passed" && (testRun.requiredChecks === 0 || testRun.passedRequired !== testRun.requiredChecks)) {
    refuse("manifest_test_run_invalid", `${path} passed without passing every required check`, { detail: { path: `${path}.testRun` } });
  }
}

function checkKindMembers(record, path) {
  if (TEST_RUN_KINDS.has(record.kind)) checkTestRun(record, path);
  if (record.kind === "two-process-run") {
    expectOneOf(record.scope, `${path}.scope`, ["full", "imports-only"]);
    if (!isCount(record.skipped)) malformed(`${path}.skipped`, "must be a non-negative safe integer");
  }
  if (record.kind === "empty-directory-install") {
    const versions = record.nodeVersions;
    if (!Array.isArray(versions) || versions.length !== 2) malformed(`${path}.nodeVersions`, "must hold two versions");
    versions.forEach((version, index) => expectString(version, `${path}.nodeVersions[${index}]`, NODE_VERSION));
    expectStrictlySorted(versions, `${path}.nodeVersions`);
  }
}

function checkRecord(record, path) {
  if (!isPlainObject(record)) malformed(path, "must be an object");
  expectOneOf(record.kind, `${path}.kind`, REQUIRED_QUALIFICATION_RESULTS);
  const keys = [...RECORD_KEYS, ...(TEST_RUN_KINDS.has(record.kind) ? ["testRun"] : []), ...(KIND_KEYS[record.kind] ?? [])];
  for (const key of Object.keys(record)) if (!keys.includes(key)) malformed(`${path}.${key}`, "is not a member of its object");
  for (const key of RECORD_KEYS.concat(KIND_KEYS[record.kind] ?? [])) if (!Object.hasOwn(record, key)) malformed(`${path}.${key}`, "is missing");
  expectString(record.id, `${path}.id`, RECORD_ID);
  expectOneOf(record.status, `${path}.status`, ["passed", "failed"]);
  expectOneOf(record.authority, `${path}.authority`, ["production", "fixture"]);
  if (record.cause !== null && !(typeof record.cause === "string" && record.cause.length <= MAX_CAUSE_LENGTH)) {
    malformed(`${path}.cause`, `must be null or a string of at most ${MAX_CAUSE_LENGTH} characters`);
  }
  expectArray(record.evidence, `${path}.evidence`, MAX_EVIDENCE);
  record.evidence.forEach((item, index) => {
    expectObject(item, `${path}.evidence[${index}]`, EVIDENCE_KEYS);
    expectText(item.name, `${path}.evidence[${index}].name`, MAX_NAME_LENGTH);
    expectString(item.sha256, `${path}.evidence[${index}].sha256`, HEX64);
  });
  expectStrictlySorted(record.evidence.map((item) => item.name), `${path}.evidence`);
  const bindings = expectObject(record.bindings, `${path}.bindings`, BINDING_KEYS);
  expectString(bindings.sourceCommit, `${path}.bindings.sourceCommit`, HEX40);
  if (!Array.isArray(bindings.archives) || bindings.archives.length !== POLICY_NAMES.length) malformed(`${path}.bindings.archives`, "must list the five policy archives");
  bindings.archives.forEach((archive, index) => {
    const archivePath = `${path}.bindings.archives[${index}]`;
    expectObject(archive, archivePath, ARCHIVE_KEYS);
    expectOneOf(archive.name, `${archivePath}.name`, [POLICY_NAMES[index]]);
    checkVersion(archive.version, `${archivePath}.version`);
    expectString(archive.integrity, `${archivePath}.integrity`, INTEGRITY);
  });
  checkGraphMap(bindings.graphs, `${path}.bindings.graphs`);
  checkPluginRevisions(bindings.pluginRevisions, `${path}.bindings.pluginRevisions`);
  expectString(bindings.nodeRecordSha256, `${path}.bindings.nodeRecordSha256`, HEX64);
  checkKindMembers(record, path);
}

function checkShape(manifest) {
  expectObject(manifest, "manifest", MANIFEST_KEYS);
  expectOneOf(manifest.schema, "schema", [QUALIFICATION_MANIFEST_SCHEMA]);
  const source = expectObject(manifest.source, "source", SOURCE_KEYS);
  expectText(source.repository, "source.repository");
  expectString(source.commit, "source.commit", HEX40);
  expectString(source.tree, "source.tree", HEX40);
  expectString(source.lockfileSha256, "source.lockfileSha256", HEX64);
  const toolchain = expectObject(manifest.toolchain, "toolchain", TOOLCHAIN_KEYS);
  expectString(toolchain.node, "toolchain.node", NODE_VERSION);
  expectString(toolchain.npm, "toolchain.npm", NPM_VERSION);
  checkPackages(manifest.packages);
  if (!isPlainObject(manifest.dependencyGraphs)) malformed("dependencyGraphs", "must be an object");
  for (const name of Object.keys(manifest.dependencyGraphs)) {
    if (!QUALIFICATION_GRAPH_NAMES.includes(name)) refuse("manifest_graph_name_unknown", `unknown graph name ${name}`, { detail: { path: `dependencyGraphs.${name}` } });
  }
  for (const name of QUALIFICATION_GRAPH_NAMES) if (!Object.hasOwn(manifest.dependencyGraphs, name)) malformed(`dependencyGraphs.${name}`, "is missing");
  checkGraphMap(manifest.dependencyGraphs, "dependencyGraphs");
  checkPluginRevisions(manifest.pluginRevisions, "pluginRevisions");
  const node = expectObject(manifest.node, "node", NODE_KEYS);
  expectString(node.recordSha256, "node.recordSha256", HEX64);
  for (const key of ["version", "buildIdentity", "chainIdentity"]) expectText(node[key], `node.${key}`);
  const { results } = manifest;
  if (!Array.isArray(results) || results.length > REQUIRED_QUALIFICATION_RESULTS.length) malformed("results", `must be an array of at most ${REQUIRED_QUALIFICATION_RESULTS.length}`);
  results.forEach((result, index) => {
    expectObject(result, `results[${index}]`, RESULT_KEYS);
    checkRecord(result.record, `results[${index}].record`);
    expectString(result.contentSha256, `results[${index}].contentSha256`, HEX64);
    if (index > 0 && results[index - 1].record.id > result.record.id) malformed("results", "must be sorted by record.id");
  });
}

function checkBindings(manifest, record, path) {
  const mismatch = (member) => refuse("manifest_result_binding_mismatch", `${path}.bindings.${member} disagrees with the manifest`, { detail: { path: `${path}.bindings.${member}` } });
  const { bindings } = record;
  if (bindings.sourceCommit !== manifest.source.commit) mismatch("sourceCommit");
  bindings.archives.forEach((archive, index) => {
    const recorded = manifest.packages[index];
    if (archive.version !== recorded.version || archive.integrity !== recorded.integrity) mismatch(`archives[${index}]`);
  });
  for (const [name, identity] of Object.entries(bindings.graphs)) {
    if (!Object.hasOwn(manifest.dependencyGraphs, name) || manifest.dependencyGraphs[name] !== identity) mismatch(`graphs.${name}`);
  }
  for (const plugin of PLUGINS) if (bindings.pluginRevisions[plugin] !== manifest.pluginRevisions[plugin]) mismatch(`pluginRevisions.${plugin}`);
  if (bindings.nodeRecordSha256 !== manifest.node.recordSha256) mismatch("nodeRecordSha256");
}

/**
 * Admits manifest bytes: the size limit, canonical JSON bytes (core's raw admission and canonical form), the closed
 * schema, unique result ids, each result's content hash and each record's bindings against the manifest's own
 * identities. Sorted arrays use code-unit order. Returns the parsed manifest; throws QualificationManifestError.
 */
export function validateQualificationManifest(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) malformed("manifest", "must be non-empty bytes");
  if (bytes.length > QUALIFICATION_MANIFEST_MAX_BYTES) refuse("manifest_oversized", `manifest is over ${QUALIFICATION_MANIFEST_MAX_BYTES} bytes`);
  let manifest;
  try {
    manifest = admitRawJson(bytes, { maxBytes: QUALIFICATION_MANIFEST_MAX_BYTES });
    if (!Buffer.from(canonicalize(manifest), "utf8").equals(bytes)) refuse("manifest_not_canonical", "manifest bytes are not canonical JSON");
  } catch (cause) {
    if (cause instanceof QualificationManifestError) throw cause;
    refuse("manifest_not_canonical", `manifest is not admissible JSON: ${cause.message}`, { cause });
  }
  checkShape(manifest);
  const ids = new Set();
  manifest.results.forEach(({ record }, index) => {
    if (ids.has(record.id)) refuse("manifest_result_duplicate", `result id ${record.id} appears twice`, { detail: { path: `results[${index}].record.id` } });
    ids.add(record.id);
  });
  manifest.results.forEach(({ record, contentSha256 }, index) => {
    if (sha256Hex(canonicalize(record)) !== contentSha256) {
      refuse("manifest_result_content_mismatch", `results[${index}].contentSha256 does not hash its record`, { detail: { path: `results[${index}].contentSha256` } });
    }
    checkBindings(manifest, record, `results[${index}].record`);
  });
  return manifest;
}

function isPackageSegment(segment) {
  return segment !== "" && segment !== "." && segment !== "..";
}

function isPackageName(value) {
  if (typeof value !== "string") return false;
  const segments = value.split("/");
  if (value.startsWith("@")) return segments.length === 2 && isPackageSegment(segments[0].slice(1)) && isPackageSegment(segments[1]);
  return segments.length === 1 && isPackageSegment(value);
}

/**
 * The package name of a non-root lock entry: its explicit `name` (an alias keeps its real package), otherwise the
 * name after the last `node_modules/` of its location. Throws `graph_entry_name_unknown` when neither gives one.
 */
export function lockEntryName(location, entry) {
  const unknown = () => refuse("graph_entry_name_unknown", `lock entry ${location} has no package name`, { detail: { location } });
  if (Object.hasOwn(entry, "name")) return isPackageName(entry.name) ? entry.name : unknown();
  const marker = location.lastIndexOf("node_modules/");
  if (marker === -1 || (marker > 0 && location[marker - 1] !== "/")) unknown();
  const name = location.slice(marker + "node_modules/".length);
  return isPackageName(name) ? name : unknown();
}

const EDGE_MAPS = ["dependencies", "optionalDependencies", "peerDependencies"];

function lockRow(location, entry, admittedArchives) {
  const fail = (problem) => refuse("graph_lock_malformed", `lock entry ${location} ${problem}`, { detail: { location } });
  if (!isPlainObject(entry)) fail("is not an object");
  if (entry.link !== undefined && entry.link !== false) fail("is a link, whose content is outside the lock");
  for (const key of ["version", "resolved", "integrity"]) if (Object.hasOwn(entry, key) && typeof entry[key] !== "string") fail(`has a non-string ${key}`);
  for (const key of EDGE_MAPS) {
    if (Object.hasOwn(entry, key) && !(isPlainObject(entry[key]) && Object.values(entry[key]).every((spec) => typeof spec === "string"))) fail(`has a malformed ${key}`);
  }
  for (const key of ["optional", "peer"]) if (Object.hasOwn(entry, key) && typeof entry[key] !== "boolean") fail(`has a non-boolean ${key}`);
  const name = lockEntryName(location, entry);
  const row = { location, name, version: entry.version ?? null, resolved: entry.resolved ?? null, integrity: entry.integrity ?? null };
  for (const key of EDGE_MAPS) row[key] = entry[key] ?? {};
  row.optional = entry.optional === true;
  row.peer = entry.peer === true;
  if (admittedArchives.some((archive) => archive.name === name && archive.version === row.version && archive.integrity === row.integrity)) {
    row.resolved = `admitted:${name}@${row.version}`;
  }
  return row;
}

/**
 * The SHA-256 identity of an npm lock's installed graph. Every non-root entry contributes its location, effective name,
 * version, resolution, integrity, edge maps and optional/peer flags, sorted by location; an entry matching one of
 * `admittedArchives` ({name, version, integrity}) by all three has its resolution replaced by `admitted:<name>@<version>`,
 * so archive and registry installs, under any parent directory, agree. Throws `graph_lock_malformed` or
 * `graph_entry_name_unknown`, and TypeError for malformed `admittedArchives`.
 */
export function dependencyGraphIdentity(lock, admittedArchives) {
  if (!Array.isArray(admittedArchives) || !admittedArchives.every((archive) => isPlainObject(archive) && ARCHIVE_KEYS.every((key) => typeof archive[key] === "string"))) {
    throw new TypeError("admittedArchives must be an array of {name, version, integrity} strings");
  }
  if (!isPlainObject(lock) || !isPlainObject(lock.packages)) refuse("graph_lock_malformed", "lock needs a packages map");
  const locations = Object.keys(lock.packages).filter((location) => location !== "").sort();
  if (locations.length === 0) refuse("graph_lock_malformed", "lock holds no installed entry");
  const rows = locations.map((location) => lockRow(location, lock.packages[location], admittedArchives));
  try { return sha256Hex(canonicalize(rows)); } catch (cause) {
    refuse("graph_lock_malformed", `lock has no canonical form: ${cause.message}`, { cause });
  }
}

/** The five archives a manifest records, as `{name, version, integrity}` in policy order. */
export function admittedArchivesOf(manifest) {
  return manifest.packages.map(({ name, version, integrity }) => ({ name, version, integrity }));
}

async function readReceiptLock(path) {
  let bytes;
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`${path} is not a regular file`);
    bytes = await nodeEvidenceFs.readFile(path, CONSUME_RECEIPT_LOCK_MAX_BYTES + 1);
  } catch (cause) {
    refuse("graph_receipt_unreadable", `cannot read receipt lock ${path}: ${cause.message}`, { detail: { path }, cause });
  }
  if (bytes.length > CONSUME_RECEIPT_LOCK_MAX_BYTES) refuse("graph_receipt_oversized", `receipt lock ${path} is over ${CONSUME_RECEIPT_LOCK_MAX_BYTES} bytes`, { detail: { path } });
  try { return admitRawJson(bytes, { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES }); } catch (cause) {
    refuse("graph_lock_malformed", `receipt lock ${path} is not admissible JSON: ${cause.message}`, { detail: { path }, cause });
  }
}

/**
 * Reads both strict-consume receipt locks, `<receiptsDirectory>/<phase>/package-lock.json`, and compares each graph
 * identity with the manifest's `consume:<phase>`. Resolves to both identities; throws
 * `qualification_dependency_graph_changed` (detail `{graph, expected, observed}` of the first difference, every differing
 * graph in the message) after checking both, or the receipt and lock refusals.
 */
export async function admitConsumedGraphs({ manifest, receiptsDirectory }) {
  const archives = admittedArchivesOf(manifest);
  const identities = {};
  const changed = [];
  for (const phase of CONSUME_PHASES) {
    const graph = `consume:${phase}`;
    const expected = manifest.dependencyGraphs?.[graph];
    if (typeof expected !== "string") malformed(`dependencyGraphs.${graph}`, "is missing");
    const observed = dependencyGraphIdentity(await readReceiptLock(join(receiptsDirectory, phase, "package-lock.json")), archives);
    identities[graph] = observed;
    if (observed !== expected) changed.push({ graph, expected, observed });
  }
  if (changed.length > 0) {
    refuse("qualification_dependency_graph_changed", `dependency graph changed: ${changed.map(({ graph }) => graph).join(", ")}`, { detail: changed[0] });
  }
  return identities;
}
