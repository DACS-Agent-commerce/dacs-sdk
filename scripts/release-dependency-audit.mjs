#!/usr/bin/env node
// The dependency audit of the seven qualified SDK graphs: the five SBOM consumers and both strict-consume installs.
// Each graph's retained manifest and lock are bound to the admitted qualification manifest, the release set and its
// receipts, copied into a fresh directory and audited there with `npm audit --package-lock-only`, which must leave the
// lock unchanged. Per graph, `evaluateReleaseGraph` decides which advisories apply to each released package.
// Usage: release-dependency-audit.mjs --mode strict|observation|preparation --release-set <dir> [--receipts <dir>]
//   [--registry <url>]. Strict prints `dependency audit passed: 7 graphs`; a refusal prints `dependency audit refused: <code>: <reason>` and exits 1.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { admitRawJson } from "@kynesyslabs/dacs/canonical";
import { readBoundedFile } from "./acceptance-evidence-io.mjs";
import { directDependencyEntries, isOmitted } from "./check-npm-advisories.mjs";
import { nodeEvidenceFs } from "./produce-qualification-manifest.mjs";
import { readPackedManifest } from "./publish-exact-local-registry.mjs";
import {
  admitConsumedGraphs, admittedArchivesOf, CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, lockEntryName, QUALIFICATION_GRAPH_NAMES,
  QualificationManifestError, readAdmittedManifestFromEnvironment,
} from "./qualification-manifest.mjs";
import {
  advisoryId, advisoryUrlId, AUDIT_REPORT_FIELDS, auditAdvisories, directAdvisoryIds, expectedAuditExitCode, NPM_ADVISORY_SEMVER, npmModule,
} from "./registry-container-disposition.mjs";
import { packages, RELEASE_PACKAGE_LABELS } from "./release-checks.mjs";
import { credentialFreeNpmEnvironment, runReleaseCommand } from "./release-command.mjs";
import { consumerPackages } from "./release-consumer-commands.mjs";
import { finalInstallRecipe } from "./release-install-recipe.mjs";
import { isRecord } from "./release-policy-rules.mjs";

const POLICY_NAMES = packages.map(({ name }) => name);
// The SDK's own graphs; the plugin graphs are audited by each plugin's release.
const AUDITED_GRAPHS = QUALIFICATION_GRAPH_NAMES.filter((graph) => !graph.startsWith("plugin:"));
const INPUT_KEYS = ["graph", "lock", "audit", "admittedArchives", "releases", "assessments", "mode", "expectedGraphIdentity"];
const ARCHIVE_KEYS = ["name", "version", "integrity"];
const RELEASE_KEYS = ["name", "tarball"];
const TUPLE_KEYS = ["id", "graph", "releasePackage", "location", "version"];
const ASSESSMENT_KEYS = [...TUPLE_KEYS, "assessment"];
const ADVISORY_URL_PREFIX = "https://github.com/advisories/";
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const HEX64 = /^[0-9a-f]{64}$/;
// The dependency fields a package installs from, in the order npm loads them, each marked optional when npm may
// leave its edge uninstalled. A name in several fields takes the type of the last; the root also loads its dev edges,
// after all the others, so a name in devDependencies and another field is a dev edge.
const PACKAGE_EDGE_FIELDS = [["peerDependencies", false], ["dependencies", false], ["optionalDependencies", true]];
const ROOT_EDGE_FIELDS = [...PACKAGE_EDGE_FIELDS, ["devDependencies", false]];
// The edge types a graph's omission leaves out, by the field that declares them.
const OMITTED_EDGE_TYPES = { devDependencies: "dev", optionalDependencies: "optional" };

const UNEVALUATED = "advisory applicability unevaluated: ";
const unevaluated = (reason, cause) => new Error(UNEVALUATED + reason, cause === undefined ? undefined : { cause });
const hasKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isText = (value) => typeof value === "string" && value !== "";
const policyRank = (name) => POLICY_NAMES.indexOf(name);
const inPolicyOrder = (names) => names.every((name, index) => policyRank(name) >= 0 && (index === 0 || policyRank(name) > policyRank(names[index - 1])));
const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const byRelease = (left, right) => policyRank(left.releasePackage) - policyRank(right.releasePackage) || byCodeUnit(left.id, right.id) ||
  byCodeUnit(left.location, right.location) || byCodeUnit(left.version, right.version);
const tupleKey = (record) => JSON.stringify(TUPLE_KEYS.map((key) => record[key]));
// The packages each strict-consume phase installs, by name in policy order.
const phaseReleases = (phase) => consumerPackages(POLICY_NAMES.map((name) => ({ manifest: { name } })), phase).map(({ manifest }) => manifest.name);

// The dependency classes npm leaves uninstalled in `graph`: every graph omits dev. Both strict-consume phases omit
// optional, and so does core's SBOM consumer; the other four SBOM consumers install and audit their optional packages.
function omissionsOf(graph) {
  const optional = graph.startsWith("consume:") || RELEASE_PACKAGE_LABELS[graph.slice("sbom:".length)] === "core";
  return new Set(optional ? ["dev", "optional"] : ["dev"]);
}

