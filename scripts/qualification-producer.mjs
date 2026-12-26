// The qualification manifest producer: it binds the staged result records to the frozen release evidence (strict
// provenance, graph receipts, the live node record), validates the manifest with the shared validator and publishes it
// content-addressed. The shipped entry re-checks every signed test run after validation, then refuses with
// `production_proof_required` before any write.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { readNodeQualificationRecord } from "./node-qualification-record.mjs";
import { createEvidencePublisher, nodeEvidenceFs, PLUGIN_NAMES, PLUGIN_PACKAGE_MAX_BYTES, QualificationEvidenceError, RESULT_RECORD_MAX_BYTES } from "./produce-qualification-manifest.mjs";
import {
  admittedArchivesOf, CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, QUALIFICATION_GRAPH_NAMES, QUALIFICATION_MANIFEST_MAX_BYTES,
  QUALIFICATION_MANIFEST_SCHEMA, QualificationManifestError, validateQualificationManifest,
} from "./qualification-manifest.mjs";
import { APPROVAL_DECISION_LIMIT } from "./qualification-approval-source.mjs";
import { recheckObservedTestRun } from "./qualification-observation.mjs";
import { parseResultRecord, readNoFollowEvidence, readResultRecords } from "./qualification-result-records.mjs";
import { recheckTestRunRecord } from "./qualification-test-run-files.mjs";
import { packages } from "./release-checks.mjs";
import { validatePolicy } from "./release-policy-rules.mjs";

const PROVENANCE_MAX_BYTES = 8 * 1024 * 1024;
const POLICY_NAMES = packages.map(({ name }) => name);
const CONSUME_PHASES = ["without-native", "with-native"];
const MANIFESTS_DIRECTORY = "manifests";
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

const refusal = (code, message, cause) => new QualificationEvidenceError(code, message, cause === undefined ? undefined : { cause });
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const isText = (value) => typeof value === "string" && value.length > 0;
const sameList = (list, expected) => list.length === expected.length && list.every((item, index) => item === expected[index]);

// The source, toolchain and five archives of admitted provenance that is strict, clean and complete.
function strictIdentitiesOf(provenance) {
  const incomplete = (problem) => refusal("provenance_incomplete", `the release provenance ${problem}`);
  if (!isPlainObject(provenance) || !isPlainObject(provenance.source)) throw incomplete("has no source");
  const { source, toolchain, version, packages: rows } = provenance;
  if (provenance.admission !== "strict-five" || source.clean !== true || source.trackedDiffSha256 !== null || source.worktreeStatusSha256 !== null) {
    throw refusal("provenance_not_strict", "the release provenance is not of a strict release set built from a clean source");
  }
  if (!isText(version)) throw incomplete("has no version");
  if (!isPlainObject(rows) || !sameList(Object.keys(rows), POLICY_NAMES)) throw incomplete("does not list exactly the five policy packages, in order");
  const unbound = POLICY_NAMES.find((name) => !isPlainObject(rows[name]) || !matches(rows[name].sha256, HEX64) || !matches(rows[name].integrity, INTEGRITY)
    || !matches(rows[name].sbomSha256, HEX64) || !matches(rows[name].sbomGraph, HEX64));
  if (unbound !== undefined) throw incomplete(`entry ${unbound} lacks its digest, integrity, SBOM digest or SBOM graph`);
  if (!isText(source.repository) || !matches(source.commit, HEX40) || !matches(source.tree, HEX40) || !matches(source.lockfileSha256, HEX64)) throw incomplete("source is incomplete");
  if (!isPlainObject(toolchain) || typeof toolchain.node !== "string" || typeof toolchain.npm !== "string") throw incomplete("toolchain is incomplete");
  return {
    source: { repository: source.repository, commit: source.commit, tree: source.tree, lockfileSha256: source.lockfileSha256 },
    toolchain: { node: toolchain.node, npm: toolchain.npm },
    archives: POLICY_NAMES.map((name) => ({ name, version, sha256: rows[name].sha256, integrity: rows[name].integrity })),
  };
}

