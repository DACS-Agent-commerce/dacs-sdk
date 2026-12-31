// Per-graph advisory decisions for the released packages: each release's installed closure, its own direct
// dependencies, the affected lock combinations and their assessments. Inputs are npm-shaped locks (entries without
// `name`, except aliases), npm audit report objects and real packed tarball files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import * as disposition from "../../scripts/registry-container-disposition.mjs";
import { assertSevenGraphResults, auditQualifiedGraphs, evaluateReleaseGraph, readAssessmentRecords } from "../../scripts/release-dependency-audit.mjs";
import {
  affectedTuple, auditReport, auditWorld, consumerName, everyVulnTuple, NAMES, PHASE_RELEASES, recordingNpm, reportReply, SEVEN,
} from "./helpers/release-audit-world.mjs";

const VERSION = "0.1.0-alpha.4.1";
const CORE = "@kynesyslabs/dacs";
const HOST = "@kynesyslabs/dacs-node";
const CLIENT = "@kynesyslabs/dacs-client";
const SELLER = "@kynesyslabs/dacs-seller";
const GENERATOR = "create-dacs-agent";
const FIVE = [CORE, HOST, CLIENT, SELLER, GENERATOR];
const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const EDGE_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta"];
const ADVISORY = "GHSA-2222-3333-4444";
const OTHER_ADVISORY = "GHSA-5555-6666-7777";
const UNEVALUATED = { message: /^advisory applicability unevaluated: / };

const scratch = mkdtempSync(join(tmpdir(), "release-dependency-audit-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

// A gzip tar holding only `manifest` as package/package.json, in the header form npm pack writes.
function packedArchive(manifest) {
  const body = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0);
  header.write("0000644\0", 100);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\u000000", 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]));
}

// The five packed release archives, each manifest extended by `fields[name]`, written to a new directory. Returns the
// admitted identities in policy order, each tarball's path and the fields, which the lock entries repeat.
function releaseSet(fields = {}) {
  const directory = mkdtempSync(join(scratch, "set-"));
  const admitted = [];
  const tarballs = {};
  for (const name of FIVE) {
    const bytes = packedArchive({ name, version: VERSION, ...fields[name] });
    tarballs[name] = join(directory, `${basename(name)}.tgz`);
    writeFileSync(tarballs[name], bytes);
    admitted.push({ name, version: VERSION, integrity: integrityOf(bytes) });
  }
  return { admitted, tarballs, fields };
}

// The npm lock of a consumer whose root declares `root`, with `releases` installed at the root from `set` and the
// other `entries` as given.
function lockOf(set, { root = {}, releases, entries = {} }) {
  const packages = { "": { name: "consumer", version: "1.0.0", ...root } };
  for (const name of releases) {
    const { integrity } = set.admitted.find((archive) => archive.name === name);
    const edges = Object.fromEntries(EDGE_FIELDS.filter((field) => set.fields[name]?.[field]).map((field) => [field, set.fields[name][field]]));
    packages[`node_modules/${name}`] = { version: VERSION, resolved: `file:${basename(name)}.tgz`, integrity, ...edges };
  }
  return { name: "consumer", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { ...packages, ...entries } };
}

// npm audit's report for `advisories` ({name, id, severity, range}), in the shape npm 11 writes.
function auditOf(advisories) {
  const vulnerabilities = {};
  for (const { name, id, severity, range } of advisories) {
    const entry = vulnerabilities[name] ??= { name, severity, isDirect: false, via: [], effects: [], range, nodes: [], fixAvailable: false };
    entry.via.push({ source: 1, name, dependency: name, title: "test advisory", url: `https://github.com/advisories/${id}`, severity, cwe: [], cvss: {}, range });
    if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(entry.severity)) entry.severity = severity;
  }
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  for (const { severity } of Object.values(vulnerabilities)) counts[severity] += 1;
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { ...counts, total: Object.keys(vulnerabilities).length } } };
}

// The evaluator's input for one graph; the expected identity is computed over `admitted`, as admission would record it.
// A lock the identity refuses, such as one holding a link, is given `expectedGraphIdentity` instead.
function graphInput({ set, graph, lock, audit, releases, assessments = [], mode = "strict", admitted = set.admitted, expectedGraphIdentity }) {
  return {
    graph, lock, audit, admittedArchives: admitted,
    releases: releases.map((name) => ({ name, tarball: set.tarballs[name] })),
    assessments, mode, expectedGraphIdentity: expectedGraphIdentity ?? dependencyGraphIdentity(lock, admitted),
  };
}
const LINK_REFUSED = { message: /^advisory applicability unevaluated: lock entry \S+ is a link/ };

const tuple = (graph, releasePackage, location, version, id = ADVISORY) => ({ id, graph, releasePackage, location, version });
const assessed = (tuples) => tuples.map((affected) => ({ ...affected, assessment: "assessed in the release record" }));
const without = (list, index) => list.filter((_, position) => position !== index);

test("every advisory observed in a package's production tree must be assessed for every affected combination for strict admission", () => {
  const graph = `sbom:${HOST}`;
  const set = releaseSet({
    [HOST]: { dependencies: { [CORE]: VERSION, "lib-a": "^1.0.0", "vuln-alias": "npm:vuln@^1.2.0" } },
    [CORE]: { dependencies: { "lib-d": "^1.0.0" } },
  });
  const lock = lockOf(set, {
    root: { dependencies: { [HOST]: `file:${basename(HOST)}.tgz` } },
    releases: [CORE, HOST],
    entries: {
      "node_modules/lib-a": { version: "1.0.0", dependencies: { vuln: "^1.0.0", "lib-c": "^1.0.0" } },
      "node_modules/lib-c": { version: "1.0.0", dependencies: { "lib-a": "^1.0.0" } },
      "node_modules/vuln": { version: "1.0.0" },
      "node_modules/vuln-alias": { name: "vuln", version: "1.2.0" },
      "node_modules/lib-d": { version: "1.0.0", dependencies: { vuln: "^1.4.0" } },
      "node_modules/lib-d/node_modules/vuln": { version: "1.4.0" },
    },
  });
  const advisory = { name: "vuln", id: ADVISORY, severity: "moderate", range: "<2.0.0" };
  const audit = auditOf([advisory, advisory]);
  const affected = [
    tuple(graph, CORE, "node_modules/lib-d/node_modules/vuln", "1.4.0"),
    tuple(graph, HOST, "node_modules/lib-d/node_modules/vuln", "1.4.0"),
    tuple(graph, HOST, "node_modules/vuln", "1.0.0"),
    tuple(graph, HOST, "node_modules/vuln-alias", "1.2.0"),
  ];
  const input = (changes = {}) => graphInput({ set, graph, lock, audit, releases: [CORE, HOST], assessments: assessed(affected), ...changes });

  const decision = evaluateReleaseGraph(input());
  assert.deepEqual(decision.affected, affected);
  assert.deepEqual(decision.uncovered, []);
  assert.deepEqual(decision.directAdvisories, []);
  assert.equal(decision.passed, true);
  assert.equal(decision.graphIdentity, dependencyGraphIdentity(lock, set.admitted));
  for (const index of affected.keys()) {
    const missing = evaluateReleaseGraph(input({ assessments: assessed(without(affected, index)) }));
    assert.equal(missing.passed, false, `without the assessment of ${JSON.stringify(affected[index])}`);
    assert.deepEqual(missing.uncovered, [affected[index]]);
  }

  for (const releases of [FIVE, [HOST], [CORE, HOST, HOST]]) {
    assert.throws(() => evaluateReleaseGraph(input({ releases })), UNEVALUATED, `releases ${releases.join(", ")}`);
  }
  const swapped = input();
  swapped.releases[1].tarball = set.tarballs[CORE];
  assert.throws(() => evaluateReleaseGraph(swapped), UNEVALUATED);
  const bytesForPath = input();
  bytesForPath.releases[1].tarball = packedArchive({ name: HOST, version: VERSION, ...set.fields[HOST] });
  assert.throws(() => evaluateReleaseGraph(bytesForPath), UNEVALUATED);
});

// A core SBOM graph in which core depends on `coreDependencies`, with the lock `entries` installed.
function coreGraph({ coreFields = {}, root, entries = {} }) {
  const set = releaseSet({ [CORE]: coreFields });
  const lock = lockOf(set, { root: root ?? { dependencies: { [CORE]: `file:${basename(CORE)}.tgz` } }, releases: [CORE], entries });
  return { set, graph: `sbom:${CORE}`, lock, releases: [CORE] };
}

test("a consumer → released package → vulnerable direct dependency graph: a high advisory on that dependency refuses even when assessed", () => {
  const world = coreGraph({ coreFields: { dependencies: { vuln: "^1.0.0" } }, entries: { "node_modules/vuln": { version: "1.0.0" } } });
  const affected = [tuple(world.graph, CORE, "node_modules/vuln", "1.0.0")];
  const decision = evaluateReleaseGraph(graphInput({
    ...world, audit: auditOf([{ name: "vuln", id: ADVISORY, severity: "high", range: "<2.0.0" }]), assessments: assessed(affected),
  }));
  assert.deepEqual(decision.uncovered, []);
  assert.deepEqual(decision.directAdvisories, [{ releasePackage: CORE, id: ADVISORY }]);
  assert.equal(decision.passed, false);
});