function checkInput(input) {
  if (!hasKeys(input, INPUT_KEYS)) throw unevaluated(`the input must hold exactly ${INPUT_KEYS.join(", ")}`);
  const { graph, lock, audit, admittedArchives, releases, assessments, mode, expectedGraphIdentity } = input;
  if (!AUDITED_GRAPHS.includes(graph)) throw unevaluated(`unknown graph ${JSON.stringify(graph)}`);
  if (mode !== "strict" && mode !== "preparation") throw unevaluated(`unknown mode ${JSON.stringify(mode)}`);
  if (mode === "preparation" && !graph.startsWith("sbom:")) throw unevaluated(`preparation audits only SBOM graphs, not ${graph}`);
  if (!isRecord(lock) || !isRecord(lock.packages) || !isRecord(audit)) throw unevaluated("the lock and the audit report must be parsed objects");
  const archives = Array.isArray(admittedArchives) && admittedArchives.length > 0 &&
    admittedArchives.every((archive) => hasKeys(archive, ARCHIVE_KEYS) && isText(archive.version) && isText(archive.integrity) && INTEGRITY.test(archive.integrity));
  if (!archives || !inPolicyOrder(admittedArchives.map(({ name }) => name))) throw unevaluated("admitted archives must be distinct {name, version, integrity} records in policy order");
  if (mode === "strict" && admittedArchives.length !== POLICY_NAMES.length) throw unevaluated(`strict mode needs all ${POLICY_NAMES.length} admitted archives`);
  if (!Array.isArray(releases) || !releases.every((release) => hasKeys(release, RELEASE_KEYS) && isText(release.tarball)) ||
      !inPolicyOrder(releases.map(({ name }) => name))) {
    throw unevaluated("releases must be distinct {name, tarball} records in policy order, each tarball a local path");
  }
  const unadmitted = releases.find((release) => !admittedArchives.some((archive) => archive.name === release.name));
  if (unadmitted !== undefined) throw unevaluated(`release ${unadmitted.name} has no admitted archive`);
  if (!Array.isArray(assessments) || !assessments.every((record) => hasKeys(record, ASSESSMENT_KEYS) &&
      TUPLE_KEYS.every((key) => typeof record[key] === "string") && typeof record.assessment === "string" && record.assessment.trim() !== "")) {
    throw unevaluated(`assessments must be {${ASSESSMENT_KEYS.join(", ")}} records with a nonempty assessment reference`);
  }
  if (typeof expectedGraphIdentity !== "string" || !HEX64.test(expectedGraphIdentity)) throw unevaluated("the expected graph identity must be 64 lowercase hex digits");
}

// Requires `releases` to name exactly the policy packages installed at the lock root, which include the SBOM subject,
// or exactly the strict-consume phase's packages.
function checkMembership(graph, lock, releases, omit) {
  const installed = POLICY_NAMES.filter((name) => {
    const entry = lock.packages[`node_modules/${name}`];
    return isRecord(entry) && !isOmitted(entry, omit);
  });
  const sbom = graph.startsWith("sbom:");
  const required = sbom ? [graph.slice("sbom:".length)] : phaseReleases(graph.slice("consume:".length));
  if (!required.every((name) => installed.includes(name)) || (!sbom && installed.length !== required.length)) {
    throw unevaluated(`the ${graph} lock installs ${installed.join(", ") || "no release"} at its root`);
  }
  const named = releases.map(({ name }) => name);
  if (named.join("\n") !== installed.join("\n")) throw unevaluated(`releases ${named.join(", ")} are not the ${graph} lock's installed releases ${installed.join(", ")}`);
}

// The packed manifest of `release`'s tarball, read without following a link and within the archive byte limit, after
// the bytes, the manifest and the release's lock `entry` at `location` all match the admitted `archive`.
function admittedManifest(release, archive, location, entry) {
  let file;
  try { file = readBoundedFile(release.tarball, { noFollow: true }); } catch (cause) {
    throw unevaluated(`cannot read the ${release.name} tarball: ${cause.message}`, cause);
  }
  if (file === undefined) throw unevaluated(`the ${release.name} tarball ${release.tarball} is missing`);
  if (`sha512-${createHash("sha512").update(file.bytes).digest("base64")}` !== archive.integrity) {
    throw unevaluated(`the ${release.name} tarball is not the admitted archive`);
  }
  const manifest = readPackedManifest(file.bytes);
  if (manifest.name !== archive.name || manifest.version !== archive.version) {
    throw unevaluated(`the ${release.name} tarball's manifest names ${manifest.name}@${manifest.version}`);
  }
  if (lockEntryName(location, entry) !== archive.name || entry.version !== archive.version || entry.integrity !== archive.integrity) {
    throw unevaluated(`lock entry ${location} is not the admitted ${archive.name} archive`);
  }
  return manifest;
}

// The dependency keys `fields` (a manifest or lock entry) declares, each mapped to the last of `edgeFields` that names
// it and to whether that edge is optional: by that field, or a peer that peerDependenciesMeta marks optional. Each
// peerDependenciesMeta entry is a record whose `optional`, when present, is a boolean.
function declaredEdges(fields, label, edgeFields) {
  const meta = fields.peerDependenciesMeta ?? {};
  if (!isRecord(meta)) throw unevaluated(`${label} has a malformed peerDependenciesMeta`);
  for (const [name, entry] of Object.entries(meta)) {
    if (!isRecord(entry) || (entry.optional !== undefined && typeof entry.optional !== "boolean")) {
      throw unevaluated(`${label} has a malformed peerDependenciesMeta entry for ${JSON.stringify(name)}`);
    }
  }
  const edges = new Map();
  for (const [field, optional] of edgeFields) {
    if (fields[field] !== undefined && !isRecord(fields[field])) throw unevaluated(`${label} has a malformed ${field}`);
    for (const key of Object.keys(fields[field] ?? {})) edges.set(key, { field, optional: optional || (field === "peerDependencies" && meta[key]?.optional === true) });
  }
  return edges;
}