/** Reads the release provenance (no-follow, at most 8 MiB) of a strict set from a clean source, complete for the five
 * packages. Returns `{provenance, source, toolchain, archives}`, archives in policy order. Throws
 * `provenance_not_strict`, `provenance_incomplete` (a core JSON refusal as cause) or the reader's codes. */
export async function readStrictProvenance(provenancePath, fs = nodeEvidenceFs) {
  const bytes = await readNoFollowEvidence(fs, provenancePath, PROVENANCE_MAX_BYTES);
  let provenance;
  try { provenance = admitRawJson(bytes, { maxBytes: PROVENANCE_MAX_BYTES }); } catch (cause) {
    throw refusal("provenance_incomplete", "the release provenance is not admissible JSON", cause);
  }
  return { provenance, ...strictIdentitiesOf(provenance) };
}

function checkedPluginRevisions(pluginRevisions) {
  if (!isPlainObject(pluginRevisions) || !sameList(Object.keys(pluginRevisions).sort(), PLUGIN_NAMES)
    || !PLUGIN_NAMES.every((plugin) => matches(pluginRevisions[plugin], HEX40))) {
    throw refusal("plugin_revision_invalid", `plugin revisions must be exactly ${PLUGIN_NAMES.join(" and ")}, each 40 lower-case hex digits`);
  }
  return Object.fromEntries(PLUGIN_NAMES.map((plugin) => [plugin, pluginRevisions[plugin]]));
}

/** Reads the frozen identities: strict provenance, the plugin revisions and the live node record, read once by its
 * reader. Returns `{provenance, source, toolchain, archives, sbom, pluginRevisions, nodeRecord, node}`: `nodeRecord` is
 * the reader's `{record, bytes, sha256}` (raw file digest), `node.recordSha256` the verified evidence digest. Writes
 * nothing. Throws `provenance_not_strict`, `provenance_incomplete`, `plugin_revision_invalid` and the readers' codes. */
export async function readFrozenIdentities({ provenancePath, nodeRecordPath, pluginRevisions }, fs = nodeEvidenceFs) {
  const strict = await readStrictProvenance(provenancePath, fs);
  const rows = strict.provenance.packages;
  const sbom = Object.fromEntries(POLICY_NAMES.map((name) => [name, { sbomSha256: rows[name].sbomSha256, sbomGraph: rows[name].sbomGraph }]));
  const revisions = checkedPluginRevisions(pluginRevisions);
  const nodeRecord = await readNodeQualificationRecord(nodeRecordPath, { fs });
  const { record } = nodeRecord;
  const node = { recordSha256: record.liveProof.evidenceDigest, version: record.version, buildIdentity: record.reviewedRebuildSha256, chainIdentity: record.chainIdentity };
  return { ...strict, sbom, pluginRevisions: revisions, nodeRecord, node };
}

// The graph identity of the npm lock at `path`, read through the no-follow reader.
async function lockGraphIdentity(fs, path, admittedArchives) {
  const bytes = await readNoFollowEvidence(fs, path, CONSUME_RECEIPT_LOCK_MAX_BYTES);
  let lock;
  try { lock = admitRawJson(bytes, { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES }); } catch (cause) {
    throw new QualificationManifestError("graph_lock_malformed", `receipt lock ${path} is not admissible JSON`, { detail: { path }, cause });
  }
  return dependencyGraphIdentity(lock, admittedArchives);
}

// A plugin's retained candidate-install `package.json` must be present and a JSON object.
async function requirePluginManifest(fs, path) {
  let manifest;
  try { manifest = admitRawJson(await readNoFollowEvidence(fs, path, PLUGIN_PACKAGE_MAX_BYTES), { maxBytes: PLUGIN_PACKAGE_MAX_BYTES }); } catch (cause) {
    if (cause instanceof QualificationEvidenceError) throw cause;
    throw refusal("graph_receipt_invalid", `${path} is not admissible JSON`, cause);
  }
  if (!isPlainObject(manifest)) throw refusal("graph_receipt_invalid", `${path} is not a JSON object`);
}

