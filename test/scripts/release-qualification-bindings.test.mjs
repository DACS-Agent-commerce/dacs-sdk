import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { admitQualifiedRelease, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import { produceQualificationManifest, produceQualificationManifestForTests } from "../../scripts/qualification-producer.mjs";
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
  record.evidence = paid;
  set.writeResult(record);
  await model.fs.unlink(join(set.evidenceDirectory, "approvals/run-1/decision-1.json"));
  await model.fs.unlink(join(set.evidenceDirectory, "approvals/run-1/decision-2.json"));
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
    approve("run-1", requestDecision("payment", 2));
    set.writeResult({ ...record, [field]: value });
    await refuse(field === "jobId" ? "two-process-run:run-1 approvals agreement-create jobId" : field);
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
  approve("run-1", requestDecision("payment", 2));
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

const firstDecision = "approvals/run-1 decision-1\\.json";
const creationErrors = {
  refused: "decision or reason",
  "wrong digest": "invalid request or decision metadata",
  "other action": "agreement-create request or jobId",
};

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
    if (Object.hasOwn(creationErrors, problem)) {
      approve("run-1", requestDecision("payment", 2));
      await refuse(firstDecision + " " + creationErrors[problem]);
    } else await refuse("jobId");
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
      approve(id, requestDecision("payment", 2));
    }
    if (change === "matches") assert.equal((await produce()).outcome, "created");
    else await refuse("jobId");
  });
}

