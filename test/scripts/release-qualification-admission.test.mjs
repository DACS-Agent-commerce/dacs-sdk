// Release admission: the reviewed qualification manifest read from the environment, compared with the rebuilt archives, their
// SBOMs, the checkout and one fresh read of the serving node. No test here reaches a real node, registry or credential.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { canonicalDemosAgentPublicKey, demosAgentClaimRef } from "@kynesyslabs/dacs/identity";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { createQualificationObserverSource } from "@kynesyslabs/dacs-client/node-wallet";
import * as qualification from "../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs";
import * as doctorNode from "../../packages/dacs-seller/src/devnet-demo/doctor-node.mjs";
import { OperationError } from "../../packages/dacs-seller/src/operations.mjs";
import {
  QUALIFICATION_GRAPH_NAMES, QualificationManifestError, RELEASE_OBSERVER_CLAIM, REQUIRED_QUALIFICATION_RESULTS, admitQualifiedRelease,
  assertNodeCurrentForPublication, createReleaseNodeReader, createReleaseNodeReaderWithPorts, readAdmittedManifestFromEnvironment,
} from "../../scripts/qualification-manifest.mjs";
import { RELEASE_PACKAGE_LABELS, packages } from "../../scripts/release-checks.mjs";
import { createReleaseNodeFixture } from "../helpers/release-node-fixture.mjs";
import { admissionFixture } from "./helpers/release-admission-fixture.mjs";

const MODULE_URL = new URL("../../scripts/qualification-manifest.mjs", import.meta.url);
const NAMES = packages.map(({ name }) => name);
const [CORE, HOST] = NAMES;
const REVIEWED_OBSERVER_ADDRESS = "0x4401feab4dfc36e1166ad0dc1c4987dd0c728a57616fa496c25ca2a260651808";
const NODE_FIELDS = ["version", "buildIdentity", "chainIdentity", "recordSha256"];
const INVALID_DEADLINES = [undefined, 1.5, Number.POSITIVE_INFINITY, Number.NaN, 0, -1];
const NODE_REFUSALS = [
  ["node_build_unverified", "qualification_node_unverified"], ["node_build_drift", "qualification_node_drift"],
  ["node_build_unavailable", "qualification_node_unavailable"], ["node_build_timeout", "qualification_node_timeout"],
  ["node_build_fixture", "qualification_node_fixture"],
];
const RECORD_BYTES = await qualification.readPackagedDeploymentRecord();

const hex = (seed, length = 64) => createHash("sha256").update(seed).digest("hex").slice(0, length);
const sha512Hex = (bytes) => createHash("sha512").update(bytes).digest("hex");
const recordOf = (records, kind) => records.find((record) => record.kind === kind);
const flipFirstByte = (bytes) => { const changed = Buffer.from(bytes); changed[0] ^= 1; return changed; };
const refusal = (details) => new OperationError("deployment_unqualified", `TEST-${details}`, details);

async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  return assert.fail("expected a rejection");
}

function assertRefusal(error, code, cause, label = "") {
  assert.ok(error instanceof QualificationManifestError, `${label} expected QualificationManifestError, got ${error}`);
  assert.equal(error.code, code, `${label} ${error.message}`);
  if (cause !== undefined) assert.equal(error.cause, cause, label);
}

// An environment that carries `manifest` (an object) with both digests of its canonical bytes.
function environmentOf(manifest) {
  const text = canonicalize(manifest), digest = sha256Hex(Buffer.from(text, "utf8"));
  return { DACS_QUALIFICATION_MANIFEST: text, DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: digest, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: digest };
}

// A manifest object from the fixture after `change`, with every result hash recomputed.
function changedManifest(change) {
  const manifest = structuredClone(admissionFixture().manifest);
  change(manifest);
  for (const result of manifest.results) result.contentSha256 = sha256Hex(canonicalize(result.record));
  return manifest;
}

// A node read double that answers `answer` and records each call's options.
function readerDouble(answer) {
  const calls = [];
  return { calls, readNodeBuild: async (options) => { calls.push(options); return typeof answer === "function" ? answer(options) : answer; } };
}

async function admit(inputs, { reader = readerDouble(inputs.manifest.node), deadlineMs = 10_000 } = {}) {
  const { manifest, provenance, archives, sbomFiles, source, toolchain } = inputs;
  return admitQualifiedRelease({ manifest, provenance, archives, sbomFiles, source, toolchain, readNodeBuild: reader.readNodeBuild, deadlineMs });
}

// Admission of `inputs` refuses with exactly `codes` and never reads the node.
async function assertAdmissionRefused(inputs, codes, label = "") {
  const reader = readerDouble(inputs.manifest.node);
  const result = await admit(inputs, { reader });
  assert.equal(result.ok, false, label);
  assert.deepEqual(result.codes, codes, label);
  assert.equal(reader.calls.length, 0, `${label}: no node read`);
  return result;
}