/** The nine graph identities in QUALIFICATION_GRAPH_NAMES order: `sbom:*` from the re-checked `provenance`,
 * `consume:<phase>` from `<receiptsDirectory>/<phase>/package-lock.json`, `plugin:<name>` from the receipt
 * `<evidenceDirectory>/graphs/plugin-<name>/{package.json,package-lock.json}`. Reads only. Throws the provenance and
 * reader codes, `graph_receipt_invalid`, `graph_names_unexpected` and the shared graph function's codes. */
export async function qualificationGraphIdentities({ provenance, receiptsDirectory, evidenceDirectory }, fs = nodeEvidenceFs) {
  const admittedArchives = admittedArchivesOf({ packages: strictIdentitiesOf(provenance).archives });
  const graphs = Object.fromEntries(POLICY_NAMES.map((name) => [`sbom:${name}`, provenance.packages[name].sbomGraph]));
  for (const phase of CONSUME_PHASES) {
    graphs[`consume:${phase}`] = await lockGraphIdentity(fs, join(receiptsDirectory, phase, "package-lock.json"), admittedArchives);
  }
  for (const plugin of PLUGIN_NAMES) {
    const receipt = join(evidenceDirectory, "graphs", `plugin-${plugin}`);
    await requirePluginManifest(fs, join(receipt, "package.json"));
    graphs[`plugin:${plugin}`] = await lockGraphIdentity(fs, join(receipt, "package-lock.json"), admittedArchives);
  }
  if (!sameList(Object.keys(graphs), QUALIFICATION_GRAPH_NAMES)) throw refusal("graph_names_unexpected", "the computed graph names are not the nine qualification graphs");
  return graphs;
}

/** The bindings a result record carries: `{sourceCommit, archives, graphs, pluginRevisions, nodeRecordSha256}` from
 * readFrozenIdentities' `identities` and the graph map `graphs`. Assembles only; the producer checks all nine graphs. */
export function recordBindings(identities, graphs) {
  return {
    sourceCommit: identities.source.commit,
    archives: identities.archives.map(({ name, version, integrity }) => ({ name, version, integrity })),
    graphs: { ...graphs },
    pluginRevisions: { ...identities.pluginRevisions },
    nodeRecordSha256: identities.node.recordSha256,
  };
}

// Each check refuses one way for a single result. They run in this order, each over every result before the next one
// starts, so a result of fixture authority is refused on authority whatever else is wrong with another result.
const RESULT_CHECKS = [
  ({ kind, record }) => {
    if (record.authority !== "production") throw refusal("result_authority_refused", `the ${kind} result is not of production authority`);
  },
  ({ kind, record }) => {
    if (record.status !== "passed") throw refusal("result_not_passed", `the ${kind} result did not pass`);
  },
  ({ kind, record }) => {
    if (kind === "two-process-run" && (record.scope !== "full" || record.skipped !== 0)) throw refusal("result_scope_incomplete", "the two-process run was not full or skipped a test");
  },
  ({ kind, record }, expected) => {
    const claimed = isPlainObject(record.bindings) ? record.bindings.graphs : undefined;
    if (!isPlainObject(claimed) || canonicalize(claimed) !== canonicalize(expected.graphs)) {
      throw refusal("result_graph_incomplete", `the ${kind} result does not claim exactly the nine recorded graph identities`);
    }
  },
  ({ kind, record }, expected) => {
    if (canonicalize(record.bindings) !== canonicalize(expected)) throw refusal("result_binding_mismatch", `the ${kind} result is bound to other frozen identities`);
  },
];

