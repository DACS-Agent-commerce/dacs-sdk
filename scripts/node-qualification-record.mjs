// The frozen node record: one live qualification observation of the serving node, read and checked in this process and
// saved as `<evidence directory>/node-record.json` for the release manifest producer, and the bounded reader of that file.
//
// The record is a witness of a check this process made, not a signature. Anyone who can write the evidence directory can
// change it, so it authorizes no publication, write or payment: a publication makes its own fresh observation and comparison.
// The command never measures the serving binary. The record's `reviewedRebuildSha256` is the digest of the reviewed rebuild of
// the node's commit, as the reviewed build entry holds it; it does not say the node runs those bytes.
//
// After `npm run build`:
//   node scripts/node-qualification-record.mjs --evidence-directory <absolute-dir> --rpc-url <node-root> --seller-claim <claim>
// prints `<record path>\t<SHA-256 of its bytes>` and exits 0; a refusal prints its code on stderr and exits 1, and bad
// options print `node_record_usage` and exit 2 before any node is contacted.
import { randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { NetworkBindingError } from "@kynesyslabs/dacs-client";
import { createQualificationObserverSource } from "@kynesyslabs/dacs-client/node-wallet";
import {
  assertReleaseQualification, createVerifiedDeploymentEvidenceReader, QUALIFIED_NODE_BUILDS, readPackagedDeploymentRecord, readQualificationObservation,
} from "@kynesyslabs/dacs-seller/src/devnet-demo/deployment-qualification.mjs";
import { openDoctorNode } from "@kynesyslabs/dacs-seller/src/devnet-demo/doctor-node.mjs";
import { QUALIFICATION_OPERATIONS } from "@kynesyslabs/dacs-seller/src/devnet-demo/qualification-operations.mjs";
import { OperationError } from "@kynesyslabs/dacs-seller/src/operations.mjs";
import { createEvidencePublisher, nodeEvidenceFs, QualificationEvidenceError } from "./produce-qualification-manifest.mjs";

/** The largest node record file, in bytes. */
export const NODE_QUALIFICATION_RECORD_MAX_BYTES = 4096;
/** The node record's file name inside the evidence directory. */
export const NODE_QUALIFICATION_RECORD_NAME = "node-record.json";

const RECORD_SCHEMA = "dacs-node-qualification-record/v1";
const PROOF_KIND = "live-node-qualification-observation/v1";
const RECORD_KEYS = Object.freeze(["chainIdentity", "liveProof", "reviewedRebuildSha256", "schema", "version"]);
const PROOF_KEYS = Object.freeze(["authorityClass", "commit", "evidenceDigest", "evidenceObservedAt", "kind", "observedAt", "qualifiedOperations"]);
// The deployment evidence bound every reviewed build and the verified reader use: 30 days.
const EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const MAX_VERSION_LENGTH = 64;
// The fields of a reviewed build entry the record names, and those an observation is matched on.
const RECORD_IDENTITY = Object.freeze(["commit", "artifactSha256", "reportedVersion", "chainIdentity"]);
const OBSERVATION_IDENTITY = Object.freeze([...RECORD_IDENTITY, "dirty"]);
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OPTION_NAMES = Object.freeze(["--evidence-directory", "--rpc-url", "--seller-claim"]);

const INVALID = "node_record_invalid";
const UNAVAILABLE = "node_record_unavailable";
const CONFLICT = "node_record_conflict";
const USAGE = "node_record_usage";
const PUBLISHER_CODES = Object.freeze({ evidence_sync_failed: "node_record_sync_failed", evidence_write_failed: UNAVAILABLE });

const invalidRecord = (message, cause) => new QualificationEvidenceError(INVALID, message, cause === undefined ? undefined : { cause });
const isHex = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
const sameList = (list, expected) => Array.isArray(list) && list.length === expected.length && list.every((item, index) => item === expected[index]);
const sameSet = (list, expected) => Array.isArray(list) && list.length === expected.length && expected.every((item) => list.includes(item));
const keysAre = (value, keys) => typeof value === "object" && value !== null && !Array.isArray(value) && sameList(Object.keys(value).sort(), keys);
const isEpochMs = (value) => Number.isSafeInteger(value) && value >= 0;

// The reviewed builds that equal `build` on `fields` and list the same operations.
const reviewedEntries = (build, fields) => QUALIFIED_NODE_BUILDS.filter((entry) =>
  fields.every((field) => entry[field] === build[field]) && sameSet(build.qualifiedOperations, entry.qualifiedOperations));

// Why `record` is not a V1 live node record of exactly one reviewed build, or undefined when it is one.
function recordProblem(record) {
  if (!keysAre(record, RECORD_KEYS) || !keysAre(record.liveProof, PROOF_KEYS)) return "the node record does not have exactly the V1 keys";
  const { schema, version, reviewedRebuildSha256, chainIdentity, liveProof: proof } = record;
  if (schema !== RECORD_SCHEMA || proof.kind !== PROOF_KIND) return "the node record is not a V1 live node observation";
  if (proof.authorityClass !== "live") return "the node record is not of a live observation";
  if (typeof version !== "string" || version.length < 1 || version.length > MAX_VERSION_LENGTH) return "the node record's version is out of bounds";
  if (!isHex(reviewedRebuildSha256, 64) || !isHex(chainIdentity, 64) || !isHex(proof.evidenceDigest, 64) || !isHex(proof.commit, 40)) return "the node record's identities are not lowercase hex";
  if (!isEpochMs(proof.evidenceObservedAt) || !isEpochMs(proof.observedAt)) return "the node record's times are not epoch milliseconds";
  if (!sameList(proof.qualifiedOperations, QUALIFICATION_OPERATIONS)) return "the node record does not list exactly the qualification operations, in order";
  const build = { commit: proof.commit, artifactSha256: reviewedRebuildSha256, reportedVersion: version, chainIdentity, qualifiedOperations: proof.qualifiedOperations };
  if (reviewedEntries(build, RECORD_IDENTITY).length !== 1) return "the node record does not name exactly one reviewed node build";
  return undefined;
}

/**
 * Returns the record's file bytes: UTF-8 canonical JSON with no BOM and no trailing newline. Throws QualificationEvidenceError
 * node_record_invalid, cause kept, for a record parseNodeQualificationRecord would refuse, over 4096 bytes included.
 */
export function encodeNodeQualificationRecord(record) {
  let bytes;
  try { bytes = Buffer.from(canonicalize(record), "utf8"); } catch (cause) { throw invalidRecord("the node record cannot be encoded", cause); }
  return parseNodeQualificationRecord(bytes).bytes;
}

/**
 * Admits node record file bytes: at most 4096, valid UTF-8 JSON without duplicate members, exactly their own canonical bytes,
 * and a V1 live record of one reviewed build. Returns `{record, bytes, sha256}`: `bytes` the accepted raw Buffer, `sha256` the
 * hex SHA-256 of those bytes. Throws QualificationEvidenceError node_record_invalid, cause kept.
 */
export function parseNodeQualificationRecord(bytes) {
  let record, canonical;
  try {
    record = admitRawJson(bytes, { maxBytes: NODE_QUALIFICATION_RECORD_MAX_BYTES });
    canonical = Buffer.from(canonicalize(record), "utf8");
  } catch (cause) { throw invalidRecord("the node record is not admissible JSON", cause); }
  const raw = Buffer.from(bytes);
  if (!canonical.equals(raw)) throw invalidRecord("the node record is not its canonical bytes");
  const problem = recordProblem(record);
  if (problem) throw invalidRecord(problem);
  return { record, bytes: raw, sha256: sha256Hex(raw) };
}

const sameFile = (one, other) => one.dev === other.dev && one.ino === other.ino && one.size === other.size && one.mtimeMs === other.mtimeMs;

/**
 * Reads the node record at `path` through one handle opened without following a link: the leaf must be a regular file whose
 * device, inode, size and modification time stay the same from the first `lstat` through the read to a second `lstat`, and at
 * most 4097 bytes are read. Resolves as parseNodeQualificationRecord. Throws QualificationEvidenceError: node_record_invalid for
 * a link, another file type, a changed or replaced file or refused bytes; node_record_unavailable for a missing or unreadable file,
 * or for a handle that fails to close, unless another refusal is already being thrown, which is kept.
 */
export async function readNodeQualificationRecord(path, { fs = nodeEvidenceFs } = {}) {
  let handle, result;
  try {
    const leaf = await fs.lstat(path);
    if (!leaf.isFile()) throw invalidRecord(`${path} is not a regular file`);
    handle = await fs.open(path, READ_FLAGS);
    const opened = await handle.stat();
    const buffer = Buffer.alloc(NODE_QUALIFICATION_RECORD_MAX_BYTES + 1);
    const expected = Math.min(leaf.size, buffer.length);
    // A read may return fewer bytes than asked for: read on until the expected bytes are in or the file ends.
    let bytesRead = 0;
    while (bytesRead < expected) {
      const { bytesRead: count } = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    const read = await handle.stat(), after = await fs.lstat(path);
    if (!opened.isFile() || !after.isFile() || ![opened, read, after].every((stats) => sameFile(leaf, stats)) || bytesRead !== expected) {
      throw invalidRecord(`${path} changed while it was read`);
    }
    result = parseNodeQualificationRecord(buffer.subarray(0, bytesRead));
  } catch (error) {
    const refusal = error instanceof QualificationEvidenceError ? error
      : new QualificationEvidenceError(error?.code === "ELOOP" ? INVALID : UNAVAILABLE, `${path} cannot be read`, { cause: error });
    // The refusal already being thrown is kept over a failed close.
    await closeRecordHandle(handle, path).catch(() => {});
    throw refusal;
  }
  await closeRecordHandle(handle, path);
  return result;
}

// Closes `handle`, if one was opened; a failed close is refused as node_record_unavailable with the close error as its cause.
async function closeRecordHandle(handle, path) {
  try { await handle?.close(); } catch (cause) { throw new QualificationEvidenceError(UNAVAILABLE, `${path} cannot be closed`, { cause }); }
}

// The `node_record_*` refusal for `error`, keeping it as the cause; a node record refusal is returned as it is.
function recordRefusal(error, message) {
  if (error instanceof QualificationEvidenceError && error.code.startsWith("node_record_")) return error;
  return new QualificationEvidenceError(refusalCode(error), message, { cause: error });
}

function refusalCode(error) {
  if (error instanceof OperationError && error.code === "deployment_unqualified") {
    // A packaged record the verified reader refused reaches here as unavailable with that refusal as its cause.
    const refusedRecord = error.cause instanceof OperationError && error.cause.details === "node_build_unverified";
    return error.details === "node_build_timeout" || (error.details === "node_build_unavailable" && !refusedRecord) ? UNAVAILABLE : INVALID;
  }
  if ((error instanceof NetworkBindingError && error.code === "unavailable") || error?.code === "tp1_authority_timeout") return UNAVAILABLE;
  if (error instanceof QualificationEvidenceError) return PUBLISHER_CODES[error.code] ?? INVALID;
  return INVALID;
}

// The one reviewed entry `observation` is of, with the ruled evidence bound.
function reviewedEntryOf(observation) {
  const matches = reviewedEntries(observation, OBSERVATION_IDENTITY);
  if (matches.length !== 1) throw invalidRecord(`the observation matches ${matches.length} reviewed node builds, not one`);
  const [entry] = matches;
  if (observation.evidence.maxAgeMs !== entry.evidenceMaxAgeMs || entry.evidenceMaxAgeMs !== EVIDENCE_MAX_AGE_MS) throw invalidRecord("the observation's evidence bound is not the reviewed one");
  return entry;
}

// The record bytes of one fresh observation, after the release check consumed it against its reviewed entry.
async function checkedRecordBytes(readObservation, clock) {
  try {
    const observation = await readObservation();
    const entry = reviewedEntryOf(observation);
    const pinned = Object.freeze({ commit: entry.commit, artifactSha256: entry.artifactSha256, dirty: entry.dirty, reportedVersion: entry.reportedVersion,
      chainIdentity: entry.chainIdentity, qualifiedOperations: entry.qualifiedOperations });
    assertReleaseQualification(observation, pinned, { clock });
    return encodeNodeQualificationRecord({ schema: RECORD_SCHEMA, version: observation.reportedVersion, reviewedRebuildSha256: entry.artifactSha256,
      chainIdentity: observation.chainIdentity, liveProof: { kind: PROOF_KIND, authorityClass: observation.authorityClass, commit: entry.commit,
        qualifiedOperations: [...QUALIFICATION_OPERATIONS], evidenceDigest: observation.evidence.digest, evidenceObservedAt: observation.evidence.observedAt,
        observedAt: observation.observedAt } });
  } catch (error) { throw recordRefusal(error, "the live node observation cannot be recorded"); }
}

/**
 * Calls `readObservation()` once, checks its answer with assertReleaseQualification against the one reviewed build it is of,
 * and publishes the record exclusively as `<evidenceDirectory>/node-record.json` through `fs`. Resolves `{path, bytes, sha256,
 * outcome}` with `outcome` 'created', or 'identical' when the file already holds exactly these bytes (its directory is
 * synchronized again). Throws QualificationEvidenceError, cause kept: node_record_invalid, node_record_unavailable,
 * node_record_sync_failed, or node_record_conflict when the file holds other bytes, which are left as they are.
 */
export async function recordLiveNodeObservation({ readObservation, clock, evidenceDirectory, fs = nodeEvidenceFs, invocationId }) {
  const bytes = await checkedRecordBytes(readObservation, clock);
  const path = join(evidenceDirectory, NODE_QUALIFICATION_RECORD_NAME);
  let published;
  try {
    const publisher = createEvidencePublisher(fs, invocationId);
    await publisher.ensureDirectories(evidenceDirectory);
    published = await publisher.publishExclusive(evidenceDirectory, NODE_QUALIFICATION_RECORD_NAME, bytes);
  } catch (error) { throw recordRefusal(error, `${path} cannot be published`); }
  if (published.outcome === "different") throw new QualificationEvidenceError(CONFLICT, `${path} already holds another node record; it is left as it was`);
  return { path, bytes, sha256: sha256Hex(bytes), outcome: published.outcome };
}

// `{evidenceDirectory, rpcUrl, sellerClaim}` when `argv` names each option exactly once with a usable value, otherwise null.
function commandOptions(argv) {
  if (argv.length !== OPTION_NAMES.length * 2) return null;
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    if (!OPTION_NAMES.includes(argv[index]) || values.has(argv[index])) return null;
    values.set(argv[index], argv[index + 1]);
  }
  const evidenceDirectory = values.get("--evidence-directory"), sellerClaim = values.get("--seller-claim");
  if (!isAbsolute(evidenceDirectory) || sellerClaim === "") return null;
  return { evidenceDirectory, rpcUrl: values.get("--rpc-url"), sellerClaim };
}

// Binds TP-1 over the doctor node's connection and returns the one-shot observation read of it, with this package's signed
// deployment record as the evidence.
async function liveObservationReader({ owner, readAuthority }, clock) {
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority });
  const { observer, source, currentLocal } = await createQualificationObserverSource({ owner, binding, clock });
  const recordBytes = await readPackagedDeploymentRecord();
  const readDeploymentEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: EVIDENCE_MAX_AGE_MS, clock });
  return () => readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock });
}