// The release node reader seam over the real seller kit and client ports and the signed-record transport. `override(ports)`
// returns ports to replace; `doctors` holds the close count of each opened node, and `closed` resolves at the first close.
async function releaseReaderWorld(override = () => ({})) {
  const node = await createReleaseNodeFixture();
  const doctors = [];
  let markClosed;
  const closed = new Promise((resolve) => { markClosed = resolve; });
  const ports = {
    openDoctorNode: (options) => {
      const doctor = doctorNode.openDoctorNode(options), opened = { closes: 0 };
      doctors.push(opened);
      return { ...doctor, close: () => { opened.closes += 1; markClosed(); return doctor.close(); } };
    },
    readPackagedDeploymentRecord: qualification.readPackagedDeploymentRecord,
    createVerifiedDeploymentEvidenceReader: qualification.createVerifiedDeploymentEvidenceReader,
    createQualificationObserverSource,
    readQualificationObservation: qualification.readQualificationObservation,
    assertReleaseQualification: qualification.assertReleaseQualification,
    builds: qualification.QUALIFIED_NODE_BUILDS,
    clock: node.clock, sellerClaim: node.sellerClaim, fetchImpl: node.fetchImpl,
  };
  Object.assign(ports, override({ ...ports }));
  return { node, doctors, closed, reader: createReleaseNodeReaderWithPorts(ports) };
}

// Ports that record their name and refuse when called.
function refusingPorts() {
  const called = [];
  const port = (name) => () => { called.push(name); throw new Error(`TEST-port-called:${name}`); };
  const ports = Object.fromEntries(["openDoctorNode", "readPackagedDeploymentRecord", "createVerifiedDeploymentEvidenceReader", "createQualificationObserverSource",
    "readQualificationObservation", "assertReleaseQualification", "fetchImpl"].map((name) => [name, port(name)]));
  return { called, ports: { ...ports, builds: qualification.QUALIFIED_NODE_BUILDS, clock: { now: () => 0 } } };
}

test("an absent or empty manifest is refused", async () => {
  const { environment } = admissionFixture();
  const withoutManifest = { ...environment };
  delete withoutManifest.DACS_QUALIFICATION_MANIFEST;
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(withoutManifest)), "qualification_manifest_digest_missing");
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment({ ...environment, DACS_QUALIFICATION_MANIFEST: "" })), "qualification_manifest_digest_missing");
});

test("a complete, matching manifest is admitted", async () => {
  const inputs = admissionFixture();
  const { manifest, manifestSha256 } = await readAdmittedManifestFromEnvironment(inputs.environment);
  assert.equal(manifestSha256, inputs.manifestSha256);
  for (const attempt of ["first", "repeated"]) {
    const reader = readerDouble(manifest.node);
    assert.deepEqual(await admit({ ...inputs, manifest }, { reader, deadlineMs: 30_000 }), { ok: true }, attempt);
    assert.equal(reader.calls.length, 1);
    assert.ok(reader.calls[0].deadlineMs > 0 && reader.calls[0].deadlineMs <= 10_000, `budget ${reader.calls[0].deadlineMs}`);
  }
});

test("one changed byte in one rebuilt archive is refused", async () => {
  for (const name of NAMES) {
    const inputs = admissionFixture({ tamper: (set) => { set.archives[name].bytes = flipFirstByte(set.archives[name].bytes); } });
    await assertAdmissionRefused(inputs, ["qualification_archive_changed"], name);
  }
});

test("a different source tree is refused", async () => {
  await assertAdmissionRefused(admissionFixture({ tamper: (set) => { set.source.tree = hex("TEST-other tree", 40); } }), ["qualification_source_mismatch"], "checkout tree");
  await assertAdmissionRefused(admissionFixture({ edit: (pieces) => { pieces.manifest.source.tree = hex("TEST-other tree", 40); } }), ["qualification_source_mismatch"], "manifest tree");
});

test("a different tag commit with the same tree is refused", async () => {
  const inputs = admissionFixture({ tamper: (set) => { set.source.workflowCommit = hex("TEST-tag commit", 40); } });
  assert.equal(inputs.source.commit, inputs.manifest.source.commit);
  await assertAdmissionRefused(inputs, ["qualification_source_mismatch"]);
});

test("a different lockfile is refused", async () => {
  const inputs = admissionFixture({ edit: (pieces) => { pieces.manifest.source.lockfileSha256 = hex("TEST-other lockfile"); } });
  const { manifest } = await readAdmittedManifestFromEnvironment(inputs.environment);
  await assertAdmissionRefused({ ...inputs, manifest }, ["qualification_lockfile_changed"]);
});

test("a plugin regression result bound to another adapter revision is refused", async () => {
  const manifest = changedManifest(({ results }) => {
    results.find(({ record }) => record.kind === "plugin-regression:stdio").record.bindings.pluginRevisions.stdio = hex("TEST-other adapter", 40);
  });
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(environmentOf(manifest))), "manifest_result_binding_mismatch");
});

