import { isDeepStrictEqual as equal } from "node:util";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
/** Outer deadline for opening, binding and observing the node, in milliseconds. */
export const NODE_READ_DEADLINE_MS = 30_000;
const EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const refusal = (reason, cause) => new QualificationRunError("node_" + reason, "qualification node: " + reason.replaceAll("_", " "), { cause });
const keysAre = (value, names) => value && equal(Object.keys(value).sort(), names.split(" "));
const sameOperations = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && new Set(a).size === a.length && a.every(op => b.includes(op));
/** Resolves the checkout's live qualification readers or rejects if a module cannot load. */
export async function loadLivePorts() {
  const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD: approvedRecord } = await import("@kynesyslabs/dacs/wire");
  const { createQualificationObserverSource } = await import("@kynesyslabs/dacs-client/node-wallet");
  const { openDoctorNode } = await import(new URL("../packages/dacs-seller/src/devnet-demo/doctor-node.mjs", import.meta.url));
  const { QUALIFIED_NODE_BUILDS: builds, readPackagedDeploymentRecord, createVerifiedDeploymentEvidenceReader,
    readQualificationObservation, assertReleaseQualification } = await import(new URL("../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs", import.meta.url));
  return { openDoctorNode, bindTp1Profile, approvedRecord, createQualificationObserverSource, builds, readPackagedDeploymentRecord,
    createVerifiedDeploymentEvidenceReader, readQualificationObservation, assertReleaseQualification };
}

function checkRecord({ nodeRecord, node, clock }) {
  const { record, bytes, sha256 } = nodeRecord ?? {}, proof = record?.liveProof;
  if (!keysAre(nodeRecord, "bytes record sha256") || !keysAre(record, "chainIdentity liveProof reviewedRebuildSha256 schema version") ||
      !keysAre(proof, "authorityClass commit evidenceDigest evidenceObservedAt kind observedAt qualifiedOperations") ||
      !keysAre(node, "buildIdentity chainIdentity recordSha256 version") || !Buffer.isBuffer(bytes) ||
      proof.authorityClass !== "live" || typeof clock?.now !== "function") throw refusal("inputs_invalid");
  if (sha256Hex(bytes) !== sha256) throw refusal("raw_digest_mismatch");
  let canonical;
  try { canonical = canonicalize(record); } catch (cause) { throw refusal("record_invalid", cause); }
  if (!Buffer.from(canonical).equals(bytes)) throw refusal("record_invalid");
  if (node.recordSha256 !== proof.evidenceDigest || node.version !== record.version || node.buildIdentity !== record.reviewedRebuildSha256 ||
      node.chainIdentity !== record.chainIdentity) throw refusal("binding_mismatch");
  return record;
}
function matches(record, build) {
  return build.reportedVersion === record.version && build.artifactSha256 === record.reviewedRebuildSha256 &&
    build.chainIdentity === record.chainIdentity && build.commit === record.liveProof.commit &&
    sameOperations(build.qualifiedOperations, record.liveProof.qualifiedOperations);
}

function selectReviewedBuild(record, { builds, approvedRecord }) {
  const entries = builds.filter(build => matches(record, build));
  if (entries.length !== 1) throw refusal(entries.length ? "pin_ambiguous" : "pin_unmatched");
  const [entry] = entries;
  if (typeof entry.dirty !== "boolean") throw refusal("pin_invalid");
  if (entry.chainIdentity !== approvedRecord.chainIdentity) throw refusal("chain_unapproved");
  return entry;
}

function required(value, reason) {
  if (!value || typeof value !== "string" || value !== value.trim()) throw refusal(reason);
  return value;
}

async function readLiveObservation(ports, env, clock) {
  const rpcUrl = required(env?.DACS_RELEASE_NODE_RPC_URL, "endpoint_invalid"), sellerClaim = required(env?.DACS_RELEASE_SELLER_CLAIM, "claim_invalid");
  const controller = new AbortController(), { signal } = controller;
  let timer, connection, observation, failure;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(refusal("read_timeout")); controller.abort(); }, NODE_READ_DEADLINE_MS);
  });
  async function observe() {
    try { connection = ports.openDoctorNode({ rpcUrl, sellerClaim }); } catch (cause) { throw refusal("endpoint_refused", cause); }
    const { owner, readAuthority } = connection;
    let binding;
    try { binding = await ports.bindTp1Profile({ record: ports.approvedRecord, local: owner.currentLocal(), readAuthority }); }
    catch (cause) { throw refusal("bind_failed", cause); }
    const { observer, source, currentLocal } = await ports.createQualificationObserverSource({ owner, binding, clock });
    const recordBytes = await ports.readPackagedDeploymentRecord({ signal });
    const readDeploymentEvidence = ports.createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: EVIDENCE_MAX_AGE_MS, clock });
    return ports.readQualificationObservation({ binding, currentLocal, observer, source, readDeploymentEvidence, clock, signal });
  }
  const pending = observe();
  pending.catch(() => {});
  try { observation = await Promise.race([pending, deadline]); }
  catch (cause) {
    failure = cause instanceof QualificationRunError ? cause : refusal("read_unavailable", cause);
  } finally {
    clearTimeout(timer);
    try { await connection?.close(); } catch (cause) { failure ??= refusal("close_failed", cause); }
  }
  if (failure) throw failure;
  return observation;
}
/** Returns the frozen payload and raw digests after a fresh read. Rejects any pin, binding or observation drift. */
export async function assertQualifiedNode(input, ports) {
  const record = checkRecord(input), { clock, env, nodeRecord } = input;
  ports ??= await loadLivePorts().catch(cause => { throw refusal("read_unavailable", cause); });
  const reviewedEntry = selectReviewedBuild(record, ports);
  const { commit, artifactSha256, dirty, reportedVersion, chainIdentity, qualifiedOperations } = reviewedEntry;
  const pinned = { commit, artifactSha256, dirty, reportedVersion, chainIdentity, qualifiedOperations };
  const observation = await readLiveObservation(ports, env, clock);
  try { ports.assertReleaseQualification(observation, pinned, { clock }); } catch (cause) { throw refusal("observation_refused", cause); }
  if (!matches(record, observation)) throw refusal("observation_mismatch");
  if (observation.dirty !== dirty) throw refusal("dirty_unapproved");
  const observedEvidenceDigest = observation.evidence?.digest, nodeRecordSha256 = record.liveProof.evidenceDigest;
  if (observedEvidenceDigest !== nodeRecordSha256) throw refusal("evidence_digest_mismatch");
  return Object.freeze({ nodeRecordSha256, rawRecordSha256: nodeRecord.sha256, observedEvidenceDigest, reviewedEntry, observedAt: observation.observedAt });
}
