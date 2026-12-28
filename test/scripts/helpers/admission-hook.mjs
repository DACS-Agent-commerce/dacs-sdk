// A module hook for the publish workflow tests. It changes four imports of `scripts/admit-qualified-release.mjs` and nothing
// else: `createReleaseNodeReader` and `admitConsumedGraphs` from the qualification module, and `consume` and
// `validateArtifactSet` (the real one, recording its policy) from the release checks. Every other export stays the real one. A JSON plan file, named by DACS_ADMISSION_HOOK_PLAN, picks each replacement:
//   node: "fixture" (the real reader over the signed-record node fixture), "throws:<code>" or "drift";
//   consume: "record", "write-receipts" (writes the plan's `receipts` locks), "retain-receipts" (the real
//   `retainConsumerReceipt` over each of the plan's `receipts` locks: the manifest, lock and receipt a consume leaves),
//   "throw" or "real" (the release checks module is not wrapped, so the command runs the real `consume` and `validateArtifactSet`);
//   graphs: "real" or "record".
// The node reader's production ports are imported from the command's own checkout.
// Each replaced call appends one JSON line to the plan's `log`. `resolve` and `load` run in the hook thread; the replacements
// below them run in the command's thread, imported by the wrapper modules that `load` writes.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const COMMAND = "/scripts/admit-qualified-release.mjs";
const WRAPPED = { "/scripts/qualification-manifest.mjs": "qualification", "/scripts/release-checks.mjs": "release-checks" };
const MARKER = "admission-hook";
const CONSUME_GRAPHS = ["consume:without-native", "consume:with-native"];
const WITHOUT_NATIVE = ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client"];

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  const wrapped = context.parentURL?.endsWith(COMMAND) ? Object.entries(WRAPPED).find(([path]) => resolved.url.endsWith(path)) : undefined;
  if (wrapped === undefined || (wrapped[1] === "release-checks" && plan().consume === "real")) return resolved;
  return { url: `${resolved.url}?${MARKER}=${wrapped[1]}`, format: "module", shortCircuit: true };
}

export async function load(url, context, nextLoad) {
  const kind = url.startsWith("file:") ? new URL(url).searchParams.get(MARKER) : null;
  if (kind === null) return nextLoad(url, context);
  const real = JSON.stringify(url.slice(0, url.indexOf("?"))), hook = JSON.stringify(import.meta.url);
  // The port specifiers resolve from the wrapper's URL, the command's own qualification module.
  const source = kind === "qualification"
    ? `import * as real from ${real};
       import { replacedGraphAdmission, replacedNodeReader } from ${hook};
       export * from ${real};
       const loadPorts = () => Promise.all([import("../packages/dacs-seller/src/devnet-demo/doctor-node.mjs"),
         import("../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs"), import("@kynesyslabs/dacs-client/node-wallet")]);
       export const createReleaseNodeReader = () => replacedNodeReader(real, loadPorts);
       export const admitConsumedGraphs = (input) => replacedGraphAdmission(real, input);`
    : `import * as real from ${real};
       import { recordedSetCheck, replacedConsume } from ${hook};
       export * from ${real};
       export const consume = (...args) => replacedConsume(real, ...args);
       export const validateArtifactSet = (...args) => recordedSetCheck(real, ...args);`;
  return { format: "module", source, shortCircuit: true };
}

const plan = () => JSON.parse(readFileSync(process.env.DACS_ADMISSION_HOOK_PLAN, "utf8"));
const record = (entry) => appendFileSync(plan().log, `${JSON.stringify(entry)}\n`);

// The production ports the release node reader takes, as the qualification module loads them; `loadPorts` resolves to the
// doctor, deployment-qualification and node-wallet modules.
async function productionPorts(loadPorts) {
  const [doctor, qualification, wallet] = await loadPorts();
  return {
    openDoctorNode: doctor.openDoctorNode, createQualificationObserverSource: wallet.createQualificationObserverSource,
    readPackagedDeploymentRecord: qualification.readPackagedDeploymentRecord,
    createVerifiedDeploymentEvidenceReader: qualification.createVerifiedDeploymentEvidenceReader,
    readQualificationObservation: qualification.readQualificationObservation, assertReleaseQualification: qualification.assertReleaseQualification,
    builds: qualification.QUALIFIED_NODE_BUILDS,
  };
}

