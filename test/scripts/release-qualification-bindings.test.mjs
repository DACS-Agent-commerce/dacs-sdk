import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { admitQualifiedRelease, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import { produceQualificationManifestForTests } from "../../scripts/qualification-producer.mjs";
import { validatePolicy } from "../../scripts/release-policy-rules.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet } from "./fixtures/qualification-fixtures.mjs";
import { admissionFixture } from "./helpers/release-admission-fixture.mjs";

const kind = "two-process-run";
const policy = JSON.parse(readFileSync(new URL("../../scripts/release-policy.json", import.meta.url)));
const reviewed = { seller: "seller-id", sellerOrigin: "https://seller.test" };
const bytes = value => Buffer.from(canonicalize(value));
const other = { seller: "another", sellerOrigin: "https://other.test", jobId: "another-job", driverSha256: sha256Hex("other") };
const fields = { seller: "seller", sellerOrigin: "seller_origin", driverSha256: "driver_sha256" };
const paid = ["agreement-create", "payment"].map(name => ({ name: "paid-write-" + name, sha256: sha256Hex(name) }));

function decision(jobId, seq = 1) {
  const request = { method: "sendTransaction", address: "buyer", purpose: "agreement", content: {
    action: "immutable DACS storage anchor CREATE", artifactKind: "Agreement", jobId, feeCeilingOs: "1",
  } };
  return { seq, at: 1, mode: "policy", decision: "accept", reason: null, kind: "agreement-create", requestSha256: sha256Hex(canonicalize(request)), request };
}

async function setup(pins = reviewed) {
  const model = createEvidenceFsModel(), set = await frozenSet({ model }), record = set.records[kind];
  await model.fs.unlink(join(set.evidenceDirectory, "approvals/run-1/decision-1.json"));
  const checkout = { ...policy };
  delete checkout.seller;
  delete checkout.sellerOrigin;
  const blobs = { "scripts/qualification-client-driver.mjs": Buffer.from("driver"), "scripts/release-policy.json": bytes({ ...checkout, ...pins }) };
  model.fs.readBlob = (commit, path) => {
    assert.equal(commit, set.bindings.sourceCommit);
    return blobs[path];
  };
  const write = (path, value) => set.writeFile(join(set.evidenceDirectory, path), bytes(value));
  const approve = (id, value) => write(`approvals/${id}/decision-${value.seq}.json`, value);
  const produce = () => produceQualificationManifestForTests(set, { fs: model.fs, invocationId: "check", recheckTestRun() {} });
  async function refuse(field) {
    await assert.rejects(produce(), error => {
      assert.equal(error.code, "result_binding_mismatch");
      assert.match(error.message, new RegExp(`\\b${field}\\b`));
      return true;
    });
    assert.equal(model.operations.some(op => op.operation === "link"), false);
  }
  return { set, record, write, approve, produce, refuse };
}

for (const [field, value] of Object.entries(other)) {
  test(`the producer compares ${field} with the frozen checkout and purchase evidence`, async () => {
    const { record, set, approve, refuse } = await setup();
    approve("run-1", decision("job-1"));
    set.writeResult({ ...record, [field]: value });
    await refuse(field);
  });

  test(`a passed two-process record requires ${field}`, () => {
    const { manifest } = admissionFixture();
    const entry = manifest.results.find(item => item.record.kind === kind);
    delete entry.record[field];
    entry.contentSha256 = sha256Hex(bytes(entry.record));
    assert.throws(() => validateQualificationManifest(bytes(manifest)), { code: "manifest_malformed", message: new RegExp(`\\.${field} is missing`) });
  });
}

test("the producer publishes a record matching all four fields", async () => {
  const { approve, produce } = await setup();
  approve("run-1", decision("job-1"));
  assert.equal((await produce()).outcome, "created");
});

function admit(change, readNodeBuild = assert.fail) {
  const inputs = admissionFixture();
  change(inputs.source);
  return admitQualifiedRelease({ ...inputs, deadlineMs: 5000, readNodeBuild: () => readNodeBuild(inputs.manifest.node) });
}

test("release admission reads the node for a matching checkout", async () => {
  assert.deepEqual(await admit(() => {}, node => node), { ok: true });
});

for (const [field, name] of Object.entries(fields)) {
  for (const reason of ["missing", "mismatch"]) {
    test(`release admission names ${field} when its checkout value is ${reason}`, async () => {
      const result = await admit(source => {
        if (reason === "missing") delete source[field];
        else source[field] = other[field];
      });
      const code = `qualification_${name}_${reason}`;
      assert.deepEqual(result.codes, [code]);
      assert.equal(result.causes[code]?.detail.path, field);
    });
  }
}

for (const field of Object.keys(reviewed)) {
  test(`the producer requires a reviewed ${field}`, async () => {
    const pins = { ...reviewed };
    delete pins[field];
    const { approve, refuse } = await setup(pins);
    approve("run-1", decision("job-1"));
    await refuse(field);
  });
}

test("policy permits optional seller fields and checks the seller and HTTPS origin", () => {
  validatePolicy(policy);
  validatePolicy({ ...policy, ...reviewed });
  for (const [field, values] of [["seller", ["", " ", null, 2, "s".repeat(257)]],
    ["sellerOrigin", [null, 42, "http://seller.test", "https://seller.test/", "https://seller.test/path", "https://" + "a".repeat(249)]]]) {
    for (const value of values) assert.throws(() => validatePolicy({ ...policy, ...reviewed, [field]: value }), new RegExp(field));
  }
});

for (const problem of ["absent", "refused", "other run", "two approvals", "wrong digest", "other action"]) {
  test(`the producer requires one accepted agreement-create decision for this run (${problem})`, async () => {
    const { approve, refuse } = await setup(), approval = decision("job-1");
    if (problem === "refused") Object.assign(approval, { decision: "refuse", reason: "operator_declined" });
    if (problem === "two approvals") approve("run-1", decision("job-1", 2));
    if (problem === "wrong digest") approval.requestSha256 = sha256Hex("different");
    if (problem === "other action") {
      approval.request.content.action = "native DEM transfer";
      approval.requestSha256 = sha256Hex(canonicalize(approval.request));
    }
    if (problem !== "absent") approve(problem === "other run" ? "run-2" : "run-1", approval);
    await refuse("jobId");
  });
}

for (const change of ["matches", "another job", "another agreement", "another payment", "other bindings", "ambiguous", "own refusal"]) {
  test(`readback uses the earlier purchase with matching paid writes and bindings (${change})`, async () => {
    const { record, set, approve, write, produce, refuse } = await setup();
    const previous = "two-process-paid-fee-unreadable";
    const run = "run-20260101T000001Z-12345678";
    set.writeResult({ ...record, id: kind + ":" + run, evidence: paid });
    if (change === "own refusal") approve(run, { ...decision("job-1"), decision: "refuse", reason: "operator_declined" });
    for (const suffix of change === "ambiguous" ? ["11111111", "22222222"] : ["11111111"]) {
      const id = "run-20260101T000000Z-" + suffix;
      const evidence = structuredClone(paid), bindings = structuredClone(record.bindings);
      if (change === "another agreement") evidence[0].sha256 = sha256Hex("other");
      if (change === "another payment") evidence[1].sha256 = sha256Hex("other");
      if (change === "other bindings") bindings.sourceCommit = "a".repeat(40);
      write(`runs/${id}/${previous}.json`, { id: previous + ":" + id, kind: previous, authority: "production",
        status: "paid-fee-unreadable", bindings, evidence, cause: "fee_unreadable", readbackRunStep: "read back" });
      approve(id, decision(change === "another job" ? "different" : "job-1"));
    }
    if (change === "matches") assert.equal((await produce()).outcome, "created");
    else await refuse("jobId");
  });
}

const unreadable = "two-process-paid-fee-unreadable";
const runId = index => "run-20260101T" + new Date(index * 1000).toISOString().slice(11, 19).replaceAll(":", "") + "Z-12345678";
const observed = ["node-observed-evidence", "node-record-raw"].map(name => ({ name, sha256: sha256Hex(name) }));

function requestDecision(type, seq) {
  const request = type === "sign" ? { method: "sign", address: "buyer", message: "confirm" } :
    { method: "sendTransaction", address: "buyer", purpose: "purchase", content: { action: "native DEM transfer", feeCeilingOs: "1" } };
  return { ...decision("job-1", seq), kind: type, request, requestSha256: sha256Hex(canonicalize(request)) };
}

async function retrySet(last) {
  const fixture = await setup();
  const { set, record, write, approve } = fixture;
  function log(index, ...requests) {
    requests.forEach((request, i) => approve(runId(index), request === "create" ? decision("job-1", i + 1) : requestDecision(request, i + 1)));
  }
  function stage(index, outcome, change = () => {}) {
    const id = runId(index);
    const evidence = structuredClone(outcome === "waiting" ? observed : [...observed, ...paid]);
    const previous = outcome === "unreadable" ? {
      id: unreadable + ":" + id, kind: unreadable, authority: "production", bindings: structuredClone(record.bindings),
      status: "paid-fee-unreadable", cause: "fee_unreadable: payment; readback: unreadable", readbackRunStep: "read back", evidence,
    } : { ...structuredClone(record), id: kind + ":" + id, status: "failed", cause: outcome === "waiting" ?
      "two_process_client_failed: 1" : "two_process_timeout", jobId: null, evidence };
    change(previous);
    write(`runs/${id}/${previous.kind}.json`, previous);
  }
  set.writeResult({ ...record, id: kind + ":" + runId(last), evidence: [...observed, ...paid] });
  return { ...fixture, stage, log };
}

for (const [sequence, steps] of [
  ["two unreadable fees and a readback", ["pay", "readback"]],
  ["a timeout after payment and a readback", ["timeout"]],
  ["a commitment wait and payment", ["wait", "finish"]],
  ["a commitment wait, payment with an unreadable fee and a readback", ["wait", "payment"]],
  ["a commitment wait, timeout after payment and readback", ["wait", "payment timeout"]],
  ["a commitment wait and repeated fee readbacks", ["wait", "payment", "readback", "readback"]],
]) {
  test(`one purchase spans ${sequence}`, async () => {
    const { stage, log, produce } = await retrySet(steps.length - (steps.includes("finish") ? 1 : 0));
    steps.forEach((step, index) => {
      if (step !== "finish") stage(index, step === "wait" ? "waiting" : step.endsWith("timeout") ? "timeout" : "unreadable");
      if (step === "wait") log(index, "create");
      else if (step !== "readback") log(index, index === 0 ? "create" : "sign", "payment");
    });
    assert.equal((await produce()).outcome, "created");
  });
}

for (const problem of ["no creation", "other purchase", "two purchases", "missing approvals", "missing first payment approvals",
  "unreadable decision", "invalid JSON", "malformed payment", "other wallet", "unreadable record"]) {
  test(`purchase history refuses ${problem} even with a matching readback`, async () => {
    const { set, stage, log, approve, refuse } = await retrySet(2);
    stage(0, "waiting");
    stage(1, "unreadable");
    if (problem === "no creation") log(0, "sign");
    else if (problem !== "missing approvals") approve(runId(0), decision(problem === "other purchase" ? "other" : "job-1"));
    if (problem === "two purchases" || problem === "missing approvals") log(1, "create", "payment");
    else if (problem !== "missing first payment approvals") log(1, "payment");
    const path = join(set.evidenceDirectory, "approvals", runId(1), "decision-1.json");
    if (problem === "unreadable decision" || problem === "unreadable record") {
      const target = problem === "unreadable decision" ? path : join(set.evidenceDirectory, "runs", runId(0), kind + ".json");
      const open = set.fs.open;
      set.fs.open = (file, flags) => {
        if (file === target) throw Object.assign(new Error("read failed"), { code: "EIO" });
        return open(file, flags);
      };
    }
    if (problem === "invalid JSON") set.writeFile(path, Buffer.from("{"));
    if (problem === "malformed payment" || problem === "other wallet") {
      const entry = requestDecision("payment", 1);
      if (problem === "malformed payment") delete entry.request.content;
      else entry.request.address = "different";
      entry.requestSha256 = sha256Hex(canonicalize(entry.request));
      approve(runId(1), entry);
    }
    await refuse("jobId");
  });
}

for (const field of ["sourceCommit", "archives", "graphs", "pluginRevisions", "nodeRecordSha256", "seller", "sellerOrigin",
  "driverSha256", "jobId", ...[...observed, ...paid].map(item => item.name)]) {
  test(`each earlier purchase record must match ${field}`, async () => {
    const { stage, log, refuse } = await retrySet(2);
    stage(0, "waiting");
    log(0, "create");
    stage(1, "timeout", previous => {
      if (Object.hasOwn(previous.bindings, field)) previous.bindings[field] = null;
      else if (Object.hasOwn(other, field)) previous[field] = other[field];
      else previous.evidence.find(item => item.name === field).sha256 = sha256Hex("different");
    });
    log(1, "payment");
    await refuse(field);
  });
}
