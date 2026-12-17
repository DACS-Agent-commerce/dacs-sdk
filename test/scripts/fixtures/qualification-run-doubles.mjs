import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { TP1_APPROVED_IDENTITY_RECORD as approvedRecord } from "@kynesyslabs/dacs/wire";
import { loadPolicy } from "../../../scripts/release-checks.mjs";
import { packedArchive } from "./publisher-harness.mjs";
import { strictProvenance } from "./qualification-fixtures.mjs";

/** Returns a clock fixed at the supplied millisecond. */
export const fixedClock = (ms) => ({ now: () => ms });

/** Returns a promise with its resolver. */
export function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

/** Records each command and returns the next scripted result, throwing if the script runs out. */
export function createRunCommandRecorder(results) {
  const calls = [];
  return { calls, async runCommand(command, args, options) {
    const result = results[calls.length];
    calls.push({ command, args, options });
    if (!result) throw new Error("unexpected command");
    return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", cause: undefined, ...result };
  } };
}

/** Returns matching record bytes and payload binding, with optional record fields replaced. */
export function createNodeRecordFixture(overrides = {}) {
  const record = {
    schema: "dacs-node-qualification-record/v1", version: "sample", chainIdentity: approvedRecord.chainIdentity,
    reviewedRebuildSha256: sha256Hex("reviewed build"), ...overrides,
    liveProof: { kind: "live-node-qualification-observation/v1", authorityClass: "live", evidenceDigest: sha256Hex("proof"),
      commit: createHash("sha1").update("source").digest("hex"), qualifiedOperations: ["fee", "nonce", "broadcast", "confirmation"],
      observedAt: 100, evidenceObservedAt: 90, ...overrides.liveProof },
  };
  const bytes = Buffer.from(canonicalize(record));
  return { nodeRecord: { record, bytes, sha256: sha256Hex(bytes) }, node: { recordSha256: record.liveProof.evidenceDigest,
    version: record.version, buildIdentity: record.reviewedRebuildSha256, chainIdentity: record.chainIdentity } };
}

/** Returns recording node ports. Each assertion consumes a fresh observation or throws. */
export function createNodePorts(overrides = {}) {
  const events = [], fresh = new Set();
  const { nodeRecord: { record }, node } = createNodeRecordFixture();
  const build = { commit: record.liveProof.commit, artifactSha256: node.buildIdentity, chainIdentity: node.chainIdentity,
    reportedVersion: node.version, qualifiedOperations: record.liveProof.qualifiedOperations, dirty: false };
  const defaults = {
    approvedRecord, builds: [build],
    openDoctorNode: () => ({ owner: { currentLocal: () => "local" }, readAuthority: {}, close() {} }),
    bindTp1Profile: () => ({}),
    createQualificationObserverSource: async ({ owner }) => ({ observer: {}, source: {}, currentLocal: owner.currentLocal }),
    readPackagedDeploymentRecord: async () => Buffer.from("record"),
    createVerifiedDeploymentEvidenceReader: () => async () => ({}),
    readQualificationObservation: async () => ({ ...build, authorityClass: "live", observedAt: 100, evidence: { digest: node.recordSha256 } }),
    assertReleaseQualification() {},
  };
  const ports = { ...defaults, ...overrides };
  for (const [name, call] of Object.entries(ports)) {
    if (typeof call !== "function") continue;
    ports[name] = (...args) => {
      events.push({ name, args });
      if (name === "assertReleaseQualification" && !fresh.delete(args[0])) throw new Error("observation is not fresh");
      const result = call(...args);
      if (name === "readQualificationObservation") return Promise.resolve(result).then(value => { fresh.add(value); return value; });
      if (name === "openDoctorNode") return { ...result, close() { events.push({ name: "close" }); return result.close(); } };
      return result;
    };
  }
  return { ports, events };
}

/** Writes five packed manifests and returns their strict provenance and policy. Propagates file errors. */
export async function writeFrozenReleaseSet(directory, policyNames) {
  const policy = await loadPolicy(join(import.meta.dirname, "../../..")), provenance = strictProvenance();
  const releaseSetDirectory = join(directory, "release");
  await mkdir(releaseSetDirectory);
  for (const name of policyNames ?? provenance.order) {
    const entry = provenance.packages[name], bytes = packedArchive({ name, version: provenance.version });
    entry.bytes = bytes.length;
    entry.sha256 = sha256Hex(bytes);
    entry.integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    await writeFile(join(releaseSetDirectory, entry.filename), bytes);
  }
  return { releaseSetDirectory, provenance, policy };
}

/** Writes the without-native packages and returns the full artifact list. Propagates file errors. */
export async function writeNode20Consumer(directory, policy) {
  const artifacts = [];
  for (const [index, definition] of policy.packages.entries()) {
    const { name } = definition, exports = { ".": "./index.mjs" }, modules = { "index.mjs": "export default true;" };
    if (index === 1) {
      exports["./sqlite"] = "./sqlite.mjs";
      modules["sqlite.mjs"] = 'throw Error("native entry included");';
    }
    if (index === 2) {
      exports["./wallet/durable-journal"] = "./journal.mjs";
      modules["journal.mjs"] = 'import "node:sqlite";';
    }
    const manifest = { name, version: policy.plannedVersion, type: "module", exports };
    modules["package.json"] = JSON.stringify(manifest);
    artifacts.push({ definition, manifest, files: Object.keys(modules), tarball: join(directory, index + ".tgz"), releasable: true });
    if (index >= 3) continue;
    const target = join(directory, "node_modules", name);
    await mkdir(target, { recursive: true });
    for (const [file, body] of Object.entries(modules)) await writeFile(join(target, file), body);
  }
  return { consumerRoot: directory, artifacts };
}
