// The node record reader the release manifest producer calls: exact keys, canonical bytes within 4096, one regular file read
// through one handle that did not follow a link and did not change, and the raw bytes' digest as the file's identity.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { QUALIFIED_NODE_BUILDS } from "../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs";
import { DEPLOYMENT_OBSERVED_AT } from "../../packages/dacs-seller/test/helpers/recorded-testnet-node.mjs";
import {
  NODE_QUALIFICATION_RECORD_MAX_BYTES, NODE_QUALIFICATION_RECORD_NAME, parseNodeQualificationRecord, readNodeQualificationRecord,
} from "../../scripts/node-qualification-record.mjs";
import { createEvidencePublisher } from "../../scripts/produce-qualification-manifest.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";

const [BUILD] = QUALIFIED_NODE_BUILDS;
const DIRECTORY = "/evidence/candidate";
const RECORD_PATH = `${DIRECTORY}/${NODE_QUALIFICATION_RECORD_NAME}`;
const EVIDENCE_DIGEST = "d".repeat(64);
const OBSERVED_AT = DEPLOYMENT_OBSERVED_AT + 60_000;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// A V1 live record of the reviewed build; `change` edits a fresh copy.
function liveRecord(change = () => {}) {
  const record = {
    schema: "dacs-node-qualification-record/v1", version: BUILD.reportedVersion, reviewedRebuildSha256: BUILD.artifactSha256, chainIdentity: BUILD.chainIdentity,
    liveProof: { kind: "live-node-qualification-observation/v1", authorityClass: "live", commit: BUILD.commit, qualifiedOperations: ["fee", "nonce", "broadcast", "confirmation"],
      evidenceDigest: EVIDENCE_DIGEST, evidenceObservedAt: DEPLOYMENT_OBSERVED_AT, observedAt: OBSERVED_AT },
  };
  change(record);
  return record;
}
const canonicalBytes = (record) => Buffer.from(canonicalize(record), "utf8");
const LIVE_BYTES = canonicalBytes(liveRecord());

function modelWith(bytes) {
  const model = createEvidenceFsModel();
  model.seedDirectory(DIRECTORY);
  if (bytes !== undefined) model.seedFile(RECORD_PATH, bytes);
  return model;
}

// The reader's refusal of `bytes` saved as the record: its code and the admission code of its cause, if any.
async function refusalOf(bytes) {
  const error = await readNodeQualificationRecord(RECORD_PATH, { fs: modelWith(bytes).fs }).then(() => assert.fail("expected a refusal"), (refusal) => refusal);
  assert.equal(error.name, "QualificationEvidenceError");
  return { code: error.code, causeCode: error.cause?.code };
}

test("extra, missing or renamed node record keys are refused before consumption", async () => {
  assert.deepEqual((await readNodeQualificationRecord(RECORD_PATH, { fs: modelWith(LIVE_BYTES).fs })).record, liveRecord(), "the unchanged record is admitted");
  const cases = {
    "an extra record key": (record) => { record.note = "TEST"; },
    "a missing record key": (record) => { delete record.version; },
    "a renamed record key": (record) => { record.buildIdentity = record.reviewedRebuildSha256; delete record.reviewedRebuildSha256; },
    "an extra proof key": (record) => { record.liveProof.endpoint = "https://rpc.example.invalid/"; },
    "a missing proof key": (record) => { delete record.liveProof.observedAt; },
    "a renamed proof key": (record) => { record.liveProof.digest = record.liveProof.evidenceDigest; delete record.liveProof.evidenceDigest; },
    "another proof kind": (record) => { record.liveProof.kind = "live-node-qualification-observation/v2"; },
    "another schema": (record) => { record.schema = "dacs-node-qualification-record/v2"; },
    "a fixture observation": (record) => { record.liveProof.authorityClass = "fixture"; },
    "an unknown operation": (record) => { record.liveProof.qualifiedOperations[3] = "TEST-operation"; },
    "a duplicate operation": (record) => { record.liveProof.qualifiedOperations[3] = "fee"; },
    "a commit that is not reviewed": (record) => { record.liveProof.commit = "c".repeat(40); },
    "a build that is not reviewed": (record) => { record.reviewedRebuildSha256 = "b".repeat(64); },
    "an identity in upper case": (record) => { record.chainIdentity = record.chainIdentity.toUpperCase(); },
    "a negative time": (record) => { record.liveProof.observedAt = -1; },
  };
  for (const [label, change] of Object.entries(cases)) {
    assert.deepEqual(await refusalOf(canonicalBytes(liveRecord(change))), { code: "node_record_invalid", causeCode: undefined }, label);
  }
});