test("a plugin regression result bound to other SDK archive hashes is refused", async () => {
  const manifest = changedManifest(({ results }) => {
    results.find(({ record }) => record.kind === "plugin-regression:http-mcp").record.bindings.archives[0].integrity = `sha512-${createHash("sha512").update("TEST-other").digest("base64")}`;
  });
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(environmentOf(manifest))), "manifest_result_binding_mismatch");
  // A manifest and its bindings coherent with another core archive, against the unchanged rebuilt bytes.
  const rebuilt = admissionFixture().archives[CORE].bytes, other = Buffer.from("TEST-other core archive");
  const inputs = admissionFixture({
    edit: (pieces) => { pieces.archives[CORE].bytes = other; pieces.sboms[CORE].metadata.component.hashes[0].content = sha512Hex(other); },
    tamper: (set) => { set.archives[CORE].bytes = rebuilt; },
  });
  const pluginRecord = inputs.manifest.results.find(({ record }) => record.kind === "plugin-regression:http-mcp").record;
  assert.equal(pluginRecord.bindings.archives[0].integrity, inputs.manifest.packages[0].integrity);
  await assertAdmissionRefused(inputs, ["qualification_archive_changed"]);
});

test("a failed or missing required result is refused", async () => {
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
    await assertAdmissionRefused(admissionFixture({ edit: (pieces) => { recordOf(pieces.records, kind).status = "failed"; } }), ["qualification_result_failed"], `${kind} failed`);
    await assertAdmissionRefused(admissionFixture({ edit: (pieces) => { pieces.records = pieces.records.filter((record) => record.kind !== kind); } }),
      ["qualification_result_missing"], `${kind} removed`);
  }
  // A second result of one kind under its own id leaves another kind absent; the schema admits it, admission does not.
  const inputs = admissionFixture({ edit: (pieces) => {
    const copy = { ...structuredClone(recordOf(pieces.records, "r1")), id: "result-r1-second" };
    pieces.records = [...pieces.records.filter((record) => record.kind !== "plugin-regression:stdio"), copy];
  } });
  const { manifest } = await readAdmittedManifestFromEnvironment(inputs.environment);
  assert.equal(manifest.results.length, REQUIRED_QUALIFICATION_RESULTS.length);
  await assertAdmissionRefused({ ...inputs, manifest }, ["qualification_result_missing"], "second r1");
});

test("manifest bytes that differ from the recorded digest are refused, even with a matching input digest", async () => {
  const { environment } = admissionFixture();
  const other = admissionFixture({ edit: (pieces) => { pieces.manifest.source.repository = "TEST-owner/other"; } }).environment;
  const oldDigest = environment.DACS_QUALIFICATION_MANIFEST_INPUT_SHA256, newDigest = other.DACS_QUALIFICATION_MANIFEST_INPUT_SHA256;
  const cases = {
    "protected digest of another manifest": { ...other, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: oldDigest },
    "changed text with both old digests": { ...environment, DACS_QUALIFICATION_MANIFEST: other.DACS_QUALIFICATION_MANIFEST },
    "the two digests disagree": { ...other, DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: oldDigest, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: newDigest },
  };
  for (const [label, env] of Object.entries(cases)) {
    assertRefusal(await rejection(readAdmittedManifestFromEnvironment(env)), "qualification_manifest_digest_mismatch", undefined, label);
  }
});

test("an SBOM record bound to another package's archive is refused", async () => {
  // The host SBOM, with core's archive among its components, in core's slot; every file digest is coherent with it.
  const inputs = admissionFixture({ edit: (pieces) => {
    const hostSbom = structuredClone(pieces.sboms[HOST]);
    hostSbom.components.push(structuredClone(pieces.sboms[CORE].metadata.component));
    pieces.sboms[CORE] = hostSbom;
  } });
  const result = await assertAdmissionRefused(inputs, ["qualification_sbom_changed"]);
  assert.match(result.causes.qualification_sbom_changed.message, /subject is not its own package/);
});

test("node build or version drift from the manifest is refused at the admission step", async () => {
  for (const field of NODE_FIELDS) {
    const inputs = admissionFixture();
    const reader = readerDouble({ ...inputs.manifest.node, [field]: `TEST-other ${field}` });
    const result = await admit(inputs, { reader });
    assert.deepEqual(result.codes, ["qualification_node_drift"], field);
    assert.equal(reader.calls.length, 1);
    assertRefusal(result.causes.qualification_node_drift, "qualification_node_drift");
    assert.deepEqual(result.causes.qualification_node_drift.detail, { fields: [field] });
  }
});