// Refuses unless every result is a passed production result bound to all nine graphs and to `expected`.
function admitResults(results, expected) {
  for (const check of RESULT_CHECKS) for (const result of results) check(result, expected);
}

function frozenBlob(fs, commit, path) {
  if (fs !== nodeEvidenceFs) return fs.readBlob(commit, path);
  return execFileSync("git", ["--no-replace-objects", "cat-file", "blob", `${commit}:${path}`],
    { cwd: import.meta.dirname, timeout: 30_000, maxBuffer: PROVENANCE_MAX_BYTES, stdio: ["ignore", "pipe", "ignore"] });
}

const POLICY_FILE = "scripts/release-policy.json";
const mismatch = (field, cause) => refusal("result_binding_mismatch", `two-process-run ${field} does not match the reviewed checkout or purchase evidence`, cause);

function checkCheckout(record, commit, fs) {
  let policy, driverSha256;
  try {
    policy = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frozenBlob(fs, commit, POLICY_FILE)));
    validatePolicy(policy);
  } catch (cause) { throw refusal("policy_invalid", `${POLICY_FILE} refused: ${cause.message}`, cause); }
  const fields = ["seller", "sellerOrigin"];
  const missing = fields.filter(field => !Object.hasOwn(policy, field));
  if (missing.length) {
    const expected = { seller: "the signed Listing's seller", sellerOrigin: "the seller's exact HTTPS origin" };
    throw refusal("result_binding_mismatch", `${POLICY_FILE} requires ${missing.map(field => field + " (" + expected[field] + ")").join(", ")}`);
  }
  for (const field of fields) if (record[field] !== policy[field]) throw mismatch(`${field} in ${POLICY_FILE}`);
  try { driverSha256 = sha256Hex(frozenBlob(fs, commit, "scripts/qualification-client-driver.mjs")); }
  catch (cause) { throw mismatch("driverSha256", cause); }
  if (record.driverSha256 !== driverSha256) throw mismatch("driverSha256");
}

const PAID_RUN = "two-process-paid-fee-unreadable";
const INSTALL = "empty-directory-install";
const PAID_WRITES = ["paid-write-agreement-create", "paid-write-payment"];
const runStamp = id => /^run-(\d{8}T\d{6}Z)-[a-f0-9]{8}$/.exec(id)?.[1];
const MAX_RUNS = 256;
const DECISION_BYTES = 262_656;

async function directoryExists(fs, path, id, label) {
  let stat;
  try { stat = await fs.lstat(path); }
  catch (cause) {
    if (cause.code === "ENOENT") return false;
    throw historyMismatch(id, `unreadable ${label} directory`, cause);
  }
  if (!stat.isDirectory()) throw historyMismatch(id, `expected ${label} directory`);
  return true;
}

const RUN = "two-process-run";
const historyMismatch = (runId, field, cause) => mismatch(`jobId (${runId} ${field})`, cause);
const approvalMismatch = (id, field, cause) => historyMismatch("approvals/" + id, field, cause);
const runMismatch = (id, field, cause) => historyMismatch("runs/" + id, field, cause);

function hasKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Check every logged request, including the signatures and payment of a resumed purchase.
function checkDecision(entry, purchase, run) {
  const { request, kind, decision, reason, mode, at } = entry;
  const invalid = field => approvalMismatch(run.id, `decision-${entry.seq}.json ${field}`);
  if (!hasKeys(entry, ["seq", "at", "mode", "decision", "reason", "kind", "requestSha256", "request"]) ||
      !["manual", "policy"].includes(mode) || !Number.isSafeInteger(at) || !isText(request?.address) ||
      entry.requestSha256 !== sha256Hex(canonicalize(request))) throw invalid("invalid request or decision metadata");
  if (run.earlier && decision === "refuse" && isText(reason)) return;
  if (decision !== "accept" || reason !== null) throw invalid("decision or reason");
  if (purchase.wallet !== undefined && purchase.wallet !== request.address) throw invalid("address");
  purchase.wallet = request.address;
  if (kind === "sign") {
    if (!hasKeys(request, ["address", "method", "message"]) || request.method !== "sign" || !isText(request.message)) throw invalid("sign request");
    return;
  }
  const { content } = request;
  if (!hasKeys(request, ["address", "method", "content", "purpose"]) || request.method !== "sendTransaction" ||
      !isText(request.purpose) || !isText(content?.feeCeilingOs) ||
      !/^(0|[1-9][0-9]*)$/.test(content.feeCeilingOs)) throw invalid("sendTransaction request");
  if (kind === "payment") {
    if (content.action !== "native DEM transfer") throw invalid("payment action");
    if (purchase.payment) throw invalid(`multiple payment approvals, previous in ${purchase.payment.id}`);
    purchase.payment = run;
    return;
  }
  if (kind !== "agreement-create" || content.action !== "immutable DACS storage anchor CREATE" ||
      content.artifactKind !== "Agreement" || !isText(content.jobId)) throw invalid("agreement-create request or jobId");
  if (purchase.jobId !== undefined) throw invalid("multiple agreement-create approvals");
  purchase.creation = run;
  purchase.jobId = content.jobId;
}

async function runEntries(fs, directory, id, label, limit) {
  if (!await directoryExists(fs, directory, id, label)) return;
  try { return await fs.readdir(directory, limit); }
  catch (cause) { throw historyMismatch(id, `unreadable ${label} directory`, cause); }
}

function emptyFolder(path, missing) {
  return refusal("result_binding_mismatch", `Cannot verify jobId for ${path} (${missing}). ` +
    "Remove this empty folder only when no qualification command or producer is running and the attempt stopped before its first file here.");
}

async function readDecisions(fs, root, purchase, run) {
  const directory = join(root, run.id);
  const names = await runEntries(fs, directory, run.id, "approvals/" + run.id, APPROVAL_DECISION_LIMIT);
  if (!names) return;
  purchase.read.add(run.id);
  if (!names.length) throw emptyFolder("approvals/" + run.id, "missing decisions in approvals directory");
  if (names.some(name => name.startsWith(".staging-"))) {
    throw refusal("result_binding_mismatch", `approvals/${run.id} contains a staging file. ` +
      "Remove leftover staging files only when no qualification command or producer is running.");
  }
  if (names.length > APPROVAL_DECISION_LIMIT) throw approvalMismatch(run.id, `too many decisions, limit ${APPROVAL_DECISION_LIMIT}`);
  for (let seq = 1; seq <= names.length; seq++) {
    const file = `decision-${seq}.json`;
    let bytes, entry;
    try {
      bytes = await readNoFollowEvidence(fs, join(directory, file), DECISION_BYTES);
      entry = admitRawJson(bytes, { maxBytes: DECISION_BYTES });
    } catch (cause) { throw approvalMismatch(run.id, `missing or unreadable ${file}, limit ${DECISION_BYTES} bytes`, cause); }
    if (entry?.seq !== seq || !bytes.equals(Buffer.from(canonicalize(entry)))) throw approvalMismatch(run.id, file);
    checkDecision(entry, purchase, run);
  }
}