test("an oversized or noncanonical node record is refused before consumption", async () => {
  const text = LIVE_BYTES.toString("utf8");
  const oversized = Buffer.concat([LIVE_BYTES, Buffer.alloc(NODE_QUALIFICATION_RECORD_MAX_BYTES + 1 - LIVE_BYTES.length, 0x20)]);
  assert.deepEqual(await refusalOf(oversized), { code: "node_record_invalid", causeCode: "BYTE-LIMIT-EXCEEDED" }, "4097 bytes");
  const invalidUtf8 = Buffer.from(LIVE_BYTES);
  invalidUtf8[invalidUtf8.indexOf(BUILD.reportedVersion)] = 0xff;
  const cases = {
    "a padded record at the limit": [Buffer.concat([LIVE_BYTES, Buffer.alloc(NODE_QUALIFICATION_RECORD_MAX_BYTES - LIVE_BYTES.length, 0x20)]), undefined],
    "a duplicate member": [Buffer.from(text.replace("{", `{"version":${JSON.stringify(BUILD.reportedVersion)},`)), "DUPLICATE-MEMBER"],
    "a byte order mark": [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), LIVE_BYTES]), "BOM"],
    "invalid UTF-8": [invalidUtf8, "INVALID-UTF8"],
    "members out of order": [Buffer.from(JSON.stringify(liveRecord())), undefined],
    "whitespace between members": [Buffer.from(JSON.stringify(JSON.parse(text), null, 1)), undefined],
    "a trailing newline": [Buffer.from(`${text}\n`), undefined],
    "a number in another form": [Buffer.from(text.replace(String(OBSERVED_AT), OBSERVED_AT.toExponential())), undefined],
    "an escaped string character": [Buffer.from(text.replace(BUILD.reportedVersion, `\\u00${BUILD.reportedVersion.charCodeAt(0).toString(16)}${BUILD.reportedVersion.slice(1)}`)), undefined],
  };
  for (const [label, [bytes, causeCode]] of Object.entries(cases)) {
    const refusal = await refusalOf(bytes);
    assert.equal(refusal.code, "node_record_invalid", label);
    if (causeCode !== undefined) assert.equal(refusal.causeCode, causeCode, label);
  }
  assert.throws(() => parseNodeQualificationRecord(oversized), (error) => error.code === "node_record_invalid", "the parser applies the same limit");
});