test("an assessed high advisory that is genuinely transitive to the released package passes", () => {
  const world = coreGraph({
    coreFields: { dependencies: { "lib-a": "^1.0.0" } },
    entries: { "node_modules/lib-a": { version: "1.0.0", dependencies: { vuln: "^1.0.0" } }, "node_modules/vuln": { version: "1.0.0" } },
  });
  const affected = [tuple(world.graph, CORE, "node_modules/vuln", "1.0.0")];
  const decision = evaluateReleaseGraph(graphInput({
    ...world, audit: auditOf([{ name: "vuln", id: ADVISORY, severity: "high", range: "<2.0.0" }]), assessments: assessed(affected),
  }));
  assert.deepEqual(decision.affected, affected);
  assert.deepEqual(decision.directAdvisories, []);
  assert.equal(decision.passed, true);
});

test("preparation mode reports unassessed advisories without failing; strict mode fails", () => {
  const world = coreGraph({
    coreFields: { dependencies: { "lib-a": "^1.0.0", vuln: "^1.0.0" } },
    entries: { "node_modules/lib-a": { version: "1.0.0" }, "node_modules/vuln": { version: "1.0.0" } },
  });
  const advisories = [
    { name: "lib-a", id: OTHER_ADVISORY, severity: "moderate", range: "<2.0.0" },
    { name: "vuln", id: ADVISORY, severity: "high", range: "<2.0.0" },
  ];
  const audit = auditOf(advisories);
  const strict = evaluateReleaseGraph(graphInput({ ...world, audit }));
  assert.equal(strict.passed, false);
  assert.equal(strict.uncovered.length, 2);
  assert.deepEqual(strict.warnings, []);
  const preparation = evaluateReleaseGraph(graphInput({ ...world, audit, mode: "preparation" }));
  assert.equal(preparation.passed, true);
  assert.deepEqual(preparation.uncovered, strict.uncovered);
  assert.deepEqual(preparation.directAdvisories, [{ releasePackage: CORE, id: ADVISORY }]);
  assert.equal(preparation.warnings.length, 3);
  assert.ok(preparation.warnings.some((warning) => warning.includes(OTHER_ADVISORY) && warning.includes("node_modules/lib-a")));

  const coreOnly = [world.set.admitted[0]];
  assert.equal(evaluateReleaseGraph(graphInput({ ...world, audit, mode: "preparation", admitted: coreOnly })).passed, true);
  assert.throws(() => evaluateReleaseGraph(graphInput({ ...world, audit, admitted: coreOnly })), UNEVALUATED);

  const consume = releaseSet();
  const consumeLock = lockOf(consume, { releases: [CORE, HOST, CLIENT] });
  assert.throws(() => evaluateReleaseGraph(graphInput({
    set: consume, graph: "consume:without-native", lock: consumeLock, audit, releases: [CORE, HOST, CLIENT], mode: "preparation",
  })), UNEVALUATED);

  const renamed = coreGraph({ coreFields: { name: `${CORE}-renamed` } });
  const reversioned = coreGraph({ coreFields: { version: "9.9.9" } });
  const peerEntries = { "node_modules/peer": { version: "1.0.0", peer: true } };
  const peerFields = (meta) => ({ peerDependencies: { peer: "*" }, peerDependenciesMeta: meta });
  const malformedPeerEntry = coreGraph({ coreFields: peerFields({ peer: [] }), entries: peerEntries });
  const malformedPeerFlag = coreGraph({ coreFields: peerFields({ peer: { optional: "yes" } }), entries: peerEntries });
  const linked = join(scratch, "linked-core.tgz");
  symlinkSync(world.set.tarballs[CORE], linked);
  const oversized = join(scratch, "oversized-core.tgz");
  writeFileSync(oversized, "");
  truncateSync(oversized, 16 * 1024 * 1024 + 1);
  const changeTarball = (path) => (input) => { input.releases[0].tarball = path; };
  const changeAdvisory = (change) => (input) => { change(input.audit.vulnerabilities.vuln.via[0]); };
  const changeLock = (location, change, { identified = true } = {}) => (input) => {
    input.lock = structuredClone(input.lock);
    change(input.lock.packages, location);
    if (identified) input.expectedGraphIdentity = dependencyGraphIdentity(input.lock, input.admittedArchives);
  };
  const refusals = {
    "a packed manifest with another name": [renamed, () => {}],
    "a packed manifest with another version": [reversioned, () => {}],
    "a packed manifest with a peer metadata entry that is not a record": [malformedPeerEntry, () => {}],
    "a packed manifest with a peer metadata optional flag that is not a boolean": [malformedPeerFlag, () => {}],
    "a lock entry with a peer metadata entry that is not a record": [world, changeLock(`node_modules/${CORE}`, (packages, location) => { packages[location].peerDependenciesMeta = { peer: [] }; })],
    "a missing tarball path": [world, changeTarball(join(scratch, "absent.tgz"))],
    "a linked tarball path": [world, changeTarball(linked)],
    "an oversized tarball": [world, changeTarball(oversized)],
    "an admitted integrity of other bytes": [world, (input) => { input.admittedArchives = [{ ...input.admittedArchives[0], integrity: integrityOf("other bytes") }, ...input.admittedArchives.slice(1)]; input.expectedGraphIdentity = dependencyGraphIdentity(input.lock, input.admittedArchives); }],
    "a missing release root": [world, changeLock(`node_modules/${CORE}`, (packages, location) => { delete packages[location]; })],
    "a linked release root": [world, changeLock(`node_modules/${CORE}`, (packages, location) => { packages[location] = { resolved: "../core", link: true }; }, { identified: false })],
    "an omitted release root": [world, changeLock(`node_modules/${CORE}`, (packages, location) => { packages[location].optional = true; })],
    "an expected graph identity of another lock": [world, (input) => { input.expectedGraphIdentity = "0".repeat(64); }],
    "an empty assessment reference": [world, (input) => { input.assessments = [{ ...tuple(world.graph, CORE, "node_modules/vuln", "1.0.0"), assessment: " " }]; }],
    "an advisory URL off the advisory database": [world, changeAdvisory((via) => { via.url = `https://example.com/advisories/${ADVISORY}`; })],
    "a malformed advisory ID": [world, changeAdvisory((via) => { via.url = "https://github.com/advisories/GHSA-0000-0000-0000"; })],
    "an unknown advisory severity": [world, changeAdvisory((via) => { via.severity = "urgent"; })],
    "an unreadable advisory range": [world, changeAdvisory((via) => { via.range = "not a range"; })],
    "an unreadable installed version": [world, changeLock("node_modules/vuln", (packages, location) => { packages[location].version = "not-a-version"; })],
  };
  for (const [label, [refused, change]] of Object.entries(refusals)) {
    for (const mode of ["strict", "preparation"]) {
      const input = graphInput({ ...refused, audit: structuredClone(audit), mode });
      change(input);
      assert.throws(() => evaluateReleaseGraph(input), UNEVALUATED, `${label} in ${mode} mode`);
    }
  }
  const optionalFalse = coreGraph({ coreFields: peerFields({ peer: { optional: false } }), entries: peerEntries });
  assert.equal(evaluateReleaseGraph(graphInput({ ...optionalFalse, audit: auditOf([]) })).passed, true);
  const linkedInput = graphInput({ ...world, audit });
  changeTarball(linked)(linkedInput);
  assert.throws(() => evaluateReleaseGraph(linkedInput), (error) => error.cause?.code === "ELOOP");
});

test("table-driven assessment identity checks mutate or omit each advisory id, graph, release package, location and version in turn; every wrong or missing key refuses strict admission, and an advisory ID alone covers nothing", () => {
  const world = coreGraph({
    coreFields: { dependencies: { "lib-a": "^1.0.0" } },
    entries: { "node_modules/lib-a": { version: "1.0.0", dependencies: { vuln: "^1.0.0" } }, "node_modules/vuln": { version: "1.0.0" } },
  });
  const audit = auditOf([{ name: "vuln", id: ADVISORY, severity: "moderate", range: "<2.0.0" }]);
  const [record] = assessed([tuple(world.graph, CORE, "node_modules/vuln", "1.0.0")]);
  const decide = (assessments) => evaluateReleaseGraph(graphInput({ ...world, audit, assessments }));
  assert.equal(decide([record]).passed, true);
  const wrong = { id: OTHER_ADVISORY, graph: `sbom:${HOST}`, releasePackage: HOST, location: "node_modules/lib-a/node_modules/vuln", version: "1.0.1" };
  for (const [key, value] of Object.entries(wrong)) {
    const mutated = decide([{ ...record, [key]: value }]);
    assert.equal(mutated.passed, false, `${key} mutated`);
    assert.equal(mutated.uncovered.length, 1, `${key} mutated`);
    const omitted = { ...record };
    delete omitted[key];
    assert.throws(() => decide([omitted]), UNEVALUATED, `${key} omitted`);
  }
  assert.throws(() => decide([{ id: ADVISORY, assessment: record.assessment }]), UNEVALUATED);
  assert.equal(decide([]).passed, false);
});

