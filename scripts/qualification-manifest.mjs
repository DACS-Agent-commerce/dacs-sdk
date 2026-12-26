// The qualification manifest's schema and validation, the dependency graph identity that release checks
// compare, and release admission: the reviewed manifest against the rebuilt archives, their SBOMs, the
// source checkout and one fresh read of the serving node. The module reads its inputs, writes nothing and
// keeps no state; a function returns its value or throws QualificationManifestError.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { canonicalDemosAgentPublicKey, demosAgentClaimRef } from "@kynesyslabs/dacs/identity";
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import semver from "semver";
import { QUALIFICATION_OPERATIONS } from "../packages/dacs-seller/src/devnet-demo/qualification-operations.mjs";
import { nodeEvidenceFs } from "./produce-qualification-manifest.mjs";
import { packages, plannedVersion, RELEASE_PACKAGE_LABELS } from "./release-checks.mjs";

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
const KIND_KEYS = { "two-process-run": ["scope", "skipped", "seller", "sellerOrigin", "jobId", "driverSha256"], "empty-directory-install": ["nodeVersions"] };
const MAX_EVIDENCE = 16;
const MAX_NAME_LENGTH = 128;
const MAX_RUN_FIELD_LENGTH = 256;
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

function expectHttpsOrigin(value, path) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_RUN_FIELD_LENGTH || !URL.canParse(value)) {
    malformed(path, "must be an HTTPS origin");
  }
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) malformed(path, "must be an HTTPS origin");
}

function checkKindMembers(record, path) {
  if (TEST_RUN_KINDS.has(record.kind)) checkTestRun(record, path);
  if (record.kind === "two-process-run") {
    expectOneOf(record.scope, `${path}.scope`, ["full", "imports-only"]);
    if (!isCount(record.skipped)) malformed(`${path}.skipped`, "must be a non-negative safe integer");
    if (record.status === "passed" || record.seller !== null) expectText(record.seller, `${path}.seller`, MAX_RUN_FIELD_LENGTH);
    if (record.status === "passed" || record.sellerOrigin !== null) expectHttpsOrigin(record.sellerOrigin, `${path}.sellerOrigin`);
    if (record.status === "passed" || record.jobId !== null) expectText(record.jobId, `${path}.jobId`, MAX_RUN_FIELD_LENGTH);
    if (record.status === "passed" || record.driverSha256 !== null) expectString(record.driverSha256, `${path}.driverSha256`, HEX64);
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

/**
 * Reads the npm lock at `path`, which must be a regular file (not a symbolic link) of at most
 * CONSUME_RECEIPT_LOCK_MAX_BYTES. Resolves its bytes. Throws `graph_receipt_unreadable` (missing, linked or unreadable,
 * with the cause) or `graph_receipt_oversized`.
 */
export async function readQualificationLock(path) {
  let bytes;
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`${path} is not a regular file`);
    bytes = await nodeEvidenceFs.readFile(path, CONSUME_RECEIPT_LOCK_MAX_BYTES + 1);
  } catch (cause) {
    refuse("graph_receipt_unreadable", `cannot read lock ${path}: ${cause.message}`, { detail: { path }, cause });
  }
  if (bytes.length > CONSUME_RECEIPT_LOCK_MAX_BYTES) refuse("graph_receipt_oversized", `lock ${path} is over ${CONSUME_RECEIPT_LOCK_MAX_BYTES} bytes`, { detail: { path } });
  return bytes;
}

// The parsed lock of raw `bytes`; JSON that core's raw admission refuses is `graph_lock_malformed` with that cause.
function admitLock(bytes, label, detail) {
  try { return admitRawJson(bytes, { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES }); } catch (cause) {
    refuse("graph_lock_malformed", `${label} is not admissible JSON: ${cause.message}`, { detail, cause });
  }
}

const readReceiptLock = async (path) => admitLock(await readQualificationLock(path), `receipt lock ${path}`, { path });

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