test("a symlink at the node record leaf and a changed leaf during read are refused", async () => {
  const linked = modelWith();
  linked.seedFile(`${DIRECTORY}/target.json`, LIVE_BYTES);
  linked.symlink(RECORD_PATH, `${DIRECTORY}/target.json`);
  const link = await readNodeQualificationRecord(RECORD_PATH, { fs: linked.fs }).catch((error) => error);
  assert.deepEqual([link.code, linked.operations.some((entry) => entry.operation === "open")], ["node_record_invalid", false], "a link is refused before it is opened");
  await assert.rejects(linked.fs.open(RECORD_PATH, constants.O_RDONLY | constants.O_NOFOLLOW), (error) => error.code === "ELOOP", "the model refuses to open a link without following it");

  // The same bytes under a new inode, swapped in after the handle read: only the second path check can see it.
  const replaced = modelWith(LIVE_BYTES);
  const pause = replaced.pauseAfterRead(RECORD_PATH);
  const reading = readNodeQualificationRecord(RECORD_PATH, { fs: replaced.fs }).catch((error) => error);
  await pause.reached;
  replaced.replaceLeaf(RECORD_PATH, LIVE_BYTES);
  pause.resume();
  const refusal = await reading;
  assert.deepEqual([refusal.code, refusal.message], ["node_record_invalid", `${RECORD_PATH} changed while it was read`]);
  assert.deepEqual(replaced.operations.filter((entry) => entry.operation === "lstat").length, 2, "the path was checked before and after the read");

  const missing = await readNodeQualificationRecord(RECORD_PATH, { fs: modelWith().fs }).catch((error) => error);
  assert.deepEqual([missing.code, missing.cause?.code], ["node_record_unavailable", "ENOENT"], "a missing record is unavailable");

  // The default file operations on a real directory: a regular file is read, a link at the leaf is refused.
  const directory = mkdtempSync(join(tmpdir(), "TEST-node-record-"));
  after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "target.json"), LIVE_BYTES);
  assert.deepEqual((await readNodeQualificationRecord(join(directory, "target.json"))).bytes, LIVE_BYTES);
  symlinkSync(join(directory, "target.json"), join(directory, NODE_QUALIFICATION_RECORD_NAME));
  const realLink = await readNodeQualificationRecord(join(directory, NODE_QUALIFICATION_RECORD_NAME)).catch((error) => error);
  assert.equal(realLink.code, "node_record_invalid");
});

// The model's file operations with each opened handle changed by `change`.
function withHandles(model, change) {
  return { lstat: (path) => model.fs.lstat(path), open: async (path, flags) => change(await model.fs.open(path, flags)) };
}

test("a node record handle that returns its bytes in small chunks is read to the end", async () => {
  let reads = 0;
  const chunked = (handle) => ({
    stat: () => handle.stat(), close: () => handle.close(),
    read: (buffer, offset, length, position) => { reads += 1; return handle.read(buffer, offset, Math.min(length, 7), position); },
  });
  const admitted = await readNodeQualificationRecord(RECORD_PATH, { fs: withHandles(modelWith(LIVE_BYTES), chunked) });
  assert.deepEqual([admitted.record, admitted.bytes, admitted.sha256], [liveRecord(), LIVE_BYTES, sha256(LIVE_BYTES)], "the unchanged record is admitted");
  assert.ok(reads > 1, "the bytes arrived over more than one read");

  const oversized = Buffer.concat([LIVE_BYTES, Buffer.alloc(NODE_QUALIFICATION_RECORD_MAX_BYTES + 1 - LIVE_BYTES.length, 0x20)]);
  const tooLarge = await readNodeQualificationRecord(RECORD_PATH, { fs: withHandles(modelWith(oversized), chunked) }).catch((error) => error);
  assert.deepEqual([tooLarge.code, tooLarge.cause?.code], ["node_record_invalid", "BYTE-LIMIT-EXCEEDED"], "4097 bytes read in chunks");

  const replaced = modelWith(LIVE_BYTES);
  const pause = replaced.pauseAfterRead(RECORD_PATH);
  pause.reached.then(() => { replaced.replaceLeaf(RECORD_PATH, LIVE_BYTES); pause.resume(); });
  const changed = await readNodeQualificationRecord(RECORD_PATH, { fs: withHandles(replaced, chunked) }).catch((error) => error);
  assert.deepEqual([changed.code, changed.message], ["node_record_invalid", `${RECORD_PATH} changed while it was read`], "a replaced leaf");
});