test("an installed non-optional peer of the released package counts as direct; an absent optional peer does not; an unresolvable edge refuses as unevaluated", () => {
  const graph = `sbom:${CLIENT}`;
  const set = releaseSet({
    [CLIENT]: {
      dependencies: { [CORE]: VERSION },
      optionalDependencies: { "opt-dep": "^1.0.0" },
      peerDependencies: { "peer-req": "^1.0.0", "peer-opt": "^1.0.0", "peer-anc": "^1.0.0" },
      peerDependenciesMeta: { "peer-opt": { optional: true } },
    },
  });
  const clientAt = `node_modules/${CLIENT}`;
  const entries = {
    "node_modules/peer-req": { version: "1.0.0", peer: true },
    "node_modules/other": { version: "1.0.0", dependencies: { "peer-opt": "^1.0.0" } },
    "node_modules/other/node_modules/peer-opt": { version: "1.0.0" },
    [`${clientAt}/node_modules/opt-dep`]: { version: "1.0.0", optional: true },
    [`${clientAt}/node_modules/peer-anc`]: { version: "2.0.0", dev: true },
    "node_modules/peer-anc": { version: "1.0.0", peer: true },
  };
  const decide = ({ advisories, assessments = [], change = () => {}, expectedGraphIdentity }) => {
    const lock = lockOf(set, { root: { dependencies: { [CLIENT]: `file:${basename(CLIENT)}.tgz` } }, releases: [CORE, CLIENT], entries: structuredClone(entries) });
    change(lock.packages);
    return evaluateReleaseGraph(graphInput({ set, graph, lock, audit: auditOf(advisories), releases: [CORE, CLIENT], assessments, expectedGraphIdentity }));
  };
  const high = (name, range = "<2.0.0") => ({ name, id: ADVISORY, severity: "high", range });

  const requiredPeer = [tuple(graph, CLIENT, "node_modules/peer-req", "1.0.0")];
  const peerDecision = decide({ advisories: [high("peer-req")], assessments: assessed(requiredPeer) });
  assert.deepEqual(peerDecision.uncovered, []);
  assert.deepEqual(peerDecision.directAdvisories, [{ releasePackage: CLIENT, id: ADVISORY }]);
  assert.equal(peerDecision.passed, false);

  const optionalPeer = decide({ advisories: [high("peer-opt"), high("opt-dep")] });
  const installedOptional = [tuple(graph, CLIENT, `${clientAt}/node_modules/opt-dep`, "1.0.0")];
  assert.deepEqual(optionalPeer.affected, installedOptional);
  assert.deepEqual(optionalPeer.uncovered, installedOptional);
  assert.deepEqual(optionalPeer.directAdvisories, [{ releasePackage: CLIENT, id: ADVISORY }]);
  assert.equal(optionalPeer.passed, false);

  const ancestor = [tuple(graph, CLIENT, "node_modules/peer-anc", "1.0.0")];
  const ancestorDecision = decide({ advisories: [high("peer-anc", "<3.0.0")], assessments: assessed(ancestor) });
  assert.deepEqual(ancestorDecision.affected, ancestor);
  assert.deepEqual(ancestorDecision.directAdvisories, [{ releasePackage: CLIENT, id: ADVISORY }]);
  assert.equal(ancestorDecision.passed, false);

  const noAncestor = (packages) => { delete packages["node_modules/peer-anc"]; };
  assert.throws(() => decide({ advisories: [], change: noAncestor }), UNEVALUATED);
  assert.throws(() => decide({ advisories: [], change: (packages) => { delete packages["node_modules/peer-req"]; } }), UNEVALUATED);
  const linkPeer = (packages) => { packages["node_modules/peer-req"] = { resolved: "../peer-req", link: true }; };
  assert.throws(() => decide({ advisories: [], change: linkPeer, expectedGraphIdentity: peerDecision.graphIdentity }), LINK_REFUSED);
});

test("an optional external peer absent from core's SBOM consumer but explicitly installed by strict consume is audited in both consume graphs; a high advisory on it refuses even when assessed", () => {
  const set = releaseSet({ [CORE]: { peerDependencies: { "ext-peer": "^1.0.0" }, peerDependenciesMeta: { "ext-peer": { optional: true } } } });
  const audit = auditOf([{ name: "ext-peer", id: ADVISORY, severity: "high", range: "<2.0.0" }]);
  const sbomLock = lockOf(set, { root: { dependencies: { [CORE]: `file:${basename(CORE)}.tgz` } }, releases: [CORE] });
  assert.equal(evaluateReleaseGraph(graphInput({ set, graph: `sbom:${CORE}`, lock: sbomLock, audit, releases: [CORE] })).passed, true);

  for (const [graph, releases] of [["consume:without-native", [CORE, HOST, CLIENT]], ["consume:with-native", FIVE]]) {
    const root = { dependencies: { ...Object.fromEntries(releases.map((name) => [name, `file:${basename(name)}.tgz`])), "ext-peer": "^1.0.0" } };
    const lock = lockOf(set, { root, releases, entries: { "node_modules/ext-peer": { version: "1.0.0" } } });
    const affected = [tuple(graph, CORE, "node_modules/ext-peer", "1.0.0")];
    const decision = evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases, assessments: assessed(affected) }));
    assert.deepEqual(decision.affected, affected, graph);
    assert.deepEqual(decision.uncovered, [], graph);
    assert.deepEqual(decision.directAdvisories, releases.map((releasePackage) => ({ releasePackage, id: ADVISORY })), graph);
    assert.equal(decision.passed, false, graph);
    if (graph === "consume:without-native") {
      assert.throws(() => evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases: FIVE, assessments: assessed(affected) })), UNEVALUATED);
    }
  }
});

test("an optional entry present only as lock metadata in a graph installed with --omit=optional is not in any closure, and an advisory on it needs no assessment", () => {
  const moderate = (name) => ({ name, id: ADVISORY, severity: "moderate", range: "<3.0.0" });
  const set = releaseSet({
    [CORE]: { optionalDependencies: { "opt-a": "^1.0.0", "opt-b": "^1.0.0" } },
    [HOST]: { optionalDependencies: { "opt-a": "^1.0.0" } },
  });
  const metadataOnly = { "node_modules/opt-a": { version: "1.0.0", optional: true }, "node_modules/opt-b": { version: "1.0.0", devOptional: true } };
  const audit = auditOf([moderate("opt-a"), moderate("opt-b"), { name: "opt-root", id: OTHER_ADVISORY, severity: "high", range: "<3.0.0" }]);
  const graphs = [[`sbom:${CORE}`, [CORE]], ["consume:without-native", [CORE, HOST, CLIENT]], ["consume:with-native", FIVE]];
  for (const [graph, releases] of graphs) {
    const root = { dependencies: Object.fromEntries(releases.map((name) => [name, `file:${basename(name)}.tgz`])), optionalDependencies: { "opt-root": "^1.0.0" } };
    const lock = lockOf(set, { root, releases, entries: { ...metadataOnly, "node_modules/opt-root": { version: "1.0.0", optional: true } } });
    const decision = evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases }));
    assert.deepEqual(decision.affected, [], graph);
    assert.deepEqual(decision.directAdvisories, [], graph);
    assert.equal(decision.passed, true, graph);
  }

  const hostGraph = `sbom:${HOST}`;
  const hostLock = lockOf(set, { root: { dependencies: { [HOST]: `file:${basename(HOST)}.tgz` } }, releases: [HOST], entries: { "node_modules/opt-a": { version: "1.0.0", optional: true } } });
  const hostAffected = [tuple(hostGraph, HOST, "node_modules/opt-a", "1.0.0")];
  const hostInput = (assessments) => graphInput({ set, graph: hostGraph, lock: hostLock, audit: auditOf([moderate("opt-a")]), releases: [HOST], assessments });
  assert.deepEqual(evaluateReleaseGraph(hostInput(assessed(hostAffected))).affected, hostAffected);
  assert.equal(evaluateReleaseGraph(hostInput(assessed(hostAffected))).passed, true);
  assert.equal(evaluateReleaseGraph(hostInput([])).passed, false);

  const coreGraphName = `sbom:${CORE}`;
  for (const flag of ["optional", "devOptional"]) {
    const lock = lockOf(set, {
      root: { dependencies: { [CORE]: `file:${basename(CORE)}.tgz`, "opt-a": "^1.0.0" } },
      releases: [CORE],
      entries: { [`node_modules/${CORE}/node_modules/opt-a`]: { version: "2.0.0", [flag]: true }, "node_modules/opt-a": { version: "1.0.0" } },
    });
    const affected = [tuple(coreGraphName, CORE, "node_modules/opt-a", "1.0.0")];
    const input = (assessments) => graphInput({ set, graph: coreGraphName, lock, audit: auditOf([moderate("opt-a")]), releases: [CORE], assessments });
    assert.deepEqual(evaluateReleaseGraph(input(assessed(affected))).affected, affected, flag);
    assert.equal(evaluateReleaseGraph(input(assessed(affected))).passed, true, flag);
    assert.equal(evaluateReleaseGraph(input([])).passed, false, flag);
  }
});

test("a dependency version that appears only in the combined consume installation needs an assessment naming that graph; an assessment naming the SBOM graph alone does not cover it", () => {
  const set = releaseSet({ [SELLER]: { dependencies: { "lib-n": "^1.0.0" } } });
  const audit = auditOf([{ name: "lib-n", id: ADVISORY, severity: "moderate", range: "<1.1.0" }]);
  const sbomGraph = `sbom:${SELLER}`;
  const sbomLock = lockOf(set, { root: { dependencies: { [SELLER]: `file:${basename(SELLER)}.tgz` } }, releases: [SELLER], entries: { "node_modules/lib-n": { version: "1.2.0" } } });
  assert.deepEqual(evaluateReleaseGraph(graphInput({ set, graph: sbomGraph, lock: sbomLock, audit, releases: [SELLER] })).affected, []);

  const graph = "consume:with-native";
  const root = { dependencies: Object.fromEntries(FIVE.map((name) => [name, `file:${basename(name)}.tgz`])) };
  const lock = lockOf(set, { root, releases: FIVE, entries: { "node_modules/lib-n": { version: "1.0.0" } } });
  const decide = (assessments) => evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases: FIVE, assessments }));
  const affected = tuple(graph, SELLER, "node_modules/lib-n", "1.0.0");
  const sbomOnly = decide(assessed([{ ...affected, graph: sbomGraph }]));
  assert.deepEqual(sbomOnly.uncovered, [affected]);
  assert.equal(sbomOnly.passed, false);
  assert.equal(decide(assessed([affected])).passed, true);
});