/**
 * Compares the graph of the final registry install's raw lock `lockBytes` with `manifest`'s `consume:with-native`. Both
 * installs hold the same five packages and external peers with optional dependencies omitted. Admitted archives resolve
 * to different URLs in the two locks, but their normalized graph identities agree, including optional flags, because
 * dependencyGraphIdentity replaces each admitted resolution with `admitted:<name>@<version>`. The seller's mandatory
 * native driver is in both without a root dependency, and the driver's rebuild changes
 * no lock. The without-native receipt holds only core, dacs-node and the client. Returns the observed identity. Throws
 * `qualification_dependency_graph_changed` (detail `{graph, expected, observed}`, both identities in the message), or
 * `graph_lock_malformed` for missing, malformed, empty or root-only lock bytes. Reads no file.
 */
export function assertFinalInstallGraph({ manifest, lockBytes }) {
  const graph = "consume:with-native", expected = manifest.dependencyGraphs[graph];
  if (!(lockBytes instanceof Uint8Array)) refuse("graph_lock_malformed", "the final install lock is missing");
  const observed = dependencyGraphIdentity(admitLock(lockBytes, "the final install lock"), admittedArchivesOf(manifest));
  if (observed !== expected) {
    refuse("qualification_dependency_graph_changed", `qualification_dependency_graph_changed: the final install graph ${observed} is not the qualified ${graph} ${expected}`,
      { detail: { graph, expected, observed } });
  }
  return observed;
}

/**
 * The observer DID the release node reader opens its read-only connection with. It is a public testnet identity with no
 * key in this repository: not a signing key and not release authority.
 */
export const RELEASE_OBSERVER_CLAIM = "did:demos:agent:4401feab4dfc36e1166ad0dc1c4987dd0c728a57616fa496c25ca2a260651808";

const MANIFEST_VARIABLE = "DACS_QUALIFICATION_MANIFEST";
const DIGEST_VARIABLES = ["DACS_QUALIFICATION_MANIFEST_INPUT_SHA256", "DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256"];
// The longest one release node read may take, in milliseconds.
const NODE_READ_MAX_MS = 10_000;
// The packaged deployment record's age bound, 30 days: the one value the verified record reader accepts.
const PACKAGED_RECORD_MAX_AGE_MS = 2_592_000_000;
const NODE_FIELDS = ["version", "buildIdentity", "chainIdentity", "recordSha256"];
const HEX_SHA512 = /^[0-9a-f]{128}$/;
const PACKAGE_MISMATCH = "qualification_package_mismatch";
const ARCHIVE_CHANGED = "qualification_archive_changed";
const SBOM_CHANGED = "qualification_sbom_changed";
const NODE_TIMEOUT = "qualification_node_timeout";
const NODE_UNAVAILABLE = "qualification_node_unavailable";
const NODE_UNVERIFIED = "qualification_node_unverified";
// The seller kit's node build refusal details, each with its admission code.
const NODE_REFUSAL_CODES = new Map([
  ["node_build_unverified", NODE_UNVERIFIED],
  ["node_build_drift", "qualification_node_drift"],
  ["node_build_unavailable", NODE_UNAVAILABLE],
  ["node_build_timeout", NODE_TIMEOUT],
  ["node_build_fixture", "qualification_node_fixture"],
]);

const isText = (value) => typeof value === "string" && value !== "";
const isDeadline = (value) => Number.isSafeInteger(value) && value > 0;
// True when `first` is a non-empty string and every other value equals it, so a value absent on every side never matches.
const same = (first, ...others) => isText(first) && others.every((value) => value === first);
const sameList = (list, expected) => Array.isArray(list) && list.length === expected.length && list.every((item, index) => item === expected[index]);
const sha512Integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
// `error` when it is a refusal already, otherwise a `code` refusal with `error` as its cause.
const asRefusal = (error, code) => (error instanceof QualificationManifestError ? error
  : new QualificationManifestError(code, `the release node read failed: ${error?.message ?? String(error)}`, { cause: error }));

