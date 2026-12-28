import { createPublicKey, verify } from "node:crypto";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs, QualificationEvidenceError } from "./produce-qualification-manifest.mjs";
import { isRecord } from "./release-policy-rules.mjs";
import { readNoFollowEvidence } from "./qualification-result-records.mjs";
import { readTestRunFile } from "./qualification-test-run-files.mjs";
import {
  assertCompleteTestRun, parseQualificationSuite, QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_TEST_REPORT_MAX_BYTES,
  TEST_RUN_KINDS, TEST_RUNNERS,
} from "./qualification-test-run.mjs";

/** Maximum number of bytes in a signed observation. */
export const PROOF_MAX_BYTES = 8192;
/** Maximum number of bytes in the reviewed set of public keys. */
export const TRUST_MAX_BYTES = 4096;
const SCHEMA = "dacs-observed-test-run/v1";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const FILE_DIGESTS = ["bindingsSha256", "suiteSha256", "reportSha256", "stderrSha256"];
const RUNNER_DIGESTS = ["executableSha256", "argvSha256", "cwdSha256"];
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const closed = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));
const jsonBytes = value => Buffer.from(canonicalize(value));
const isPlugin = kind => kind.startsWith("plugin-regression:");

function refuse(reason, cause) {
  const code = ["counts-mismatch", "suite-kind-mismatch"].includes(reason) ? "test_run_incomplete" : "test_run_unobserved";
  const error = new QualificationEvidenceError(code, `observed test run: ${reason}`, { cause });
  error.reason = reason;
  throw error;
}

/** Returns the id of a raw Ed25519 public key. Throws TypeError for anything other than 32 bytes. */
export function observerKeyId(rawPublicKey) {
  if (!(rawPublicKey instanceof Uint8Array) || rawPublicKey.length !== PUBLIC_KEY_BYTES) throw new TypeError("expected a raw Ed25519 public key");
  return "ed25519-" + sha256Hex(rawPublicKey).slice(0, 32);
}

function decode(text, length, reason) {
  if (typeof text !== "string") refuse(reason);
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== text) refuse(reason);
  return bytes;
}

function checkObservation({ keyId, observation }) {
  if (!matches(keyId, /^ed25519-[0-9a-f]{32}$/)
    || !closed(observation, ["runId", "kind", "sourceCommit", "suiteSource", "resolutionSha256", "runner", "process", ...FILE_DIGESTS])) {
    refuse("proof-malformed");
  }
  const { runId, kind, sourceCommit, suiteSource, resolutionSha256, runner, process } = observation;
  if (!matches(runId, /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/) || !TEST_RUN_KINDS.includes(kind)
    || !matches(sourceCommit, COMMIT) || !FILE_DIGESTS.every(key => matches(observation[key], DIGEST))
    || !(isPlugin(kind) ? matches(resolutionSha256, DIGEST) : resolutionSha256 === null)) refuse("proof-malformed");
  if (!closed(suiteSource, ["repository", "revision", "path"]) || !["sdk", "plugin"].includes(suiteSource.repository)
    || !matches(suiteSource.revision, COMMIT) || !matches(suiteSource.path, /^[A-Za-z0-9._@+/-]{1,512}$/)
    || suiteSource.path.split("/").some(part => ["", ".", ".."].includes(part))) refuse("proof-malformed");
  if (!closed(runner, ["name", "version", ...RUNNER_DIGESTS]) || !TEST_RUNNERS.includes(runner.name)
    || !matches(runner.version, /^v[0-9]+\.[0-9]+\.[0-9]+$/)
    || !RUNNER_DIGESTS.every(key => matches(runner[key], DIGEST))) refuse("proof-malformed");
  if (!closed(process, ["exitCode", "signal", "timedOut", "cause"]) || process.exitCode !== 0
    || process.signal !== null || process.timedOut !== false || process.cause !== null) refuse("proof-malformed");
}