test("a node read that fails or passes its deadline is refused with its cause", async (t) => {
  for (const [details, code] of NODE_REFUSALS) {
    const failure = refusal(details);
    const world = await releaseReaderWorld(() => ({ readQualificationObservation: async () => { throw failure; } }));
    assertRefusal(await rejection(world.reader.readNodeBuild({ deadlineMs: 10_000 })), code, failure);
    assert.deepEqual(world.doctors.map(({ closes }) => closes), [1], details);
  }
  const unmapped = new Error("TEST-observer-failed");
  const plainWorld = await releaseReaderWorld(() => ({ readQualificationObservation: async () => { throw unmapped; } }));
  assertRefusal(await rejection(plainWorld.reader.readNodeBuild({ deadlineMs: 10_000 })), "qualification_node_unavailable", unmapped);
  assert.deepEqual(plainWorld.doctors.map(({ closes }) => closes), [1]);

  // A deadline that a nonpositive, fractional, non-finite or absent value cannot give: refused before any read or owner.
  for (const deadlineMs of INVALID_DEADLINES) {
    const inputs = admissionFixture(), reader = readerDouble(inputs.manifest.node);
    assert.deepEqual((await admitQualifiedRelease({ ...inputs, readNodeBuild: reader.readNodeBuild, deadlineMs })).codes, ["qualification_node_timeout"], String(deadlineMs));
    assertRefusal(await rejection(assertNodeCurrentForPublication({ manifest: inputs.manifest, readNodeBuild: reader.readNodeBuild, deadlineMs })), "qualification_node_timeout");
    assert.equal(reader.calls.length, 0);
    const { called, ports } = refusingPorts();
    assertRefusal(await rejection(createReleaseNodeReaderWithPorts({ ...ports, sellerClaim: RELEASE_OBSERVER_CLAIM }).readNodeBuild({ deadlineMs })), "qualification_node_timeout");
    assert.deepEqual(called, []);
  }

  // A reader's own refusal passes unchanged; any other reader failure is unavailable with its cause, at admission too.
  const { manifest } = admissionFixture();
  const plain = new Error("TEST-reader-failed"), own = new QualificationManifestError("qualification_node_fixture", "TEST-fixture node", { cause: plain });
  assertRefusal(await rejection(assertNodeCurrentForPublication({ manifest, readNodeBuild: async () => { throw plain; }, deadlineMs: 10_000 })), "qualification_node_unavailable", plain);
  assert.equal(await rejection(assertNodeCurrentForPublication({ manifest, readNodeBuild: async () => { throw own; }, deadlineMs: 10_000 })), own);
  const admitted = await admit(admissionFixture(), { reader: { calls: [], readNodeBuild: async () => { throw own; } } });
  assert.deepEqual([admitted.codes, admitted.causes.qualification_node_fixture], [["qualification_node_fixture"], plain]);

  // A matching answer that took longer than its budget.
  const slow = readerDouble(() => { const started = performance.now(); while (performance.now() - started <= 1) { /* the 1 ms budget passes */ } return manifest.node; });
  assertRefusal(await rejection(assertNodeCurrentForPublication({ manifest, readNodeBuild: slow.readNodeBuild, deadlineMs: 1 })), "qualification_node_timeout");
  assert.deepEqual(slow.calls, [{ deadlineMs: 1 }]);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  // A port that ignores the signal: the read still ends at the budget, which is at most 10 s.
  const stuck = await releaseReaderWorld(() => ({ readPackagedDeploymentRecord: () => new Promise(() => {}) }));
  const stuckRead = rejection(stuck.reader.readNodeBuild({ deadlineMs: 60_000 }));
  t.mock.timers.tick(10_000);
  assertRefusal(await stuckRead, "qualification_node_timeout");
  assert.equal(stuck.doctors.length, 0);

  // A matching observation that arrives after the deadline is refused, never compared, and its node is closed.
  let observationRequested, deadlinePassed;
  const requested = new Promise((resolve) => { observationRequested = resolve; }), passed = new Promise((resolve) => { deadlinePassed = resolve; });
  const compared = [];
  const late = await releaseReaderWorld((real) => ({
    readQualificationObservation: async (inputs) => { observationRequested(); await passed; return real.readQualificationObservation({ ...inputs, signal: undefined }); },
    assertReleaseQualification: (...args) => { compared.push(args); return real.assertReleaseQualification(...args); },
  }));
  const lateRead = rejection(late.reader.readNodeBuild({ deadlineMs: 10_000 }));
  await requested;
  t.mock.timers.tick(10_000);
  assertRefusal(await lateRead, "qualification_node_timeout");
  deadlinePassed();
  await late.closed;
  assert.deepEqual([compared.length, late.doctors.map(({ closes }) => closes)], [0, [1]]);

  // A node that opens only after the deadline is closed and asked for no observation.
  let opening, allowOpen;
  const openStarted = new Promise((resolve) => { opening = resolve; }), openAllowed = new Promise((resolve) => { allowOpen = resolve; });
  const observations = [];
  const lateOpen = await releaseReaderWorld((real) => ({
    openDoctorNode: async (options) => { opening(); await openAllowed; return real.openDoctorNode(options); },
    readQualificationObservation: async (inputs) => { observations.push(inputs); return real.readQualificationObservation(inputs); },
  }));
  const lateOpenRead = rejection(lateOpen.reader.readNodeBuild({ deadlineMs: 10_000 }));
  await openStarted;
  t.mock.timers.tick(10_000);
  assertRefusal(await lateOpenRead, "qualification_node_timeout");
  allowOpen();
  await lateOpen.closed;
  assert.deepEqual([observations.length, lateOpen.node.reads, lateOpen.doctors.map(({ closes }) => closes)], [0, [], [1]]);
});

