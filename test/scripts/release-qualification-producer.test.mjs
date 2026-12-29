import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { QUALIFIED_NODE_BUILDS } from "../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs";
import { readNodeQualificationRecord } from "../../scripts/node-qualification-record.mjs";
import * as publisherModule from "../../scripts/produce-qualification-manifest.mjs";
import {
  PLUGIN_NAMES, PLUGIN_PACKAGE_MAX_BYTES, QualificationEvidenceError, RESULT_RECORD_MAX_BYTES, createEvidencePublisher, nodeEvidenceFs, publishRunRecord,
  resolveQualificationContext,
} from "../../scripts/produce-qualification-manifest.mjs";
import {
  CONSUME_RECEIPT_LOCK_MAX_BYTES, QUALIFICATION_GRAPH_NAMES, QUALIFICATION_MANIFEST_MAX_BYTES, REQUIRED_QUALIFICATION_RESULTS, dependencyGraphIdentity,
  validateQualificationManifest,
} from "../../scripts/qualification-manifest.mjs";
import {
  produceQualificationManifest, produceQualificationManifestForTests, qualificationGraphIdentities, readFrozenIdentities, readStrictProvenance, recordBindings,
} from "../../scripts/qualification-producer.mjs";
import {
  kindOfResultFile, parseResultRecord, readNoFollowEvidence, readResultRecords, resultFileName,
} from "../../scripts/qualification-result-records.mjs";
import { publishTestRunFile, recheckTestRunRecord } from "../../scripts/qualification-test-run-files.mjs";
import { packages } from "../../scripts/release-checks.mjs";
import { main } from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { hasHooks, manifestRefusal, signedSet } from "./fixtures/observed-command.fixture.mjs";
import { frozenSet, lockWith, REQUIRED_TEST_RUN_CHECK, strictProvenance, testRunReport, testRunSuite } from "./fixtures/qualification-fixtures.mjs";

const run = promisify(execFile);
const moduleUrl = pathToFileURL(join(import.meta.dirname, "../../scripts/produce-qualification-manifest.mjs")).href;

const PARENT = "/work";
const EVIDENCE = "/work/evidence";
const INDEX = "/work/evidence/index";
const MANIFESTS = "/work/evidence/manifests";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const contentA = sha256("content a");
const contentB = sha256("content b");
const indexName = (id) => `${sha256(id)}.json`;
const indexBytes = (id, contentSha256) => Buffer.from(JSON.stringify({ id, contentSha256 }));

const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
function realEvidenceDirectory() {
  const parent = mkdtempSync(join(tmpdir(), "dacs-evidence-"));
  scratch.push(parent);
  return join(parent, "evidence");
}

function modelWithParent() {
  const model = createEvidenceFsModel();
  model.seedDirectory(PARENT);
  return model;
}
const publisherOn = (model, invocation) => createEvidencePublisher(model.fs, invocation);

async function modelWithDirectories() {
  const model = modelWithParent();
  await publisherOn(model, "setup").ensureDirectories(EVIDENCE);
  model.operations.length = 0;
  return model;
}

// After power loss a staging name whose removal was never synchronized can come back; it is a
// harmless leftover, so the checks look at final names only.
const finalNames = (model, directory) => model.listVisible(directory).filter((name) => !name.startsWith(".staging-"));

async function refusal(promise) {
  try { await promise; } catch (error) { return error; }
  return assert.fail("expected the call to refuse");
}

function assertRefusal(error, code, cause) {
  assert.ok(error instanceof QualificationEvidenceError, `expected QualificationEvidenceError, got ${error}`);
  assert.equal(error.code, code);
  if (cause !== undefined) assert.equal(error.cause, cause);
}

test("an index association is stored as one file per id named by the sha256 of the id", async () => {
  const model = await modelWithDirectories();
  const result = await publisherOn(model, "one").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  assert.equal(result.outcome, "created");
  assert.deepEqual(model.listVisible(INDEX), [indexName("result-id")]);
  assert.deepEqual(JSON.parse(model.read(`${INDEX}/${indexName("result-id")}`)), { id: "result-id", contentSha256: contentA });
});

test("an entry is written to a staging file, synchronized, linked, the directory synchronized, then the staging file removed", async () => {
  const model = await modelWithDirectories();
  const result = await publisherOn(model, "invocation-a").publishExclusive(INDEX, "entry.json", Buffer.from("entry bytes"));
  const staging = `${INDEX}/.staging-invocation-a-0`;
  assert.equal(result.outcome, "created");
  assert.deepEqual(model.operations.map(({ operation, path }) => `${operation} ${path}`), [
    `open ${staging}`, `write ${staging}`, `fsync ${staging}`, `link ${INDEX}/entry.json`,
    `open ${INDEX}`, `fsync ${INDEX}`, `unlink ${staging}`,
  ]);
  assert.equal(model.operations.find(({ operation }) => operation === "open").flags, "wx");
  assert.equal(model.operations.find(({ operation }) => operation === "link").existing, staging);
  assert.deepEqual(model.listVisible(INDEX), ["entry.json"]);
});

test("publishing the same association again is an idempotent repeat", async () => {
  const model = await modelWithDirectories();
  const first = await publisherOn(model, "one").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  const second = await publisherOn(model, "two").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  assert.equal(first.outcome, "created");
  assert.equal(second.outcome, "identical");
  assert.deepEqual(model.listVisible(INDEX), [indexName("result-id")]);
});

test("a second content under an existing result id is refused, also by a fresh producer process", async () => {
  const evidence = realEvidenceDirectory();
  const first = createEvidencePublisher(nodeEvidenceFs, "first");
  await first.ensureDirectories(evidence);
  await first.publishIndexAssociation(evidence, "result-id", contentA);
  const entryPath = join(evidence, "index", indexName("result-id"));
  const before = readFileSync(entryPath);

  const childSource = [
    "const [moduleUrl, evidence, id, contentSha256] = process.argv.slice(1);",
    "const { createEvidencePublisher, nodeEvidenceFs } = await import(moduleUrl);",
    "const publisher = createEvidencePublisher(nodeEvidenceFs);",
    "await publisher.ensureDirectories(evidence);",
    "try { console.log((await publisher.publishIndexAssociation(evidence, id, contentSha256)).outcome); }",
    "catch (error) { console.log(error.code ?? error.message); }",
  ].join("\n");
  const child = (contentSha256) => run(process.execPath, ["--input-type=module", "-e", childSource, moduleUrl, evidence, "result-id", contentSha256]);

  assert.equal((await child(contentB)).stdout.trim(), "result_content_changed");
  assert.deepEqual(readFileSync(entryPath), before);
  assert.equal((await child(contentA)).stdout.trim(), "identical");
});

test("two producers racing with conflicting content for one id: exactly one association wins, the other refuses, and no manifest admits the replacement", async () => {
  const evidence = realEvidenceDirectory();
  const producers = [
    { publisher: createEvidencePublisher(nodeEvidenceFs, "racer-a"), contentSha256: contentA },
    { publisher: createEvidencePublisher(nodeEvidenceFs, "racer-b"), contentSha256: contentB },
  ];
  await Promise.all(producers.map(({ publisher }) => publisher.ensureDirectories(evidence)));

  const outcomes = await Promise.allSettled(producers.map(async ({ publisher, contentSha256 }) => {
    await publisher.publishIndexAssociation(evidence, "result-id", contentSha256);
    await publisher.publishExclusive(join(evidence, "manifests"), `${contentSha256}.json`, Buffer.from(contentSha256));
  }));

  const winners = outcomes.flatMap((outcome, position) => outcome.status === "fulfilled" ? [position] : []);
  const losers = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assertRefusal(losers[0], "result_content_changed");
  const winning = producers[winners[0]].contentSha256;
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "index", indexName("result-id")))), { id: "result-id", contentSha256: winning });
  assert.deepEqual(readdirSync(join(evidence, "manifests")), [`${winning}.json`]);
});

test("different content under an existing name is reported and the existing entry is left as it was", async () => {
  const model = await modelWithDirectories();
  await publisherOn(model, "one").publishExclusive(MANIFESTS, "entry.json", Buffer.from("first bytes"));
  const result = await publisherOn(model, "two").publishExclusive(MANIFESTS, "entry.json", Buffer.from("other bytes"));
  assert.equal(result.outcome, "different");
  assert.equal(model.read(`${MANIFESTS}/entry.json`).toString(), "first bytes");
  assert.deepEqual(model.listVisible(MANIFESTS), ["entry.json"]);
});

test("an existing entry is read with a limit one byte above the new entry's size", async () => {
  const model = await modelWithDirectories();
  model.seedFile(`${MANIFESTS}/entry.json`, Buffer.alloc(1024 * 1024, 0x61));
  const bytes = Buffer.from("new bytes");
  const result = await publisherOn(model, "one").publishExclusive(MANIFESTS, "entry.json", bytes);
  assert.equal(result.outcome, "different");
  assert.equal(model.operations.find(({ operation }) => operation === "readFile").limit, bytes.length + 1);
});

test("an index entry that is not this producer's own shape refuses with evidence_write_failed and is left in place", async () => {
  const model = await modelWithDirectories();
  const entry = `${INDEX}/${indexName("result-id")}`;
  model.seedFile(entry, Buffer.from("not json at all"));
  const error = await refusal(publisherOn(model, "one").publishIndexAssociation(EVIDENCE, "result-id", contentA));
  assertRefusal(error, "evidence_write_failed");
  assert.equal(model.read(entry).toString(), "not json at all");
});

test("an identical entry that another producer linked and has not synchronized is synchronized by this producer before it returns", async () => {
  const model = await modelWithDirectories();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached;
  const atPause = new Promise((resolve) => { reached = resolve; });
  model.intercept = async (operation, path, details) => {
    if (operation === "open" && path === INDEX && details.flags === "r" && model.operations.some((entry) => entry.operation === "link")) {
      model.intercept = undefined;
      reached();
      await gate;
    }
  };
  const producerA = publisherOn(model, "producer-a").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  await atPause;

  const second = await publisherOn(model, "producer-b").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  assert.equal(second.outcome, "identical");
  model.powerLoss();
  assert.deepEqual(finalNames(model, INDEX), [indexName("result-id")]);
  assert.deepEqual(JSON.parse(model.read(`${INDEX}/${indexName("result-id")}`)), { id: "result-id", contentSha256: contentA });
  release();
  producerA.catch(() => {});
});