test("an assessed high advisory on a released archive installed directly at the consumer root, but not named in the subject manifest's dependency fields, refuses; with that root edge absent it passes as transitive", () => {
  const graph = `sbom:${HOST}`;
  const set = releaseSet({ [HOST]: { dependencies: { "lib-a": "^1.0.0" } } });
  const audit = auditOf([{ name: CORE, id: ADVISORY, severity: "high", range: "<1.0.0" }]);
  const affected = [tuple(graph, CORE, `node_modules/${CORE}`, VERSION), tuple(graph, HOST, `node_modules/${CORE}`, VERSION)];
  const decide = (rootDependencies) => {
    const lock = lockOf(set, {
      root: { dependencies: rootDependencies },
      releases: [CORE, HOST],
      entries: { "node_modules/lib-a": { version: "1.0.0", dependencies: { [CORE]: VERSION } } },
    });
    return evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases: [CORE, HOST], assessments: assessed(affected) }));
  };
  const hostOnly = { [HOST]: `file:${basename(HOST)}.tgz` };
  const rootDirect = decide({ ...hostOnly, [CORE]: `file:${basename(CORE)}.tgz` });
  assert.deepEqual(rootDirect.affected, affected);
  assert.deepEqual(rootDirect.uncovered, []);
  assert.deepEqual(rootDirect.directAdvisories, [{ releasePackage: CORE, id: ADVISORY }, { releasePackage: HOST, id: ADVISORY }]);
  assert.equal(rootDirect.passed, false);
  const transitive = decide(hostOnly);
  assert.deepEqual(transitive.directAdvisories, []);
  assert.equal(transitive.passed, true);
});

// The seven-graph audit. Each world is written to disk and audited by the real runner, with a recording npm answering
// fixture reports; the assessment files are read from the working directory, as from the checkout in the workflow.
const AUDIT_SCRIPT = new URL("../../scripts/release-dependency-audit.mjs", import.meta.url).pathname;
const HOOK_REGISTER = new URL("./helpers/audit-admission-hook-register.mjs", import.meta.url).pathname;
const BUDGET_DRIVER = new URL("./helpers/audit-budget-driver.mjs", import.meta.url).pathname;
const ASSESSMENTS_FILE = "scripts/release-advisory-assessments.json";
const DOCUMENT_FILE = "docs/release-advisory-assessments.md";
const ASSESSMENT_SCHEMA = "dacs-release-advisory-assessments/v1";
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const VULN_HIGH = { name: "vuln", id: ADVISORY, severity: "high", range: "<2.0.0" };
const CLEAN = reportReply(auditReport([]));
const OTHER_IDENTITY = "f".repeat(64);

// The assessment JSON and document for `tuples`: one record and one section per advisory ID.
function assessmentFiles(tuples) {
  const ids = [...new Set(tuples.map(({ id }) => id))];
  const assessments = ids.map((id) => ({ id, section: `Assessment of ${id}`, affected: tuples.filter((affected) => affected.id === id)
    .map(({ graph, releasePackage, location, version }) => ({ graph, package: releasePackage, location, version })) }));
  const document = ["# Release advisory assessments", "", ...assessments.flatMap(({ section }) => [`## ${section}`, "", "Reachability and decision.", ""])].join("\n");
  return { json: { schema: ASSESSMENT_SCHEMA, assessments }, document };
}

function writeAssessments(root, { json, document }) {
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, ASSESSMENTS_FILE), JSON.stringify(json));
  writeFileSync(join(root, DOCUMENT_FILE), document);
}

// A new world with a recording npm answering `replies` and, unless `assessed` is false, assessment files for `assessed`.
function setUp({ replies = { default: CLEAN }, assessed = [] } = {}) {
  const world = auditWorld(mkdtempSync(join(scratch, "world-")));
  const npm = recordingNpm(world.root, replies);
  if (assessed !== false) writeAssessments(world.root, assessmentFiles(assessed));
  return { world, npm, env: { ...world.environment(), PATH: npm.PATH } };
}

async function audit({ world, env }, { mode = "strict", registry, environment = env } = {}) {
  const previous = process.cwd();
  process.chdir(world.root);
  try {
    return await auditQualifiedGraphs({ mode, releaseSetDirectory: world.releaseSet, receiptsDirectory: world.receipts, registry, env: environment });
  } finally { process.chdir(previous); }
}

for (const mode of ["strict", "observation", "preparation"]) {
  test(`the ${mode} audit keeps its fixed budget when an extra budget option is supplied`, async () => {
    const run = setUp();
    const previous = process.cwd();
    process.chdir(run.world.root);
    try {
      const result = await auditQualifiedGraphs({ mode, releaseSetDirectory: run.world.releaseSet,
        receiptsDirectory: run.world.receipts, env: run.env, budgetMs: 0 });
      assert.equal(result.passed, mode === "strict");
    } finally { process.chdir(previous); }
  });
}

function cli({ world, env }, args, environment = env) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], { cwd: world.root, env: { TMPDIR: tmpdir(), ...environment }, encoding: "utf8" });
  return { status, stdout, stderr };
}
const strictArgs = ({ world }) => ["--mode", "strict", "--release-set", world.releaseSet, "--receipts", world.receipts];
const audits = ({ npm }) => npm.calls().filter(({ args }) => args[0] === "audit");
const rewriteJson = (path, edit) => { const value = JSON.parse(readFileSync(path, "utf8")); edit(value); writeFileSync(path, JSON.stringify(value)); };
const replaceWithLink = (path) => { renameSync(path, `${path}.target`); symlinkSync(`${path}.target`, path); };
const assessedVuln = everyVulnTuple(ADVISORY);
// Audit outputs that are not an npm endpoint error and not a report either: the evaluator refuses each.
const MALFORMED_REPORTS = [
  ["a message beside report fields", { auditReportVersion: 2, vulnerabilities: {}, message: "not an endpoint error" }],
  ["a message beside a vulnerabilities map", { vulnerabilities: {}, message: "x" }],
  ["a non-integer status", { message: "oops", statusCode: "bad", extra: 1 }],
  ["JSON null", null], ["a JSON array", []], ["a JSON string", "text"],
];
const vulnReply = (vulnerability = {}) => {
  const report = auditReport([VULN_HIGH]);
  Object.assign(report.vulnerabilities.vuln, vulnerability);
  return reportReply(report);
};

test("an unreferenced assessment heading or a record without its heading is refused", () => {
  const tuples = [affectedTuple(ADVISORY, `sbom:${CORE}`, CORE), affectedTuple(OTHER_ADVISORY, "consume:with-native", SELLER)];
  const valid = assessmentFiles(tuples);
  const read = ({ json = valid.json, document = valid.document } = {}) => readAssessmentRecords(Buffer.from(JSON.stringify(json)), Buffer.from(document));
  assert.deepEqual(read(), [
    { ...tuples[0], assessment: `Assessment of ${ADVISORY}` },
    { ...tuples[1], assessment: `Assessment of ${OTHER_ADVISORY}` },
  ]);
  const edited = (edit) => { const json = structuredClone(valid.json); edit(json); return json; };
  const first = (json) => json.assessments[0];
  const rows = [
    ["an unknown top-level key", { json: edited((json) => { json.extra = true; }) }],
    ["another schema", { json: edited((json) => { json.schema = "dacs-release-advisory-assessments/v2"; }) }],
    ["assessments that are not an array", { json: edited((json) => { json.assessments = {}; }) }],
    ["an unknown record key", { json: edited((json) => { first(json).note = "x"; }) }],
    ["a missing section key", { json: edited((json) => { delete first(json).section; }) }],
    ["an empty ID", { json: edited((json) => { first(json).id = ""; }) }],
    ["an ID outside the advisory pattern", { json: edited((json) => { first(json).id = "CVE-2024-0001"; }) }],
    ["a duplicate ID", { json: edited((json) => { json.assessments[1].id = first(json).id; }) }],
    ["a duplicate affected tuple", { json: edited((json) => { first(json).affected.push({ ...first(json).affected[0] }); }) }],
    ["no affected tuple", { json: edited((json) => { first(json).affected = []; }) }],
    ["an unknown affected key", { json: edited((json) => { first(json).affected[0].name = "vuln"; }) }],
    ["a plugin graph", { json: edited((json) => { first(json).affected[0].graph = "plugin:stdio"; }) }],
    ["a vulnerable dependency named as the release package", { json: edited((json) => { first(json).affected[0].package = "vuln"; }) }],
    ["a version npm's semver does not read", { json: edited((json) => { first(json).affected[0].version = "1.0"; }) }],
    ["a numeric version", { json: edited((json) => { first(json).affected[0].version = 1; }) }],
    ["a location outside node_modules", { json: edited((json) => { first(json).affected[0].location = "lib/vuln"; }) }],
    ["a location with a parent component", { json: edited((json) => { first(json).affected[0].location = "node_modules/.."; }) }],
    ["a location with a current component", { json: edited((json) => { first(json).affected[0].location = "node_modules/."; }) }],
    ["a nested location with a parent component", { json: edited((json) => { first(json).affected[0].location = "node_modules/vuln/node_modules/.."; }) }],
    ["an empty section", { json: edited((json) => { first(json).section = " "; }) }],
    ["JSON that does not parse", { json: "{" }],
    ["a record whose heading is missing", { document: valid.document.replace(`## Assessment of ${ADVISORY}\n`, "") }],
    ["a heading written twice", { document: `${valid.document}\n## Assessment of ${ADVISORY}\n` }],
    ["an unreferenced heading", { document: `${valid.document}\n## Assessment of nothing recorded\n` }],
    ["an unreferenced tab-separated heading", { document: `${valid.document}\n##\tAssessment of nothing recorded\n` }],
    ["an unreferenced indented heading", { document: `${valid.document}\n   ## Assessment of nothing recorded\n` }],
    ["an unreferenced bare heading", { document: `${valid.document}\n##\n` }],
    ["a heading with trailing spaces", { document: valid.document.replace(`## Assessment of ${ADVISORY}\n`, `## Assessment of ${ADVISORY} \n`) }],
    ["a section with surrounding spaces", { json: edited((json) => { first(json).section = `  Assessment of ${ADVISORY}  `; }) }],
  ];
  for (const [label, change] of rows) assert.throws(() => read(change), { code: "audit_assessments_malformed" }, label);
  assert.throws(() => readAssessmentRecords(Buffer.alloc(256 * 1024 + 1, " "), Buffer.from(valid.document)), { code: "audit_assessments_malformed" });
  assert.throws(() => readAssessmentRecords(Buffer.from(JSON.stringify(valid.json)), Buffer.alloc(1024 * 1024 + 1, "\n")), { code: "audit_assessments_malformed" });
});

