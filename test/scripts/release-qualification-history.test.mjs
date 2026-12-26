import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { produceQualificationManifestForTests } from "../../scripts/qualification-producer.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet } from "./fixtures/qualification-fixtures.mjs";

const passing = "run-20260101T000001Z-12345678";
const tied = "run-20260101T000001Z-aaaaaaaa";
const later = "run-20260101T000002Z-12345678";
const fee = "two-process-paid-fee-unreadable";

async function purchase(id) {
  const model = createEvidenceFsModel(), set = await frozenSet({ model });
  const result = set.records["two-process-run"];
  if (id !== "run-1") {
    await set.fs.unlink(join(set.evidenceDirectory, "approvals/run-1"));
    set.stagePurchase(set.bindings.sourceCommit, id, Buffer.from("driver"), result.seller, result.sellerOrigin, result.jobId);
    result.id = result.kind + ":" + id;
    set.writeResult(result);
  }
  const store = (run, record) => set.writeFile(join(set.evidenceDirectory, "runs", run, record.kind + ".json"),
    Buffer.from(canonicalize({ ...record, id: record.kind + ":" + run })));
  const produce = () => produceQualificationManifestForTests(set, { fs: set.fs, invocationId: "history", recheckTestRun() {} });
  async function refuse(run, field) {
    await assert.rejects(produce(), { code: "result_binding_mismatch", message: new RegExp("runs/" + run + " .*" + field) });
    assert.equal(model.operations.some(op => op.operation === "link"), false);
  }
  return { set, result, store, produce, refuse };
}

for (const [when, selected, run] of [["same second", passing, tied], ["later", passing, later], ["no timestamp", "run-1", "spare"]]) {
  test(`a paid fee record outside the purchase identifies its run without an approval folder (${when})`, async () => {
    const { result, store, refuse } = await purchase(selected);
    const evidence = structuredClone(result.evidence);
    evidence[1].sha256 = sha256Hex("other payment");
    store(run, { kind: fee, authority: "production", bindings: result.bindings, status: "paid-fee-unreadable",
      cause: "fee_unreadable", readbackRunStep: "read back", evidence });
    await refuse(run, "paid-write-agreement-create");
  });
}

test("a tied failed run with matching paid writes is refused even with an empty approval folder", async () => {
  const { set, result, store, refuse } = await purchase(passing);
  await set.fs.mkdir(join(set.evidenceDirectory, "approvals", tied));
  store(tied, { ...result, status: "failed", cause: "two_process_timeout" });
  await refuse(tied, "paid-write-agreement-create");
});

test("the latest passing run can read back a purchase approved in an earlier pass", async () => {
  const { set, result, store, produce } = await purchase(passing);
  store(passing, result);
  store(later, result);
  set.writeResult({ ...result, id: result.kind + ":" + later });
  assert.equal((await produce()).outcome, "created");
});

test("selecting an earlier pass identifies the later passing run", async () => {
  const { result, store, refuse } = await purchase(passing);
  store(passing, result);
  store(later, result);
  await refuse(later, "select the latest passing run");
});

test("a second passing run cannot approve payment again for matching digests", async () => {
  const { set, result, store, produce } = await purchase(passing);
  store(passing, result);
  store(later, result);
  set.writeResult({ ...result, id: result.kind + ":" + later });
  const payment = JSON.parse(await set.fs.readFile(join(set.evidenceDirectory, "approvals", passing, "decision-2.json")));
  set.writeFile(join(set.evidenceDirectory, "approvals", later, "decision-1.json"), Buffer.from(canonicalize({ ...payment, seq: 1 })));
  await assert.rejects(produce(), { code: "result_binding_mismatch", message: /multiple payment approvals/ });
});

test("a retained passing run must match the selected result", async () => {
  const { result, store, refuse } = await purchase(passing);
  store(passing, { ...result, evidence: [result.evidence[0]] });
  await refuse(passing, "selected result");
});

test("an install alongside the selected result cannot supply a paid write", async () => {
  const { set, result, store, refuse } = await purchase(passing);
  store(passing, result);
  store(passing, { ...set.records["empty-directory-install"], evidence: [result.evidence[1]] });
  await refuse(passing, "paid-write-payment");
});

test("an unreadable record in an untimed run identifies its directory", async () => {
  const { set, refuse } = await purchase("run-1");
  set.writeFile(join(set.evidenceDirectory, "runs/spare", fee + ".json"), Buffer.from("{"));
  await refuse("spare", "unreadable " + fee);
});

test("a retained passing result and unrelated runs without paid writes are admitted", async () => {
  const { set, result, store, produce } = await purchase(passing);
  store(passing, result);
  store("spare", set.records.r1);
  store(later, { ...result, status: "failed", cause: "two_process_timeout", evidence: [] });
  assert.equal((await produce()).outcome, "created");
});

test("the approvals directory limit takes precedence over a populated unrecognized folder", async () => {
  const { set, produce } = await purchase("run-1");
  const approvals = join(set.evidenceDirectory, "approvals");
  set.writeFile(join(approvals, "spare", "decision-1.json"), Buffer.from("{}"));
  for (let i = 0; i < 256; i++) await set.fs.mkdir(join(approvals, "extra-" + i));
  await assert.rejects(produce(), { code: "result_binding_mismatch", message: /run-1 approvals directory exceeds 257 entries/ });
});