test("a node record handle that fails to close is refused without hiding an earlier refusal", async () => {
  const closeFailure = Object.assign(new Error("TEST close failed"), { code: "EIO" });
  const failingClose = (handle) => ({
    stat: () => handle.stat(), read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
    close: async () => { await handle.close(); throw closeFailure; },
  });
  const unclosed = await readNodeQualificationRecord(RECORD_PATH, { fs: withHandles(modelWith(LIVE_BYTES), failingClose) }).catch((error) => error);
  assert.equal(unclosed.name, "QualificationEvidenceError");
  assert.deepEqual([unclosed.code, unclosed.cause], ["node_record_unavailable", closeFailure], "a valid record whose handle fails to close");

  const extraKey = canonicalBytes(liveRecord((record) => { record.note = "TEST"; }));
  const refused = await readNodeQualificationRecord(RECORD_PATH, { fs: withHandles(modelWith(extraKey), failingClose) }).catch((error) => error);
  assert.equal(refused.name, "QualificationEvidenceError");
  assert.deepEqual([refused.code, refused.cause], ["node_record_invalid", undefined], "the earlier refusal is kept");
});

// The manifest producer's use of the reader: it reads the record once, keeps the evidence digest as `recordSha256` and the
// build identities from the record, and writes its index entry only after the record is admitted.
async function manifestIdentities(model) {
  const { record, bytes, sha256: fileSha256 } = await readNodeQualificationRecord(RECORD_PATH, { fs: model.fs });
  const identities = { recordSha256: record.liveProof.evidenceDigest, version: record.version, reviewedRebuildSha256: record.reviewedRebuildSha256, chainIdentity: record.chainIdentity };
  const publisher = createEvidencePublisher(model.fs, "TEST-producer");
  await publisher.ensureDirectories(DIRECTORY);
  await publisher.publishIndexAssociation(DIRECTORY, "node-record", identities.recordSha256);
  return { identities, bytes, fileSha256 };
}

test("the node-record reader gives the manifest producer exact raw bytes, digest and frozen identities", async () => {
  const model = modelWith(LIVE_BYTES);
  const { identities, bytes, fileSha256 } = await manifestIdentities(model);
  assert.deepEqual(identities, { recordSha256: EVIDENCE_DIGEST, version: BUILD.reportedVersion, reviewedRebuildSha256: BUILD.artifactSha256, chainIdentity: BUILD.chainIdentity });
  assert.deepEqual([bytes, fileSha256], [LIVE_BYTES, sha256(LIVE_BYTES)], "the raw bytes and their digest");
  assert.notEqual(identities.recordSha256, fileSha256, "the file digest is the file's identity only");

  const changedByte = Buffer.from(LIVE_BYTES);
  changedByte[changedByte.indexOf(EVIDENCE_DIGEST)] = 0x45;
  const refused = {
    "a link at the leaf": (target) => { target.seedFile(`${DIRECTORY}/target.json`, LIVE_BYTES); target.symlink(RECORD_PATH, `${DIRECTORY}/target.json`); },
    "a replaced leaf": (target) => {
      const pause = target.pauseAfterRead(RECORD_PATH);
      pause.reached.then(() => { target.replaceLeaf(RECORD_PATH, LIVE_BYTES); pause.resume(); });
      target.seedFile(RECORD_PATH, LIVE_BYTES);
    },
    "a fixture observation": (target) => target.seedFile(RECORD_PATH, canonicalBytes(liveRecord((record) => { record.liveProof.authorityClass = "fixture"; }))),
    "an extra key": (target) => target.seedFile(RECORD_PATH, canonicalBytes(liveRecord((record) => { record.note = "TEST"; }))),
    "a changed byte": (target) => target.seedFile(RECORD_PATH, changedByte),
    "over the byte limit": (target) => target.seedFile(RECORD_PATH, Buffer.concat([LIVE_BYTES, Buffer.alloc(NODE_QUALIFICATION_RECORD_MAX_BYTES, 0x20)])),
  };
  for (const [label, prepare] of Object.entries(refused)) {
    const target = modelWith();
    prepare(target);
    const refusal = await manifestIdentities(target).catch((error) => error);
    assert.equal(refusal.code, "node_record_invalid", label);
    assert.deepEqual(target.listVisible(DIRECTORY).filter((name) => name === "index"), [], `${label}: no index entry was written`);
  }
});