test("a document's CRLF line endings and fenced code blocks do not change which headings are read", () => {
  const tuples = [affectedTuple(ADVISORY, `sbom:${CORE}`, CORE), affectedTuple(OTHER_ADVISORY, "consume:with-native", SELLER)];
  const valid = assessmentFiles(tuples);
  const expected = [
    { ...tuples[0], assessment: `Assessment of ${ADVISORY}` },
    { ...tuples[1], assessment: `Assessment of ${OTHER_ADVISORY}` },
  ];
  const read = (document) => readAssessmentRecords(Buffer.from(JSON.stringify(valid.json)), Buffer.from(document));
  assert.deepEqual(read(valid.document.replace(/\n/g, "\r\n")), expected, "CRLF headings");
  assert.deepEqual(read(`${valid.document}\n\`\`\`\n## not a heading\n\`\`\`\n`), expected, "backtick fence");
  assert.deepEqual(read(`${valid.document}\n~~~\n## not a heading\n~~~\n`), expected, "tilde fence");
  const fenced = valid.document.replace(`## Assessment of ${OTHER_ADVISORY}`, `\`\`\`\n## not a heading\n\`\`\`\n## Assessment of ${OTHER_ADVISORY}`);
  assert.deepEqual(read(fenced), expected, "fence between headings");
  assert.throws(() => read(`${valid.document}\n\`\`\`\n## not a heading\n\`\`\`\n## Assessment of nothing recorded\n`), { code: "audit_assessments_malformed" });
});

test("malformed audit JSON, or an audit that cannot evaluate a range, refuses with its cause", async () => {
  const malformed = setUp({ replies: { default: { stdout: "{\"auditReportVersion\": 2,", exitCode: 1 } } });
  await assert.rejects(audit(malformed), (error) => error.code === "audit_report_malformed" && error.cause instanceof SyntaxError);
  assert.equal(audits(malformed).length, 1);
  const range = setUp({ replies: { default: vulnReply({ via: [{ ...auditReport([VULN_HIGH]).vulnerabilities.vuln.via[0], range: "not a range" }] }) }, assessed: assessedVuln });
  await assert.rejects(audit(range), { message: /^advisory applicability unevaluated: unreadable range "not a range" for vuln/ });
  const counts = setUp({ replies: { default: { stdout: JSON.stringify({ ...auditReport([VULN_HIGH]), metadata: { vulnerabilities: { high: 2 } } }), exitCode: 1 } } });
  await assert.rejects(audit(counts), UNEVALUATED);
  const endpoint = setUp({ replies: { default: { stdout: JSON.stringify({ message: "audit endpoint returned an error", statusCode: 503 }), exitCode: 1 } } });
  await assert.rejects(audit(endpoint), (error) => error.code === "audit_command_failed" && /503/.test(error.message) && /audit endpoint returned an error/.test(error.message));
  // npm's endpoint error is a string message, an integer status when the registry answered and none of a report's fields;
  // other fields (the request it made) may be present. Any other output with a message is a malformed report.
  const answered = (body) => setUp({ replies: { default: { stdout: JSON.stringify(body), exitCode: 1 } } });
  const request = { method: "POST", uri: "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk", headers: {}, body: {} };
  for (const body of [{ message: "audit endpoint returned an error", statusCode: 503, ...request }, { message: "network down" }]) {
    await assert.rejects(audit(answered(body)), { code: "audit_command_failed" }, JSON.stringify(body));
  }
  for (const [label, body] of MALFORMED_REPORTS) await assert.rejects(audit(answered(body)), UNEVALUATED, label);
});

test("audit exit 1 with an assessed transitive finding is classified, not refused; an exit code other than 0 or 1, or one that differs from expectedAuditExitCode, refuses", async () => {
  const finding = setUp({ replies: { default: vulnReply() }, assessed: assessedVuln });
  const passed = await audit(finding);
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.affected, [...assessedVuln].sort((left, right) => (JSON.stringify(Object.values(left)) < JSON.stringify(Object.values(right)) ? -1 : 1)));
  const rows = [
    ["exit 2 with a report", { ...vulnReply(), exitCode: 2 }, "audit_command_failed"],
    ["exit 0 with a finding", { ...vulnReply(), exitCode: 0 }, "audit_exit_mismatch"],
    ["exit 1 with a clean report", { ...CLEAN, exitCode: 1 }, "audit_exit_mismatch"],
    ["exit 2 without a report", { stdout: "", exitCode: 2 }, "audit_command_failed"],
  ];
  for (const [label, reply, code] of rows) {
    await assert.rejects(audit(setUp({ replies: { default: reply }, assessed: assessedVuln })), { code }, label);
  }
  const noisy = setUp({ replies: { default: { ...CLEAN, exitCode: 1, stderr: "npm error REAL_CAUSE" } } });
  await assert.rejects(audit(noisy), (error) => error.code === "audit_exit_mismatch" && /exited 1, not 0/.test(error.message) && /REAL_CAUSE/.test(error.message));
});

test("SBOM and audit commands run in their own consumer directory; a spawn failure keeps its original cause; oversized output refuses", async () => {
  const run = setUp();
  assert.equal((await audit(run)).passed, true);
  const calls = audits(run);
  const omitsOptional = [true, false, false, false, false, true, true];
  assert.deepEqual(calls.map(({ args }) => args), SEVEN.map((graph, index) => ["audit", "--json", "--package-lock-only", "--audit-level=low",
    `--registry=${PUBLIC_REGISTRY}`, "--omit=dev", ...(omitsOptional[index] ? ["--omit=optional"] : [])]));
  assert.equal(new Set(calls.map(({ cwd }) => cwd)).size, SEVEN.length);
  calls.forEach(({ cwd, files, lockSha256 }, index) => {
    assert.deepEqual(files, ["package-lock.json", "package.json"], SEVEN[index]);
    assert.equal(lockSha256, createHash("sha256").update(readFileSync(join(run.world.retained(SEVEN[index]), "package-lock.json"))).digest("hex"), SEVEN[index]);
    assert.ok(!cwd.startsWith(run.world.root), `${SEVEN[index]} ran in ${cwd}`);
    assert.throws(() => readFileSync(join(cwd, "package.json")), { code: "ENOENT" }, `${SEVEN[index]} left its audit directory`);
  });
  const hostile = setUp();
  await audit(hostile, { environment: { ...hostile.env, npm_config_registry: "https://registry.example.invalid/" } });
  assert.ok(audits(hostile).every(({ args }) => args.includes(`--registry=${PUBLIC_REGISTRY}`)));
  const loopback = setUp();
  await audit(loopback, { registry: "http://127.0.0.1:4873/" });
  assert.ok(audits(loopback).every(({ args }) => args.includes("--registry=http://127.0.0.1:4873/")));
  const remote = setUp();
  await assert.rejects(audit(remote, { registry: "https://registry.example.invalid/" }), { code: "audit_registry_refused" });
  assert.equal(audits(remote).length, 0);
  const missing = setUp();
  const empty = mkdtempSync(join(scratch, "empty-path-"));
  await assert.rejects(audit(missing, { environment: { ...missing.env, PATH: empty } }), (error) => error.code === "audit_command_failed" && error.cause?.code === "ENOENT");
  const oversized = setUp({ replies: { default: { stdout: " ".repeat(32 * 1024 * 1024 + 1), exitCode: 0 } } });
  await assert.rejects(audit(oversized), (error) => error.code === "audit_command_failed" && error.cause?.code === "output_oversized");
});