function signedMessage({ keyId, observation }) {
  return Buffer.concat([Buffer.from(SCHEMA), Buffer.of(0), jsonBytes({ keyId, observation })]);
}

/** Signs a passing observation and returns its canonical proof. Refuses malformed input before calling sign.
 * A wrong signature length raises proof-signature. Signer errors propagate. */
export function encodeObservedProof(input, sign) {
  if (!closed(input, ["keyId", "observation"])) refuse("proof-malformed");
  checkObservation(input);
  const proof = { schema: SCHEMA, ...input, signature: Buffer.alloc(SIGNATURE_BYTES).toString("base64url") };
  if (jsonBytes(proof).length > PROOF_MAX_BYTES) refuse("proof-malformed");
  const signature = sign(signedMessage(input));
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) refuse("proof-signature");
  return jsonBytes({ ...proof, signature: Buffer.from(signature).toString("base64url") });
}

function parseCanonical(bytes, maxBytes, reason) {
  let value;
  try { value = admitRawJson(bytes, { maxBytes }); } catch (cause) { refuse(reason, cause); }
  if (!jsonBytes(value).equals(bytes)) refuse(reason);
  return value;
}

function trustedKey(bytes, keyId) {
  const trust = parseCanonical(bytes, TRUST_MAX_BYTES, "key-unavailable");
  if (!closed(trust, ["schema", "keys"]) || trust.schema !== "dacs-qualification-trust/v1"
    || !Array.isArray(trust.keys) || !trust.keys.length) refuse("key-unavailable");
  const keys = new Map();
  for (const entry of trust.keys) {
    if (!closed(entry, ["id", "publicKey"]) || keys.has(entry.id)) refuse("key-unavailable");
    const raw = decode(entry.publicKey, PUBLIC_KEY_BYTES, "key-unavailable");
    if (entry.id !== observerKeyId(raw)) refuse("key-unavailable");
    keys.set(entry.id, raw);
  }
  if (!keys.has(keyId)) refuse("key-unavailable");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, keys.get(keyId)]), format: "der", type: "spki" });
}

/** Returns the authenticated {keyId, observation}. Throws test_run_unobserved for bad proof, trust or signature. */
export function verifyObservedProof(proofBytes, trustBytes) {
  const proof = parseCanonical(proofBytes, PROOF_MAX_BYTES, "proof-malformed");
  if (!closed(proof, ["schema", "keyId", "observation", "signature"])
    || proof.schema !== SCHEMA || typeof proof.signature !== "string") refuse("proof-malformed");
  checkObservation(proof);
  const key = trustedKey(trustBytes, proof.keyId);
  const signature = decode(proof.signature, SIGNATURE_BYTES, "proof-signature");
  if (!verify(null, signedMessage(proof), key, signature)) refuse("proof-signature");
  return { keyId: proof.keyId, observation: proof.observation };
}

/** Reads the bounded regular trust file beside this module. Throws key-unavailable if it cannot be read. */
export async function readReviewedTrustBytes() {
  const path = new URL("./qualification-trust.json", import.meta.url);
  try { return await readNoFollowEvidence(nodeEvidenceFs, path, TRUST_MAX_BYTES); }
  catch (cause) { refuse("key-unavailable", cause); }
}

/** Returns the portable runner arguments in suite order. Expects a parsed suite. */
export function runnerArgumentTemplate(suite) {
  return ["--test", "--test-concurrency=1", "--test-reporter={sdk}/scripts/qualification-test-reporter.mjs",
    "--test-reporter-destination=stdout", ...suite.files.map(file => "{cwd}/" + file)];
}

function evidenceDigests(kind, record) {
  if (record?.authority !== "production" || record.status !== "passed" || record.cause !== null
    || !closed(record.testRun, ["suiteSha256", "reportSha256", "requiredChecks", "passedRequired"])) refuse("proof-binding");
  const { evidence } = record;
  if (!Array.isArray(evidence) || !evidence.some(entry => entry?.name === "observed-run")) refuse("proof-missing");
  const required = ["observed-run", "runner-stderr"];
  if (isPlugin(kind)) required.push("resolution-log");
  if (evidence.length !== required.length || !required.every(name => evidence.some(entry => entry?.name === name))) refuse("proof-binding");
  return Object.fromEntries(evidence.map(({ name, sha256 }) => [name, sha256]));
}

