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