for (const [label, name] of [["client", CLIENT], ["seller", SELLER]]) {
  test(`${label} SBOM audit includes optional dependencies`, async () => {
    const run = setUp();
    assert.equal((await audit(run)).passed, true);
    const command = audits(run)[SEVEN.indexOf(`sbom:${name}`)];
    assert.ok(command, `missing audit for ${name}`);
    assert.ok(!command.args.includes("--omit=optional"));
  });

  test(`a ${label} SBOM graph's installed optional dependency is affected and direct in the strict decision`, () => {
    const graph = `sbom:${name}`;
    const set = releaseSet({ [name]: { optionalDependencies: { "opt-dep": "^1.0.0" } } });
    const location = `node_modules/${name}/node_modules/opt-dep`;
    const lock = lockOf(set, { root: { dependencies: { [name]: `file:${basename(name)}.tgz` } }, releases: [name],
      entries: { [location]: { version: "1.0.0", optional: true } } });
    const affected = [tuple(graph, name, location, "1.0.0")];
    const decision = evaluateReleaseGraph(graphInput({ set, graph, lock, releases: [name], assessments: assessed(affected),
      audit: auditOf([{ name: "opt-dep", id: ADVISORY, severity: "high", range: "<2.0.0" }]) }));
    assert.deepEqual(decision.affected, affected, label);
    assert.deepEqual(decision.uncovered, [], label);
    assert.deepEqual(decision.directAdvisories, [{ releasePackage: name, id: ADVISORY }], label);
    assert.equal(decision.passed, false, label);
  });
}