test("a second producer started while the first is staging leaves the first's temporary untouched, and each invocation removes only its own temporaries", async () => {
  const model = await modelWithDirectories();
  model.seedFile(`${INDEX}/.staging-crashed-run-0`, Buffer.from("left by a crashed run"));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached;
  const atPause = new Promise((resolve) => { reached = resolve; });
  model.intercept = async (operation, path) => {
    if (operation === "fsync" && path.includes(".staging-first-")) { reached(); await gate; }
  };
  const first = publisherOn(model, "first").publishIndexAssociation(EVIDENCE, "first-id", contentA);
  await atPause;

  await publisherOn(model, "second").publishIndexAssociation(EVIDENCE, "second-id", contentB);
  assert.deepEqual(model.listVisible(INDEX), [".staging-crashed-run-0", ".staging-first-0", indexName("second-id")].sort());

  release();
  await first;
  assert.deepEqual(model.listVisible(INDEX), [".staging-crashed-run-0", indexName("first-id"), indexName("second-id")].sort());
  assert.equal(model.read(`${INDEX}/.staging-crashed-run-0`).toString(), "left by a crashed run");
  assert.ok(!model.operations.some(({ path, existing }) => path.includes("crashed-run") || existing?.includes("crashed-run")));
});

test("a failed publication removes its own temporary", async () => {
  const model = await modelWithDirectories();
  const injected = Object.assign(new Error("link refused"), { code: "EPERM" });
  model.intercept = (operation) => { if (operation === "link") throw injected; };
  await refusal(publisherOn(model, "one").publishExclusive(INDEX, "entry.json", Buffer.from("bytes")));
  assert.deepEqual(model.listVisible(INDEX), []);
});

test("an entry is refused with its cause when the staging file cannot be created, written, linked or the existing entry read", async () => {
  const injected = Object.assign(new Error("injected failure"), { code: "EIO" });
  const cases = [
    ["open", (operation, path, details) => operation === "open" && details.flags === "wx"],
    ["write", (operation) => operation === "write"],
    ["link", (operation) => operation === "link"],
  ];
  for (const [label, matches] of cases) {
    const model = await modelWithDirectories();
    model.intercept = (operation, path, details) => { if (matches(operation, path, details)) throw injected; };
    const error = await refusal(publisherOn(model, "one").publishExclusive(INDEX, "entry.json", Buffer.from("bytes")));
    assertRefusal(error, "evidence_write_failed", injected);
    assert.deepEqual(model.listVisible(INDEX), [], `nothing is published when ${label} fails`);
  }

  const model = await modelWithDirectories();
  model.seedFile(`${INDEX}/entry.json`, Buffer.from("bytes"));
  model.intercept = (operation) => { if (operation === "readFile") throw injected; };
  assertRefusal(await refusal(publisherOn(model, "one").publishExclusive(INDEX, "entry.json", Buffer.from("bytes"))), "evidence_write_failed", injected);
});

test("a directory that cannot be created refuses with evidence_write_failed and its cause", async () => {
  const model = modelWithParent();
  const injected = Object.assign(new Error("no space"), { code: "ENOSPC" });
  model.intercept = (operation) => { if (operation === "mkdir") throw injected; };
  assertRefusal(await refusal(publisherOn(model, "one").ensureDirectories(EVIDENCE)), "evidence_write_failed", injected);
});

test("a failed fsync on the staging file, the target directory or a parent refuses with evidence_sync_failed and its cause", async () => {
  const injected = Object.assign(new Error("fsync failed"), { code: "EIO" });
  const publishCases = [
    ["the staging file", (path) => path.includes(".staging-")],
    ["the target directory", (path) => path === INDEX],
  ];
  for (const [label, matches] of publishCases) {
    const model = await modelWithDirectories();
    model.intercept = (operation, path) => { if (operation === "fsync" && matches(path)) throw injected; };
    const error = await refusal(publisherOn(model, "one").publishIndexAssociation(EVIDENCE, "result-id", contentA));
    assertRefusal(error, "evidence_sync_failed", injected);
    assert.ok(!model.listVisible(INDEX).some((name) => name.startsWith(".staging-")), `own temporary removed when ${label} fails`);
  }

  const model = modelWithParent();
  model.intercept = (operation, path) => { if (operation === "fsync" && path === PARENT) throw injected; };
  assertRefusal(await refusal(publisherOn(model, "one").ensureDirectories(EVIDENCE)), "evidence_sync_failed", injected);
});

test("ensuring the evidence directories synchronizes each parent after creating the directory", async () => {
  const model = modelWithParent();
  await publisherOn(model, "one").ensureDirectories(EVIDENCE);
  const sequence = model.operations
    .filter(({ operation }) => operation === "mkdir" || operation === "fsync")
    .map(({ operation, path }) => `${operation} ${path}`);
  assert.deepEqual(sequence, [
    `mkdir ${EVIDENCE}`, `fsync ${PARENT}`,
    `mkdir ${INDEX}`, `fsync ${EVIDENCE}`,
    `mkdir ${MANIFESTS}`, `fsync ${EVIDENCE}`,
  ]);
});

test("power loss after creating a directory and before its parent sync never loses an entry published afterwards; a rerun synchronizes a directory an earlier run left unsynchronized", async () => {
  // The evidence, index and manifests directories each have a parent synchronization; die before each.
  for (const dyingSync of [1, 2, 3]) {
    const model = modelWithParent();
    let syncs = 0;
    model.intercept = (operation, path, details) => {
      if (operation === "open" && details.flags === "r" && ++syncs === dyingSync) throw model.kill();
    };
    await refusal(publisherOn(model, "earlier").ensureDirectories(EVIDENCE));
    model.restart();
    model.intercept = undefined;

    const rerun = publisherOn(model, "rerun");
    await rerun.ensureDirectories(EVIDENCE);
    await rerun.publishIndexAssociation(EVIDENCE, "result-id", contentA);
    model.powerLoss();
    assert.deepEqual(finalNames(model, INDEX), [indexName("result-id")], `died before parent sync ${dyingSync}`);
    assert.deepEqual(model.listVisible(EVIDENCE), ["index", "manifests"], `died before parent sync ${dyingSync}`);
  }
});

test("a restart after each publication cut leaves no partial entry and no replaced association, and the rerun completes", async () => {
  const expected = indexBytes("result-id", contentA);
  const entryPath = `${INDEX}/${indexName("result-id")}`;
  const counting = await modelWithDirectories();
  await publisherOn(counting, "count").publishIndexAssociation(EVIDENCE, "result-id", contentA);
  const operationCount = counting.operations.length;
  assert.ok(operationCount >= 7);

  for (let cut = 1; cut <= operationCount; cut += 1) {
    for (const lostPower of [false, true]) {
      const model = await modelWithDirectories();
      let seen = 0;
      model.intercept = () => { seen += 1; if (seen === cut) throw model.kill(); };
      // A kill during the last step (removing the temporary) does not fail the publication.
      await publisherOn(model, "crashed").publishIndexAssociation(EVIDENCE, "result-id", contentA).catch(() => {});
      if (lostPower) model.powerLoss(); else model.restart();
      model.intercept = undefined;
      const label = `cut ${cut}, ${lostPower ? "power loss" : "process death"}`;

      const names = model.listVisible(INDEX);
      if (names.includes(indexName("result-id"))) assert.deepEqual(model.read(entryPath), expected, `${label}: no partial entry`);

      const rerun = await publisherOn(model, "rerun").publishIndexAssociation(EVIDENCE, "result-id", contentA);
      assert.ok(["created", "identical"].includes(rerun.outcome), label);
      assert.deepEqual(model.read(entryPath), expected, label);
      const other = await refusal(publisherOn(model, "other").publishIndexAssociation(EVIDENCE, "result-id", contentB));
      assertRefusal(other, "result_content_changed");
      assert.deepEqual(model.read(entryPath), expected, `${label}: association not replaced`);
    }
  }
});

test("the production file operations publish, refuse an existing name and read at most the given limit", async () => {
  const evidence = realEvidenceDirectory();
  const publisher = createEvidencePublisher(nodeEvidenceFs, "production");
  await publisher.ensureDirectories(evidence);
  await publisher.ensureDirectories(evidence);
  const directory = join(evidence, "manifests");

  assert.equal((await publisher.publishExclusive(directory, "entry.json", Buffer.from("first bytes"))).outcome, "created");
  assert.equal((await publisher.publishExclusive(directory, "entry.json", Buffer.from("first bytes"))).outcome, "identical");
  assert.equal((await publisher.publishExclusive(directory, "entry.json", Buffer.from("other bytes"))).outcome, "different");
  assert.equal(readFileSync(join(directory, "entry.json"), "utf8"), "first bytes");
  assert.deepEqual(readdirSync(directory), ["entry.json"]);

  writeFileSync(join(evidence, "large.bin"), Buffer.alloc(4096, 0x62));
  assert.equal((await nodeEvidenceFs.readFile(join(evidence, "large.bin"), 10)).length, 10);
  mkdirSync(join(evidence, "folder"));
  await assert.rejects(nodeEvidenceFs.readFile(join(evidence, "folder"), 10));
});

// The manifest producer over a frozen qualification set in the file-system model.
const RESULTS = `${EVIDENCE}/results`;
const RUNS = `${EVIDENCE}/runs`;
const PLUGIN_KINDS = PLUGIN_NAMES.map((plugin) => `plugin-regression:${plugin}`);
const TEST_RUN_KINDS = ["r1", "r2", ...PLUGIN_KINDS];
const WRITE_OPERATIONS = new Set(["mkdir", "write", "link", "unlink", "fsync"]);
const writesOf = (model) => model.operations.filter(({ operation, flags }) => WRITE_OPERATIONS.has(operation) || (operation === "open" && flags === "wx"));
const passingRecheck = async () => {};
const canonicalBytes = (value) => Buffer.from(canonicalize(value), "utf8");
const withGraphs = (record, graphs) => ({ ...record, bindings: { ...record.bindings, graphs } });
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
const admittedOf = (archives) => archives.map(({ name, version, integrity }) => ({ name, version, integrity }));

// A model holding a complete frozen set under /work, with its operation log cleared.
async function modelSet() {
  const model = createEvidenceFsModel();
  const set = await frozenSet({ model });
  model.operations.length = 0;
  return { model, set };
}