/**
 * Reads the reviewed manifest from `env`: its text in DACS_QUALIFICATION_MANIFEST, and the dispatch and protected digests
 * DACS_QUALIFICATION_MANIFEST_INPUT_SHA256 and DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256, each of which must be the
 * lower-case hex SHA-256 of the text's exact UTF-8 bytes. Resolves `{manifest, manifestSha256}`. Rejects
 * QualificationManifestError: qualification_manifest_digest_missing, qualification_manifest_digest_mismatch, then the
 * validator's codes.
 */
export async function readAdmittedManifestFromEnvironment(env) {
  const text = env[MANIFEST_VARIABLE], digests = DIGEST_VARIABLES.map((name) => env[name]);
  if (![text, ...digests].every(isText)) refuse("qualification_manifest_digest_missing", "the manifest and both of its digests must be set");
  const bytes = Buffer.from(text, "utf8"), manifestSha256 = sha256Hex(bytes);
  if (!digests.every((digest) => digest === manifestSha256)) refuse("qualification_manifest_digest_mismatch", "a manifest digest is not the SHA-256 of the manifest bytes");
  return { manifest: validateQualificationManifest(bytes), manifestSha256 };
}

function sourceCodes(manifest, provenance, source) {
  const codes = [], recorded = provenance?.source;
  if (provenance?.schema !== "dacs-release-set/v1" || provenance?.admission !== "strict-five" || recorded?.clean !== true
    || !same(manifest.source.commit, source.workflowCommit, source.commit, recorded?.commit) || !same(manifest.source.tree, source.tree, recorded?.tree)) {
    codes.push("qualification_source_mismatch");
  }
  if (!same(manifest.source.lockfileSha256, source.lockfileSha256, recorded?.lockfileSha256)) codes.push("qualification_lockfile_changed");
  return codes;
}

function packageCodes(manifest, provenance, archives) {
  const codes = [], recorded = provenance?.packages;
  if (!sameList(provenance?.order, POLICY_NAMES) || !isPlainObject(recorded) || !sameList(Object.keys(recorded), POLICY_NAMES)) codes.push(PACKAGE_MISMATCH);
  POLICY_NAMES.forEach((name, index) => {
    const entry = manifest.packages[index], archive = archives[name], record = recorded?.[name], bytes = archive?.bytes;
    if (!same(entry.name, archive?.packedManifest?.name, name) || !same(entry.version, archive?.packedManifest?.version, provenance?.version, plannedVersion)) {
      codes.push(PACKAGE_MISMATCH);
    }
    if (!(bytes instanceof Uint8Array) || !same(sha256Hex(bytes), record?.sha256, entry.sha256) || !same(sha512Integrity(bytes), record?.integrity, entry.integrity)) {
      codes.push(ARCHIVE_CHANGED);
    }
  });
  return codes;
}

