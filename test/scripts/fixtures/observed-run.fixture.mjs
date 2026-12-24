import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { createEvidencePublisher } from "../../../scripts/produce-qualification-manifest.mjs";
import { encodeObservedProof, observerKeyId, runnerArgumentTemplate } from "../../../scripts/qualification-observation.mjs";
import { parseQualificationSuite } from "../../../scripts/qualification-test-run.mjs";
import { publishTestRunFile } from "../../../scripts/qualification-test-run-files.mjs";
import { createEvidenceFsModel } from "./evidence-fs-model.mjs";
import { frozenSet, testRunReport, testRunSuite } from "./qualification-fixtures.mjs";
import { createScratchSdkRoot } from "./scratch-sdk-root.fixture.mjs";

/** createObservedRun(t, { kind = "r1", keyPair = generateKeyPairSync("ed25519") } = {}) uses a node:test context.
 * Returns {root, fs, publisher, evidenceDirectory, record, observation, proofBytes, trustBytes, rawPublicKey, sign,
 * recheck, resign}. The scratch root is removed after the test. The publisher uses the evidence model's fs.
 * sign counts calls. recheck(candidate = record) checks against scratch trust. resign(observationEdits) replaces
 * top-level fields, publishes a fresh proof and resolves to the new record. Setup and verification errors propagate. */
export async function createObservedRun(t, { kind = "r1", keyPair = generateKeyPairSync("ed25519") } = {}) {
  const der = keyPair.publicKey.export({ type: "spki", format: "der" });
  assert.equal(der.length, 44);
  assert.deepEqual(der.subarray(0, 12), Buffer.from("302a300506032b6570032100", "hex"));
  const rawPublicKey = der.subarray(12);
  const keyId = observerKeyId(rawPublicKey);
  const entry = "scripts/qualification-observation.mjs";
  const trustKeys = [{ id: keyId, publicKey: rawPublicKey.toString("base64url") }];
  const { root, importModule, remove } = createScratchSdkRoot({ entries: [entry], trustKeys });
  t.after(remove);
  const { recheckObservedTestRun } = await importModule(entry);
  const trustBytes = readFileSync(join(root, "scripts/qualification-trust.json"));
  const { fs, records, bindings, evidenceDirectory } = await frozenSet({ model: createEvidenceFsModel() });
  const publisher = createEvidencePublisher(fs);
  const retain = async (bytes, extension) => (await publishTestRunFile(publisher, evidenceDirectory, bytes, extension)).sha256;
  const suite = testRunSuite(kind);
  const suiteSha256 = await retain(suite, ".json"), reportSha256 = await retain(testRunReport(), ".jsonl");
  const stderrSha256 = await retain(Buffer.from("diagnostics\n"), ".log");
  const plugin = kind.split(":")[1];
  const resolutionSha256 = plugin ? await retain(Buffer.from('{"specifier":"sdk","parent":null,"resolved":"/sdk"}\n'), ".jsonl") : null;
  const { sourceCommit } = bindings;
  const suiteSource = plugin ? { repository: "plugin", revision: bindings.pluginRevisions[plugin], path: "suite.json" }
    : { repository: "sdk", revision: sourceCommit, path: `scripts/qualification-suites/${kind}.json` };
  const observation = {
    runId: "run-1", kind, bindingsSha256: sha256Hex(canonicalize(bindings)), sourceCommit, suiteSource,
    suiteSha256, reportSha256, stderrSha256, resolutionSha256,
    runner: { name: "node-test", version: process.version, executableSha256: sha256Hex("node"), cwdSha256: sha256Hex("/work"),
      argvSha256: sha256Hex(canonicalize(runnerArgumentTemplate(parseQualificationSuite(suite)))) },
    process: { exitCode: 0, signal: null, timedOut: false, cause: null },
  };
  const sign = t.mock.fn(message => signBytes(null, message, keyPair.privateKey));
  const encode = edits => encodeObservedProof({ keyId, observation: { ...observation, ...edits } }, sign);
  const testRun = { suiteSha256, reportSha256, requiredChecks: 1, passedRequired: 1 };
  async function publish(bytes) {
    const evidence = [{ name: "observed-run", sha256: await retain(bytes, ".json") }];
    if (plugin) evidence.push({ name: "resolution-log", sha256: resolutionSha256 });
    evidence.push({ name: "runner-stderr", sha256: stderrSha256 });
    return { ...records[kind], testRun, evidence };
  }
  const proofBytes = encode({});
  const record = await publish(proofBytes);
  const recheck = (candidate = record) => recheckObservedTestRun(kind, candidate, evidenceDirectory, fs);
  const resign = async observationEdits => publish(encode(observationEdits));
  return { root, fs, publisher, evidenceDirectory, record, observation, proofBytes, trustBytes, rawPublicKey, sign, recheck, resign };
}