// The installed locations of the edges `fields` declares, each resolved by its key from `location` upward as Node
// does, past entries this graph omits. An optional edge with no installed candidate is absent; a required one, or a
// link, refuses. With `dropOmittedTypes`, an edge whose effective type this graph omits is not an edge at all.
function installedEdges(lock, location, fields, edgeFields, omit, dropOmittedTypes = false) {
  const locations = [];
  for (const [key, { field, optional }] of declaredEdges(fields, location || "the lock root", edgeFields)) {
    if (dropOmittedTypes && omit.has(OMITTED_EDGE_TYPES[field])) continue;
    const [found] = directDependencyEntries(lock.packages, location, { dependencies: { [key]: "*" } }, omit,
      { skipOmitted: true, allowMissing: optional, includeLinks: true });
    if (found === undefined) continue;
    if (lock.packages[found.location].link === true) throw unevaluated(`${key} from ${location || "the lock root"} resolves to a link`);
    locations.push(found.location);
  }
  return locations;
}

// Every installed location reachable from `starts` through declared, installed edges; each is visited once.
function closureOf(lock, starts, omit) {
  const reached = new Set(starts);
  const queue = [...starts];
  while (queue.length > 0) {
    const location = queue.pop();
    for (const next of installedEdges(lock, location, lock.packages[location], PACKAGE_EDGE_FIELDS, omit)) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }
  return reached;
}

// The effective package name and installed version at `location`; the version must be one npm's semver reads.
function installed(lock, location, semver) {
  const entry = lock.packages[location];
  if (typeof entry.version !== "string" || semver.valid(entry.version, NPM_ADVISORY_SEMVER) === null) {
    throw unevaluated(`unreadable version ${JSON.stringify(entry.version)} at ${location}`);
  }
  return { name: lockEntryName(location, entry), version: entry.version };
}

// The report's advisory edges, each from the GitHub advisory database with a valid ID and a range npm's semver reads.
function readAdvisories(audit, semver) {
  return auditAdvisories(audit).map((advisory) => {
    const id = advisoryUrlId(advisory.url);
    if (!advisory.url.startsWith(ADVISORY_URL_PREFIX) || !advisoryId.test(id)) throw unevaluated(`malformed advisory URL ${JSON.stringify(advisory.url)}`);
    if (semver.validRange(advisory.range, NPM_ADVISORY_SEMVER) === null) throw unevaluated(`unreadable range ${JSON.stringify(advisory.range)} for ${advisory.name}`);
    return { ...advisory, id };
  });
}

// The direct-version map of `locations`: each effective name with its installed versions.
function directVersionMap(lock, locations, semver) {
  const versions = new Map();
  for (const location of locations) {
    const { name, version } = installed(lock, location, semver);
    versions.set(name, [...new Set([...(versions.get(name) ?? []), version])]);
  }
  return versions;
}

function decide(input) {
  checkInput(input);
  const { graph, lock, audit, admittedArchives, releases, assessments, mode } = input;
  const graphIdentity = dependencyGraphIdentity(lock, admittedArchives);
  if (graphIdentity !== input.expectedGraphIdentity) throw unevaluated(`the ${graph} lock's identity ${graphIdentity} is not the admitted ${input.expectedGraphIdentity}`);
  const omit = omissionsOf(graph);
  checkMembership(graph, lock, releases, omit);
  if (!isRecord(lock.packages[""])) throw unevaluated("the lock has no root package");
  const semver = npmModule("semver");
  const advisories = readAdvisories(audit, semver);
  const rootDirect = installedEdges(lock, "", lock.packages[""], ROOT_EDGE_FIELDS, omit, true);
  const affected = new Map();
  const directAdvisories = [];
  for (const release of releases) {
    const location = `node_modules/${release.name}`;
    const archive = admittedArchives.find(({ name }) => name === release.name);
    const ownDirect = installedEdges(lock, location, admittedManifest(release, archive, location, lock.packages[location]), PACKAGE_EDGE_FIELDS, omit);
    for (const reached of closureOf(lock, [location, ...ownDirect], omit)) {
      const { name, version } = installed(lock, reached, semver);
      for (const advisory of advisories) {
        if (advisory.name !== name || !semver.satisfies(version, advisory.range, NPM_ADVISORY_SEMVER)) continue;
        const tuple = { id: advisory.id, graph, releasePackage: release.name, location: reached, version };
        affected.set(tupleKey(tuple), tuple);
      }
    }
    for (const id of directAdvisoryIds(advisories, directVersionMap(lock, [...rootDirect, ...ownDirect], semver))) {
      directAdvisories.push({ releasePackage: release.name, id });
    }
  }
  const covered = new Set(assessments.map(tupleKey));
  const sortedAffected = [...affected.values()].sort(byRelease);
  const uncovered = sortedAffected.filter((tuple) => !covered.has(tupleKey(tuple)));
  directAdvisories.sort(byRelease);
  const preparation = mode === "preparation";
  const warnings = preparation ? [
    ...uncovered.map(({ id, releasePackage, location, version }) => `${id} affects ${releasePackage} at ${location}@${version} in ${graph} and is not assessed`),
    ...directAdvisories.map(({ id, releasePackage }) => `${id} is a high or critical advisory on a direct dependency of ${releasePackage} in ${graph}`),
  ] : [];
  const passed = preparation || (uncovered.length === 0 && directAdvisories.length === 0);
  return { graph, graphIdentity, mode, affected: sortedAffected, uncovered, directAdvisories, passed, warnings };
}

/**
 * Decides which advisories of one graph's npm audit report apply to each released package installed in it. `input` is
 * exactly `{graph, lock, audit, admittedArchives, releases, assessments, mode, expectedGraphIdentity}`: one of the
 * seven SDK graph names; that graph's parsed npm lock and audit report; the admitted `{name, version, integrity}`
 * archives in policy order (all five in strict mode, the available subset in preparation); the policy packages
 * installed at the lock root as `{name, tarball}` with local tarball paths; assessment records
 * `{id, graph, releasePackage, location, version, assessment}`; `strict` or `preparation` (SBOM graphs only); and the
 * graph identity admission recorded for the lock.
 *
 * Each release's closure is every installed location reachable from its lock location through declared dependency,
 * installed optional and installed peer edges. An affected tuple `{id, graph, releasePackage, location, version}` is a
 * closure location whose effective name and version an advisory's range covers; an assessment covers only the tuple it
 * names exactly. A direct advisory is a high or critical one on a version the release's packed manifest or the lock
 * root declares. Returns `{graph, graphIdentity, mode, affected, uncovered, directAdvisories, passed, warnings}`, sorted
 * by release, ID, location and version. In strict mode `passed` needs every tuple covered and no direct advisory;
 * preparation reports those as `warnings` and passes. A pass covers one graph, never the whole release. Throws
 * "advisory applicability unevaluated: <reason>", with the original error as its cause, for malformed or mismatched
 * input, an unreadable report, range or version, or an edge that does not resolve.
 */