test("an audited lock whose graph identity differs from the manifest's refuses before classification, and a lock whose bytes change during the audit refuses", async () => {
  const retainedFile = (graph, file) => (world) => join(world.retained(graph), file);
  const sbomLock = retainedFile(`sbom:${CORE}`, "package-lock.json");
  const nativeDirectory = (world) => world.retained("consume:with-native");
  const provenance = (world) => join(world.releaseSet, "release-provenance.json");
  const archive = (world, name = CORE) => join(world.releaseSet, world.provenance.packages[name].filename);
  const onProvenance = (name, edit) => (world) => rewriteJson(provenance(world), (value) => edit(value.packages[name]));
  const onReleaseSet = (edit) => (world) => rewriteJson(provenance(world), edit);
  const onReceipt = (edit) => (world) => rewriteJson(join(nativeDirectory(world), "receipt.json"), edit);
  const otherGraph = (graph) => ({ manifest: (pieces) => { pieces.manifest.dependencyGraphs[graph] = OTHER_IDENTITY; } });
  const rows = [
    ...[sbomLock, retainedFile("consume:with-native", "package.json")].flatMap((path) => [
      ["missing", (world) => unlinkSync(path(world))],
      ["linked", (world) => replaceWithLink(path(world))],
      ["a directory", (world) => { unlinkSync(path(world)); mkdirSync(path(world)); }],
      ["oversized", (world) => writeFileSync(path(world), Buffer.alloc(8 * 1024 * 1024 + 1, " "))],
      ["malformed", (world) => writeFileSync(path(world), "{")],
    ].map(([what, change]) => [`a ${what} ${path === sbomLock ? "SBOM lock" : "receipt manifest"}`, change, "audit_evidence_unreadable"])),
    ...NAMES.map((name) => [`another sbom:${name} identity in the manifest`, otherGraph(`sbom:${name}`), "audit_graph_mismatch"]),
    ...Object.keys(PHASE_RELEASES).map((phase) => [`another consume:${phase} identity in the manifest`, otherGraph(`consume:${phase}`), "qualification_dependency_graph_changed"]),
    ["a missing receipt lock", (world) => unlinkSync(join(nativeDirectory(world), "package-lock.json")), "graph_receipt_unreadable"],
    ["another archive SHA-256 in the provenance", onProvenance(CORE, (entry) => { entry.sha256 = OTHER_IDENTITY; }), "audit_evidence_mismatch"],
    ["another archive integrity in the provenance", onProvenance(CORE, (entry) => { entry.integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`; }), "audit_evidence_mismatch"],
    ["other archive bytes", (world) => writeFileSync(archive(world), "TEST-other archive"), "audit_evidence_mismatch"],
    ["a missing archive", (world) => unlinkSync(archive(world)), "audit_evidence_unreadable"],
    ["a linked archive", (world) => replaceWithLink(archive(world)), "audit_evidence_unreadable"],
    ["an oversized archive", (world) => writeFileSync(archive(world), Buffer.alloc(16 * 1024 * 1024 + 1)), "audit_evidence_unreadable"],
    ["another SBOM file name", onProvenance(CORE, (entry) => { entry.sbom = "node.cdx.json"; }), "audit_evidence_mismatch"],
    ["another SBOM digest in the provenance", onProvenance(CORE, (entry) => { entry.sbomSha256 = OTHER_IDENTITY; }), "audit_evidence_mismatch"],
    ["another SBOM subject digest", onProvenance(CORE, (entry) => { entry.sbomSubjectSha512 = "ab".repeat(64); }), "audit_evidence_mismatch"],
    ["another SBOM graph in the provenance", onProvenance(CORE, (entry) => { entry.sbomGraph = OTHER_IDENTITY; }), "audit_evidence_mismatch"],
    ["another source commit in the provenance", onReleaseSet((value) => { value.source.commit = "f".repeat(40); }), "audit_evidence_mismatch"],
    ["another source tree in the provenance", onReleaseSet((value) => { value.source.tree = "e".repeat(40); }), "audit_evidence_mismatch"],
    ["another lockfile SHA-256 in the provenance", onReleaseSet((value) => { value.source.lockfileSha256 = OTHER_IDENTITY; }), "audit_evidence_mismatch"],
    ["another node version in the provenance", onReleaseSet((value) => { value.toolchain.node = "v0.0.1"; }), "audit_evidence_mismatch"],
    ["another npm version in the provenance", onReleaseSet((value) => { value.toolchain.npm = "0.0.1"; }), "audit_evidence_mismatch"],
    ["a changed SBOM file", (world) => writeFileSync(join(world.releaseSet, "core.cdx.json"), "{}\n"), "audit_evidence_mismatch"],
    ...NAMES.map((name) => [`another manifest SBOM digest for ${name}`, { manifest: (pieces) => { pieces.sboms[name].specVersion = "1.6"; } }, "audit_evidence_mismatch"]),
    ["a receipt resolving another graph", onReceipt((receipt) => { receipt.resolved["node_modules/extra"] = { version: "1.0.0" }; }), "audit_evidence_mismatch"],
    ["a receipt naming another archive SHA-512", onReceipt((receipt) => { receipt.artifacts[0].sha512 = "ab".repeat(64); }), "audit_evidence_mismatch"],
    ["a receipt missing an archive", onReceipt((receipt) => { receipt.artifacts.pop(); }), "audit_evidence_mismatch"],
    ["a receipt from another npm", onReceipt((receipt) => { receipt.npm = "0.0.1"; }), "audit_evidence_mismatch"],
    ["a receipt from another platform", onReceipt((receipt) => { receipt.platform = "TEST-platform"; }), "audit_evidence_mismatch"],
    ["a receipt manifest declaring another dependency", (world) => rewriteJson(join(nativeDirectory(world), "package.json"), (manifest) => { manifest.dependencies.extra = "1.0.0"; }), "audit_evidence_mismatch"],
  ];
  for (const [label, change, code] of rows) {
    const run = setUp();
    if (typeof change === "function") change(run.world);
    const env = typeof change === "function" ? run.env : { ...run.world.environment(change.manifest), PATH: run.npm.PATH };
    await assert.rejects(audit({ ...run, env }), { code }, label);
    assert.equal(audits(run).length, 0, `${label} ran npm`);
  }
  const mismatch = setUp();
  await assert.rejects(audit({ ...mismatch, env: { ...mismatch.world.environment(otherGraph(`sbom:${SELLER}`).manifest), PATH: mismatch.npm.PATH } }),
    (error) => assert.deepEqual(error.detail, { graph: `sbom:${SELLER}`, expected: OTHER_IDENTITY, observed: mismatch.world.graphs[`sbom:${SELLER}`] }) ?? true);
  for (const [label, reply] of [["rewritten", { ...CLEAN, rewriteLock: true }], ["removed", { ...CLEAN, removeLock: true }]]) {
    const run = setUp({ replies: { [consumerName("consume:with-native")]: reply, default: CLEAN } });
    await assert.rejects(audit(run), { code: "audit_graph_resolved_again" }, label);
  }
  const observed = setUp();
  rewriteJson(provenance(observed.world), (value) => { value.source.commit = "f".repeat(40); });
  await assert.rejects(audit(observed, { mode: "observation" }), { code: "audit_evidence_mismatch" }, "observation");
  assert.equal(audits(observed).length, 0, "observation ran npm");
  const unreadable = setUp();
  unlinkSync(join(unreadable.world.retained("consume:without-native"), "package-lock.json"));
  const refused = cli(unreadable, strictArgs(unreadable));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^dependency audit refused: graph_receipt_unreadable/m);
  assert.equal(audits(unreadable).length, 0);
  const undigested = setUp();
  const missingDigest = cli(undigested, strictArgs(undigested), { ...undigested.env, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: "" });
  assert.match(missingDigest.stderr, /^dependency audit refused: qualification_manifest_digest_missing/m);
  assert.equal(audits(undigested).length, 0);
  const clean = setUp();
  const passed = cli(clean, strictArgs(clean));
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, "dependency audit passed: 7 graphs\n");
});

test("a release set that strict admission did not produce refuses the strict and observation audits before any npm command", async () => {
  const rows = [
    ["a preparation admission", (value) => { value.admission = "preparation"; }],
    ["a dirty source", (value) => { value.source.clean = false; }],
  ];
  for (const [label, change] of rows) {
    for (const mode of ["strict", "observation"]) {
      const run = setUp();
      rewriteJson(join(run.world.releaseSet, "release-provenance.json"), change);
      await assert.rejects(audit(run, { mode }), { code: "audit_evidence_mismatch" }, `${label} in ${mode}`);
      assert.equal(audits(run).length, 0, `${label} in ${mode} ran npm`);
    }
  }
});

// The strict command run with the audit admission hook's `plan`. Returns its result, the hook's events (with the number of npm
// calls made when each happened) and the hook's own log of them.
function hooked(run, plan) {
  const log = join(run.world.root, "hook.log"), planPath = join(run.world.root, "hook-plan.json");
  writeFileSync(log, "");
  writeFileSync(planPath, JSON.stringify({ manifest: "real", graphs: "real", ...plan, log, npmLog: join(run.world.root, "npm-calls.jsonl") }));
  const result = cli(run, strictArgs(run), { ...run.env, NODE_OPTIONS: `--import ${HOOK_REGISTER}`, DACS_AUDIT_HOOK_PLAN: planPath });
  return { ...result, events: readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}
const eventsOf = (list) => list.map(({ phase, event, npmCalls }) => `${phase} ${event} after ${npmCalls} npm calls`);

// The audit run with a shortened test-process timer, in a command that calls `auditQualifiedGraphs` directly; the
// admission hook's plan applies as it does in `hooked`.
function hookedWithin(run, plan, timerMs) {
  const log = join(run.world.root, "hook.log"), planPath = join(run.world.root, "hook-plan.json");
  writeFileSync(log, "");
  writeFileSync(planPath, JSON.stringify({ manifest: "real", graphs: "real", ...plan, log, npmLog: join(run.world.root, "npm-calls.jsonl") }));
  const result = spawnSync(process.execPath, [BUDGET_DRIVER, "strict", run.world.releaseSet, run.world.receipts, String(timerMs)], {
    cwd: run.world.root, env: { ...run.env, NODE_OPTIONS: `--import ${HOOK_REGISTER}`, DACS_AUDIT_HOOK_PLAN: planPath }, encoding: "utf8" });
  return { ...result, events: readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

test("consumed-graph admission that never settles or answers another identity stops the audit before any npm command, and the evaluator is given the awaited identity", () => {
  const delayed = setUp();
  const late = hooked(delayed, { manifest: { delay: 300 }, graphs: { delay: 300 } });
  assert.equal(late.status, 0, late.stderr);
  assert.deepEqual(eventsOf(late.events), ["manifest start after 0 npm calls", "manifest resolved after 0 npm calls", "graphs start after 0 npm calls", "graphs resolved after 0 npm calls"]);
  assert.equal(audits(delayed).length, 7);

  const unresolved = setUp();
  const stuck = hookedWithin(unresolved, { graphs: "unresolved" }, 300);
  assert.equal(stuck.status, 1, stuck.stderr);
  assert.doesNotMatch(stuck.stdout, /passed/);
  assert.equal(JSON.parse(stuck.stdout).cause, "ETIMEDOUT");
  assert.deepEqual(eventsOf(stuck.events), ["manifest start after 0 npm calls", "manifest resolved after 0 npm calls", "graphs start after 0 npm calls"]);
  assert.equal(audits(unresolved).length, 0);

  for (const graph of ["consume:without-native", "consume:with-native"]) {
    const other = setUp();
    const refused = hooked(other, { graphs: { other: graph } });
    assert.equal(refused.status, 1, graph);
    assert.match(refused.stderr, new RegExp(`^dependency audit refused: audit_graph_mismatch: ${graph} was admitted as another graph`, "m"), graph);
    assert.equal(audits(other).length, 0, graph);
  }

  // Admission that answers the manifest's identity without reading the lock: the runner still compares it with the lock's own.
  const changed = setUp();
  const native = changed.world.retained("consume:with-native");
  rewriteJson(join(native, "package-lock.json"), (lock) => { lock.packages["node_modules/extra"] = { version: "1.0.0" }; });
  rewriteJson(join(native, "receipt.json"), (receipt) => { receipt.resolved["node_modules/extra"] = { version: "1.0.0" }; });
  const trusting = hooked(changed, { graphs: "manifest" });
  assert.equal(trusting.status, 1, trusting.stderr);
  assert.match(trusting.stderr, /^dependency audit refused: audit_graph_mismatch: the consume:with-native lock is not the admitted graph/m);
  assert.equal(audits(changed).length, 0);
});

test("a stalled admitted-manifest read or consumed-graph admission is bounded by the audit budget and refuses with its timeout cause", () => {
  for (const [label, plan] of [["the admitted manifest", { manifest: "unresolved" }], ["consumed-graph admission", { graphs: "unresolved" }]]) {
    const run = setUp();
    const stuck = hookedWithin(run, plan, 300);
    assert.equal(stuck.status, 1, `${label}: ${stuck.stderr}`);
    const refused = JSON.parse(stuck.stdout);
    assert.equal(refused.code, "audit_command_failed", label);
    assert.equal(refused.cause, "ETIMEDOUT", label);
    assert.match(refused.message, /the audit budget ran out before the run finished/, label);
    assert.equal(audits(run).length, 0, label);
  }
});

test('table-driven audit reports for a one-package high advisory that an assessment covers: `isDirect` missing, undefined, null, the string "true" and the number 1 each refuse as a malformed report before classification, with no passing record, through the audit check and the final disposition; with `isDirect` an explicit boolean the same report is classified, and `isDirect: false` on an advisory covering a direct version of the released package still refuses', async () => {
  assert.throws(() => disposition.auditAdvisories({ ...auditReport([VULN_HIGH]), vulnerabilities: { vuln: { ...auditReport([VULN_HIGH]).vulnerabilities.vuln, isDirect: undefined } } }),
    { message: "npm audit directness must be an explicit boolean" });
  const malformed = [["missing", (entry) => { delete entry.isDirect; }], ["null", (entry) => { entry.isDirect = null; }],
    ["the string true", (entry) => { entry.isDirect = "true"; }], ["the number 1", (entry) => { entry.isDirect = 1; }]];
  for (const [label, edit] of malformed) {
    const report = auditReport([VULN_HIGH]);
    edit(report.vulnerabilities.vuln);
    const run = setUp({ replies: { default: reportReply(report) }, assessed: assessedVuln });
    await assert.rejects(audit(run), { message: /^advisory applicability unevaluated: npm audit directness must be an explicit boolean/ }, label);
    const refused = cli(run, strictArgs(run));
    assert.equal(refused.status, 1, label);
    assert.doesNotMatch(refused.stdout, /passed/, label);
  }
  for (const isDirect of [true, false]) assert.equal((await audit(setUp({ replies: { default: vulnReply({ isDirect }) }, assessed: assessedVuln }))).passed, true);
  const directHigh = auditReport([{ name: "dep-a", id: ADVISORY, severity: "high", range: "<2.0.0" }]);
  const directTuples = everyVulnTuple(ADVISORY).map((affected) => ({ ...affected, location: "node_modules/dep-a" }));
  const hidden = setUp({ replies: { default: reportReply(directHigh) }, assessed: directTuples });
  await assert.rejects(audit(hidden), { code: "audit_graph_failed" });
});

test("observation inventories all seven retained graphs without assessment files and never passes", async () => {
  const finding = setUp({ replies: { default: vulnReply() }, assessed: false });
  const observed = await audit(finding, { mode: "observation" });
  assert.equal(observed.passed, false);
  assert.deepEqual(observed.graphs.map(({ graph }) => graph), SEVEN);
  assert.deepEqual(new Set(observed.affected.map(JSON.stringify)), new Set(assessedVuln.map(JSON.stringify)));
  assert.equal(observed.affected.length, assessedVuln.length);
  const clean = setUp({ assessed: false });
  assert.deepEqual(await audit(clean, { mode: "observation" }), { graphs: SEVEN.map((graph) => ({ graph, graphIdentity: clean.world.graphs[graph] })), affected: [], passed: false, warnings: [] });
  const printed = cli(clean, ["--mode", "observation", "--release-set", clean.world.releaseSet, "--receipts", clean.world.receipts]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(JSON.parse(printed.stdout).passed, false);
  await assert.rejects(audit(setUp({ assessed: false })), { code: "audit_evidence_unreadable" });
});

test("strict refuses both missing and extra assessment tuples, including an extra tuple on a clean audit", async () => {
  const check = async (assessed, reply = vulnReply()) => audit(setUp({ replies: { default: reply }, assessed }));
  assert.equal((await check(assessedVuln)).passed, true);
  const [first] = assessedVuln;
  const rows = [
    ["a missing tuple", assessedVuln.slice(1)],
    ["an extra tuple in another graph's name", [...assessedVuln, { ...first, graph: "consume:with-native", releasePackage: GENERATOR, location: "node_modules/dep-a" }]],
    ...["id", "graph", "releasePackage", "location", "version"].map((key) => [`a changed ${key}`, [{ ...first, [key]: { id: OTHER_ADVISORY, graph: `sbom:${HOST}`,
      releasePackage: HOST, location: "node_modules/dep-a", version: "1.0.1" }[key] }, ...assessedVuln.slice(1)]]),
  ];
  for (const [label, assessed] of rows) await assert.rejects(check(assessed), { code: "audit_assessments_mismatch" }, label);
  assert.equal((await check([], CLEAN)).passed, true);
  await assert.rejects(check([first], CLEAN), { code: "audit_assessments_mismatch" });
});

test("assertSevenGraphResults accepts only seven distinct passing results in graph order", () => {
  const results = SEVEN.map((graph) => ({ graph, passed: true }));
  assert.doesNotThrow(() => assertSevenGraphResults(results));
  const rows = [
    ["a missing result", results.slice(1)],
    ["a repeated result", [...results.slice(0, 6), results[0]]],
    ["another order", [...results.slice(1), results[0]]],
    ["one failed result", results.map((result, index) => (index === 3 ? { ...result, passed: false } : result))],
    ["an eighth result", [...results, { graph: "plugin:stdio", passed: true }]],
  ];
  for (const [label, list] of rows) assert.throws(() => assertSevenGraphResults(list), { code: "audit_graph_failed" }, label);
});

test("preparation audits the available SBOM consumers, warns on an npm failure or an unassessed finding, and exits nonzero on malformed evidence", () => {
  const prepare = (run) => cli(run, ["--mode", "preparation", "--release-set", run.world.releaseSet]);
  const clean = setUp({ assessed: false });
  const passed = prepare(clean);
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(audits(clean).map(({ args }) => args.at(-1) === "--omit=optional"), [true, false, false, false, false]);
  assert.doesNotMatch(passed.stdout, /passed/);
  const failing = setUp({ replies: { default: { stdout: "", exitCode: 2 } }, assessed: false });
  const warned = prepare(failing);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /^warning: sbom:@kynesyslabs\/dacs: /m);
  // An npm that writes a clean report and exits 1 is a command failure in preparation: it warns with the exit code and
  // stderr and audits the remaining graphs, where a release audit refuses the same reply.
  const mismatched = setUp({ replies: { default: { ...CLEAN, exitCode: 1, stderr: "npm error REAL_CAUSE" } }, assessed: false });
  const warnedMismatch = prepare(mismatched);
  assert.equal(warnedMismatch.status, 0, warnedMismatch.stderr);
  assert.match(warnedMismatch.stderr, /^warning: sbom:@kynesyslabs\/dacs: npm audit of sbom:@kynesyslabs\/dacs exited 1, not 0 for its report: npm error REAL_CAUSE$/m);
  assert.equal(audits(mismatched).length, 5, "preparation audits every graph after an exit/report mismatch");
  const finding = prepare(setUp({ replies: { default: vulnReply() }, assessed: false }));
  assert.equal(finding.status, 0, finding.stderr);
  assert.match(finding.stderr, /^warning: GHSA-2222-3333-4444 affects @kynesyslabs\/dacs at node_modules\/vuln@1.0.0 in sbom:@kynesyslabs\/dacs and is not assessed$/m);
  const broken = setUp({ assessed: false });
  writeFileSync(join(broken.world.retained(`sbom:${CLIENT}`), "package-lock.json"), "{");
  const refused = prepare(broken);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^dependency audit refused: audit_evidence_unreadable/m);
  // Every package can be the one the set left without records: each is refused when its record is partial and named
  // in a warning when its records are wholly absent or its archive was not packed.
  for (const name of NAMES) {
    const partial = setUp({ assessed: false });
    rewriteJson(join(partial.world.releaseSet, "release-provenance.json"), (value) => { delete value.packages[name].sbom; });
    const refusedPartial = prepare(partial);
    assert.equal(refusedPartial.status, 1, `a ${name} record holding only some SBOM fields refuses`);
    assert.match(refusedPartial.stderr, /^dependency audit refused: audit_evidence_mismatch/m);
    assert.equal(audits(partial).length, 0, `a partial ${name} SBOM record refused before any audit ran`);
    const noSbom = setUp({ assessed: false });
    rewriteJson(join(noSbom.world.releaseSet, "release-provenance.json"), (value) => {
      for (const field of ["sbom", "sbomSha256", "sbomSubjectSha512", "sbomGraph"]) delete value.packages[name][field];
    });
    const warnedNoSbom = prepare(noSbom);
    assert.equal(warnedNoSbom.status, 0, warnedNoSbom.stderr);
    assert.match(warnedNoSbom.stderr, new RegExp(`^warning: ${name}: the preparation set holds no SBOM, so its SBOM consumer was not audited$`, "m"));
    assert.equal(audits(noSbom).length, 4, `${name} with no SBOM records`);
    const noRecord = setUp({ assessed: false });
    rewriteJson(join(noRecord.world.releaseSet, "release-provenance.json"), (value) => { delete value.packages[name]; });
    const warnedNoRecord = prepare(noRecord);
    assert.equal(warnedNoRecord.status, 0, warnedNoRecord.stderr);
    assert.match(warnedNoRecord.stderr, new RegExp(`^warning: ${name}: the preparation set holds no archive, so its SBOM consumer was not audited$`, "m"));
    assert.equal(audits(noRecord).length, 4, `${name} with no archive record`);
  }
  const endpoint = prepare(setUp({ replies: { default: { stdout: JSON.stringify({ message: "audit endpoint returned an error", statusCode: 503 }), exitCode: 1 } }, assessed: false }));
  assert.equal(endpoint.status, 0, endpoint.stderr);
  assert.match(endpoint.stderr, /^warning: sbom:@kynesyslabs\/dacs: .*503/m);
  for (const [label, body] of MALFORMED_REPORTS) {
    const malformedReport = prepare(setUp({ replies: { default: { stdout: JSON.stringify(body), exitCode: 1 } }, assessed: false }));
    assert.equal(malformedReport.status, 1, label);
    assert.match(malformedReport.stderr, /^dependency audit refused: unevaluated: advisory applicability unevaluated/m, label);
  }
  const provenanceRows = [
    ["an empty object", () => ({})], ["an array", () => []], ["null", () => null],
    ["no package records", () => ({ schema: "dacs-release-set/v1", packages: null })],
    ["an empty package map", () => ({ schema: "dacs-release-set/v1", packages: {} })],
    ["another schema", (value) => ({ ...value, schema: "dacs-release-set/v2" })],
  ];
  for (const [label, change] of provenanceRows) {
    for (const mode of ["preparation", "strict"]) {
      const run = setUp({ assessed: mode === "strict" ? [] : false });
      const path = join(run.world.releaseSet, "release-provenance.json");
      writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))));
      const result = mode === "strict" ? cli(run, strictArgs(run)) : prepare(run);
      assert.equal(result.status, 1, `${label} in ${mode}`);
      assert.match(result.stderr, /^dependency audit refused: audit_evidence_mismatch/m, `${label} in ${mode}`);
      assert.equal(audits(run).length, 0, `${label} in ${mode} ran npm`);
    }
  }
});

// The dependency edges a graph's omission leaves out are not the consumer root's direct dependencies, even when another
// package installs the same name as a required one.
test("a consumer root's dev edge, and its optional edge in a graph that omits optional, are not direct; an optional edge in a graph that keeps optional is; a name in several root fields takes the type npm loads last", () => {
  const entries = {
    "node_modules/lib-a": { version: "1.0.0", dependencies: { x: "^1.0.0", y: "^1.0.0" } },
    "node_modules/x": { version: "1.0.0" },
    "node_modules/y": { version: "1.0.0" },
  };
  const audit = auditOf([{ name: "x", id: ADVISORY, severity: "high", range: "<2.0.0" }, { name: "y", id: OTHER_ADVISORY, severity: "high", range: "<2.0.0" }]);
  const decide = (owner, rootFields) => {
    const set = releaseSet({ [owner]: { dependencies: { "lib-a": "^1.0.0" } } });
    const graph = `sbom:${owner}`;
    const root = { dependencies: { [owner]: `file:${basename(owner)}.tgz`, ...rootFields.dependencies }, ...rootFields.other };
    const lock = lockOf(set, { root, releases: [owner], entries });
    const affected = ["x", "y"].flatMap((name, index) => tuple(graph, owner, `node_modules/${name}`, "1.0.0", [ADVISORY, OTHER_ADVISORY][index]));
    return evaluateReleaseGraph(graphInput({ set, graph, lock, audit, releases: [owner], assessments: assessed(affected) }));
  };
  const optionalAndDev = { dependencies: {}, other: { optionalDependencies: { x: "^1.0.0" }, devDependencies: { y: "^1.0.0" } } };
  const omitsOptional = decide(CORE, optionalAndDev);
  assert.deepEqual(omitsOptional.directAdvisories, []);
  assert.equal(omitsOptional.passed, true);
  const keepsOptional = decide(HOST, optionalAndDev);
  assert.deepEqual(keepsOptional.directAdvisories, [{ releasePackage: HOST, id: ADVISORY }]);
  assert.equal(keepsOptional.passed, false);
  // A name in several root fields takes the type of the field npm loads last: peers, dependencies, optional, dev.
  const alsoDev = decide(CORE, { dependencies: { y: "^1.0.0" }, other: { devDependencies: { y: "^1.0.0" } } });
  assert.deepEqual(alsoDev.directAdvisories, []);
  assert.equal(alsoDev.passed, true);
  const optionalAndAlsoDev = decide(HOST, { dependencies: {}, other: { optionalDependencies: { x: "^1.0.0" }, devDependencies: { x: "^1.0.0" } } });
  assert.deepEqual(optionalAndAlsoDev.directAdvisories, []);
  const alsoOptional = decide(CORE, { dependencies: { y: "^1.0.0" }, other: { optionalDependencies: { y: "^1.0.0" } } });
  assert.deepEqual(alsoOptional.directAdvisories, []);
  const requiredInKeptOptional = decide(HOST, { dependencies: { y: "^1.0.0" }, other: { optionalDependencies: { y: "^1.0.0" } } });
  assert.deepEqual(requiredInKeptOptional.directAdvisories, [{ releasePackage: HOST, id: OTHER_ADVISORY }]);
});

test("the lock-root direct-version map is exported for callers that audit a project as its own root", () => {
  const lock = { packages: { "": { dependencies: { x: "^1.0.0" } }, "node_modules/x": { version: "1.0.0" } } };
  assert.equal(typeof disposition.directVersions, "function");
  assert.deepEqual(disposition.directVersions(lock), new Map([["x", ["1.0.0"]]]));
});