const produceInModel = (model, set, options = {}) =>
  produceQualificationManifestForTests(set, { fs: model.fs, invocationId: "producer", recheckTestRun: passingRecheck, ...options });

async function refusedWith(promise, code) {
  const error = await refusal(promise);
  assert.equal(error.code, code, error.message);
  return error;
}

// Expects the producer to refuse with `code` having written nothing.
async function producerRefuses(model, set, code, label = code) {
  model.operations.length = 0;
  const error = await refusedWith(produceInModel(model, set), code);
  assert.deepEqual(writesOf(model), [], `${label}: nothing is written`);
  return error;
}

// The validated manifest a producer published, after checking its returned digest and path name its bytes.
function publishedManifest(model, result) {
  const bytes = model.read(result.manifestPath);
  assert.equal(sha256(bytes), result.manifestSha256);
  assert.equal(result.manifestPath, `${MANIFESTS}/${result.manifestSha256}.json`);
  return validateQualificationManifest(bytes);
}

// Every manifest that survived has an index association for each of its results.
function assertAssociated(model, manifest, label) {
  for (const { record, contentSha256 } of manifest.results) {
    assert.deepEqual(JSON.parse(model.read(`${INDEX}/${indexName(record.id)}`)), { id: record.id, contentSha256 }, label);
  }
}

for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
  test(`a ${kind} result that claims all nine graph identities is accepted and published`, async () => {
    const { model, set } = await modelSet();
    assert.deepEqual(Object.keys(set.records[kind].bindings.graphs), QUALIFICATION_GRAPH_NAMES);
    const result = await produceInModel(model, set);
    assert.equal(result.outcome, "created");
    const manifest = publishedManifest(model, result);
    assert.deepEqual(manifest.results.find(({ record }) => record.kind === kind).record, set.records[kind]);
  });

  test(`a ${kind} result with any one of the nine graph claims removed is refused before any write`, async () => {
    const { model, set } = await modelSet();
    const record = set.records[kind];
    for (const name of QUALIFICATION_GRAPH_NAMES) {
      set.writeResult(withGraphs(record, without(set.graphs, name)));
      await producerRefuses(model, set, "result_graph_incomplete", `without ${name}`);
    }
    if (PLUGIN_KINDS.includes(kind)) {
      const graph = `plugin:${kind.slice("plugin-regression:".length)}`;
      set.writeResult(withGraphs(record, { [graph]: set.graphs[graph] }));
      await producerRefuses(model, set, "result_graph_incomplete", "the one-name map");
      set.writeResult(withGraphs(record, { ...set.graphs, "plugin:other": set.graphs[graph] }));
      await producerRefuses(model, set, "result_graph_incomplete", "a tenth name");
    }
    set.writeResult(record);
    assert.equal((await produceInModel(model, set)).outcome, "created");
  });
}

test("a failed or missing required result refuses to produce", async () => {
  const cases = [
    ["result_not_passed", "a failed result", (model, set) => set.writeResult({ ...set.records.r2, status: "failed", cause: "two checks failed" })],
    ["result_missing", "a missing result", (model) => model.fs.unlink(`${RESULTS}/${resultFileName("two-process-run")}`)],
    ["result_entry_unexpected", "an extra file", (model, set) => set.writeFile(`${RESULTS}/extra.json`, Buffer.from("{}"))],
    ["result_entry_unexpected", "a percent-encoding alias", async (model, set) => {
      await model.fs.unlink(`${RESULTS}/${resultFileName("plugin-regression:stdio")}`);
      set.writeFile(`${RESULTS}/plugin-regression%3astdio.json`, canonicalBytes(set.records["plugin-regression:stdio"]));
    }],
    ["result_entry_unexpected", "a directory", (model) => model.seedDirectory(`${RESULTS}/nested`)],
    ["result_entry_unexpected", "a staging file", (model, set) => set.writeFile(`${RESULTS}/.staging-other-0`, Buffer.from("{}"))],
    ["result_kind_mismatch", "a record under another kind's name", (model, set) => set.writeFile(`${RESULTS}/${resultFileName("r1")}`, canonicalBytes(set.records.r2))],
  ];
  for (const [code, label, change] of cases) {
    const { model, set } = await modelSet();
    await change(model, set);
    await producerRefuses(model, set, code, label);
    const listings = model.operations.filter(({ operation }) => operation === "readdir").map(({ limit }) => limit);
    assert.deepEqual(listings, [REQUIRED_QUALIFICATION_RESULTS.length], label);
  }
});

test("plugin regression results must bind the adapter revisions and the exact five archive integrities", async () => {
  const { model, set } = await modelSet();
  const changes = {
    "a plugin revision": (bindings) => { bindings.pluginRevisions.stdio = createHash("sha1").update("other revision").digest("hex"); },
    "an archive integrity": (bindings) => { bindings.archives[2].integrity = `sha512-${createHash("sha512").update("other archive").digest("base64")}`; },
    "the source commit": (bindings) => { bindings.sourceCommit = createHash("sha1").update("other commit").digest("hex"); },
    "the node digest": (bindings) => { bindings.nodeRecordSha256 = sha256("other node evidence"); },
  };
  for (const kind of PLUGIN_KINDS) {
    for (const [label, change] of Object.entries(changes)) {
      const record = structuredClone(set.records[kind]);
      change(record.bindings);
      set.writeResult(record);
      await producerRefuses(model, set, "result_binding_mismatch", `${kind}: ${label}`);
      set.writeResult(set.records[kind]);
    }
  }
});

test("a result recorded under fixture authority cannot enter the manifest", async () => {
  const { model, set } = await modelSet();
  const rechecked = [];
  const fixtureRecords = [
    { ...set.records.r1, authority: "fixture" },
    { ...set.records.r1, authority: "fixture", status: "failed", cause: "a fixture run" },
    ...PLUGIN_NAMES.map((plugin) => withGraphs({ ...set.records[`plugin-regression:${plugin}`], authority: "fixture" }, { [`plugin:${plugin}`]: set.graphs[`plugin:${plugin}`] })),
  ];
  for (const record of fixtureRecords) {
    set.writeResult(record);
    model.operations.length = 0;
    await refusedWith(produceInModel(model, set, { recheckTestRun: async (kind) => { rechecked.push(kind); } }), "result_authority_refused");
    assert.deepEqual(writesOf(model), []);
    set.writeResult(set.records[record.kind]);
  }
  assert.deepEqual(rechecked, []);
});

test("each result check refuses across every result before the next check starts", async () => {
  const { model, set } = await modelSet();
  const last = REQUIRED_QUALIFICATION_RESULTS.at(-1);
  const otherCommit = createHash("sha1").update("other commit").digest("hex");
  // In check order. `kind` pins the result a defect can be put on; without one, the first result or the last is used.
  const checks = [
    { code: "result_authority_refused", defect: (record) => ({ ...record, authority: "fixture" }) },
    { code: "result_not_passed", defect: (record) => ({ ...record, status: "failed", cause: "a failed run" }) },
    { code: "result_scope_incomplete", kind: "two-process-run", defect: (record) => ({ ...record, skipped: 1 }) },
    { code: "result_graph_incomplete", defect: (record) => withGraphs(record, without(set.graphs, "consume:with-native")) },
    { code: "result_binding_mismatch", defect: (record) => ({ ...record, bindings: { ...record.bindings, sourceCommit: otherCommit } }) },
  ];
  for (const [earlier, first] of checks.entries()) {
    for (const second of checks.slice(earlier + 1)) {
      // The later check's defect sits on an earlier result than the earlier check's defect, which must still be found first.
      const laterKind = second.kind ?? "r1";
      const earlierKind = first.kind ?? last;
      set.writeResult(second.defect(set.records[laterKind]));
      set.writeResult(first.defect(set.records[earlierKind]));
      await producerRefuses(model, set, first.code, `${first.code} before ${second.code}`);
      set.writeResult(set.records[laterKind]);
      set.writeResult(set.records[earlierKind]);
    }
  }
  assert.equal((await produceInModel(model, set)).outcome, "created");
});

test("the producer refuses a manifest above the size limit", async () => {
  const { model, set } = await modelSet();
  const evidence = Array.from({ length: 16 }, (_, index) => ({ name: `${String(index).padStart(2, "0")}-${"e".repeat(120)}`, sha256: sha256(`evidence ${index}`) }));
  for (const record of Object.values(set.records)) set.writeResult({ ...record, evidence });
  const error = await producerRefuses(model, set, "manifest_oversized");
  assert.equal(error.name, "QualificationManifestError");
});