test("a result produced under fixture authority is refused", async () => {
  await assertAdmissionRefused(admissionFixture({ edit: (pieces) => { recordOf(pieces.records, "r1").authority = "fixture"; } }), ["qualification_result_fixture"]);
});

test("a toolchain differing from the manifest is refused before the archive comparison", async () => {
  const inputs = admissionFixture({ tamper: (set) => {
    set.toolchain.node = "v24.15.0";
    set.archives[CORE].bytes = flipFirstByte(set.archives[CORE].bytes);
  } });
  await assertAdmissionRefused(inputs, ["qualification_toolchain_mismatch"]);
});

test("a manifest naming a chain identity other than the approved testnet identity record is refused", async () => {
  const inputs = admissionFixture({ edit: (pieces) => { pieces.manifest.node.chainIdentity = hex("TEST-other chain"); } });
  assert.notEqual(inputs.manifest.node.chainIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  await assertAdmissionRefused(inputs, ["qualification_chain_mismatch"]);
});

test("an SBOM whose dependency content changes but whose subject hash stays correct is refused by its changed file digest", async () => {
  const inputs = admissionFixture({ tamper: (set) => {
    const sbom = JSON.parse(set.sbomFiles[CORE].toString("utf8"));
    sbom.components.find((component) => component.name === "TEST-dependency").version = "9.9.9";
    set.sbomFiles[CORE] = Buffer.from(`${JSON.stringify(sbom, null, 2)}\n`);
  } });
  const result = await assertAdmissionRefused(inputs, ["qualification_sbom_changed"]);
  assert.match(result.causes.qualification_sbom_changed.message, /file is not the recorded one/);
});

test("plugin:http-mcp and plugin:stdio are accepted graph names and any other name is unknown; a plugin regression result bound to the other plugin's graph, or to no plugin graph, is refused", async () => {
  assert.ok(QUALIFICATION_GRAPH_NAMES.includes("plugin:http-mcp") && QUALIFICATION_GRAPH_NAMES.includes("plugin:stdio"));
  const unknown = changedManifest((manifest) => { manifest.dependencyGraphs["plugin:TEST-other"] = hex("TEST-other plugin graph"); });
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(environmentOf(unknown))), "manifest_graph_name_unknown");
  const consumeGraphs = { "consume:with-native": null, "consume:without-native": null };
  for (const [label, graphs] of [["the other plugin's graph", { ...consumeGraphs, "plugin:http-mcp": null }], ["no plugin graph", consumeGraphs]]) {
    const inputs = admissionFixture({ edit: (pieces) => { recordOf(pieces.records, "plugin-regression:stdio").bindings.graphs = graphs; } });
    await assertAdmissionRefused(inputs, ["qualification_result_binding_mismatch"], label);
  }
});

test("a result authority other than production or fixture is refused as malformed, and fixture is refused for every required kind", async () => {
  const unknown = changedManifest(({ results }) => { results[0].record.authority = "TEST-authority"; });
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(environmentOf(unknown))), "manifest_malformed");
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
    await assertAdmissionRefused(admissionFixture({ edit: (pieces) => { recordOf(pieces.records, kind).authority = "fixture"; } }), ["qualification_result_fixture"], kind);
  }
});

test("table-driven manifest-versus-provenance admission mutates each of the five package names and versions in turn, and separately makes each field absent, undefined on both sides or empty; every case refuses", async () => {
  const values = { changed: (field) => (field === "name" ? "TEST-other-package" : "0.1.0-alpha.99"), empty: () => "", absent: () => undefined };
  const set = (target, key, value) => { if (value === undefined) delete target[key]; else target[key] = value; };
  const cases = [];
  NAMES.forEach((name, index) => {
    for (const [form, valueOf] of Object.entries(values)) {
      cases.push([`${name} packed name ${form}`, (pieces) => set(pieces.archives[name].packedManifest, "name", valueOf("name"))]);
      cases.push([`${name} packed version ${form}`, (pieces) => set(pieces.archives[name].packedManifest, "version", valueOf("version"))]);
      cases.push([`${name} provenance name ${form}`, (pieces) => { pieces.provenance.order[index] = valueOf("name"); }]);
    }
    cases.push([`${name} name undefined on both sides`, (pieces) => { pieces.archives[name].packedManifest.name = undefined; pieces.provenance.order[index] = undefined; }]);
    cases.push([`${name} version undefined on both sides`, (pieces) => { pieces.archives[name].packedManifest.version = undefined; pieces.provenance.version = undefined; }]);
  });
  for (const [form, valueOf] of Object.entries(values)) cases.push([`provenance version ${form}`, (pieces) => set(pieces.provenance, "version", valueOf("version"))]);
  for (const [label, edit] of cases) await assertAdmissionRefused(admissionFixture({ edit }), ["qualification_package_mismatch"], label);
  // A package renamed in the provenance's package map also loses its archive and SBOM records.
  const renamed = admissionFixture({ tamper: (inputs) => {
    inputs.provenance.packages = Object.fromEntries(Object.entries(inputs.provenance.packages).map(([name, record]) => [name === HOST ? "TEST-other-package" : name, record]));
  } });
  await assertAdmissionRefused(renamed, ["qualification_package_mismatch", "qualification_archive_changed", "qualification_sbom_changed"]);
});

