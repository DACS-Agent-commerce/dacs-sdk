import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import { runDurableFulfilmentCore, sellerFulfilmentCheckpointKey } from "../../src/agent/runDurableFulfilmentCore.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import { durableHarness, NOW } from "../helpers/durableFulfilmentHarness.js";

const dir = process.argv[2]!;
const stop = process.argv[3]!;
const stopAt = (point: string) => {
  if (point === stop) process.kill(process.pid, "SIGKILL");
};
const log = (name: string) => appendFileSync(join(dir, "calls"), name + "\n");
const store = await createFsFencedSessionStore({ dir: join(dir, "sessions") });
const permits = await createFsSellerReceiptStore({ dir: join(dir, "permits") });
const h = durableHarness(undefined, { store, workerId: stop });
const { deps, durability, fixture } = h;
const permit = join(dir, "permit");
if (!existsSync(permit)) {
  const claimed = await permits.claim(fixture.claim);
  if (claimed.status !== "claimed") throw new Error(claimed.status);
  writeFileSync(permit, claimed.permitId);
}
const paymentPermitId = readFileSync(permit, "utf8");
deps.receiptStore = {
  claim: async () => { throw new Error("unexpected payment claim"); },
  inspectPermit: (id) => permits.inspectPermit(id),
  consumePermit: async (id, handoff) => {
    const result = await permits.consumePermit(id, handoff);
    stopAt("handoff");
    return result;
  },
};
durability.leaseNowMs = () => NOW + (stop === "resume" ? 120_000 : 0);
const key = sellerFulfilmentCheckpointKey.evidencePublication(2);
durability.store = {
  ...store,
  claimCheckpoint: async (input) => {
    const result = await store.claimCheckpoint(input);
    if (result.ok && input.key === key) stopAt("intent");
    return result;
  },
  transition: async (input) => {
    const result = await store.transition(input);
    if (result.ok && input.checkpoint?.key === key) stopAt("outcome");
    return result;
  },
};

for (const name of ["auditSourceCommitmentSigner", "evidenceSigner"] as const) {
  const signer = deps[name];
  deps[name] = { ...signer, sign: (bytes, context) => {
    log(name);
    return signer.sign(bytes, context);
  } };
}

// The simulated external effects and their answers outlive each process.
const delivery = join(dir, "delivery");
const evidence = join(dir, "evidence");
if (existsSync(delivery)) {
  h.committed.delivery = deserialize(readFileSync(delivery));
  deps.reconcileDelivery = async () => ({ status: "complete", reconciliationId: "delivery:" + fixture.claim.jobId + ":1", observedAt: NOW });
}
if (existsSync(evidence)) {
  const kept = deserialize(readFileSync(evidence));
  h.committed.evidence = kept.output;
  deps.resolveEvidence = async () => ({ status: "verified", value: structuredClone(kept.evidence) });
}
const { submitDelivery, anchorEvidence } = deps;
deps.submitDelivery = async (input) => {
  log("delivery");
  const output = await submitDelivery(input);
  writeFileSync(delivery, serialize(output));
  stopAt("delivery");
  return output;
};
deps.anchorEvidence = async (input) => {
  log("publication");
  const output = await anchorEvidence(input);
  writeFileSync(evidence, serialize({ output, evidence: input.evidence }));
  stopAt("publication");
  return output;
};
const result = await runDurableFulfilmentCore({ ...fixture.request, paymentPermitId }, deps, durability);
if (result.decision === "completed") stopAt("completed");
const checked = await permits.inspectPermit(paymentPermitId);
console.log(JSON.stringify({ decision: result.decision, permit: checked.status,
  ...(result.decision === "completed" ? { evidenceHash: result.evidenceHash } : { result }) }));