// Why `bytes` is not the recorded SBOM of the manifest's package `entry`, as an Error, or undefined when it is.
function sbomProblem(entry, bytes, record) {
  const label = RELEASE_PACKAGE_LABELS[entry.name];
  const problem = (what, cause) => new Error(`the ${label} SBOM ${what}`, cause === undefined ? undefined : { cause });
  if (!(bytes instanceof Uint8Array) || record?.sbom !== `${label}.cdx.json` || !same(sha256Hex(bytes), record?.sbomSha256, entry.sbomSha256)) {
    return problem("file is not the recorded one");
  }
  let sbom;
  try { sbom = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch (cause) { return problem("is not JSON", cause); }
  // The release set roots each SBOM at its own archive; npm's synthetic consumer root is never the subject.
  const subject = sbom?.metadata?.component;
  if (subject?.name === `sbom-${label}`) return problem("root is npm's synthetic consumer, not the archive");
  if (subject?.name !== entry.name) return problem("subject is not its own package");
  if (subject.version !== entry.version) return problem("subject is not at the release version");
  const [hash, ...others] = Array.isArray(subject.hashes) ? subject.hashes.filter((item) => item?.alg === "SHA-512") : [];
  const integrity = Buffer.from(entry.integrity.slice("sha512-".length), "base64");
  if (others.length > 0 || typeof hash?.content !== "string" || !HEX_SHA512.test(hash.content) || !Buffer.from(hash.content, "hex").equals(integrity)
    || hash.content !== record?.sbomSubjectSha512) {
    return problem("subject does not carry one SHA-512 equal to the archive integrity and its recorded subject digest");
  }
  return undefined;
}

function resultCodes(manifest, source, causes) {
  const codes = [];
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
    const found = manifest.results.filter(({ record }) => record.kind === kind);
    if (found.length !== 1) { codes.push("qualification_result_missing"); continue; }
    const [{ record }] = found, plugin = PLUGINS.find((name) => kind === `plugin-regression:${name}`);
    if (record.status !== "passed") codes.push("qualification_result_failed");
    if (record.authority !== "production") codes.push("qualification_result_fixture");
    if (kind === "two-process-run" && record.status === "passed") {
      for (const [field, name] of [["seller", "seller"], ["sellerOrigin", "seller_origin"], ["driverSha256", "driver_sha256"]]) {
        const missing = !Object.hasOwn(source, field) || !source[field];
        if (!missing && record[field] === source[field]) continue;
        const code = `qualification_${name}_${missing ? "missing" : "mismatch"}`;
        codes.push(code);
        const sourceName = field === "driverSha256" ? "checkout" : "scripts/release-policy.json";
        causes[code] = new QualificationManifestError(code, missing ? `${sourceName} lacks ${field}` : `two-process-run ${field} differs from ${sourceName}`,
          { detail: { path: field } });
      }
    }
    if (plugin !== undefined && !Object.hasOwn(record.bindings.graphs, `plugin:${plugin}`)) codes.push("qualification_result_binding_mismatch");
  }
  return codes;
}

/**
 * Decides whether the rebuilt release set is the one `manifest` (a validateQualificationManifest answer) qualified: the
 * measured `toolchain`, the checkout `source` with `workflowCommit`, `seller`, `sellerOrigin` and `driverSha256`, the strict `provenance`, the actual
 * `archives` bytes and packed names, the `sbomFiles` bytes, one passed production result per required kind, the approved
 * chain and, only when all of those agree, one node read through `readNodeBuild` within `deadlineMs`. Resolves `{ok: true}`
 * or `{ok: false, codes, causes}`: the refusal codes once each in check order, and the underlying error of a code that has
 * one. Reads and writes no file and keeps no state.
 */
export async function admitQualifiedRelease({ manifest, provenance, archives, sbomFiles, source, toolchain, readNodeBuild, deadlineMs }) {
  if (!isDeadline(deadlineMs)) return { ok: false, codes: [NODE_TIMEOUT], causes: {} };
  if (!same(manifest.toolchain.node, provenance?.toolchain?.node, toolchain.node) || !same(manifest.toolchain.npm, provenance?.toolchain?.npm, toolchain.npm)) {
    return { ok: false, codes: ["qualification_toolchain_mismatch"], causes: {} };
  }
  const causes = {};
  const codes = [...sourceCodes(manifest, provenance, source), ...packageCodes(manifest, provenance, archives)];
  for (const entry of manifest.packages) {
    const problem = sbomProblem(entry, sbomFiles[entry.name], provenance?.packages?.[entry.name]);
    if (problem !== undefined) {
      codes.push(SBOM_CHANGED);
      causes[SBOM_CHANGED] ??= problem;
    }
  }
  codes.push(...resultCodes(manifest, source, causes));
  if (manifest.node.chainIdentity !== TP1_APPROVED_IDENTITY_RECORD.chainIdentity) codes.push("qualification_chain_mismatch");
  if (codes.length === 0) {
    try { await assertNodeCurrentForPublication({ manifest, readNodeBuild, deadlineMs }); } catch (error) {
      const refusal = asRefusal(error, NODE_UNAVAILABLE);
      codes.push(refusal.code);
      causes[refusal.code] = refusal.cause ?? refusal;
    }
  }
  return codes.length === 0 ? { ok: true } : { ok: false, codes: [...new Set(codes)], causes };
}