test("admission takes package labels from the shared release checks module and never imports the release set script", async () => {
  const source = await readFile(MODULE_URL, "utf8");
  assert.match(source, /^import \{[^}]*\bRELEASE_PACKAGE_LABELS\b[^}]*\} from "\.\/release-checks\.mjs";$/m);
  assert.doesNotMatch(source, /from "[^"]*verify-release-set[^"]*"|import\("[^"]*verify-release-set/);
  for (const name of NAMES) {
    for (const label of [RELEASE_PACKAGE_LABELS[name], RELEASE_PACKAGE_LABELS[name === CORE ? HOST : CORE]]) {
      const inputs = admissionFixture({ edit: (pieces) => { pieces.sboms[name].metadata.component.name = `sbom-${label}`; } });
      await assertAdmissionRefused(inputs, ["qualification_sbom_changed"], `${name} rooted at sbom-${label}`);
    }
  }
});

test("an SBOM provenance digest that differs from the actual file is refused even when the manifest digest matches the file", async () => {
  const inputs = admissionFixture({ tamper: (set) => { set.provenance.packages[CORE].sbomSha256 = hex("TEST-other sbom"); } });
  assert.equal(inputs.manifest.packages[0].sbomSha256, sha256Hex(inputs.sbomFiles[CORE]));
  await assertAdmissionRefused(inputs, ["qualification_sbom_changed"]);
});

test("a wrong or absent SBOM subject SHA-512 is refused when all three file digests are correct", async () => {
  const cases = {
    "another SHA-512": (subject) => { subject.hashes[0].content = sha512Hex("TEST-other archive"); },
    "no hashes": (subject) => { delete subject.hashes; },
    "a second SHA-512": (subject) => { subject.hashes.push({ alg: "SHA-512", content: subject.hashes[0].content }); },
  };
  for (const [label, change] of Object.entries(cases)) {
    const inputs = admissionFixture({ edit: (pieces) => change(pieces.sboms[CORE].metadata.component) });
    assert.equal(inputs.provenance.packages[CORE].sbomSha256, sha256Hex(inputs.sbomFiles[CORE]), label);
    await assertAdmissionRefused(inputs, ["qualification_sbom_changed"], label);
  }
  // A provenance subject digest of other bytes, beside an SBOM that does carry the archive's SHA-512.
  const recorded = admissionFixture({ tamper: (set) => { set.provenance.packages[CORE].sbomSubjectSha512 = sha512Hex("TEST-other archive"); } });
  await assertAdmissionRefused(recorded, ["qualification_sbom_changed"], "another recorded subject digest");
});

test("an SBOM whose subject has another name or version, or whose root is npm's synthetic consumer, is refused when the file digests are coherent", async () => {
  const cases = {
    "subject name": (sbom) => { sbom.metadata.component.name = "TEST-other-package"; },
    "subject version": (sbom) => { sbom.metadata.component.version = "0.1.0-alpha.99"; },
    "synthetic consumer root": (sbom) => {
      sbom.components.push(sbom.metadata.component);
      sbom.metadata.component = { type: "library", name: `sbom-${RELEASE_PACKAGE_LABELS[HOST]}`, version: sbom.metadata.component.version };
    },
  };
  for (const [label, change] of Object.entries(cases)) {
    await assertAdmissionRefused(admissionFixture({ edit: (pieces) => change(pieces.sboms[HOST]) }), ["qualification_sbom_changed"], label);
  }
});

test("a manifest node record digest changed together with its bindings is refused against the unchanged signed record, and the file, envelope and payload digests differ", async () => {
  const world = await releaseReaderWorld();
  const { expectedNode } = world.node;
  const fileDigest = sha256Hex(RECORD_BYTES), envelopeDigest = sha256Hex(canonicalize(JSON.parse(Buffer.from(RECORD_BYTES).toString("utf8"))));
  assert.notEqual(fileDigest, expectedNode.recordSha256);
  assert.notEqual(envelopeDigest, expectedNode.recordSha256);
  for (const recordSha256 of new Set([fileDigest, envelopeDigest])) {
    const inputs = admissionFixture({ edit: (pieces) => { pieces.manifest.node = { ...expectedNode, recordSha256 }; } });
    assert.ok(inputs.manifest.results.every(({ record }) => record.bindings.nodeRecordSha256 === recordSha256));
    const result = await admit(inputs, { reader: { readNodeBuild: world.reader.readNodeBuild } });
    assert.deepEqual(result.codes, ["qualification_node_drift"]);
    assert.deepEqual(result.causes.qualification_node_drift.detail, { fields: ["recordSha256"] });
  }
  const matching = admissionFixture({ edit: (pieces) => { pieces.manifest.node = { ...expectedNode }; } });
  assert.deepEqual(await admit(matching, { reader: { readNodeBuild: world.reader.readNodeBuild } }), { ok: true });
});