test("no package archive contains the producer or a manifest", () => {
  const policy = JSON.parse(readFileSync(join(import.meta.dirname, "../../scripts/release-policy.json"), "utf8"));
  assert.equal(policy.packages.length, 5);
  for (const { name, allow } of policy.packages) {
    for (const entry of allow) {
      assert.ok(!entry.startsWith("scripts/") && !/qualification-(producer|result-records|manifest)|manifests\//.test(entry), `${name} ships ${entry}`);
    }
  }
});

test("a result whose content changed while an advertised hash is kept is refused; the hash is computed from the bytes read, and a record carrying its own hash or pass field is refused", async () => {
  const { model, set } = await modelSet();
  const original = set.records.r1;
  for (const extra of [{ contentSha256: sha256("advertised") }, { hash: sha256("advertised") }, { passed: true }]) {
    set.writeResult({ ...original, ...extra });
    await producerRefuses(model, set, "manifest_malformed", Object.keys(extra)[0]);
  }
  set.writeResult(original);
  const first = await produceInModel(model, set);
  const staged = model.read(`${RESULTS}/${resultFileName("r1")}`);
  assert.equal(parseResultRecord(staged).contentSha256, sha256(staged));
  assert.equal(publishedManifest(model, first).results.find(({ record }) => record.kind === "r1").contentSha256, sha256(staged));

  set.writeResult({ ...original, evidence: [{ name: "report", sha256: sha256("changed report") }] });
  await refusedWith(produceInModel(model, set, { invocationId: "changed" }), "result_content_changed");
  assert.deepEqual(finalNames(model, MANIFESTS), [`${first.manifestSha256}.json`]);
});

test("a restart after each publication cut (index temporary written; index linked before the directory fsync; manifest temporary written; manifest linked) leaves no partial manifest and no replaced association, and the rerun completes idempotently", async () => {
  const cuts = {
    "index temporary written": (operation, path) => operation === "fsync" && path.startsWith(`${INDEX}/.staging-`),
    "index linked before the directory fsync": (operation, path, details) => operation === "open" && path === INDEX && details.flags === "r",
    "manifest temporary written": (operation, path) => operation === "fsync" && path.startsWith(`${MANIFESTS}/.staging-`),
    "manifest linked": (operation, path, details) => operation === "open" && path === MANIFESTS && details.flags === "r",
  };
  for (const [label, isCut] of Object.entries(cuts)) {
    const { model, set } = await modelSet();
    model.intercept = (operation, path, details) => { if (isCut(operation, path, details)) throw model.kill(); };
    await refusal(produceInModel(model, set));
    model.intercept = undefined;
    model.powerLoss();
    for (const name of finalNames(model, MANIFESTS)) validateQualificationManifest(model.read(`${MANIFESTS}/${name}`));

    const rerun = await produceInModel(model, set, { invocationId: "rerun" });
    assertAssociated(model, publishedManifest(model, rerun), label);
    assert.deepEqual(await produceInModel(model, set, { invocationId: "repeat" }), { ...rerun, outcome: "identical" }, label);
  }
});

test("the manifest records each SBOM digest and each recorded graph identity from the frozen evidence; a result bound to another graph is refused", async () => {
  const { model, set } = await modelSet();
  const provenance = strictProvenance();
  const manifest = publishedManifest(model, await produceInModel(model, set));
  assert.deepEqual(manifest.packages.map(({ name, sbomSha256 }) => [name, sbomSha256]), packages.map(({ name }) => [name, provenance.packages[name].sbomSha256]));
  for (const { name } of packages) assert.equal(manifest.dependencyGraphs[`sbom:${name}`], provenance.packages[name].sbomGraph);
  assert.deepEqual(manifest.dependencyGraphs, set.graphs);

  const other = await modelSet();
  other.set.writeResult(withGraphs(other.set.records["empty-directory-install"], { ...other.set.graphs, "consume:with-native": sha256("another graph") }));
  await producerRefuses(other.model, other.set, "result_graph_incomplete");
});

test("a passed result that claims fewer than all nine graph names, or an unequal identity, is refused before any index write", async () => {
  const { model, set } = await modelSet();
  const variants = [
    ...QUALIFICATION_GRAPH_NAMES.map((name) => [`without ${name}`, without(set.graphs, name)]),
    ...QUALIFICATION_GRAPH_NAMES.map((name) => [`changed ${name}`, { ...set.graphs, [name]: sha256(`other ${name}`) }]),
    ["a tenth name", { ...set.graphs, "plugin:other": set.graphs["plugin:stdio"] }],
  ];
  for (const [label, graphs] of variants) {
    set.writeResult(withGraphs(set.records["two-process-run"], graphs));
    await producerRefuses(model, set, "result_graph_incomplete", label);
  }
});

test("an imports-only record, or one from a run that skipped any test, is refused as two-process-run evidence", async () => {
  const { model, set } = await modelSet();
  for (const change of [{ scope: "imports-only" }, { skipped: 1 }]) {
    set.writeResult({ ...set.records["two-process-run"], ...change });
    await producerRefuses(model, set, "result_scope_incomplete", Object.keys(change)[0]);
  }
});

test("producer A pauses after linking an index entry and before its directory fsync; producer B takes the identical-content branch, synchronizes the index directory and publishes a manifest; after power loss, every surviving manifest has its id association", async () => {
  const { model, set } = await modelSet();
  let resume, reached;
  const gate = new Promise((resolve) => { resume = resolve; });
  const paused = new Promise((resolve) => { reached = resolve; });
  model.intercept = async (operation, path, details) => {
    if (reached !== undefined && operation === "open" && path === INDEX && details.flags === "r") {
      reached();
      reached = undefined;
      await gate;
    }
  };
  const producerA = produceInModel(model, set, { invocationId: "a" });
  await paused;
  const resultB = await produceInModel(model, set, { invocationId: "b" });
  assert.ok(model.operations.some(({ operation, path }) => operation === "readFile" && path.startsWith(`${INDEX}/`)), "B compared an existing index entry");
  model.kill();
  resume();
  await refusal(producerA);
  model.intercept = undefined;
  model.powerLoss();

  assert.deepEqual(finalNames(model, MANIFESTS), [`${resultB.manifestSha256}.json`]);
  for (const name of finalNames(model, MANIFESTS)) assertAssociated(model, validateQualificationManifest(model.read(`${MANIFESTS}/${name}`)), name);
});

test("an existing content-addressed manifest is byte-compared and its directory synchronized before its digest is returned; different bytes under that name refuse with manifest_content_conflict", async () => {
  const { model, set } = await modelSet();
  const first = await produceInModel(model, set);
  model.operations.length = 0;
  assert.deepEqual(await produceInModel(model, set, { invocationId: "repeat" }), { ...first, outcome: "identical" });
  const steps = model.operations.map(({ operation, path }) => `${operation} ${path}`);
  const compared = steps.indexOf(`readFile ${first.manifestPath}`);
  const synchronized = steps.lastIndexOf(`fsync ${MANIFESTS}`);
  assert.ok(compared !== -1 && synchronized > compared, "compared, then synchronized");
  assert.ok(steps.lastIndexOf(`readFile ${first.manifestPath}`) > synchronized, "the digest is taken from a read after the sync");

  const other = await modelSet();
  const otherBytes = Buffer.from("other manifest bytes");
  other.set.writeFile(first.manifestPath, otherBytes);
  await refusedWith(produceInModel(other.model, other.set), "manifest_content_conflict");
  assert.deepEqual(other.model.read(first.manifestPath), otherBytes);
});

test("an fsync failure during manifest publication refuses with evidence_sync_failed and its cause, and returns no digest", async () => {
  for (const failing of [(path) => path.startsWith(`${MANIFESTS}/.staging-`), (path) => path === MANIFESTS]) {
    const { model, set } = await modelSet();
    const cause = Object.assign(new Error("disk failure"), { code: "EIO" });
    model.intercept = (operation, path) => { if (operation === "fsync" && failing(path)) throw cause; };
    assertRefusal(await refusal(produceInModel(model, set)), "evidence_sync_failed", cause);
  }
});

test("plugin candidate-install receipts with ordinary plugin dependencies produce the two plugin graph identities, and a plugin result bound to another graph is refused", async () => {
  const { model, set } = await modelSet();
  const manifest = publishedManifest(model, await produceInModel(model, set));
  for (const plugin of PLUGIN_NAMES) {
    const expected = dependencyGraphIdentity(lockWith([`${plugin}-transport`]), admittedOf(set.archives));
    assert.equal(manifest.dependencyGraphs[`plugin:${plugin}`], expected, plugin);
  }
  assert.notEqual(manifest.dependencyGraphs["plugin:http-mcp"], manifest.dependencyGraphs["plugin:stdio"]);

  const other = await modelSet();
  other.set.writeResult(withGraphs(other.set.records["plugin-regression:stdio"], { ...other.set.graphs, "plugin:stdio": other.set.graphs["plugin:http-mcp"] }));
  await producerRefuses(other.model, other.set, "result_graph_incomplete");

  const receipt = `${EVIDENCE}/graphs/plugin-http-mcp/package.json`;
  const faults = [
    ["evidence_unreadable", "no package.json", (faulty) => faulty.model.fs.unlink(receipt)],
    ["evidence_unsafe", "a linked package.json", (faulty) => faulty.model.symlink(receipt, `${EVIDENCE}/graphs/plugin-stdio/package.json`)],
    ["evidence_oversized", "an oversized package.json", (faulty) => faulty.set.writeFile(receipt, Buffer.alloc(PLUGIN_PACKAGE_MAX_BYTES + 1, 0x20))],
    ["graph_receipt_invalid", "a package.json that is not an object", (faulty) => faulty.set.writeFile(receipt, Buffer.from("[1]"))],
  ];
  for (const [code, label, change] of faults) {
    const faulty = await modelSet();
    await change(faulty);
    await producerRefuses(faulty.model, faulty.set, code, label);
  }
});

test("the qualification producer consumes only a bounded canonical live node record and hashes its accepted raw bytes", async () => {
  const { model, set } = await modelSet();
  const [build] = QUALIFIED_NODE_BUILDS;
  const raw = model.read(set.nodeRecordPath);
  const identities = await readFrozenIdentities(set, model.fs);
  assert.equal(identities.nodeRecord.sha256, sha256(raw));
  assert.equal(identities.node.recordSha256, identities.nodeRecord.record.liveProof.evidenceDigest);
  assert.equal(identities.node.buildIdentity, identities.nodeRecord.record.reviewedRebuildSha256);
  assert.equal(identities.node.buildIdentity, build.artifactSha256);
  assert.match(identities.node.buildIdentity, /^[0-9a-f]{64}$/);
  const result = await produceInModel(model, set);
  const manifest = publishedManifest(model, result);
  assert.deepEqual(manifest.node, identities.node);
  assert.ok(manifest.results.every(({ record }) => record.bindings.nodeRecordSha256 === identities.node.recordSha256));
  assert.equal(new Set([identities.nodeRecord.sha256, identities.node.recordSha256, result.manifestSha256]).size, 3);

  const changed = (change) => { const record = JSON.parse(raw); change(record); return canonicalBytes(record); };
  const faults = [
    ["fixture authority", (faulty) => faulty.set.writeFile(set.nodeRecordPath, changed((record) => { record.liveProof.authorityClass = "fixture"; }))],
    ["an extra key", (faulty) => faulty.set.writeFile(set.nodeRecordPath, changed((record) => { record.extra = 1; }))],
    ["a symbolic link", (faulty) => {
      faulty.set.writeFile(`${PARENT}/node-record-target.json`, raw);
      faulty.model.symlink(set.nodeRecordPath, `${PARENT}/node-record-target.json`);
    }],
    ["changed bytes", (faulty) => faulty.set.writeFile(set.nodeRecordPath, Buffer.from(JSON.stringify(JSON.parse(raw), null, 2)))],
    ["over-limit bytes", (faulty) => faulty.set.writeFile(set.nodeRecordPath, Buffer.alloc(4097, 0x20))],
  ];
  for (const [label, change] of faults) {
    const faulty = await modelSet();
    change(faulty);
    await producerRefuses(faulty.model, faulty.set, "node_record_invalid", label);
  }
  const replaced = await modelSet();
  const pause = replaced.model.pauseAfterRead(set.nodeRecordPath);
  const producing = produceInModel(replaced.model, replaced.set);
  await pause.reached;
  replaced.model.replaceLeaf(set.nodeRecordPath, raw);
  pause.resume();
  await refusedWith(producing, "node_record_invalid");
  assert.deepEqual(writesOf(replaced.model), []);
});

test("the frozen identity reader returns the node record from its single read", async () => {
  const { model, set } = await modelSet();
  const identities = await readFrozenIdentities(set, model.fs);
  const onNodeRecord = model.operations.filter(({ path }) => path === set.nodeRecordPath).map(({ operation }) => operation);
  assert.equal(onNodeRecord.filter((operation) => operation === "open").length, 1);
  assert.equal(onNodeRecord.filter((operation) => operation === "read").length, 1);
  assert.deepEqual(identities.nodeRecord, await readNodeQualificationRecord(set.nodeRecordPath, { fs: model.fs }));
  assert.deepEqual(identities.provenance, strictProvenance());
  const { provenance, source, toolchain, archives } = identities;
  assert.deepEqual(await readStrictProvenance(set.provenancePath, model.fs), { provenance, source, toolchain, archives });
});

test("the frozen identity reader refuses provenance that is not strict, not clean, incomplete, oversized or linked, and plugin revisions that are not exact", async () => {
  const { model, set } = await modelSet();
  const [{ name: first }] = packages;
  const variant = (change) => { const provenance = strictProvenance(); change(provenance); return Buffer.from(JSON.stringify(provenance)); };
  const faults = [
    ["provenance_not_strict", "a preparation set", variant((provenance) => { provenance.admission = "preparation"; })],
    ["provenance_not_strict", "an unclean source", variant((provenance) => { provenance.source.clean = false; })],
    ["provenance_not_strict", "a tracked diff", variant((provenance) => { provenance.source.trackedDiffSha256 = sha256("diff"); })],
    ["provenance_incomplete", "a missing package", variant((provenance) => { delete provenance.packages[first]; })],
    ["provenance_incomplete", "an extra package", variant((provenance) => { provenance.packages.extra = provenance.packages[first]; })],
    ["provenance_incomplete", "no SBOM digest", variant((provenance) => { delete provenance.packages[first].sbomSha256; })],
    ["provenance_incomplete", "no SBOM graph", variant((provenance) => { delete provenance.packages[first].sbomGraph; })],
    ["provenance_incomplete", "upper-case hex", variant((provenance) => { provenance.source.lockfileSha256 = provenance.source.lockfileSha256.toUpperCase(); })],
    ["provenance_incomplete", "a duplicate key", Buffer.from(JSON.stringify(strictProvenance()).replace('{"schema"', '{"schema":"x","schema"'))],
    ["provenance_incomplete", "a byte-order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), variant(() => {})])],
    ["evidence_oversized", "8 MiB and one byte", Buffer.alloc(8 * 1024 * 1024 + 1, 0x20)],
  ];
  for (const [code, label, bytes] of faults) {
    set.writeFile(set.provenancePath, bytes);
    await refusedWith(readStrictProvenance(set.provenancePath, model.fs), code).catch((error) => assert.fail(`${label}: ${error.message}`));
    await refusedWith(readFrozenIdentities(set, model.fs), code);
  }
  set.writeFile(`${PARENT}/provenance-target.json`, variant(() => {}));
  model.symlink(set.provenancePath, `${PARENT}/provenance-target.json`);
  await refusedWith(readFrozenIdentities(set, model.fs), "evidence_unsafe");

  set.writeFile(set.provenancePath, variant(() => {}));
  const revisions = set.pluginRevisions;
  const inexact = [{ ...revisions, stdio: revisions.stdio.slice(1) }, { ...revisions, stdio: revisions.stdio.toUpperCase() }, without(revisions, "stdio"), { ...revisions, extra: revisions.stdio }];
  for (const pluginRevisions of inexact) await refusedWith(readFrozenIdentities({ ...set, pluginRevisions }, model.fs), "plugin_revision_invalid");
  assert.deepEqual(writesOf(model), []);
});

test("the nine graph identities come from the provenance SBOM graphs, the two consume locks and the two plugin receipts", async () => {
  const { model, set } = await modelSet();
  const provenance = strictProvenance();
  const directories = { receiptsDirectory: set.receiptsDirectory, evidenceDirectory: set.evidenceDirectory };
  const graphs = await qualificationGraphIdentities({ provenance, ...directories }, model.fs);
  assert.deepEqual(Object.keys(graphs), QUALIFICATION_GRAPH_NAMES);
  const admitted = admittedOf(set.archives);
  assert.deepEqual(graphs, {
    ...Object.fromEntries(packages.map(({ name }) => [`sbom:${name}`, provenance.packages[name].sbomGraph])),
    "consume:without-native": dependencyGraphIdentity(lockWith([]), admitted),
    "consume:with-native": dependencyGraphIdentity(lockWith(["better-sqlite3"]), admitted),
    ...Object.fromEntries(PLUGIN_NAMES.map((plugin) => [`plugin:${plugin}`, dependencyGraphIdentity(lockWith([`${plugin}-transport`]), admitted)])),
  });
  delete provenance.packages[packages[0].name].sbomGraph;
  await refusedWith(qualificationGraphIdentities({ provenance, ...directories }, model.fs), "provenance_incomplete");
});

test("a missing, linked, oversized or malformed graph receipt refuses and nothing is written", async () => {
  const locks = [
    "/work/receipts/without-native/package-lock.json", "/work/receipts/with-native/package-lock.json",
    ...PLUGIN_NAMES.map((plugin) => `${EVIDENCE}/graphs/plugin-${plugin}/package-lock.json`),
  ];
  const faults = [
    ["evidence_unreadable", "missing", ({ model }, path) => model.fs.unlink(path)],
    ["evidence_unsafe", "linked", ({ model, set }, path) => {
      set.writeFile(`${PARENT}/lock-target.json`, model.read(path));
      model.symlink(path, `${PARENT}/lock-target.json`);
    }],
    ["evidence_oversized", "oversized", ({ set }, path) => set.writeFile(path, Buffer.alloc(CONSUME_RECEIPT_LOCK_MAX_BYTES + 1, 0x20))],
    ["graph_lock_malformed", "malformed", ({ set }, path) => set.writeFile(path, Buffer.from('{"packages":'))],
  ];
  for (const path of locks) {
    for (const [code, label, change] of faults) {
      const faulty = await modelSet();
      await change(faulty, path);
      await producerRefuses(faulty.model, faulty.set, code, `${label} ${path}`);
    }
  }
});

test("bindings carry the source commit, the five archive triples, the nine graphs, both revisions and the node payload digest", async () => {
  const { model, set } = await modelSet();
  const identities = await readFrozenIdentities(set, model.fs);
  const provenance = strictProvenance();
  const bindings = recordBindings(identities, set.graphs);
  assert.deepEqual(Object.keys(bindings), ["sourceCommit", "archives", "graphs", "pluginRevisions", "nodeRecordSha256"]);
  assert.deepEqual(bindings, {
    sourceCommit: provenance.source.commit,
    archives: packages.map(({ name }) => ({ name, version: provenance.version, integrity: provenance.packages[name].integrity })),
    graphs: set.graphs,
    pluginRevisions: set.pluginRevisions,
    nodeRecordSha256: identities.nodeRecord.record.liveProof.evidenceDigest,
  });
});

test("an operator file is read through one no-follow handle and refused when linked, replaced, changed or over its limit", async () => {
  const FILE = `${PARENT}/operator.json`;
  const LIMIT = 64;
  // A model holding FILE, whose `fs.open` counts opened and closed handles and keeps the last one.
  function setup(bytes = Buffer.from("operator bytes")) {
    const model = modelWithParent();
    model.seedFile(FILE, bytes);
    const counts = { opened: 0, closed: 0 };
    const fs = { ...model.fs, open: async (path, flags) => {
      const handle = await model.fs.open(path, flags);
      counts.opened += 1;
      counts.last = handle;
      return { ...handle, close: async () => { counts.closed += 1; } };
    } };
    return { model, fs, counts, path: FILE };
  }

  const accepted = setup(Buffer.alloc(LIMIT, 0x61));
  assert.equal((await readNoFollowEvidence(accepted.fs, FILE, LIMIT)).length, LIMIT);
  const opened = accepted.model.operations.find(({ operation }) => operation === "open");
  assert.equal(opened.flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
  assert.deepEqual([accepted.counts.opened, accepted.counts.closed], [1, 1]);

  const cases = [
    ["evidence_oversized", "one byte over the limit", () => setup(Buffer.alloc(LIMIT + 1, 0x61))],
    ["evidence_unsafe", "a symbolic link leaf", () => {
      const reader = setup();
      reader.model.seedFile(`${PARENT}/target.json`, Buffer.from("target"));
      reader.model.symlink(FILE, `${PARENT}/target.json`);
      return reader;
    }],
    ["evidence_unsafe", "a directory", () => { const reader = setup(); reader.model.seedDirectory(`${PARENT}/folder`); return { ...reader, path: `${PARENT}/folder` }; }],
    ["evidence_unreadable", "a missing file", () => ({ ...setup(), path: `${PARENT}/missing.json` })],
    ["evidence_unsafe", "an inode changed after lstat", () => {
      const reader = setup();
      reader.model.intercept = (operation) => { if (operation === "open") reader.model.replaceLeaf(FILE, Buffer.from("operator bytes")); };
      return reader;
    }],
    ["evidence_unsafe", "a size changed during the read", () => {
      const reader = setup();
      reader.model.intercept = (operation) => {
        if (operation !== "read") return;
        reader.counts.last.node.content = Buffer.from("operator bytes, now longer");
        reader.counts.last.node.mtimeMs += 1;
      };
      return reader;
    }],
  ];
  for (const [code, label, build] of cases) {
    const reader = build();
    await refusedWith(readNoFollowEvidence(reader.fs, reader.path, LIMIT), code).catch((error) => assert.fail(`${label}: ${error.message}`));
    assert.equal(reader.counts.closed, reader.counts.opened, `${label}: every handle closed`);
  }

  const replaced = setup();
  const pause = replaced.model.pauseAfterRead(FILE);
  const reading = readNoFollowEvidence(replaced.fs, FILE, LIMIT);
  await pause.reached;
  replaced.model.replaceLeaf(FILE, Buffer.from("operator bytes"));
  pause.resume();
  await refusedWith(reading, "evidence_unsafe");
  assert.deepEqual([replaced.counts.opened, replaced.counts.closed], [1, 1]);
});

// A model file system whose handles report a failing close for `target`, or for every file when `target` is undefined.
function closeFailingFs(model, closeError, target) {
  return { ...model.fs, open: async (path, flags) => {
    const handle = await model.fs.open(path, flags);
    if (target !== undefined && path !== target) return handle;
    return { ...handle, close: async () => { throw closeError; } };
  } };
}

const closeFailure = () => Object.assign(new Error("close failed"), { code: "EIO" });

test("a close failure after a good read is refused as evidence_unreadable with its cause", async () => {
  const FILE = `${PARENT}/operator.json`;
  const LIMIT = 64;
  const closeError = closeFailure();
  const model = modelWithParent();
  model.seedFile(FILE, Buffer.alloc(LIMIT, 0x61));
  const counts = { opened: 0, closed: 0 };
  const fs = { ...model.fs, open: async (path, flags) => {
    const handle = await model.fs.open(path, flags);
    counts.opened += 1;
    return { ...handle, close: async () => { counts.closed += 1; throw closeError; } };
  } };
  const error = await refusedWith(readNoFollowEvidence(fs, FILE, LIMIT), "evidence_unreadable");
  assert.equal(error.cause, closeError);
  assert.deepEqual([counts.opened, counts.closed], [1, 1]);
});

test("a close failure keeps the earlier refusal: over the limit, a read error or a change during the read", async () => {
  const FILE = `${PARENT}/operator.json`;
  const LIMIT = 64;
  const closeError = closeFailure();
  const readError = Object.assign(new Error("read failed"), { code: "EIO" });
  function build(bytes, intercept) {
    const model = modelWithParent();
    model.seedFile(FILE, bytes);
    const state = { opened: 0, closed: 0, last: undefined };
    const fs = { ...model.fs, open: async (path, flags) => {
      const handle = await model.fs.open(path, flags);
      state.opened += 1;
      state.last = handle;
      return { ...handle, close: async () => { state.closed += 1; throw closeError; } };
    } };
    if (intercept !== undefined) model.intercept = (operation) => intercept(operation, state);
    return { model, fs, state };
  }

  const oversized = build(Buffer.alloc(LIMIT + 1, 0x61));
  const over = await refusedWith(readNoFollowEvidence(oversized.fs, FILE, LIMIT), "evidence_oversized");
  assert.equal(over.cause, undefined);
  assert.deepEqual([oversized.state.opened, oversized.state.closed], [1, 1]);

  const failed = build(Buffer.from("operator bytes"), (operation) => { if (operation === "read") throw readError; });
  const readFailure = await refusedWith(readNoFollowEvidence(failed.fs, FILE, LIMIT), "evidence_unreadable");
  assert.equal(readFailure.cause, readError);
  assert.deepEqual([failed.state.opened, failed.state.closed], [1, 1]);

  const changed = build(Buffer.from("operator bytes"), (operation, state) => {
    if (operation !== "read") return;
    state.last.node.content = Buffer.from("operator bytes, now longer");
    state.last.node.mtimeMs += 1;
  });
  await refusedWith(readNoFollowEvidence(changed.fs, FILE, LIMIT), "evidence_unsafe");
  assert.deepEqual([changed.state.opened, changed.state.closed], [1, 1]);
});

test("a close failure while reading a staged result is refused as evidence_unreadable", async () => {
  const { model } = await modelSet();
  const closeError = closeFailure();
  const fs = closeFailingFs(model, closeError, `${RESULTS}/${resultFileName("r1")}`);
  const error = await refusedWith(readResultRecords(EVIDENCE, fs), "evidence_unreadable");
  assert.equal(error.cause, closeError);
});

test("a close failure while reading the provenance is refused as evidence_unreadable", async () => {
  const { model, set } = await modelSet();
  const closeError = closeFailure();
  const fs = closeFailingFs(model, closeError, set.provenancePath);
  const error = await refusedWith(readStrictProvenance(set.provenancePath, fs), "evidence_unreadable");
  assert.equal(error.cause, closeError);
});

test("a close failure on a consume or plugin receipt is refused as evidence_unreadable, not a malformed receipt", async () => {
  const { model, set } = await modelSet();
  const closeError = closeFailure();
  const provenance = strictProvenance();
  const graphInputs = { provenance, receiptsDirectory: set.receiptsDirectory, evidenceDirectory: EVIDENCE };
  const pluginManifest = `${EVIDENCE}/graphs/plugin-http-mcp/package.json`;
  const pluginError = await refusedWith(qualificationGraphIdentities(graphInputs, closeFailingFs(model, closeError, pluginManifest)), "evidence_unreadable");
  assert.equal(pluginError.cause, closeError);
  const pluginLock = `${EVIDENCE}/graphs/plugin-http-mcp/package-lock.json`;
  const pluginLockError = await refusedWith(qualificationGraphIdentities(graphInputs, closeFailingFs(model, closeError, pluginLock)), "evidence_unreadable");
  assert.equal(pluginLockError.cause, closeError);
  const consumeLock = `${set.receiptsDirectory}/without-native/package-lock.json`;
  const consumeError = await refusedWith(qualificationGraphIdentities(graphInputs, closeFailingFs(model, closeError, consumeLock)), "evidence_unreadable");
  assert.equal(consumeError.cause, closeError);
});

test("result file names map to kinds only in their exact canonical encoding", () => {
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) assert.equal(kindOfResultFile(resultFileName(kind)), kind);
  assert.equal(resultFileName("plugin-regression:stdio"), "plugin-regression%3Astdio.json");
  for (const name of ["plugin-regression%3astdio.json", "plugin-regression:stdio.json", "r1.json.tmp", "r1", "R1.json", ".staging-producer-0"]) {
    assert.equal(kindOfResultFile(name), undefined, name);
  }
});

test("the closed results directory is listed with a bound of one entry beyond the required count", async () => {
  const { model, set } = await modelSet();
  set.writeFile(`${RESULTS}/extra-a.json`, Buffer.from("{}"));
  set.writeFile(`${RESULTS}/extra-b.json`, Buffer.from("{}"));
  await refusedWith(readResultRecords(EVIDENCE, model.fs), "result_entry_unexpected");
  assert.deepEqual(model.operations.map(({ operation, limit }) => [operation, limit]), [["readdir", REQUIRED_QUALIFICATION_RESULTS.length]]);
});

test("the production directory listing stops after one entry beyond the limit", async () => {
  const directory = realEvidenceDirectory();
  mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 5; index += 1) writeFileSync(join(directory, `file-${index}`), "x");
  const names = await nodeEvidenceFs.readdir(directory, 2);
  assert.equal(names.length, 3);
  assert.ok(names.every((name) => name.startsWith("file-")));
});

test("the test-run re-check runs after the manifest validator admits the manifest and before any directory or index write", async () => {
  const { model, set } = await modelSet();
  const calls = [];
  const recheckTestRun = async (kind, record, evidenceDirectory, fs) => { calls.push({ kind, record, evidenceDirectory, fs, writes: writesOf(model).length }); };
  set.writeResult({ ...set.records.r1, passed: true });
  await refusedWith(produceInModel(model, set, { recheckTestRun }), "manifest_malformed");
  assert.deepEqual(calls, []);

  set.writeResult(set.records.r1);
  model.operations.length = 0;
  await produceInModel(model, set, { recheckTestRun });
  const inManifestOrder = TEST_RUN_KINDS.map((kind) => set.records[kind]).sort((one, other) => (one.id < other.id ? -1 : 1)).map(({ kind }) => kind);
  assert.deepEqual(calls.map(({ kind }) => kind), inManifestOrder);
  for (const call of calls) {
    assert.deepEqual(call.record, set.records[call.kind]);
    assert.equal(call.evidenceDirectory, EVIDENCE);
    assert.equal(call.fs, model.fs);
    assert.equal(call.writes, 0, `${call.kind} re-checked before any write`);
  }

  const refused = new Error("the report does not cover the suite");
  const other = await modelSet();
  await assert.rejects(produceInModel(other.model, other.set, { recheckTestRun: async () => { throw refused; } }), (error) => error === refused);
  assert.deepEqual(writesOf(other.model), []);
});

test("producer requires observed proof before any production association", async () => {
  const { model, set } = await modelSet();
  await retainCompleteRuns(model, set);
  let rechecked = 0;
  const hooks = [{}, { recheckTestRun: undefined }, { recheckTestRun: async () => { rechecked += 1; } }, { recheckTestRun: recheckTestRunRecord }];
  for (const hook of hooks) {
    const error = await refusedWith(produceQualificationManifest(set, { fs: model.fs, invocationId: "shipped", ...hook }), "test_run_unobserved");
    assert.equal(error.reason, "proof-missing");
    assert.deepEqual(writesOf(model), []);
  }
  assert.equal(rechecked, 0);
  assert.match(await manifestRefusal({ main, model, set }, "test_run_unobserved"), /proof-missing/);
});

test("producer refuses a bad proof signature or changed binding before any index association", async t => {
  if (!await hasHooks(t)) return;
  const { model, set, producer, assertReads } = await signedSet(t);
  const record = set.records.r2;
  const badSignature = structuredClone(record), entry = badSignature.evidence.find(({ name }) => name === "observed-run");
  const proof = JSON.parse(model.read(join(set.evidenceDirectory, "test-runs", `${entry.sha256}.json`)));
  const bytes = canonicalBytes({ ...proof, signature: (proof.signature.startsWith("A") ? "B" : "A") + proof.signature.slice(1) });
  entry.sha256 = sha256(bytes);
  set.writeFile(join(set.evidenceDirectory, "test-runs", `${entry.sha256}.json`), bytes);
  for (const [reason, changed] of [["proof-signature", badSignature], ["proof-binding", { ...record, id: "r2:other" }]]) {
    set.writeResult(changed);
    model.operations.length = 0;
    await assert.rejects(producer.produceQualificationManifest(set, { fs: model.fs }), { code: "test_run_unobserved", reason });
    assert.deepEqual(writesOf(model), []);
  }
  set.writeResult(record);
  model.operations.length = 0;
  await assert.rejects(producer.produceQualificationManifest(set, { fs: model.fs }), { code: "production_proof_required" });
  assertReads();
});

test("the public producer passes a signed observed production record through the proof check with its own filesystem", async t => {
  if (!await hasHooks(t)) return;
  const world = await signedSet(t), { model, set, producer, assertReads } = world;
  await assert.rejects(producer.produceQualificationManifest(set, { fs: model.fs, recheckTestRun: assert.fail }), { code: "production_proof_required" });
  assertReads();
  await manifestRefusal(world, "production_proof_required");
  assertReads();
});

test("the shipped producer refuses at the node record even when every test run is proven", async t => {
  if (!await hasHooks(t)) return;
  const world = await signedSet(t), { model, set, producer, recheckObservedTestRun, assertReads } = world;
  await assert.rejects(producer.produceQualificationManifest(set, { fs: model.fs, recheckTestRun: passingRecheck }),
    { code: "production_proof_required", message: /node record/ });
  assertReads();
  assert.match(await manifestRefusal(world, "production_proof_required"), /node record/);
  assertReads();
  const options = { fs: model.fs, invocationId: "signed", recheckTestRun: recheckObservedTestRun };
  const { outcome, manifestPath } = await producer.produceQualificationManifestForTests(set, options);
  assert.equal(outcome, "created");
  const { results } = validateQualificationManifest(model.read(manifestPath));
  for (const kind of TEST_RUN_KINDS) assert.deepEqual(results.find(({ record }) => record.kind === kind).record, set.records[kind]);
});

test("the test-only producer entry needs an injected file system, defaults its omitted re-check, and is not exported by the manifest command module", async () => {
  const { model, set } = await modelSet();
  for (const options of [undefined, {}, { fs: undefined }, { fs: nodeEvidenceFs }]) {
    await refusedWith(produceQualificationManifestForTests(set, options), "test_entry_requires_injected_fs");
  }
  assert.deepEqual(model.operations, []);
  for (const options of [{ fs: model.fs }, { fs: model.fs, recheckTestRun: undefined }]) {
    const error = await refusedWith(produceQualificationManifestForTests(set, options), "test_run_incomplete");
    assert.equal(error.reason, "retained-file-missing");
  }
  assert.deepEqual(writesOf(model), []);
  assert.equal(Object.hasOwn(publisherModule, "produceQualificationManifestForTests"), false);
});

const RUN_RECORD = { kind: "r1", id: "r1:run-7", status: "passed" };

test("a run record is published once under runs/<run-id>/ and an identical repeat is idempotent", async () => {
  const model = modelWithParent();
  const bytes = canonicalBytes(RUN_RECORD);
  const path = `${RUNS}/run-7/r1.json`;
  for (const outcome of ["created", "identical"]) {
    model.operations.length = 0;
    const result = await publishRunRecord(publisherOn(model, outcome), EVIDENCE, "run-7", RUN_RECORD);
    assert.deepEqual(result, { path, contentSha256: sha256(bytes), outcome });
    const synchronized = model.operations.filter(({ operation }) => operation === "fsync").map(({ path: synced }) => synced);
    for (const target of [PARENT, EVIDENCE, RUNS, `${RUNS}/run-7`, `${RUNS}/run-7/.staging-${outcome}-0`]) {
      assert.ok(synchronized.includes(target), `${outcome}: ${target} synchronized`);
    }
    model.powerLoss();
    assert.deepEqual(model.readDurable(path), bytes);
  }
});

test("a restart after a run-record publication cut (temporary written; linked before the directory fsync) leaves no partial record and the rerun completes", async () => {
  const path = `${RUNS}/run-7/r1.json`;
  const cuts = {
    "temporary written": (operation, target) => operation === "fsync" && target.startsWith(`${RUNS}/run-7/.staging-`),
    // Creating the run directory synchronizes its parent, so the first sync of the directory itself follows the link.
    "linked before the directory fsync": (operation, target, details) => operation === "open" && target === `${RUNS}/run-7` && details.flags === "r",
  };
  for (const [label, isCut] of Object.entries(cuts)) {
    const model = modelWithParent();
    model.intercept = (operation, target, details) => { if (isCut(operation, target, details)) throw model.kill(); };
    await refusal(publishRunRecord(publisherOn(model, "crashed"), EVIDENCE, "run-7", RUN_RECORD));
    model.intercept = undefined;
    model.powerLoss();
    if (finalNames(model, `${RUNS}/run-7`).includes("r1.json")) assert.deepEqual(model.read(path), canonicalBytes(RUN_RECORD), `${label}: no partial record`);
    const rerun = await publishRunRecord(publisherOn(model, "rerun"), EVIDENCE, "run-7", RUN_RECORD);
    assert.ok(["created", "identical"].includes(rerun.outcome), label);
    model.powerLoss();
    assert.deepEqual(model.readDurable(path), canonicalBytes(RUN_RECORD), label);
  }
});

test("a changed record under the same run id and kind refuses with run_record_conflict and keeps the first", async () => {
  const model = modelWithParent();
  await publishRunRecord(publisherOn(model, "first"), EVIDENCE, "run-7", RUN_RECORD);
  await refusedWith(publishRunRecord(publisherOn(model, "second"), EVIDENCE, "run-7", { ...RUN_RECORD, status: "failed" }), "run_record_conflict");
  assert.deepEqual(model.read(`${RUNS}/run-7/r1.json`), canonicalBytes(RUN_RECORD));
});

test("run ids outside 1 to 64 of letters, digits, dot, dash and underscore, and the ids . and .., are refused before any file operation", async () => {
  const model = modelWithParent();
  for (const runId of ["", "a".repeat(65), "run/7", "run 7", "run:7", ".", "..", 7, undefined]) {
    await refusedWith(publishRunRecord(publisherOn(model, "ids"), EVIDENCE, runId, RUN_RECORD), "run_id_invalid");
  }
  assert.deepEqual(model.operations, []);
  const longest = `A-z_0.${"9".repeat(58)}`;
  assert.equal((await publishRunRecord(publisherOn(model, "ids"), EVIDENCE, longest, RUN_RECORD)).path, `${RUNS}/${longest}/r1.json`);
});

test("a run record that is over the limit, not an object or without a string kind is refused before any file operation", async () => {
  const model = modelWithParent();
  const records = [
    { kind: "r1", padding: "x".repeat(RESULT_RECORD_MAX_BYTES) }, ["r1"], null, "r1", {}, { kind: 1 }, { kind: "" }, { kind: "k".repeat(65) }, { kind: "r1", count: 1n },
  ];
  for (const record of records) await refusedWith(publishRunRecord(publisherOn(model, "records"), EVIDENCE, "run-7", record), "run_record_invalid");
  assert.deepEqual(model.operations, []);
});

test("two publishers racing with different run record bytes: exactly one wins and the other refuses", async () => {
  const model = modelWithParent();
  let resume, reached;
  const gate = new Promise((resolve) => { resume = resolve; });
  const paused = new Promise((resolve) => { reached = resolve; });
  model.intercept = async (operation, path) => {
    if (reached !== undefined && operation === "link" && path === `${RUNS}/run-7/r1.json`) {
      reached();
      reached = undefined;
      await gate;
    }
  };
  const first = publishRunRecord(publisherOn(model, "a"), EVIDENCE, "run-7", RUN_RECORD);
  await paused;
  const second = await publishRunRecord(publisherOn(model, "b"), EVIDENCE, "run-7", { ...RUN_RECORD, status: "failed" });
  resume();
  await refusedWith(first, "run_record_conflict");
  assert.equal(second.outcome, "created");
  assert.deepEqual(model.read(second.path), canonicalBytes({ ...RUN_RECORD, status: "failed" }));
});

test("the release scripts form no static import cycle", () => {
  const scripts = join(import.meta.dirname, "../../scripts");
  const staticImports = (file) => [...readFileSync(join(scripts, file), "utf8").matchAll(/^(?:import|export)\s[^;]*?\bfrom\s+"([^"]+)";/gm)].map(([, specifier]) => specifier);
  assert.ok(staticImports("produce-qualification-manifest.mjs").every((specifier) => specifier.startsWith("node:")));
  const visiting = new Set(), visited = new Set();
  const visit = (file, path) => {
    assert.ok(!visiting.has(file), `static import cycle: ${[...path, file].join(" -> ")}`);
    if (visited.has(file)) return;
    visiting.add(file);
    for (const specifier of staticImports(file)) if (specifier.startsWith("./")) visit(specifier.slice(2), [...path, file]);
    visiting.delete(file);
    visited.add(file);
  };
  for (const file of ["produce-qualification-manifest.mjs", "qualification-result-records.mjs", "qualification-producer.mjs", "qualification-manifest.mjs"]) visit(file, []);
  assert.ok(visited.has("node-qualification-record.mjs"));
});

test("a result file that is malformed, has a duplicate key, starts with a byte-order mark or is not canonical is refused with result_record_invalid and nothing is written", async () => {
  const { model, set } = await modelSet();
  const canonical = canonicalBytes(set.records.r1);
  const faults = [
    ["malformed", Buffer.from('{"kind":'), true],
    ["a duplicate key", Buffer.concat([Buffer.from('{"kind":"r1",'), canonical.subarray(1)]), true],
    ["a byte-order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]), true],
    ["not canonical", Buffer.from(JSON.stringify(set.records.r1, null, 2)), false],
  ];
  for (const [label, bytes, fromCore] of faults) {
    set.writeFile(`${RESULTS}/${resultFileName("r1")}`, bytes);
    const read = await refusedWith(readResultRecords(EVIDENCE, model.fs), "result_record_invalid");
    assert.equal(read.cause?.name === "RawJsonAdmissionError", fromCore, `${label}: core cause`);
    const produced = await producerRefuses(model, set, "result_record_invalid", label);
    assert.equal(produced.cause?.name, read.cause?.name, label);
  }
});

test("a complete set of ten results each carrying all nine graph claims fits the manifest limit", async () => {
  const { model, set } = await modelSet();
  const run = set.records["two-process-run"];
  REQUIRED_QUALIFICATION_RESULTS.forEach((kind, index) => {
    if (kind !== run.kind) set.writeResult({ ...set.records[kind], id: `${String(index).padStart(2, "0")}${"x".repeat(126)}` });
  });
  const result = await produceInModel(model, set);
  const manifest = publishedManifest(model, result);
  assert.equal(manifest.results.length, 10);
  for (const { record } of manifest.results) {
    if (record.kind === run.kind) assert.equal(record.id, run.id);
    else assert.equal(record.id.length, 128);
    assert.equal(Object.keys(record.bindings.graphs).length, 9);
  }
  assert.ok(model.read(result.manifestPath).length <= QUALIFICATION_MANIFEST_MAX_BYTES);
});

test("a complete result set produces a manifest that the shared manifest validator admits, byte-identical on a second run", async () => {
  const { model, set } = await modelSet();
  const first = await produceInModel(model, set);
  assert.equal(first.outcome, "created");
  const bytes = model.read(first.manifestPath);
  const manifest = publishedManifest(model, first);
  assert.equal(canonicalize(manifest), bytes.toString("utf8"));
  assert.deepEqual(manifest.dependencyGraphs, set.graphs);
  assert.deepEqual(manifest.pluginRevisions, set.pluginRevisions);
  assert.deepEqual(manifest.packages.map(({ name, version, integrity }) => ({ name, version, integrity })), admittedOf(set.archives));
  const records = REQUIRED_QUALIFICATION_RESULTS.map((kind) => set.records[kind]).sort((one, other) => (one.id < other.id ? -1 : 1));
  assert.deepEqual(manifest.results.map(({ record }) => record), records);

  const second = await produceInModel(model, set, { invocationId: "second producer" });
  assert.deepEqual({ ...second, outcome: "identical" }, second);
  assert.equal(second.manifestSha256, first.manifestSha256);
  assert.equal(second.manifestPath, first.manifestPath);
  assert.deepEqual(model.read(second.manifestPath), bytes);
  assert.deepEqual(finalNames(model, MANIFESTS), [`${first.manifestSha256}.json`]);
});

test("the qualification context keeps given members, passes unknown members through unchanged and defaults the rest", () => {
  const runCommand = () => {};
  const nodePorts = { read() {} };
  const stdout = { write() {} };
  const given = { stdout, runCommand, nodePorts };
  const context = resolveQualificationContext(given);
  assert.notEqual(context, given);
  assert.deepEqual(Object.keys(given), ["stdout", "runCommand", "nodePorts"]);
  assert.equal(context.stdout, stdout);
  assert.equal(context.runCommand, runCommand);
  assert.equal(context.nodePorts, nodePorts);
  assert.equal(context.stderr, process.stderr);
  assert.equal(context.fs, nodeEvidenceFs);
  assert.equal(context.env, process.env);
  assert.ok(Number.isSafeInteger(context.now()));
  assert.equal(resolveQualificationContext({ now: () => 42 }).now(), 42);
  assert.equal(resolveQualificationContext().stdout, process.stdout);
});

const RETAINED = `${EVIDENCE}/test-runs`;
const RECHECK_OPTIONS = [["omitted", {}], ["undefined", { recheckTestRun: undefined }]];
const retainedReads = (model) => model.operations.filter(({ operation, path }) => operation === "readFile" && path.startsWith(`${RETAINED}/`));
const testRunKindsInManifestOrder = (set) =>
  TEST_RUN_KINDS.map((kind) => set.records[kind]).sort((one, other) => (one.id < other.id ? -1 : 1)).map(({ kind }) => kind);

// Retains a complete one-file suite and report (each kind's report its own bytes) for every test-run kind through the
// publisher, and points each staged result at them. Resolves the retained files by kind; the operation log is cleared.
async function retainCompleteRuns(model, set) {
  const publisher = createEvidencePublisher(model.fs, "retain");
  const retained = {};
  for (const kind of TEST_RUN_KINDS) {
    const tests = [{ ...REQUIRED_TEST_RUN_CHECK, outcome: "passed" }, { file: REQUIRED_TEST_RUN_CHECK.file, test: `not required in ${kind}`, outcome: "skipped" }];
    const suite = await publishTestRunFile(publisher, EVIDENCE, testRunSuite(kind), ".json");
    const report = await publishTestRunFile(publisher, EVIDENCE, testRunReport(tests), ".jsonl");
    set.records[kind] = { ...set.records[kind], testRun: { suiteSha256: suite.sha256, reportSha256: report.sha256, requiredChecks: 1, passedRequired: 1 } };
    set.writeResult(set.records[kind]);
    retained[kind] = { suite, report };
  }
  model.operations.length = 0;
  return retained;
}

const DEFAULT_RECHECK_FAULTS = [
  ["report changed after the record", async (model, set, retained) => model.seedFile(retained.r1.report.path, testRunReport()), "retained-file-digest-mismatch"],
  ["suite file that was removed", async (model, set, retained) => model.fs.unlink(retained.r1.suite.path), "retained-file-missing"],
  ["record whose counts were changed", async (model, set) => set.writeResult({ ...set.records.r1, testRun: { ...set.records.r1.testRun, requiredChecks: 2, passedRequired: 2 } }),
    "counts-mismatch"],
];

for (const [fault, change, reason] of DEFAULT_RECHECK_FAULTS) {
  for (const [how, option] of RECHECK_OPTIONS) {
    test(`the producer's default re-check refuses a ${fault} when the re-check option is ${how}, before any directory or index write`, async () => {
      const { model, set } = await modelSet();
      const retained = await retainCompleteRuns(model, set);
      await change(model, set, retained);
      model.operations.length = 0;
      const error = await refusedWith(produceQualificationManifestForTests(set, { fs: { ...model.fs }, invocationId: "producer", ...option }), "test_run_incomplete");
      assert.equal(error.reason, reason);
      assert.ok(retainedReads(model).length > 0, "the retained files were read through the given file system");
      assert.deepEqual(writesOf(model), []);
    });
  }
}

test("the producer's default re-check reads the retained files through the file system the producer was given", async () => {
  const { model, set } = await modelSet();
  const retained = await retainCompleteRuns(model, set);
  const [first, second] = testRunKindsInManifestOrder(set);
  model.seedFile(retained[second].report.path, testRunReport());
  const reads = [];
  const fs = { ...model.fs, readFile: (path, limit) => { reads.push(path); return model.fs.readFile(path, limit); } };
  const error = await refusedWith(produceQualificationManifestForTests(set, { fs, invocationId: "producer" }), "test_run_incomplete");
  assert.equal(error.reason, "retained-file-digest-mismatch");
  assert.deepEqual(reads.filter((path) => path.startsWith(`${RETAINED}/`)),
    [retained[first].suite.path, retained[first].report.path, retained[second].suite.path, retained[second].report.path]);
});

for (const [how, option] of RECHECK_OPTIONS) {
  test(`the shipped producer refuses an unsigned production test-run record with test_run_unobserved when the re-check option is ${how}`, async () => {
    const { model, set } = await modelSet();
    await retainCompleteRuns(model, set);
    const error = await refusedWith(produceQualificationManifest(set, { fs: model.fs, ...option }), "test_run_unobserved");
    assert.equal(error.reason, "proof-missing");
    assert.deepEqual(retainedReads(model), []);
    assert.deepEqual(writesOf(model), []);
  });
}

test("the shipped manifest command refuses an unsigned production test-run record before it reads a retained file", async () => {
  const { model, set } = await modelSet();
  await retainCompleteRuns(model, set);
  const stdout = [];
  const stderr = [];
  const revisions = PLUGIN_NAMES.flatMap((plugin) => ["--plugin-revision", `${plugin}=${set.pluginRevisions[plugin]}`]);
  const code = await main(["produce-manifest", "--evidence", set.evidenceDirectory, "--provenance", set.provenancePath, "--receipts", set.receiptsDirectory,
    "--node-record", set.nodeRecordPath, ...revisions], { fs: model.fs, stdout: { write: (text) => stdout.push(text) }, stderr: { write: (text) => stderr.push(text) } });
  assert.equal(code, 1);
  assert.deepEqual(stdout, []);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0], /^[^\n]*\n$/);
  const refused = JSON.parse(stderr[0]);
  assert.deepEqual(Object.keys(refused), ["code", "message"]);
  assert.equal(refused.code, "test_run_unobserved");
  assert.match(refused.message, /proof-missing/);
  assert.deepEqual(retainedReads(model), []);
  assert.deepEqual(writesOf(model), []);
});