export function evaluateReleaseGraph(input) {
  try { return decide(input); } catch (error) {
    if (error instanceof Error && error.message.startsWith(UNEVALUATED)) throw error;
    throw unevaluated(error instanceof Error ? error.message : String(error), error);
  }
}

const MODES = ["strict", "observation", "preparation"];
const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const LOOPBACK_REGISTRY = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?\/$/;
const ASSESSMENTS_SCHEMA = "dacs-release-advisory-assessments/v1";
// Read from the checkout the command runs in.
const ASSESSMENTS_PATH = "scripts/release-advisory-assessments.json";
const DOCUMENT_PATH = "docs/release-advisory-assessments.md";
const ASSESSMENTS_MAX_BYTES = 256 * 1024;
const DOCUMENT_MAX_BYTES = 1024 * 1024;
const DOCUMENT_MAX_LINES = 20_000;
const PACKAGE_JSON_MAX_BYTES = 1024 * 1024;
const EVIDENCE_MAX_BYTES = 8 * 1024 * 1024;
const ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;
const AUDIT_COMMAND_SECONDS = 300;
// All audits of one run: strict and observation inside the 45-minute publish job, preparation inside its 20-minute job.
const AUDIT_BUDGET_SECONDS = { strict: 15 * 60, observation: 15 * 60, preparation: 8 * 60 };
const RECORD_KEYS = ["id", "section", "affected"];
const AFFECTED_KEYS = ["graph", "package", "location", "version"];
const RECEIPT_KEYS = ["node", "npm", "platform", "arch", "artifacts", "resolved"];
// A provenance package record carries all of these once its SBOM was generated and bound, and none of them otherwise.
const SBOM_RECORD_FIELDS = ["sbom", "sbomSha256", "sbomSubjectSha512", "sbomGraph"];
const MANIFEST_EDGE_FIELDS = ROOT_EDGE_FIELDS.map(([field]) => field);
const LOCK_LOCATION = /^node_modules\/(?:@[^/]+\/)?[^/@][^/]*(?:\/node_modules\/(?:@[^/]+\/)?[^/@][^/]*)*$/;
// A lock location below `node_modules/`, with no `.` or `..` component: those name the parent, not an installed package.
const isLockLocation = (location) => LOCK_LOCATION.test(location) &&
  location.split("/").every((part) => part !== "." && part !== "..");
const INPUT_INVALID = "audit_input_invalid";
const UNREADABLE = "audit_evidence_unreadable";
const MISMATCH = "audit_evidence_mismatch";
const GRAPH_MISMATCH = "audit_graph_mismatch";
const COMMAND_FAILED = "audit_command_failed";

const refuse = (code, message, options) => { throw new QualificationManifestError(code, message, options); };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const byTuple = (left, right) => byCodeUnit(tupleKey(left), tupleKey(right));
const tallies = (list) => list.reduce((counts, item) => counts.set(item, (counts.get(item) ?? 0) + 1), new Map());
const stderrTail = ({ stderr }) => (stderr.trim() ? `: ${stderr.trim().slice(-300)}` : "");

// The bytes of the regular file at `path`, at most `maxBytes`; a missing, linked, non-regular or larger file refuses.
async function readEvidence(path, maxBytes) {
  let bytes;
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`${path} is not a regular file`);
    bytes = await nodeEvidenceFs.readFile(path, maxBytes + 1);
  } catch (cause) { refuse(UNREADABLE, `cannot read ${path}: ${cause.message}`, { cause }); }
  if (bytes.length > maxBytes) refuse(UNREADABLE, `${path} is over ${maxBytes} bytes`);
  return bytes;
}

async function readEvidenceJson(path, maxBytes) {
  const bytes = await readEvidence(path, maxBytes);
  try { return { bytes, value: admitRawJson(bytes, { maxBytes }) }; } catch (cause) {
    refuse(UNREADABLE, `${path} is not admissible JSON: ${cause.message}`, { cause });
  }
}

// The `## <section>` headings of a Markdown document, ignoring any `##` line inside a fenced code block. Line endings are
// read as Markdown reads them, so a heading ending in a carriage return keeps only its text.
function markdownHeadings(lines) {
  const headings = [];
  let fence;
  for (const line of lines) {
    if (fence !== undefined) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close !== null && close[1][0] === fence[0] && close[1].length >= fence.length) fence = undefined;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open !== null) {
        if (open[1][0] !== "`" || !open[2].includes("`")) fence = open[1];
      } else {
        const match = /^ {0,3}##(?:[ \t](.*))?$/.exec(line);
        if (match !== null) headings.push(match[1] ?? "");
      }
    }
  }
  return headings;
}

/**
 * Reads the release advisory assessments: `jsonBytes` holds `{schema, assessments: [{id, section, affected: [{graph,
 * package, location, version}]}]}`, `package` naming a released package, and `documentBytes` the Markdown document with
 * one `## <section>` heading per record and no other `##` heading outside fenced code blocks. Returns the affected combinations as
 * `{id, graph, releasePackage, location, version, assessment}` (assessment: the section), sorted. Throws
 * QualificationManifestError `audit_assessments_malformed` for oversized, unknown, missing, repeated or malformed entries.
 */