/**
 * Runs the command on `argv` with its ports: `openDoctorNode` opens the read-only node connection over `fetchImpl`, `clock`
 * dates the checks, `fs` writes the record, and the outcome is written to `stdout` or `stderr`. Resolves `{exitCode, error}`:
 * 0 and null once the record is saved; 1 and the printed QualificationEvidenceError (cause kept) for a refusal; 2 and a
 * node_record_usage error for bad options, before any node is opened. Closes the node connection it opened on every exit.
 */
export async function main(argv, { fetchImpl, clock, fs, stdout, stderr, openDoctorNode: openNode }) {
  const options = commandOptions(argv);
  if (options === null) {
    stderr.write(`${USAGE}\n`);
    return { exitCode: 2, error: new QualificationEvidenceError(USAGE, "usage: --evidence-directory <absolute-dir> --rpc-url <node-root> --seller-claim <claim>") };
  }
  let node;
  try {
    node = openNode({ rpcUrl: options.rpcUrl, sellerClaim: options.sellerClaim, fetchImpl });
    const readObservation = await liveObservationReader(node, clock);
    const { path, sha256 } = await recordLiveNodeObservation({ readObservation, clock, evidenceDirectory: options.evidenceDirectory, fs, invocationId: randomUUID() });
    stdout.write(`${path}\t${sha256}\n`);
    return { exitCode: 0, error: null };
  } catch (cause) {
    const error = recordRefusal(cause, "the node record was not saved");
    stderr.write(`${error.code}\n`);
    return { exitCode: 1, error };
  } finally { node?.close(); }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode } = await main(process.argv.slice(2), { fetchImpl: globalThis.fetch, clock: { now: () => Date.now() }, fs: nodeEvidenceFs,
    stdout: process.stdout, stderr: process.stderr, openDoctorNode });
  process.exitCode = exitCode;
}