function checkBindings(kind, record, observation) {
  const { bindings } = record;
  const { runId, sourceCommit, bindingsSha256, suiteSource } = observation;
  if (record.id !== `${kind}:${runId}` || observation.kind !== kind || record.kind !== kind
    || sourceCommit !== bindings?.sourceCommit || bindingsSha256 !== sha256Hex(canonicalize(bindings))) refuse("proof-binding");
  if (isPlugin(kind)) {
    const plugin = kind.split(":")[1];
    if (suiteSource.repository !== "plugin" || suiteSource.revision !== bindings.pluginRevisions?.[plugin]) refuse("proof-binding");
  } else if (suiteSource.repository !== "sdk" || suiteSource.revision !== bindings.sourceCommit
    || suiteSource.path !== `scripts/qualification-suites/${kind}.json`) refuse("proof-binding");
}

function checkResolutionLog(bytes) {
  if (!bytes.length || bytes.at(-1) !== 0x0a) refuse("resolution-mismatch");
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0x0a, start);
    let line;
    try { line = admitRawJson(bytes.subarray(start, end)); }
    catch (cause) { refuse("resolution-mismatch", cause); }
    if (!closed(line, ["specifier", "parent", "resolved"]) || typeof line.specifier !== "string"
      || !(line.parent === null || typeof line.parent === "string") || typeof line.resolved !== "string") refuse("resolution-mismatch");
    start = end + 1;
  }
}

/** Rechecks a production record against retained files and the reviewed key set. Resolves to undefined.
 * Throws test_run_unobserved on proof or binding failures and preserves suite and report errors. */
export async function recheckObservedTestRun(kind, record, evidenceDirectory, activeFs = nodeEvidenceFs) {
  const evidence = evidenceDigests(kind, record);
  const { suiteSha256, reportSha256, requiredChecks, passedRequired } = record.testRun;
  const read = (digest, extension, limit) => readTestRunFile(activeFs, evidenceDirectory, digest, extension, limit);
  const proofBytes = await read(evidence["observed-run"], ".json", PROOF_MAX_BYTES);
  const suiteBytes = await read(suiteSha256, ".json", QUALIFICATION_SUITE_MAX_BYTES);
  const reportBytes = await read(reportSha256, ".jsonl", QUALIFICATION_TEST_REPORT_MAX_BYTES);
  await read(evidence["runner-stderr"], ".log", QUALIFICATION_TEST_REPORT_MAX_BYTES);
  const log = isPlugin(kind) ? await read(evidence["resolution-log"], ".jsonl", QUALIFICATION_TEST_REPORT_MAX_BYTES) : null;

  const { observation } = verifyObservedProof(proofBytes, await readReviewedTrustBytes());
  checkBindings(kind, record, observation);
  if (observation.suiteSha256 !== suiteSha256 || observation.reportSha256 !== reportSha256
    || observation.stderrSha256 !== evidence["runner-stderr"]) refuse("report-swap");
  if (observation.resolutionSha256 !== (evidence["resolution-log"] ?? null)) refuse("resolution-mismatch");

  const suite = parseQualificationSuite(suiteBytes);
  if (suite.kind !== kind) refuse("suite-kind-mismatch");
  const { runner } = observation;
  if (runner.name !== suite.runner || runner.argvSha256 !== sha256Hex(canonicalize(runnerArgumentTemplate(suite)))) refuse("proof-binding");
  const counts = assertCompleteTestRun({ suite, reportBytes, exitCode: 0 });
  if (counts.requiredChecks !== requiredChecks || counts.passedRequired !== passedRequired) refuse("counts-mismatch");
  if (log) checkResolutionLog(log);
}