test("the reviewed observer claim is the pinned public DID and no test DID equals it", async () => {
  assert.equal(RELEASE_OBSERVER_CLAIM, demosAgentClaimRef(REVIEWED_OBSERVER_ADDRESS));
  assert.equal(RELEASE_OBSERVER_CLAIM, "did:demos:agent:4401feab4dfc36e1166ad0dc1c4987dd0c728a57616fa496c25ca2a260651808");
  assert.notEqual(canonicalDemosAgentPublicKey(RELEASE_OBSERVER_CLAIM), null);
  const { sellerClaim } = await createReleaseNodeFixture();
  assert.notEqual(sellerClaim, RELEASE_OBSERVER_CLAIM);
  assert.ok(!RELEASE_OBSERVER_CLAIM.includes("TEST-"));
});

test("the zero-argument release node reader admits with the reviewed claim, the packaged signed record, the real owner and a verified observation", async (t) => {
  const node = await createReleaseNodeFixture();
  const urls = [];
  t.mock.method(globalThis, "fetch", (url, init) => { urls.push(String(url)); return node.fetchImpl(url, init); });
  t.mock.timers.enable({ apis: ["Date"], now: node.clock.now() });
  assert.deepEqual(await createReleaseNodeReader().readNodeBuild({ deadlineMs: 10_000 }), node.expectedNode);
  assert.deepEqual([...new Set(node.reads)].sort(), ["getBlockByNumber", "getNetworkInfo"]);
  const { payload } = JSON.parse(Buffer.from(RECORD_BYTES).toString("utf8"));
  assert.ok(urls.length > 0 && urls.every((url) => url.startsWith(payload.endpoint)), "every read went to the signed record's endpoint");
});

test("the release node reader built from the production ports admits one read and maps one refusal, closing the owner each time", async () => {
  const received = [];
  let otherVersion = false;
  const world = await releaseReaderWorld((real) => ({
    readQualificationObservation: (inputs) => { received.push(inputs); return real.readQualificationObservation(inputs); },
    fetchImpl: async (url, init) => {
      const response = await real.fetchImpl(url, init);
      if (!otherVersion || JSON.parse(init.body).params[0].message !== "getNetworkInfo") return response;
      const answer = await response.json();
      answer.response.nodeVersion.version = "TEST-0.0.1";
      return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
    },
  }));
  assert.deepEqual(await world.reader.readNodeBuild({ deadlineMs: 10_000 }), world.node.expectedNode);
  const [inputs] = received;
  for (const member of ["observer", "source", "currentLocal"]) assert.notEqual(typeof inputs[member]?.then, "function", `${member} is resolved`);
  otherVersion = true;
  const error = await rejection(world.reader.readNodeBuild({ deadlineMs: 10_000 }));
  assert.ok(error.cause instanceof OperationError);
  assert.equal(error.cause.code, "deployment_unqualified");
  assertRefusal(error, new Map(NODE_REFUSALS).get(error.cause.details));
  assert.equal(error.code, "qualification_node_drift");
  assert.deepEqual(world.doctors.map(({ closes }) => closes), [1, 1]);
});

test("a missing or changed packaged record file is refused with the mapped code before any owner is opened", async () => {
  const missing = refusal("node_build_unavailable");
  const absent = await releaseReaderWorld(() => ({ readPackagedDeploymentRecord: async () => { throw missing; } }));
  assertRefusal(await rejection(absent.reader.readNodeBuild({ deadlineMs: 10_000 })), "qualification_node_unavailable", missing);
  assert.equal(absent.doctors.length, 0);
  const changed = await releaseReaderWorld((real) => ({ readPackagedDeploymentRecord: async (options) => flipFirstByte(await real.readPackagedDeploymentRecord(options)) }));
  const error = await rejection(changed.reader.readNodeBuild({ deadlineMs: 10_000 }));
  assertRefusal(error, "qualification_node_unverified");
  assert.equal(error.cause.details, "node_build_unverified");
  assert.equal(changed.doctors.length, 0);
});

test("an empty or malformed observer claim given to the test seam is refused before any node read", async () => {
  const reviewedHex = RELEASE_OBSERVER_CLAIM.slice("did:demos:agent:".length);
  const claims = ["", undefined, `did:demos:agent:${reviewedHex.toUpperCase()}`, `${RELEASE_OBSERVER_CLAIM};service=TEST`, `${RELEASE_OBSERVER_CLAIM}?service=TEST`, "TEST-not-a-did"];
  for (const sellerClaim of claims) {
    const { called, ports } = refusingPorts();
    assertRefusal(await rejection(createReleaseNodeReaderWithPorts({ ...ports, sellerClaim }).readNodeBuild({ deadlineMs: 10_000 })), "qualification_node_unavailable");
    assert.deepEqual(called, [], String(sellerClaim));
  }
});