/**
 * A one-use release node reader in place of `real.createReleaseNodeReader()`. With the plan's `fixture` it is the real reader
 * over the production ports (from `loadPorts`) and the production observer claim; only the transport and clock come from the
 * node fixture.
 */
export function replacedNodeReader(real, loadPorts) {
  let used = false;
  return {
    async readNodeBuild({ deadlineMs } = {}) {
      if (used) throw new Error("TEST-the release node reader is one-use");
      used = true;
      record({ phase: "node", deadlineMs });
      const { node } = plan();
      if (node.startsWith("throws:")) throw new real.QualificationManifestError(node.slice("throws:".length), "TEST-planned node refusal");
      const { createReleaseNodeFixture } = await import("../../helpers/release-node-fixture.mjs");
      const fixture = await createReleaseNodeFixture();
      if (node === "drift") return { ...fixture.expectedNode, version: `${fixture.expectedNode.version}-changed` };
      if (node !== "fixture") throw new Error(`TEST-unknown node plan ${node}`);
      const ports = { ...(await productionPorts(loadPorts)), clock: fixture.clock, sellerClaim: real.RELEASE_OBSERVER_CLAIM, fetchImpl: fixture.fetchImpl };
      return real.createReleaseNodeReaderWithPorts(ports).readNodeBuild({ deadlineMs });
    },
  };
}

// The policy the command's last strict set check was given.
let setCheckPolicy;

/** The real strict set check, remembering the policy it was given. */
export function recordedSetCheck(real, artifacts, planned, policy) {
  setCheckPolicy = policy;
  return real.validateArtifactSet(artifacts, planned, policy);
}

/**
 * Strict consume in place of the real one: records the archives, the output directory, the source root and whether the
 * policy is the very object the set check used, then does what the plan says.
 */
export async function replacedConsume(real, artifacts, scratch, log, { outputDirectory, sourceRoot, policy } = {}) {
  const { consume, receipts } = plan();
  record({ phase: "consume", outputDirectory, sourceRoot, policyOfSetCheck: policy !== undefined && policy === setCheckPolicy,
    archives: artifacts.map(({ manifest, tarball, files, releasable }) => ({ name: manifest.name, tarball, files, releasable })) });
  if (consume === "throw") throw new Error("TEST-strict consume failed");
  if (consume === "write-receipts") {
    for (const [phase, lock] of Object.entries(receipts)) {
      mkdirSync(join(outputDirectory, phase));
      writeFileSync(join(outputDirectory, phase, "package-lock.json"), JSON.stringify(lock));
    }
  } else if (consume === "retain-receipts") {
    for (const [phase, lock] of Object.entries(receipts)) {
      const consumer = join(scratch, `consumer-${phase}`);
      mkdirSync(consumer, { recursive: true });
      writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: lock.name, version: "1.0.0" }));
      writeFileSync(join(consumer, "package-lock.json"), JSON.stringify(lock));
      const installed = artifacts.filter(({ manifest }) => phase === "with-native" || WITHOUT_NATIVE.includes(manifest.name));
      await real.retainConsumerReceipt(consumer, installed, outputDirectory, phase);
    }
  } else if (consume !== "record") throw new Error(`TEST-unknown consume plan ${consume}`);
}

/** Consumed-graph admission: the real one (recorded), or a record that answers the manifest's two consume identities. */
export async function replacedGraphAdmission(real, { manifest, receiptsDirectory }) {
  record({ phase: "graphs", receiptsDirectory });
  const { graphs } = plan();
  if (graphs === "real") return real.admitConsumedGraphs({ manifest, receiptsDirectory });
  if (graphs !== "record") throw new Error(`TEST-unknown graphs plan ${graphs}`);
  return Object.fromEntries(CONSUME_GRAPHS.map((graph) => [graph, manifest.dependencyGraphs[graph]]));
}