export function readAssessmentRecords(jsonBytes, documentBytes) {
  const malformed = (problem, cause) => refuse("audit_assessments_malformed", `the release advisory assessments ${problem}`, cause === undefined ? undefined : { cause });
  if (jsonBytes.length > ASSESSMENTS_MAX_BYTES || documentBytes.length > DOCUMENT_MAX_BYTES) malformed("are over their size limits");
  let json;
  try { json = admitRawJson(jsonBytes, { maxBytes: ASSESSMENTS_MAX_BYTES }); } catch (cause) { malformed(`are not admissible JSON: ${cause.message}`, cause); }
  if (!hasKeys(json, ["schema", "assessments"]) || json.schema !== ASSESSMENTS_SCHEMA || !Array.isArray(json.assessments)) malformed(`are not a ${ASSESSMENTS_SCHEMA} list`);
  const semver = npmModule("semver"), ids = new Set(), tuples = new Map();
  for (const record of json.assessments) {
    if (!hasKeys(record, RECORD_KEYS) || typeof record.id !== "string" || !advisoryId.test(record.id) || ids.has(record.id) || typeof record.section !== "string"
        || record.section.trim() === "" || !Array.isArray(record.affected) || record.affected.length === 0) malformed(`hold a malformed or repeated record ${JSON.stringify(record?.id)}`);
    ids.add(record.id);
    for (const item of record.affected) {
      if (!hasKeys(item, AFFECTED_KEYS) || !AUDITED_GRAPHS.includes(item.graph) || !POLICY_NAMES.includes(item.package) || typeof item.location !== "string"
          || !isLockLocation(item.location) || typeof item.version !== "string" || semver.valid(item.version, NPM_ADVISORY_SEMVER) === null) {
        malformed(`hold a malformed affected combination in ${record.id}`);
      }
      const tuple = { id: record.id, graph: item.graph, releasePackage: item.package, location: item.location, version: item.version, assessment: record.section };
      if (tuples.has(tupleKey(tuple))) malformed(`repeat an affected combination in ${record.id}`);
      tuples.set(tupleKey(tuple), tuple);
    }
  }
  const lines = Buffer.from(documentBytes).toString("utf8").replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > DOCUMENT_MAX_LINES) malformed(`document is over ${DOCUMENT_MAX_LINES} lines`);
  const headings = tallies(markdownHeadings(lines));
  const sections = tallies(json.assessments.map(({ section }) => section));
  if ([...sections.keys()].some((section) => headings.get(section) !== 1) || [...headings].some(([heading, count]) => count !== 1 || sections.get(heading) !== 1)) {
    malformed("document must hold exactly one `## <section>` heading per record and no other");
  }
  return [...tuples.values()].sort(byTuple);
}

/**
 * Requires `results` to be the seven graph results in audit order, each with `passed: true`. Throws
 * QualificationManifestError `audit_graph_failed` otherwise; a partial result is never a release pass.
 */
export function assertSevenGraphResults(results) {
  if (!Array.isArray(results) || results.length !== AUDITED_GRAPHS.length || results.some((result, index) => result?.graph !== AUDITED_GRAPHS[index] || result.passed !== true)) {
    refuse("audit_graph_failed", `the release passes only when its ${AUDITED_GRAPHS.length} graphs all pass: ${AUDITED_GRAPHS.join(", ")}`);
  }
}

// The five archives of the release set in `directory`, bound to the provenance and, when a manifest is given, to that
// manifest and to a provenance that strict admission produced.
async function readReleaseArchives(directory, provenance, manifest) {
  const held = provenance?.schema === "dacs-release-set/v1" && isRecord(provenance.packages) ? POLICY_NAMES.filter((name) => Object.hasOwn(provenance.packages, name)) : [];
  const bound = manifest === undefined || (provenance?.admission === "strict-five" && provenance?.source?.clean === true
    && ["commit", "tree", "lockfileSha256"].every((key) => provenance?.source?.[key] === manifest.source[key])
    && ["node", "npm"].every((key) => provenance?.toolchain?.[key] === manifest.toolchain[key]));
  if (held.length === 0 || !bound) refuse(MISMATCH, "the provenance is not the admitted release set that holds its archives");
  const names = manifest === undefined ? held : POLICY_NAMES;
  const archives = [];
  for (const name of names) {
    const record = provenance?.packages?.[name], entry = manifest?.packages.find((item) => item.name === name);
    if (typeof record?.filename !== "string" || basename(record.filename) !== record.filename || record.filename.startsWith(".")) refuse(MISMATCH, `the provenance names no archive file for ${name}`);
    const tarball = resolve(directory, record.filename), bytes = await readEvidence(tarball, ARCHIVE_MAX_BYTES);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (sha256(bytes) !== record.sha256 || integrity !== record.integrity || (entry !== undefined && (entry.sha256 !== record.sha256 || entry.integrity !== integrity))) {
      refuse(MISMATCH, `the ${name} archive is not the recorded one`);
    }
    const packed = readPackedManifest(bytes);
    if (packed.name !== name || (entry !== undefined && packed.version !== entry.version)) refuse(MISMATCH, `the ${name} archive packs ${packed.name}@${packed.version}`);
    archives.push({ name, version: packed.version, integrity, tarball, packed, sha512: createHash("sha512").update(bytes).digest("hex"), record });
  }
  return archives;
}