test("a missing, empty, upper-case or short digest in the environment is refused with its own code", async () => {
  // The manifest text is not a valid manifest, so a digest form that reached validation would give a manifest code instead.
  const text = "{}", digest = sha256Hex(Buffer.from(text, "utf8"));
  const environment = (input, reviewed) => Object.fromEntries(Object.entries({ DACS_QUALIFICATION_MANIFEST: text,
    DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: input, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: reviewed }).filter(([, value]) => value !== undefined));
  const cases = [
    ["input absent", environment(undefined, digest), "qualification_manifest_digest_missing"],
    ["reviewed absent", environment(digest, undefined), "qualification_manifest_digest_missing"],
    ["input empty", environment("", digest), "qualification_manifest_digest_missing"],
    ["reviewed empty", environment(digest, ""), "qualification_manifest_digest_missing"],
    ["input short", environment(digest.slice(1), digest), "qualification_manifest_digest_mismatch"],
    ["reviewed upper-case", environment(digest, digest.toUpperCase()), "qualification_manifest_digest_mismatch"],
    ["both upper-case", environment(digest.toUpperCase(), digest.toUpperCase()), "qualification_manifest_digest_mismatch"],
    ["input with a space", environment(` ${digest}`, digest), "qualification_manifest_digest_mismatch"],
  ];
  for (const [label, env, code] of cases) {
    const error = await rejection(readAdmittedManifestFromEnvironment(env));
    assert.ok(error instanceof QualificationManifestError, label);
    assert.equal(error.code, code, label);
  }
  assertRefusal(await rejection(readAdmittedManifestFromEnvironment(environment(digest, digest))), "manifest_malformed");
});

test("the signed-record node transport answers only the block and network info reads", async () => {
  const node = await createReleaseNodeFixture();
  const call = async (message, data = {}) => (await node.fetchImpl("https://node.example.invalid/", { method: "POST",
    body: JSON.stringify({ method: "nodeCall", params: [{ message, data }] }) })).json();
  assert.equal((await call("getBlockByNumber", { blockNumber: 0 })).response.hash, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  assert.equal((await call("getBlockByNumber", { blockNumber: 7 })).response.content.previousHash, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  assert.equal((await call("getNetworkInfo")).response.nodeVersion.version, node.expectedNode.version);
  await assert.rejects(call("getAddressNonce"), /^Error: TEST-unscripted-node-read:getAddressNonce$/);
  assert.deepEqual(node.reads, ["getBlockByNumber", "getBlockByNumber", "getNetworkInfo", "getAddressNonce"]);
  const { payload } = JSON.parse(Buffer.from(RECORD_BYTES).toString("utf8"));
  assert.equal(node.expectedNode.recordSha256, sha256Hex(canonicalize(payload)));
  assert.equal(node.clock.now(), payload.observedAt + 60_000);
});

test("no matching or two matching reviewed builds are refused, and the pin holds only the matching entry's own fields", async () => {
  const [entry] = qualification.QUALIFIED_NODE_BUILDS;
  for (const [label, builds] of [["none", []], ["two", [entry, { ...entry }]]]) {
    const pins = [];
    const world = await releaseReaderWorld(() => ({ builds, assertReleaseQualification: (_observation, pin) => { pins.push(pin); } }));
    assertRefusal(await rejection(world.reader.readNodeBuild({ deadlineMs: 10_000 })), "qualification_node_unverified");
    assert.deepEqual(pins, [], label);
  }
  const pins = [];
  const other = { ...entry, artifactSha256: hex("TEST-other build") };
  const world = await releaseReaderWorld((real) => ({ builds: [other, entry], assertReleaseQualification: (observation, pin, options) => {
    pins.push(pin);
    return real.assertReleaseQualification(observation, pin, options);
  } }));
  assert.deepEqual(await world.reader.readNodeBuild({ deadlineMs: 10_000 }), world.node.expectedNode);
  assert.equal(pins.length, 1);
  assert.deepEqual(Object.keys(pins[0]).sort(), ["artifactSha256", "chainIdentity", "commit", "dirty", "qualifiedOperations", "reportedVersion"]);
  assert.deepEqual(pins[0], { commit: entry.commit, artifactSha256: entry.artifactSha256, dirty: entry.dirty, reportedVersion: entry.reportedVersion,
    chainIdentity: entry.chainIdentity, qualifiedOperations: entry.qualifiedOperations });
});

test("a release set whose provenance names another schema, another admission mode, an unclean source or another package order is refused before any node read", async () => {
  const cases = [
    ["schema", { edit: (pieces) => { pieces.provenance.schema = "dacs-release-set/v2"; } }, "qualification_source_mismatch"],
    ["admission", { edit: (pieces) => { pieces.provenance.admission = "preparation"; } }, "qualification_source_mismatch"],
    ["unclean source", { edit: (pieces) => { pieces.provenance.source.clean = false; } }, "qualification_source_mismatch"],
    ["order", { edit: (pieces) => { pieces.provenance.order.reverse(); } }, "qualification_package_mismatch"],
    ["package keys", { tamper: (set) => { set.provenance.packages = Object.fromEntries(Object.entries(set.provenance.packages).reverse()); } }, "qualification_package_mismatch"],
  ];
  for (const [label, options, code] of cases) await assertAdmissionRefused(admissionFixture(options), [code], label);
});