function checkPrevious(previous, kind, runId, record) {
  const invalid = field => runMismatch(runId, field);
  const status = kind === INSTALL ? "passed" : kind === PAID_RUN ? "paid-fee-unreadable" : "failed";
  if (previous.kind !== kind) throw invalid("kind");
  if (previous.id !== kind + ":" + runId) throw invalid("id");
  if (previous.authority !== "production") throw invalid("authority");
  if (previous.status !== status && !(kind === RUN && previous.status === "passed")) throw invalid("status");
  if (!isPlainObject(previous.bindings)) throw invalid("bindings");
  for (const [field, value] of Object.entries(record.bindings)) {
    if (!Object.hasOwn(previous.bindings, field) || canonicalize(previous.bindings[field]) !== canonicalize(value)) throw invalid(field);
  }
  if (Object.keys(previous.bindings).length !== Object.keys(record.bindings).length) throw invalid("bindings");
  for (const field of ["seller", "sellerOrigin", "driverSha256", "jobId"]) {
    if (kind !== RUN && !Object.hasOwn(previous, field)) continue;
    if (kind === RUN && previous[field] === null) continue;
    if (previous[field] !== record[field]) throw invalid(field);
  }
  if (kind === INSTALL) return new Set();
  // Failure before the terminal driver output can leave either or both paid writes unreported.
  const seen = new Set();
  if (!Array.isArray(previous.evidence) || !previous.evidence.every(isPlainObject)) throw invalid("evidence");
  for (const { name, sha256 } of previous.evidence) {
    const expected = record.evidence.find(item => item.name === name);
    if (!expected || seen.has(name)) throw invalid("unknown or repeated evidence");
    if (expected.sha256 !== sha256) throw invalid(name);
    seen.add(name);
  }
  for (const { name } of record.evidence) {
    if (!seen.has(name) && (kind === PAID_RUN || !PAID_WRITES.includes(name))) throw invalid("missing " + name);
  }
  return seen;
}

async function readRunRecord(fs, directory, id, file) {
  try {
    const bytes = await readNoFollowEvidence(fs, join(directory, file), RESULT_RECORD_MAX_BYTES);
    return parseResultRecord(bytes).record;
  } catch (cause) { throw runMismatch(id, `unreadable ${file}, limit ${RESULT_RECORD_MAX_BYTES} bytes`, cause); }
}

async function readRun(fs, directory, id, earlier, record) {
  const files = await runEntries(fs, directory, id, "runs/" + id, MAX_RUNS);
  if (!files) throw runMismatch(id, "missing run directory");
  if (files.length > MAX_RUNS) throw runMismatch(id, `too many run entries, limit ${MAX_RUNS}`);
  const kinds = [PAID_RUN, RUN].filter(kind => files.includes(kind + ".json"));
  if (kinds.length > 1) throw runMismatch(id, "multiple run records, limit 1");
  const kind = kinds[0] ?? INSTALL;
  const file = kind + ".json";
  if (earlier && !files.length) throw emptyFolder("runs/" + id, "missing run record and " + file);
  if (earlier && !files.includes(file)) throw runMismatch(id, "missing run record and " + file);
  let previous;
  for (const entry of files) {
    const candidate = await readRunRecord(fs, directory, id, entry);
    if (earlier && entry === file) {
      previous = candidate;
      if (kind !== INSTALL) continue;
    }
    if (entry === RUN + ".json" && record.id === RUN + ":" + id) {
      if (canonicalize(candidate) !== canonicalize(record)) throw runMismatch(id, "selected result");
      continue;
    }
    if (!Array.isArray(candidate.evidence) || !candidate.evidence.every(isPlainObject)) throw runMismatch(id, entry + " evidence");
    const write = candidate.evidence.find(item => PAID_WRITES.includes(item.name));
    if (write && entry === RUN + ".json" && candidate.status === "passed" && runStamp(id) > runStamp(record.id.slice(RUN.length + 1))) {
      throw refusal("result_binding_mismatch", `runs/${id} reports ${write.name} in a later pass, so select the latest passing run for this purchase.`);
    }
    if (write) throw runMismatch(id, entry + " unexpected " + write.name);
  }
  return { kind, previous };
}