test("a fixture result still cannot take production authority", async () => {
  const { model, set } = await modelSet();
  set.writeFile("/work/suite", testRunSuite("r1"));
  set.writeFile("/work/report", testRunReport());
  const argv = ["record-test-run", "--kind", "r1", "--run-id", "fixture", "--suite", "/work/suite",
    "--report", "/work/report", "--exit-code", "0", "--evidence", set.evidenceDirectory,
    "--node-record", set.nodeRecordPath, "--provenance", set.provenancePath, "--receipts", set.receiptsDirectory,
    ...PLUGIN_NAMES.flatMap(name => ["--plugin-revision", name + "=" + set.pluginRevisions[name]])];
  const stdout = [];
  assert.equal(await main(argv, { fs: model.fs, env: {}, execArgv: [], stdout: { write: text => stdout.push(text) },
    stderr: { write: assert.fail } }), 0);
  assert.equal(stdout.length, 1);
  const bytes = model.read(join(set.evidenceDirectory, "runs/fixture", resultFileName("r1")));
  model.seedFile(join(set.evidenceDirectory, "results", resultFileName("r1")), bytes);
  model.operations.length = 0;
  await assert.rejects(produceQualificationManifest(set, { fs: model.fs }), { code: "result_authority_refused" });
  assert.deepEqual(writesOf(model), []);
});

test("a link at the final name is refused, not read through as identical, and is left as it was", async () => {
  const evidence = realEvidenceDirectory();
  const publisher = createEvidencePublisher(nodeEvidenceFs, "linked");
  await publisher.ensureDirectories(evidence);
  const directory = join(evidence, "manifests");
  const target = join(evidence, "target.bin");
  const finalPath = join(directory, "entry.json");
  writeFileSync(target, "same bytes");
  symlinkSync(target, finalPath);

  const error = await refusal(publisher.publishExclusive(directory, "entry.json", Buffer.from("same bytes")));
  assertRefusal(error, "evidence_write_failed");
  assert.equal(error.cause?.code, "ELOOP");
  assert.ok(lstatSync(finalPath).isSymbolicLink());
  assert.equal(readFileSync(target, "utf8"), "same bytes");
  assert.deepEqual(readdirSync(directory), ["entry.json"]);
  await assert.rejects(nodeEvidenceFs.readFile(finalPath, 20, { noFollow: true }), { code: "ELOOP" });
});
