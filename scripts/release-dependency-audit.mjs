// Which npm advisories apply to each released package in one qualified dependency graph: the package's installed
// closure, the versions direct to it, every affected lock combination and whether an assessment covers it. The module
// reads only the releases' local tarball files, under the archive byte limit, and runs no command; it returns a
// decision or throws "advisory applicability unevaluated".
import { createHash } from "node:crypto";
import { readBoundedFile } from "./acceptance-evidence-io.mjs";
import { directDependencyEntries, isOmitted } from "./check-npm-advisories.mjs";
import { readPackedManifest } from "./publish-exact-local-registry.mjs";
import { dependencyGraphIdentity, lockEntryName, QUALIFICATION_GRAPH_NAMES } from "./qualification-manifest.mjs";
import { advisoryId, advisoryUrlId, auditAdvisories, directAdvisoryIds, NPM_ADVISORY_SEMVER, npmModule } from "./registry-container-disposition.mjs";
import { packages, RELEASE_PACKAGE_LABELS, SBOM_OMITS_OPTIONAL } from "./release-checks.mjs";
import { consumerPackages } from "./release-consumer-commands.mjs";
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

// The dependency classes npm left uninstalled in `graph`: every graph omits dev, and both strict-consume phases and
// the SBOM consumers of the packages in SBOM_OMITS_OPTIONAL also omit optional.
function omissionsOf(graph) {
  const optional = graph.startsWith("consume:") || SBOM_OMITS_OPTIONAL.has(RELEASE_PACKAGE_LABELS[graph.slice("sbom:".length)]);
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