async function earlierApprovals(fs, evidenceDirectory, root, runId, record, purchase) {
  const runs = join(evidenceDirectory, "runs"), stamp = runStamp(runId);
  for (const name of PAID_WRITES) {
    if (!record.evidence.some(item => item.name === name)) throw runMismatch(runId, "missing " + name);
  }
  const names = await runEntries(fs, runs, runId, "runs", MAX_RUNS);
  if (!names) return;
  if (names.length > MAX_RUNS) throw historyMismatch(runId, `runs directory exceeds ${MAX_RUNS} entries`);
  for (const name of names.sort()) {
    const earlier = runStamp(name);
    const ordered = stamp && earlier && earlier < stamp;
    const { kind, previous } = await readRun(fs, join(runs, name), name, ordered, record);
    if (!ordered) continue;
    const writes = checkPrevious(previous, kind, name, record);
    await readDecisions(fs, root, purchase, { id: name, earlier });
    if (purchase.jobId !== undefined && purchase.jobId !== record.jobId) throw approvalMismatch(name, "agreement-create jobId");
    const approved = run => run && (run.id === name || run.earlier < earlier);
    if (writes.has("paid-write-payment") && !approved(purchase.payment)) throw approvalMismatch(name, "missing earlier payment decision");
    if (writes.has("paid-write-agreement-create") && !approved(purchase.creation)) throw approvalMismatch(name, "missing earlier agreement-create decision");
  }
}

async function approvedJob(fs, evidenceDirectory, record) {
  const runId = /^two-process-run:([a-zA-Z0-9-]{1,64})$/.exec(record.id)?.[1];
  const root = join(evidenceDirectory, "approvals"), purchase = { read: new Set() };
  if (!runId) throw historyMismatch(record.id, "invalid approvals folder ID, expected two-process-run: plus 1 to 64 letters, digits or hyphens");
  if (!await directoryExists(fs, root, runId, "approvals")) throw historyMismatch(runId, "missing approvals directory");
  await earlierApprovals(fs, evidenceDirectory, root, runId, record, purchase);
  await readDecisions(fs, root, purchase, { id: runId });
  const folders = await runEntries(fs, root, runId, "approvals", MAX_RUNS + 1);
  if (!folders) throw historyMismatch(runId, "missing approvals directory");
  if (folders.length > MAX_RUNS + 1) throw historyMismatch(runId, `approvals directory exceeds ${MAX_RUNS + 1} entries`);
  for (const id of folders) {
    if (purchase.read.has(id)) continue;
    const entries = await runEntries(fs, join(root, id), runId, "approvals/" + id, 0);
    if (entries?.length !== 0) throw historyMismatch(runId, "unread approvals/" + id);
  }
  if (purchase.jobId === undefined) throw approvalMismatch(runId, "missing agreement-create decision");
  if (!purchase.payment) throw approvalMismatch(runId, "missing payment decision");
  return purchase.jobId;
}

async function checkRun(record, commit, evidenceDirectory, fs) {
  checkCheckout(record, commit, fs);
  let jobId;
  try { jobId = await approvedJob(fs, evidenceDirectory, record); }
  catch (cause) {
    if (cause.code === "result_binding_mismatch") throw cause;
    throw historyMismatch(record.id, "unreadable runs or approvals directory", cause);
  }
  if (jobId !== record.jobId) throw historyMismatch(record.id, "approvals agreement-create jobId");
}

const byRecordId = (one, other) => (one.record.id < other.record.id ? -1 : one.record.id > other.record.id ? 1 : 0);

// Steps that read and check, and write nothing: returns the validated manifest and its canonical bytes.
async function admittedManifest(inputs, fs) {
  const identities = await readFrozenIdentities(inputs, fs);
  const { receiptsDirectory, evidenceDirectory } = inputs;
  const graphs = await qualificationGraphIdentities({ provenance: identities.provenance, receiptsDirectory, evidenceDirectory }, fs);
  const expected = recordBindings(identities, graphs);
  const results = await readResultRecords(evidenceDirectory, fs);
  admitResults(results, expected);
  const bytes = Buffer.from(canonicalize({
    schema: QUALIFICATION_MANIFEST_SCHEMA, source: identities.source, toolchain: identities.toolchain,
    packages: identities.archives.map((archive) => ({ ...archive, sbomSha256: identities.sbom[archive.name].sbomSha256 })),
    dependencyGraphs: graphs, pluginRevisions: identities.pluginRevisions, node: identities.node,
    results: results.map(({ record, contentSha256 }) => ({ record, contentSha256 })).sort(byRecordId),
  }), "utf8");
  const manifest = validateQualificationManifest(bytes);
  const { record } = results.find(result => result.kind === "two-process-run");
  await checkRun(record, identities.source.commit, evidenceDirectory, fs);
  return { manifest, bytes };
}

