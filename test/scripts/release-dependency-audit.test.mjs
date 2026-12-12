// Per-graph advisory decisions for the released packages: each release's installed closure, its own direct
// dependencies, the affected lock combinations and their assessments. Inputs are npm-shaped locks (entries without
// `name`, except aliases), npm audit report objects and real packed tarball files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import * as disposition from "../../scripts/registry-container-disposition.mjs";
import { evaluateReleaseGraph } from "../../scripts/release-dependency-audit.mjs";

const VERSION = "0.1.0-alpha.1";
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

  const absentOptionalPeer = decide({ advisories: [high("peer-opt")] });
  assert.deepEqual(absentOptionalPeer.affected, []);
  assert.deepEqual(absentOptionalPeer.directAdvisories, []);
  assert.equal(absentOptionalPeer.passed, true);

  // A client SBOM consumer keeps optional packages, so an installed optional dependency is affected and direct.
  const optionalDependency = [tuple(graph, CLIENT, `${clientAt}/node_modules/opt-dep`, "1.0.0")];
  const optionalDependencyDecision = decide({ advisories: [high("opt-dep")] });
  assert.deepEqual(optionalDependencyDecision.affected, optionalDependency);
  assert.deepEqual(optionalDependencyDecision.directAdvisories, [{ releasePackage: CLIENT, id: ADVISORY }]);
  assert.equal(optionalDependencyDecision.passed, false);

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