const isObserverClaim = (claim) => {
  const key = canonicalDemosAgentPublicKey(claim);
  return key !== null && demosAgentClaimRef(key) === claim;
};

// A promise that rejects with `signal`'s reason once it aborts.
const abortedBy = (signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });

// The one reviewed build the observation is of, as the release pin of that entry's own fields.
function reviewedPinOf(builds, observation) {
  const matches = builds.filter((entry) => entry.reportedVersion === observation.reportedVersion
    && entry.artifactSha256 === observation.artifactSha256 && entry.chainIdentity === observation.chainIdentity);
  if (matches.length !== 1) refuse(NODE_UNVERIFIED, `the serving node matches ${matches.length} reviewed builds, not one`);
  const [{ commit, artifactSha256, dirty, reportedVersion, chainIdentity, qualifiedOperations }] = matches;
  return { commit, artifactSha256, dirty, reportedVersion, chainIdentity, qualifiedOperations };
}

// The serving node's build, read from the endpoint the packaged signed record names and checked against one reviewed build.
async function readServingNode(ports, signal) {
  const { clock, sellerClaim, fetchImpl } = ports;
  const recordBytes = await ports.readPackagedDeploymentRecord({ signal });
  signal.throwIfAborted();
  const readDeploymentEvidence = ports.createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: PACKAGED_RECORD_MAX_AGE_MS, clock });
  const { endpoint } = await readDeploymentEvidence({ signal });
  signal.throwIfAborted();
  const node = await ports.openDoctorNode({ rpcUrl: endpoint, sellerClaim, fetchImpl });
  try {
    signal.throwIfAborted();
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: node.owner.currentLocal(), readAuthority: node.readAuthority });
    signal.throwIfAborted();
    const { observer, source, currentLocal } = await ports.createQualificationObserverSource({ owner: node.owner, binding, clock });
    signal.throwIfAborted();
    const observation = await ports.readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock, signal });
    signal.throwIfAborted();
    ports.assertReleaseQualification(observation, reviewedPinOf(ports.builds, observation), { clock });
    return { version: observation.reportedVersion, buildIdentity: observation.artifactSha256, chainIdentity: observation.chainIdentity, recordSha256: observation.evidence.digest };
  } finally { await node.close(); }
}

/**
 * Builds a release node reader from its ports: the seller kit's `openDoctorNode`, `readPackagedDeploymentRecord`,
 * `createVerifiedDeploymentEvidenceReader`, `readQualificationObservation` and `assertReleaseQualification`, the client's
 * `createQualificationObserverSource`, the reviewed `builds`, a `clock`, the observer `sellerClaim` and `fetchImpl`. Returns
 * `{readNodeBuild({deadlineMs})}`: one read of the node the packaged signed record names, within `deadlineMs` (at most
 * 10 s), resolving `{version, buildIdentity, chainIdentity, recordSha256}` once one reviewed build's release check passed;
 * the node connection is closed on every path. Rejects QualificationManifestError qualification_node_* with the cause kept.
 */