// Admits the manifest and re-checks every test-run result of it, all through `fs`. Reads only.
async function recheckedManifest(inputs, fs, recheckTestRun) {
  const admitted = await admittedManifest(inputs, fs);
  for (const { record } of admitted.manifest.results) {
    if (record.testRun !== undefined) await recheckTestRun(record.kind, record, inputs.evidenceDirectory, fs);
  }
  return admitted;
}

// Publishes the index entries of a re-checked manifest and then the manifest.
async function publishManifest({ manifest, bytes }, { evidenceDirectory }, { fs, invocationId }) {
  const publisher = createEvidencePublisher(fs, invocationId);
  await publisher.ensureDirectories(evidenceDirectory);
  for (const { record, contentSha256 } of manifest.results) await publisher.publishIndexAssociation(evidenceDirectory, record.id, contentSha256);
  const directory = join(evidenceDirectory, MANIFESTS_DIRECTORY);
  const name = `${sha256Hex(bytes)}.json`;
  const manifestPath = join(directory, name);
  const { outcome } = await publisher.publishExclusive(directory, name, bytes);
  if (outcome === "different") throw refusal("manifest_content_conflict", `${manifestPath} already holds other bytes; they are left as they were`);
  let published;
  try { published = await fs.readFile(manifestPath, QUALIFICATION_MANIFEST_MAX_BYTES + 1); } catch (cause) {
    throw refusal("evidence_unreadable", `${manifestPath} cannot be read back`, cause);
  }
  if (!published.equals(bytes)) throw refusal("manifest_content_conflict", `${manifestPath} does not hold the published bytes`);
  return { manifestSha256: sha256Hex(published), manifestPath, outcome };
}

/** Checks the manifest of `{evidenceDirectory, provenancePath, receiptsDirectory, pluginRevisions, nodeRecordPath}`
 * (identities, every staged result's authority, status, scope, nine graph claims and bindings, the shared validator,
 * the committed seller, origin and driver digest, and the purchase ID in the run's or an earlier run's decisions),
 * then every test-run result against its signed observation. Writes nothing. Throws the re-check's `test_run_unobserved`
 * and `test_run_incomplete`, then always `production_proof_required`: the node record is not admitted for production. */
export async function produceQualificationManifest(inputs, { fs = nodeEvidenceFs } = {}) {
  await recheckedManifest(inputs, fs, recheckObservedTestRun);
  throw refusal("production_proof_required", "no manifest is published until the node record is admitted for production");
}

/** The producer without its gate, over an injected `fs` (never the process's own): after the same checks it awaits
 * `recheckTestRun(kind, record, evidenceDirectory, fs)` per test-run result (default: `recheckTestRunRecord`, which reads
 * the retained suite and report through `fs`), publishes the index entries and `manifests/<sha256>.json`, and reads it back.
 * Resolves `{manifestSha256, manifestPath, outcome}`. Throws `test_entry_requires_injected_fs` first,
 * `manifest_content_conflict`, the hook's and publisher's errors. */
export async function produceQualificationManifestForTests(inputs, { fs, invocationId, recheckTestRun = recheckTestRunRecord } = {}) {
  if (fs === undefined || fs === nodeEvidenceFs) throw refusal("test_entry_requires_injected_fs", "the test entry needs an injected file system");
  return publishManifest(await recheckedManifest(inputs, fs, recheckTestRun), inputs, { fs, invocationId });
}