const unreadable = "two-process-paid-fee-unreadable";
const install = "empty-directory-install";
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
  function installed(index, change = () => {}) {
    const id = runId(index);
    const result = { ...structuredClone(set.records[install]), id: install + ":" + id,
      evidence: [{ name: "node20-output", sha256: sha256Hex("node20") }] };
    change(result);
    write(`runs/${id}/${install}.json`, result);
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
  return { ...fixture, stage, log, installed };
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

// Every attempt publishes the install before starting the seller. The driver reports writes only at completion.
async function history(...steps) {
  const fixture = await retrySet(steps.length - 1);
  const { installed, stage, log, approve } = fixture;
  steps.forEach((step, index) => {
    installed(index);
    if (step === "finish") log(index, "sign", "payment");
    if (step === "finish" || step === "pass" || step === "stop before requests") return;
    if (step === "wait") log(index, "create");
    if (step === "decline") approve(runId(index), { ...decision("job-1"), mode: "manual", decision: "refuse", reason: "operator_declined" });
    if (["unresolved payment", "pay", "stop after payment"].includes(step)) log(index, "create", "sign", "payment");
    if (step === "stop after payment") return;
    if (step === "pay" || step === "fee readback") stage(index, "unreadable");
    else stage(index, "waiting", previous => {
      if (step === "seller timeout") Object.assign(previous, { seller: null, driverSha256: null, cause: "two_process_timeout" });
    });
  });
  return fixture;
}

for (const steps of [
  ["wait", "wait again", "finish"],
  ["seller timeout", "wait", "finish"],
  ["wait", "seller timeout", "finish"],
  ["seller timeout", "pay", "pass"],
  ["unresolved payment", "unresolved again", "pass"],
  ["unresolved payment", "fee readback", "pass"],
  ["stop after payment", "pass"],
  ["stop before requests", "wait", "finish"],
  ["decline", "wait", "finish"],
]) {
  test(`one purchase spans ${steps.join(", ")}`, async () => {
    const { produce } = await history(...steps);
    assert.equal((await produce()).outcome, "created");
  });
}

for (const field of ["seller", "sellerOrigin", "driverSha256", "jobId"]) {
  test(`a wait without requests checks the recorded ${field}`, async () => {
    const { stage, refuse } = await history("wait", "wait again", "finish");
    stage(1, "waiting", previous => { previous[field] = other[field]; });
    await refuse(field);
  });
}

for (const field of ["id", "sourceCommit", "archives"]) {
  test(`an interrupted run requires its install's ${field}`, async () => {
    const { installed, refuse } = await history("stop after payment", "pass");
    installed(0, result => {
      if (field === "id") result.id = install + ":" + runId(1);
      else result.bindings[field] = null;
    });
    await refuse(field);
  });
}

test("the payment after a wait must use the same wallet", async () => {
  const { approve, refuse } = await history("wait", "wait again", "finish");
  const entry = requestDecision("payment", 2);
  entry.request.address = "other-buyer";
  entry.requestSha256 = sha256Hex(canonicalize(entry.request));
  approve(runId(2), entry);
  await refuse("address");
});

test("a fee readback of an unresolved payment must match the payment digest", async () => {
  const { stage, refuse } = await history("unresolved payment", "fee readback", "pass");
  stage(1, "unreadable", previous => { previous.evidence.at(-1).sha256 = sha256Hex("other"); });
  await refuse("paid-write-payment");
});

test("a retry can report no writes after a reported payment", async () => {
  const { produce } = await history("pay", "unresolved again", "pass");
  assert.equal((await produce()).outcome, "created");
});

test("a retry can stop after installation while payment is unresolved", async () => {
  const { produce } = await history("unresolved payment", "stop before requests", "pass");
  assert.equal((await produce()).outcome, "created");
});

test("a client timeout without writes can follow a fee readback", async () => {
  const { stage, produce } = await history("unresolved payment", "fee readback", "wait again", "pass");
  stage(2, "waiting", previous => { previous.cause = "two_process_timeout"; });
  assert.equal((await produce()).outcome, "created");
});

test("a signed readback can report one previously approved write", async () => {
  const { log, stage, produce } = await history("pay", "wait again", "pass");
  log(1, "sign");
  stage(1, "waiting", previous => { previous.evidence.push(paid[0]); });
  assert.equal((await produce()).outcome, "created");
});

test("a passing run needs both paid writes even without a runs directory", async () => {
  const { set, record, log, refuse } = await retrySet(0);
  log(0, "create", "payment");
  set.writeResult({ ...record, id: kind + ":" + runId(0), evidence: [paid[0]] });
  await refuse(runId(0) + ".*paid-write-payment");
});

test("a readback after payment approval can report creation alone", async () => {
  const { stage, produce } = await history("unresolved payment", "unresolved again", "pass");
  stage(1, "waiting", previous => { previous.evidence.push(paid[0]); });
  assert.equal((await produce()).outcome, "created");
});

for (const [write, approval, otherApproval] of [[paid[0], "create", "payment"], [paid[1], "payment", "create"]]) {
  test(`an earlier ${write.name} needs only its own approval by that attempt`, async () => {
    const { log, stage, produce } = await retrySet(1);
    stage(0, "waiting", previous => { previous.evidence.push(write); });
    log(0, approval);
    log(1, otherApproval);
    assert.equal((await produce()).outcome, "created");
  });

  test(`a later approval cannot authorize an earlier ${write.name}`, async () => {
    const { log, stage, refuse } = await retrySet(1);
    stage(0, "waiting", previous => { previous.evidence.push(write); });
    log(0, otherApproval);
    log(1, approval);
    await refuse("approvals/" + runId(0) + " missing earlier " + write.name.slice("paid-write-".length) + " decision");
  });
}

test("a passing readback needs the payment digest for an unresolved payment", async () => {
  const { set, record, refuse } = await history("unresolved payment", "unresolved again", "pass");
  set.writeResult({ ...record, id: kind + ":" + runId(2), evidence: [...observed, paid[0]] });
  await refuse("paid-write-payment");
});

test("a stopped attempt needs the install record when the run record is absent", async () => {
  const { set, refuse } = await history("stop after payment", "pass");
  await set.fs.unlink(join(set.evidenceDirectory, "runs", runId(0), install + ".json"));
  await refuse("jobId");
});

test("a second creation after a wait is refused even for the same jobId", async () => {
  const { log, refuse } = await history("wait", "wait again", "finish");
  log(2, "create", "payment");
  await refuse("jobId");
});

test("an earlier refusal requires a reason", async () => {
  const { approve, refuse } = await history("decline", "wait", "finish");
  approve(runId(0), { ...decision("job-1"), decision: "refuse" });
  await refuse("jobId");
});

test("a run without requests or writes can precede both approvals and a matching readback", async () => {
  const { stage, log, produce } = await retrySet(2);
  stage(0, "waiting");
  stage(1, "unreadable");
  log(1, "create", "payment");
  assert.equal((await produce()).outcome, "created");
});

for (const problem of ["no creation", "other purchase", "two purchases", "missing first payment approvals",
  "unreadable decision", "invalid JSON", "malformed payment", "other wallet", "unreadable record"]) {
  test(`purchase history refuses ${problem} even with a matching readback`, async () => {
    const { set, stage, log, approve, refuse } = await retrySet(2);
    stage(0, "waiting");
    stage(1, "unreadable");
    if (problem === "no creation") log(0, "sign");
    else approve(runId(0), decision(problem === "other purchase" ? "other" : "job-1"));
    if (problem === "two purchases") log(1, "create", "payment");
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

for (const [field, value, reason] of [
  ["decision", "refuse", " decision or reason"],
  ["reason", "operator_declined", " decision or reason"],
  ["method", "sign", " sendTransaction request"],
  ["artifactKind", "Listing", " agreement-create request or jobId"],
  ["seq", 2, "\\) does not match"],
]) {
  test(`an accepted Agreement requires the logged ${field}`, async () => {
    const { write, approve, refuse } = await setup();
    const entry = decision("job-1");
    if (field === "method") entry.request.method = value;
    else if (field === "artifactKind") entry.request.content.artifactKind = value;
    else entry[field] = value;
    entry.requestSha256 = sha256Hex(canonicalize(entry.request));
    write("approvals/run-1/decision-1.json", entry);
    approve("run-1", requestDecision("payment", 2));
    await refuse(firstDecision + reason);
  });
}

test("decisions require canonical bytes", async () => {
  const { set, approve, refuse } = await setup();
  set.writeFile(join(set.evidenceDirectory, "approvals/run-1/decision-1.json"), Buffer.concat([bytes(decision("job-1")), Buffer.from("\n")]));
  approve("run-1", requestDecision("payment", 2));
  await refuse(firstDecision + "\\) does not match");
});

for (const [field, value] of [["authority", "fixture"], ["id", unreadable + ":" + runId(2)], ["status", "failed"]]) {
  test(`readback checks the previous fee record's ${field}`, async () => {
    const { stage, log, refuse } = await retrySet(1);
    stage(0, "unreadable", previous => { previous[field] = value; });
    log(0, "create", "payment");
    await refuse("jobId");
  });
}

test("a later run cannot supply an earlier Agreement", async () => {
  const { stage, log, refuse } = await retrySet(1);
  stage(2, "unreadable");
  log(2, "create", "payment");
  await refuse("jobId");
});

for (const [when, id] of [["missing", runId(1)], ["same second", runId(2).replace("12345678", "aaaaaaaa")],
  ["later", runId(3)], ["unrecognized", "spare"]]) {
  test(`an unread approval folder identifies its run (${when})`, async () => {
    const { stage, log, set, write, approve, refuse } = await retrySet(2);
    stage(0, "unreadable");
    log(0, "create", "payment");
    if (when !== "missing") write(`runs/${id}/${install}.json`, { ...set.records[install], id: install + ":" + id });
    approve(id, decision("job-1"));
    await refuse("approvals/" + id);
  });
}

test("an empty folder outside the purchase supplies no decisions", async () => {
  const { set, produce } = await history("pay", "pass");
  await set.fs.mkdir(join(set.evidenceDirectory, "approvals", "spare"));
  assert.equal((await produce()).outcome, "created");
});

test("readback accepts 256 run entries and refuses 257", async () => {
  for (const count of [256, 257]) {
    const { stage, log, produce, refuse } = await retrySet(count);
    log(0, "create", "payment");
    for (let i = 0; i < count; i++) stage(i, "unreadable");
    if (count === 256) assert.equal((await produce()).outcome, "created");
    else await refuse("jobId");
  }
});

test("a run accepts 24 decision files and refuses 25", async () => {
  for (const count of [24, 25]) {
    const { approve, produce, refuse } = await setup();
    approve("run-1", decision("job-1"));
    for (let i = 2; i <= count; i++) approve("run-1", requestDecision(i === count ? "payment" : "sign", i));
    if (count === 24) assert.equal((await produce()).outcome, "created");
    else await refuse("jobId");
  }
});

test("a single passing run requires a payment approval", async () => {
  const { approve, refuse } = await setup();
  approve("run-1", decision("job-1"));
  await refuse("run-1.*missing payment decision");
});

test("a passing readback after a commitment wait requires a payment approval", async () => {
  const { refuse } = await history("wait", "pass");
  await refuse(runId(1) + ".*missing payment decision");
});

for (const folder of ["runs", "approvals"]) {
  test(`a file in place of ${folder} identifies the passing run and folder`, async () => {
    const { set, refuse } = await history("pay", "pass");
    set.writeFile(join(set.evidenceDirectory, folder), Buffer.from("file"));
    await refuse(runId(1) + ".*" + folder + " directory");
  });
  test(`an oversized ${folder} directory identifies the passing run and limit`, async () => {
    const { set, refuse } = await history("pay", "pass");
    const limit = folder === "runs" ? 256 : 257;
    for (let i = 0; i <= limit; i++) await set.fs.mkdir(join(set.evidenceDirectory, folder, "extra-" + i));
    await refuse(runId(1) + ".*" + folder + ".*" + limit);
  });
}

test("an invalid run identifier names the record and approvals folder requirements", async () => {
  const { set, record, refuse } = await setup();
  set.writeResult({ ...record, id: kind + ":bad.id" });
  await refuse("bad[.]id.*approvals.*64");
});

test("the decision limit identifies the approvals folder", async () => {
  const { log, refuse } = await retrySet(0);
  log(0, "create", "payment", ...Array(23).fill("sign"));
  await refuse("approvals/" + runId(0) + ".*24");
});

for (const [first, second, result] of [
  ["unresolved payment", "finish", "refuse"],
  ["stop after payment", "finish", "refuse"],
  ["pay", "unresolved again", "refuse"],
  ["pay", "fee readback", "match"],
  ["pay", "fee readback", "different"],
]) {
  test(`repeated payment approvals are refused (${first}, ${second}, ${result})`, async () => {
    const steps = second === "finish" ? [first, second] : [first, second, "pass"];
    const { log, stage, refuse } = await history(...steps);
    if (second !== "finish") log(1, "payment");
    if (result === "different") stage(1, "unreadable", previous => { previous.evidence.at(-1).sha256 = sha256Hex("other"); });
    await refuse(runId(1) + ".*payment");
  });
}

test("the passing run refuses a second payment approval with equal digests", async () => {
  const { log, refuse } = await history("pay", "pass");
  log(1, "payment");
  await refuse(runId(1) + ".*multiple payment approvals.*" + runId(0));
});

test("one report cannot establish equal digests for two approvals in a single run", async () => {
  const { approve, refuse } = await history("pay", "pass");
  approve(runId(0), requestDecision("payment", 4));
  await refuse(runId(0) + ".*payment");
});

test("each repeated payment approval needs a distinct report even after an equal pair", async () => {
  const { log, refuse } = await history("pay", "fee readback", "pass");
  log(1, "payment", "payment");
  await refuse(runId(1) + ".*payment");
});

test("a seller timeout can precede the first paid readback", async () => {
  const { produce } = await history("unresolved payment", "seller timeout", "pass");
  assert.equal((await produce()).outcome, "created");
});

for (const [index, logged, missing] of [
  [0, "create", "payment"], [1, "sign", "payment"], [0, "payment", "agreement-create"], [1, "refusal and sign", "payment"],
]) {
  test(`paid writes require the ${missing} approval by the reporting run (${logged})`, async () => {
    const { log, approve, refuse } = index ? await history("wait", "fee readback", "pass") : await history("fee readback", "pass");
    if (logged === "refusal and sign") {
      approve(runId(index), { ...requestDecision("payment", 1), decision: "refuse", reason: "operator_declined" });
      approve(runId(index), requestDecision("sign", 2));
    } else log(index, logged);
    log(index + 1, missing === "payment" ? "payment" : "create");
    await refuse("approvals/" + runId(index) + " missing earlier " + missing + " decision");
  });
}

test("a paid run without decisions identifies its run and the missing payment approval", async () => {
  const { refuse } = await history("wait", "fee readback", "pass");
  await refuse(runId(1) + ".*missing.*payment.*decision");
});

test("a refusal alone supplies no approval for a paid readback", async () => {
  const { approve, refuse } = await history("wait", "fee readback", "finish");
  approve(runId(1), { ...requestDecision("payment", 1), decision: "refuse", reason: "operator_declined" });
  await refuse(runId(1) + ".*missing earlier payment decision");
});

for (const type of [install, unreadable]) {
  test(`a ${type} record cannot report a null driver digest`, async () => {
    const { installed, stage, refuse } = await history("stop after payment", "pass");
    const clear = previous => { previous.driverSha256 = null; };
    if (type === install) installed(0, clear);
    else stage(0, "unreadable", clear);
    await refuse(runId(0) + ".*driverSha256");
  });
}

for (const [problem, evidence] of [["object", {}], ["null item", [null]]]) {
  test(`earlier evidence must be a list of objects (${problem})`, async () => {
    const { stage, refuse } = await history("wait", "finish");
    stage(0, "waiting", previous => { previous.evidence = evidence; });
    await refuse("runs/" + runId(0) + " evidence\\) does not match");
  });
}

for (const [folder, index, error] of [["runs/" + runId(0), 0, "missing run directory"], ["approvals", 1, "missing approvals directory"]]) {
  test(`a missing ${folder} directory identifies the affected run`, async () => {
    const { set, refuse } = await history("pay", "pass");
    const lstat = set.fs.lstat;
    set.fs.lstat = path => {
      if (path === join(set.evidenceDirectory, folder)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return lstat(path);
    };
    await refuse(runId(index) + ".*" + error);
  });
}

test("an earlier run identifies its own entry limit", async () => {
  const { write, refuse } = await history("pay", "pass");
  for (let i = 0; i < 255; i++) write(`runs/${runId(0)}/extra-${i}`, {});
  await refuse("runs/" + runId(0) + ".*too many run entries.*256");
});

test("the earlier creation identifies its differing jobId", async () => {
  const { approve, refuse } = await history("wait", "finish");
  approve(runId(0), decision("different"));
  await refuse("approvals/" + runId(0) + ".*agreement-create jobId");
});

test("a payment in the same second cannot authorize a readback", async () => {
  const { write, record, refuse } = await history("pay", "pass");
  const id = runId(0).replace("12345678", "aaaaaaaa");
  write(`runs/${id}/${kind}.json`, { ...record, id: kind + ":" + id, status: "failed",
    cause: "two_process_timeout", evidence: [...observed, ...paid] });
  await refuse(id + ".*missing earlier payment decision");
});

test("a payment without a creation identifies the missing approval", async () => {
  const { log, refuse } = await retrySet(0);
  log(0, "payment");
  await refuse("approvals/" + runId(0) + ".*missing agreement-create decision");
});

test("a run with no record identifies the required install file", async () => {
  const { set, refuse } = await history("stop before requests", "wait", "finish");
  await set.fs.unlink(join(set.evidenceDirectory, "runs", runId(0), install + ".json"));
  await refuse(runId(0) + ".*empty-directory-install.json");
});

test("a staging file in the approvals folder identifies the run and the cleanup step", async () => {
  const { set, refuse } = await history("pay", "pass");
  set.writeFile(join(set.evidenceDirectory, "approvals", runId(0), ".staging-run-1"), Buffer.from("partial"));
  await refuse("approvals/" + runId(0) + ".*Remove leftover staging files only when no qualification command or producer is running");
});

for (const folder of ["runs", "approvals"]) {
  test(`an empty ${folder} folder identifies the interrupted attempt and when removal is safe`, async () => {
    const { set, refuse } = await history("stop before requests", "wait", "finish");
    const directory = join(set.evidenceDirectory, folder, runId(0));
    if (folder === "runs") await set.fs.unlink(join(directory, install + ".json"));
    else await set.fs.mkdir(directory);
    await refuse(folder + "/" + runId(0) + ".*Remove this empty folder only when no qualification command or producer is running");
  });
}

test("a missing numbered decision identifies its run and file", async () => {
  const { set, refuse } = await history("pay", "pass");
  await set.fs.unlink(join(set.evidenceDirectory, "approvals", runId(0), "decision-2.json"));
  await refuse(runId(0) + ".*decision-2.json");
});

test("an empty decision directory identifies the run missing its decisions", async () => {
  const { set, refuse } = await history("wait", "wait again", "finish");
  await set.fs.mkdir(join(set.evidenceDirectory, "approvals", runId(1)));
  await refuse(runId(1) + ".*missing.*decisions");
});

for (const directory of ["approvals", "runs"]) {
  test(`an unreadable ${directory} directory identifies the affected run`, async () => {
    const { set, refuse } = await history("wait", "wait again", "finish");
    const readdir = set.fs.readdir;
    set.fs.readdir = (path, limit) => {
      if (path === join(set.evidenceDirectory, directory, runId(0))) throw Object.assign(new Error("read failed"), { code: "EIO" });
      return readdir(path, limit);
    };
    await refuse(runId(0) + ".*unreadable.*directory");
  });
}

test("one run has at most one two-process result", async () => {
  const { stage, refuse } = await history("pay", "pass");
  stage(0, "waiting");
  await refuse(runId(0) + ".*multiple.*records");
});

for (const [problem, change, field] of [
  ["record kind", previous => { previous.kind = unreadable; }, "kind"],
  ["extra binding", previous => { previous.bindings.extra = true; }, "bindings"],
  ["unknown evidence", previous => { previous.evidence.push({ ...paid[0], name: "unknown" }); }, "evidence"],
  ["repeated evidence", previous => { previous.evidence.push(previous.evidence[0]); }, "evidence"],
  ["missing evidence", previous => { previous.evidence.shift(); }, "node-observed-evidence"],
  ["absent seller", previous => { delete previous.seller; }, "seller"],
]) {
  test(`the earlier run identifies its inconsistent ${problem}`, async () => {
    const { write, record, refuse } = await history("wait", "wait again", "finish");
    const previous = { ...structuredClone(record), id: kind + ":" + runId(1), status: "failed",
      cause: "two_process_client_failed: 1", jobId: null, evidence: structuredClone(observed) };
    change(previous);
    write(`runs/${runId(1)}/${kind}.json`, previous);
    await refuse(runId(1) + ".*" + field);
  });
}

test("a fee record with a missing paid write identifies the run and digest", async () => {
  const { stage, refuse } = await history("pay", "pass");
  stage(0, "unreadable", previous => { previous.evidence.pop(); });
  await refuse(runId(0) + ".*paid-write-payment");
});

test("a passing readback needs its own creation digest", async () => {
  const { set, record, refuse } = await history("unresolved payment", "pass");
  set.writeResult({ ...record, id: kind + ":" + runId(1), evidence: [...observed, paid[1]] });
  await refuse("paid-write-agreement-create");
});

for (const [field, change] of [
  ["entry keys", entry => { entry.extra = 1; }],
  ["mode", entry => { entry.mode = "other"; }],
  ["timestamp type", entry => { entry.at = "1"; }],
  ["address", entry => { entry.request.address = ""; }],
  ["sign shape", entry => { entry.request.extra = true; }],
  ["send keys", entry => { entry.request.extra = true; }],
  ["purpose", entry => { entry.request.purpose = ""; }],
  ["fee ceiling form", entry => { entry.request.content.feeCeilingOs = "01"; }],
  ["payment action", entry => { entry.request.content.action = "other"; }],
  ["creation kind", entry => { entry.kind = "other"; }],
  ["jobId text", entry => { entry.request.content.jobId = 1; }],
]) {
  test(`a logged approval requires valid ${field}`, async () => {
    const { approve, refuse } = await history("pay", "pass");
    const entry = field === "sign shape" ? requestDecision("sign", 2) :
      field === "payment action" ? requestDecision("payment", 3) : decision("job-1");
    change(entry);
    entry.requestSha256 = sha256Hex(canonicalize(entry.request));
    approve(runId(0), entry);
    await refuse(runId(0) + ".*decision-" + entry.seq + ".json");
  });
}

const policyFile = "scripts/release-policy.json";
function scratch(t) {
  const path = mkdtempSync(join(tmpdir(), "qualification-checkout-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

for (const [field, name] of [["seller", "seller"], ["sellerOrigin", "seller_origin"]]) {
  test(`the producer and admission identify the policy file for a missing ${field}`, async () => {
    const pins = { ...reviewed };
    delete pins[field];
    const { produce } = await setup(pins);
    await assert.rejects(produce(), error => error.message.includes(policyFile) && error.message.includes(field));
    const result = await admit(source => { delete source[field]; });
    assert.ok(result.causes[`qualification_${name}_missing`].message.includes(policyFile));
  });

  test(`a malformed ${field} identifies its policy field without printing the value`, async t => {
    const directory = scratch(t);
    const pins = { ...reviewed, [field]: "private".repeat(40) };
    const { produce } = await setup(pins);
    await assert.rejects(produce(), error => error.code === "policy_invalid" && error.message.includes(policyFile) && error.message.includes(field));
    writeFileSync(join(directory, "policy"), bytes({ ...policy, ...pins }));
    writeFileSync(join(directory, "git"), `#!/bin/sh
case "$*" in
  "rev-parse HEAD") echo ${"a".repeat(40)} ;;
  "--no-replace-objects cat-file blob ${"a".repeat(40)}:${policyFile}") read -r line < "$RUNNER_TEMP/policy"; printf '%s' "$line" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, ["scripts/admit-qualified-release.mjs", "--artifact-dir", directory], {
      encoding: "utf8", env: { ...process.env, RUNNER_TEMP: directory, PATH: directory, DACS_PUBLISH_JOB_STARTED_AT: String(Date.now()) },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /qualification_input_invalid/);
    assert.ok(result.stderr.includes(policyFile), result.stderr);
    assert.match(result.stderr, new RegExp(`field=${field}\\b`));
    assert.ok(!result.stderr.includes("private"));
  });
}

test("the producer reads both frozen blobs through Git at the recorded revision", async t => {
  const root = scratch(t), gitDir = join(root, "objects.git");
  const git = (args, input) => execFileSync("git", args, { cwd: root, input, encoding: "utf8" }).trim();
  git(["init", "-q", "--bare", gitDir]);
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = gitDir;
  t.after(() => {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  });
  const blob = value => git(["hash-object", "-w", "--stdin"], value);
  const scripts = git(["mktree"], `100644 blob ${blob(bytes({ ...policy, ...reviewed }))}\trelease-policy.json\n` +
    `100644 blob ${blob("frozen driver")}\tqualification-client-driver.mjs\n`);
  const revision = git(["mktree"], `040000 tree ${scripts}\tscripts\n`);
  const set = await frozenSet({ root });
  const provenance = JSON.parse(readFileSync(set.provenancePath));
  provenance.source.commit = revision;
  set.writeFile(set.provenancePath, Buffer.from(JSON.stringify(provenance)));
  for (const record of Object.values(set.records)) {
    record.bindings.sourceCommit = revision;
    set.writeResult(record);
  }
  await assert.rejects(produceQualificationManifest(set), { code: "result_binding_mismatch", message: /driverSha256/ });
  set.writeResult({ ...set.records[kind], driverSha256: sha256Hex("frozen driver"), evidence: paid });
  set.writeFile(join(set.evidenceDirectory, "approvals/run-1/decision-1.json"), bytes(decision("job-1")));
  set.writeFile(join(set.evidenceDirectory, "approvals/run-1/decision-2.json"), bytes(requestDecision("payment", 2)));
  await assert.rejects(produceQualificationManifest(set), { code: "test_run_unobserved" });
});