// A graph's retained manifest and lock; the lock's root must record the manifest's dependency declarations.
async function retainedPair(directory) {
  const manifest = await readEvidenceJson(join(directory, "package.json"), PACKAGE_JSON_MAX_BYTES);
  const lock = await readEvidenceJson(join(directory, "package-lock.json"), CONSUME_RECEIPT_LOCK_MAX_BYTES);
  const root = lock.value?.packages?.[""];
  if (!isRecord(root) || !isRecord(manifest.value) || !MANIFEST_EDGE_FIELDS.every((field) => isDeepStrictEqual(root[field], manifest.value[field]))) {
    refuse(MISMATCH, `the lock in ${directory} does not record its manifest's dependencies`);
  }
  return { manifestBytes: manifest.bytes, lockBytes: lock.bytes, lock: lock.value };
}

function admittedGraph(graph, pair, observed, expected) {
  if (observed !== expected) refuse(GRAPH_MISMATCH, `the ${graph} lock is not the admitted graph`, { detail: { graph, expected, observed } });
  return { graph, ...pair, expectedGraphIdentity: expected };
}

// The retained SBOM consumer of `archive`, after its SBOM file, subject and graph match the provenance and, in strict
// and observation modes, the manifest's SBOM digest `sbomSha256` and graph identity `admittedIdentity`.
async function sbomGraph(directory, archive, admittedArchives, { sbomSha256, admittedIdentity } = {}) {
  const graph = `sbom:${archive.name}`, label = RELEASE_PACKAGE_LABELS[archive.name], { record } = archive;
  if (record.sbom !== `${label}.cdx.json`) refuse(MISMATCH, `the ${graph} SBOM file is not ${label}.cdx.json`);
  const digest = sha256(await readEvidence(join(directory, record.sbom), EVIDENCE_MAX_BYTES));
  if (digest !== record.sbomSha256 || (sbomSha256 !== undefined && digest !== sbomSha256) || record.sbomSubjectSha512 !== archive.sha512) {
    refuse(MISMATCH, `the ${graph} SBOM is not the one recorded for its archive`);
  }
  const pair = await retainedPair(join(directory, "sbom-consumers", label));
  const observed = dependencyGraphIdentity(pair.lock, admittedArchives);
  if (observed !== record.sbomGraph) refuse(MISMATCH, `the ${graph} lock is not the graph its SBOM records`);
  return admittedGraph(graph, pair, observed, admittedIdentity ?? record.sbomGraph);
}

// A strict-consume phase's retained manifest and lock, bound to its receipt, the admitted archives and run, and the
// identity consumed-graph admission returned for it.
async function consumeGraph(receiptsDirectory, phase, archives, manifest, admitted) {
  const graph = `consume:${phase}`, directory = join(receiptsDirectory, phase), pair = await retainedPair(directory);
  const { value: receipt } = await readEvidenceJson(join(directory, "receipt.json"), CONSUME_RECEIPT_LOCK_MAX_BYTES);
  const installed = archives.filter(({ name }) => phaseReleases(phase).includes(name)).map(({ name, version, sha512 }) => ({ name, version, sha512 }));
  if (!hasKeys(receipt, RECEIPT_KEYS) || !isDeepStrictEqual(receipt.resolved, pair.lock.packages) || !isDeepStrictEqual(receipt.artifacts, installed)
      || receipt.node !== manifest.toolchain.node || receipt.npm !== manifest.toolchain.npm || receipt.platform !== process.platform || receipt.arch !== process.arch) {
    refuse(MISMATCH, `the ${graph} receipt does not bind its lock, the admitted archives and the admitted run`);
  }
  if (admitted !== manifest.dependencyGraphs[graph]) refuse(GRAPH_MISMATCH, `${graph} was admitted as another graph`, { detail: { graph, expected: manifest.dependencyGraphs[graph], observed: admitted } });
  return admittedGraph(graph, pair, dependencyGraphIdentity(pair.lock, admittedArchivesOf(manifest)), admitted);
}