export function createReleaseNodeReaderWithPorts(ports) {
  return Object.freeze({
    async readNodeBuild({ deadlineMs } = {}) {
      if (!isDeadline(deadlineMs)) refuse(NODE_TIMEOUT, "the node read needs a positive whole-millisecond deadline");
      if (!isObserverClaim(ports.sellerClaim)) refuse(NODE_UNAVAILABLE, "the node observer claim is not one exact Demos agent DID");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new QualificationManifestError(NODE_TIMEOUT, "the node read passed its deadline")),
        Math.min(deadlineMs, NODE_READ_MAX_MS));
      const read = readServingNode(ports, controller.signal);
      read.catch(() => {});
      try {
        return await Promise.race([read, abortedBy(controller.signal)]);
      } catch (error) {
        throw asRefusal(error, controller.signal.aborted ? NODE_TIMEOUT : NODE_REFUSAL_CODES.get(error?.details) ?? NODE_UNAVAILABLE);
      } finally { clearTimeout(timer); }
    },
  });
}

// The production ports, imported on the first read so that importing this module does not load the node wallet.
async function releaseNodePorts() {
  const [doctor, qualification, wallet] = await Promise.all([
    import("../packages/dacs-seller/src/devnet-demo/doctor-node.mjs"),
    import("../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs"),
    import("@kynesyslabs/dacs-client/node-wallet"),
  ]);
  return {
    openDoctorNode: doctor.openDoctorNode, createQualificationObserverSource: wallet.createQualificationObserverSource,
    readPackagedDeploymentRecord: qualification.readPackagedDeploymentRecord, createVerifiedDeploymentEvidenceReader: qualification.createVerifiedDeploymentEvidenceReader,
    readQualificationObservation: qualification.readQualificationObservation, assertReleaseQualification: qualification.assertReleaseQualification,
    builds: qualification.QUALIFIED_NODE_BUILDS,
  };
}

/**
 * The release node reader: `{readNodeBuild({deadlineMs})}` as createReleaseNodeReaderWithPorts gives it, over the seller kit's
 * production ports, the reviewed node builds, the system clock, RELEASE_OBSERVER_CLAIM and the global fetch. Takes no
 * argument. A port that cannot be loaded rejects qualification_node_unavailable with the cause kept.
 */
export function createReleaseNodeReader() {
  return Object.freeze({
    async readNodeBuild(options) {
      let ports;
      try { ports = await releaseNodePorts(); } catch (cause) { refuse(NODE_UNAVAILABLE, "the release node read ports cannot be loaded", { cause }); }
      return createReleaseNodeReaderWithPorts({ ...ports, clock: { now: () => Date.now() }, sellerClaim: RELEASE_OBSERVER_CLAIM }).readNodeBuild(options);
    },
  });
}

/**
 * Reads the serving node once through `readNodeBuild` within `deadlineMs` (at most 10 s) and checks that its version, build
 * identity, chain identity and record digest are `manifest.node`'s. Resolves undefined. Rejects QualificationManifestError:
 * qualification_node_timeout (no usable deadline, or a read that took longer), qualification_node_unverified (an answer
 * without the four strings), qualification_node_drift (a field differs), the reader's own refusal unchanged, or
 * qualification_node_unavailable with any other reader error as its cause.
 */
export async function assertNodeCurrentForPublication({ manifest, readNodeBuild, deadlineMs }) {
  if (!isDeadline(deadlineMs)) refuse(NODE_TIMEOUT, "the node read needs a positive whole-millisecond deadline");
  const budget = Math.min(deadlineMs, NODE_READ_MAX_MS), started = performance.now();
  let answer;
  try { answer = await readNodeBuild({ deadlineMs: budget }); } catch (error) { throw asRefusal(error, NODE_UNAVAILABLE); }
  if (performance.now() - started > budget) refuse(NODE_TIMEOUT, `the node read took longer than ${budget} ms`);
  if (!isPlainObject(answer) || !NODE_FIELDS.every((field) => typeof answer[field] === "string")) refuse(NODE_UNVERIFIED, "the node read gave no build record");
  const drifted = NODE_FIELDS.filter((field) => answer[field] !== manifest.node[field]);
  if (drifted.length > 0) refuse("qualification_node_drift", `the serving node differs from the manifest in ${drifted.join(", ")}`, { detail: { fields: drifted } });
}