// One graph's npm audit in a fresh directory holding only its retained pair; the copied lock must match the retained
// bytes before npm runs and after. The directory is removed on every path.
async function runAudit({ graph, manifestBytes, lockBytes }, { registry, env, deadline, omitOptional }) {
  const directory = await mkdtemp(join(tmpdir(), "dacs-release-audit-")), lockPath = join(directory, "package-lock.json"), retained = sha256(lockBytes);
  const unchanged = async () => (await readEvidence(lockPath, CONSUME_RECEIPT_LOCK_MAX_BYTES).then(sha256, () => null)) === retained;
  const resolvedAgain = () => refuse("audit_graph_resolved_again", `the ${graph} audit lock changed, so npm audited another graph`, { detail: { graph } });
  try {
    await writeFile(join(directory, "package.json"), manifestBytes);
    await writeFile(lockPath, lockBytes);
    if (!(await unchanged())) resolvedAgain();
    const seconds = Math.min(AUDIT_COMMAND_SECONDS, Math.floor((deadline - Date.now()) / 1000));
    if (seconds < 1) refuse(COMMAND_FAILED, `the audit budget ran out before ${graph}`, { cause: Object.assign(new Error("ETIMEDOUT audit budget"), { code: "ETIMEDOUT" }) });
    const args = ["audit", "--json", "--package-lock-only", "--audit-level=low", `--registry=${registry}`, "--omit=dev", ...(omitOptional ? ["--omit=optional"] : [])];
    const result = await runReleaseCommand("npm", args, { cwd: directory, env: credentialFreeNpmEnvironment(env), seconds });
    if (!(await unchanged())) resolvedAgain();
    return result;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

// The parsed report of a finished audit; an unfinished command, an endpoint error (a string message, an integer status if any,
// none of a report's fields) or another exit code refuses as a command failure, output that is not JSON as a malformed report.
function auditReportOf(graph, result) {
  const failed = (problem, cause) => refuse(COMMAND_FAILED, `npm audit of ${graph} ${problem}${stderrTail(result)}`, cause === undefined ? undefined : { cause });
  if (result.cause !== undefined) failed("did not complete", result.cause);
  if (result.timedOut) failed("timed out", Object.assign(new Error("ETIMEDOUT command deadline"), { code: "ETIMEDOUT" }));
  if (result.signal !== null) failed(`ended on ${result.signal}`);
  let report;
  try { report = JSON.parse(result.stdout); } catch (cause) {
    if (result.exitCode !== 0 && result.exitCode !== 1) failed(`exited ${result.exitCode} without a report`);
    refuse("audit_report_malformed", `npm audit of ${graph} wrote no JSON report: ${cause.message}`, { cause });
  }
  if (isRecord(report) && typeof report.message === "string" && !AUDIT_REPORT_FIELDS.some((field) => Object.hasOwn(report, field))
      && (report.statusCode === undefined || Number.isInteger(report.statusCode))) {
    failed(`reached an audit endpoint error (status ${report.statusCode ?? "none"}): ${report.message.slice(0, 300)}`);
  }
  if (result.exitCode !== 0 && result.exitCode !== 1) failed(`exited ${result.exitCode}`);
  return report;
}

// Audits one admitted graph and decides it; the exit code must be npm's for the report the evaluator read.
async function auditAndEvaluate(admitted, context) {
  const { graph, lock, expectedGraphIdentity } = admitted;
  const omit = omissionsOf(graph);
  // The audit omits the same dependency classes the graph's install does, so it reports on the tree the evaluator reads.
  const omitOptional = graph === "consume:with-native" ? context.recipe.omitOptional : omit.has("optional");
  const result = await runAudit(admitted, { ...context, omitOptional });
  const report = auditReportOf(graph, result);
  const releases = context.archives.filter(({ name }) => (graph.startsWith("consume:") ? phaseReleases(graph.slice("consume:".length)).includes(name)
    : isRecord(lock.packages[`node_modules/${name}`]) && !isOmitted(lock.packages[`node_modules/${name}`], omit))).map(({ name, tarball }) => ({ name, tarball }));
  const decision = evaluateReleaseGraph({ graph, lock, audit: report, admittedArchives: context.admittedArchives, releases,
    assessments: context.assessments, mode: context.mode, expectedGraphIdentity });
  const expected = expectedAuditExitCode(report.metadata.vulnerabilities);
  // Preparation reports npm failures as warnings, so an exit code that disagrees with the report is a command failure
  // there; a release audit refuses it.
  if (result.exitCode !== expected) {
    refuse(context.mode === "preparation" ? COMMAND_FAILED : "audit_exit_mismatch",
      `npm audit of ${graph} exited ${result.exitCode}, not ${expected} for its report${stderrTail(result)}`);
  }
  return decision;
}

const readAssessmentFiles = async () => readAssessmentRecords(await readEvidence(ASSESSMENTS_PATH, ASSESSMENTS_MAX_BYTES), await readEvidence(DOCUMENT_PATH, DOCUMENT_MAX_BYTES));
const graphSummary = (results) => results.map(({ graph, graphIdentity }) => ({ graph, graphIdentity }));

// Both directions of the strict comparison: every observed combination has a record and every record was observed.
function compareWithRecords(affected, records) {
  const recorded = new Set(records.map(tupleKey)), observed = new Set(affected.map(tupleKey));
  const missing = affected.filter((tuple) => !recorded.has(tupleKey(tuple))), extra = records.filter((record) => !observed.has(tupleKey(record)));
  if (missing.length > 0 || extra.length > 0) {
    refuse("audit_assessments_mismatch", `${missing.length} affected combinations have no assessment record and ${extra.length} records match no affected combination`,
      { detail: { missing, extra: extra.map((record) => Object.fromEntries(TUPLE_KEYS.map((key) => [key, record[key]]))) } });
  }
}

async function auditAdmitted(mode, releaseSetDirectory, receiptsDirectory, run) {
  const { manifest } = await readAdmittedManifestFromEnvironment(run.env);
  const consumed = await admitConsumedGraphs({ manifest, receiptsDirectory });
  const assessments = mode === "strict" ? await readAssessmentFiles() : [];
  const provenance = (await readEvidenceJson(join(releaseSetDirectory, "release-provenance.json"), EVIDENCE_MAX_BYTES)).value;
  const archives = await readReleaseArchives(releaseSetDirectory, provenance, manifest);
  const admittedArchives = admittedArchivesOf(manifest);
  const graphs = [];
  for (const graph of AUDITED_GRAPHS) {
    const name = graph.slice(graph.indexOf(":") + 1), entry = manifest.packages.find((item) => item.name === name);
    graphs.push(graph.startsWith("sbom:")
      ? await sbomGraph(releaseSetDirectory, archives.find((archive) => archive.name === name), admittedArchives,
        { sbomSha256: entry.sbomSha256, admittedIdentity: manifest.dependencyGraphs[graph] })
      : await consumeGraph(receiptsDirectory, name, archives, manifest, consumed[graph]));
  }
  const recipe = finalInstallRecipe(archives.map(({ packed }) => packed), archives.map(({ tarball }) => tarball), { cache: join(tmpdir(), "dacs-release-audit-cache"), source: "archive" });
  const results = [];
  for (const graph of graphs) results.push(await auditAndEvaluate(graph, { ...run, recipe, archives, admittedArchives, assessments, mode: "strict" }));
  const outcome = { graphs: graphSummary(results), affected: results.flatMap(({ affected }) => affected).sort(byTuple), warnings: [] };
  if (mode === "observation") return { ...outcome, passed: false };
  compareWithRecords(outcome.affected, assessments);
  assertSevenGraphResults(results);
  return { ...outcome, passed: true };
}

// Preparation audits the SBOM consumers the release set holds, against its provenance alone; command and endpoint
// failures and absent assessments are warnings, and it never passes.
async function auditPreparation(releaseSetDirectory, run) {
  const provenance = (await readEvidenceJson(join(releaseSetDirectory, "release-provenance.json"), EVIDENCE_MAX_BYTES)).value;
  const archives = await readReleaseArchives(releaseSetDirectory, provenance);
  const admittedArchives = archives.map(({ name, version, integrity }) => ({ name, version, integrity }));
  const warnings = [];
  let assessments = [];
  try { assessments = await readAssessmentFiles(); } catch (error) {
    if (error.code !== UNREADABLE || error.cause?.code !== "ENOENT") throw error;
    warnings.push("no release advisory assessments exist yet, so every finding is unassessed");
  }
  const results = [];
  // A package the preparation set did not pack, and one whose SBOM generation warned and left no records, are absent
  // evidence: each is named in a warning and audited by nothing. A record holding only some of the SBOM fields is
  // malformed available evidence and refuses before any audit runs.
  const packed = new Set(archives.map(({ name }) => name));
  for (const name of POLICY_NAMES.filter((candidate) => !packed.has(candidate))) {
    warnings.push(`${name}: the preparation set holds no archive, so its SBOM consumer was not audited`);
  }
  for (const { name, record } of archives) {
    const held = SBOM_RECORD_FIELDS.filter((field) => record[field] !== undefined);
    if (held.length > 0 && held.length < SBOM_RECORD_FIELDS.length) refuse(MISMATCH, `the provenance record for ${name} holds only some SBOM fields`);
    if (held.length === 0) warnings.push(`${name}: the preparation set holds no SBOM, so its SBOM consumer was not audited`);
  }
  for (const archive of archives.filter(({ record }) => record.sbom !== undefined)) {
    const admitted = await sbomGraph(releaseSetDirectory, archive, admittedArchives);
    try { results.push(await auditAndEvaluate(admitted, { ...run, archives, admittedArchives, assessments, mode: "preparation" })); } catch (error) {
      if (error.code !== COMMAND_FAILED) throw error;
      warnings.push(`${admitted.graph}: ${error.message}`);
    }
  }
  return { graphs: graphSummary(results), affected: results.flatMap(({ affected }) => affected).sort(byTuple), passed: false,
    warnings: [...warnings, ...results.flatMap((result) => result.warnings)] };
}

// Runs `operation` under the run's deadline. The refusal names the audit budget, so a stalled admission or evidence read
// cannot outlast the release job's own timeout.
function withinAuditBudget(deadline, operation) {
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new QualificationManifestError(COMMAND_FAILED, "the audit budget ran out before the run finished",
      { cause: Object.assign(new Error("ETIMEDOUT audit budget"), { code: "ETIMEDOUT" }) })), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([operation, expired]).finally(() => clearTimeout(timer));
}

/**
 * Audits the qualified SDK dependency graphs of the release set in `releaseSetDirectory` with `npm audit` against
 * `registry` (the public registry, or a loopback one), npm getting `env` without its credentials. The whole run, its
 * admission and evidence reads included, is bounded by the mode's budget, or by `budgetMs` when a caller sets one.
 * - `strict`: awaits the admitted manifest in `env` and consumed-graph admission of `receiptsDirectory`, binds all seven
 *   retained graphs before any audit, and resolves `{graphs, affected, passed: true, warnings: []}` only when every graph
 *   passes and the assessment records match the affected combinations exactly.
 * - `observation`: the same graphs without assessments; resolves the sorted affected combinations with `passed: false`.
 * - `preparation`: the release set's SBOM consumers against its provenance; npm failures become `warnings`; never passes.
 * Rejects QualificationManifestError (`audit_*`, the admission codes) or the evaluator's "advisory applicability unevaluated" error.
 */
export async function auditQualifiedGraphs({ mode, releaseSetDirectory, receiptsDirectory, registry = DEFAULT_REGISTRY, env, budgetMs }) {
  if (!MODES.includes(mode)) refuse(INPUT_INVALID, `unknown mode ${JSON.stringify(mode)}`);
  if (registry !== DEFAULT_REGISTRY && !LOOPBACK_REGISTRY.test(registry)) refuse("audit_registry_refused", `the audit registry must be ${DEFAULT_REGISTRY} or a loopback test registry`);
  const run = { registry, env, deadline: Date.now() + (budgetMs ?? AUDIT_BUDGET_SECONDS[mode] * 1000) };
  const operation = mode === "preparation" ? auditPreparation(releaseSetDirectory, run) : auditAdmitted(mode, releaseSetDirectory, receiptsDirectory, run);
  return withinAuditBudget(run.deadline, operation);
}

async function main(args, env) {
  const options = { mode: { type: "string" }, "release-set": { type: "string" }, receipts: { type: "string" }, registry: { type: "string" } };
  const { values } = parseArgs({ args, options, strict: true });
  if (!MODES.includes(values.mode) || !values["release-set"] || (values.mode === "preparation") === (values.receipts !== undefined)) {
    refuse(INPUT_INVALID, "usage: --mode strict|observation|preparation --release-set <dir> [--receipts <dir>, not in preparation] [--registry <url>]");
  }
  const outcome = await auditQualifiedGraphs({ mode: values.mode, releaseSetDirectory: resolve(values["release-set"]),
    receiptsDirectory: values.receipts === undefined ? undefined : resolve(values.receipts), registry: values.registry, env });
  for (const warning of outcome.warnings) process.stderr.write(`warning: ${warning}\n`);
  if (values.mode === "observation") process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
  else if (values.mode === "strict") process.stdout.write(`dependency audit passed: ${outcome.graphs.length} graphs\n`);
  else process.stdout.write(`dependency audit preparation: ${outcome.graphs.length} graphs audited, ${outcome.warnings.length} warnings\n`);
}

// Node runs a module by its real path, so a linked entry point is resolved before deciding to run.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2), process.env); } catch (error) {
    process.stderr.write(`dependency audit refused: ${error?.code ?? "unevaluated"}: ${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  }
}
