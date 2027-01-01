import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import { runDurableFulfilmentCore, sellerFulfilmentCheckpointKey } from "../../src/agent/runDurableFulfilmentCore.js";
import type { SellerDeliveredArtifact, SellerDeliverableSpec } from "../../src/agent/runFulfilmentCore.js";
import { contentHash } from "../../src/canonical/index.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import { NOW, anchorReceipt, durableHarness } from "../helpers/durableFulfilmentHarness.js";

/**
 * One process of a paid entitlement order. It is killed right after it saved a step that no process before
 * it saved, so a chain of these processes is stopped once after each saved step. The term ends as soon as
 * the step named by `ends` is saved, or when the delivery arrives (`late`).
 */
const [dir, ends] = [process.argv[2]!, process.argv[3]!];
const SPEC: SellerDeliverableSpec = { kind: "entitlement", durationSec: 3_600, renewable: true };
const END = NOW - 1_000 + 3_600_000;
const file = (name: string) => join(dir, name);
const lines = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8").trim().split("\n") : [];
const call = (name: string) => appendFileSync(file("calls"), `${name}\n`);
const read = <T>(name: string): T | undefined =>
  existsSync(file(name)) ? JSON.parse(readFileSync(file(name), "utf8")) as T : undefined;
const keep = <T>(name: string, value: T): T => {
  writeFileSync(file(name), JSON.stringify(value));
  return value;
};
const steps = lines("steps");
const run = lines("runs").length;
appendFileSync(file("runs"), "run\n");
const saved = (step: string) => {
  if (steps.includes(step)) return;
  appendFileSync(file("steps"), `${step}\n`);
  process.kill(process.pid, "SIGKILL");
};

interface Sent { artifact: SellerDeliveredArtifact; observedAt: number }
const ended = `${sellerFulfilmentCheckpointKey.deliveryReconciliation(2)}:intent`;
/** What the chain shows. Once the failure is saved, the entitlement arrives after all: too late to change it. */
const sent = () => read<Sent>("sent") ?? (ends !== "late" && steps.includes(ended)
  ? { artifact: h.fixture.artifact, observedAt: END + 1 }
  : undefined);
const over = () => ends === "late" ? read<Sent>("sent") !== undefined : steps.includes(ends);
const absent = { status: "absent" as const, reason: "nothing was sent" };
const delivered = { reconciliationId: "delivery:1" };

const store = await createFsFencedSessionStore({ dir: file("sessions") });
const permits = await createFsSellerReceiptStore({ dir: file("permits") });
const h = durableHarness(SPEC, { store, workerId: `run-${run}` });
const { fixture, deps, durability } = h;
let permitId = read<string>("permit");
if (permitId === undefined) {
  const claimed = await permits.claim(fixture.claim);
  if (claimed.status !== "claimed") throw new Error(claimed.status);
  permitId = keep("permit", claimed.permitId);
}
deps.receiptStore = {
  claim: async () => { throw new Error("unexpected payment claim"); },
  inspectPermit: (id) => permits.inspectPermit(id),
  consumePermit: async (id, handoff) => {
    const used = await permits.consumePermit(id, handoff);
    saved("permit");
    return used;
  },
};
deps.nowMs = () => over() ? END + run : NOW;
deps.evidenceSigner = { ...deps.evidenceSigner, sign: (bytes, context) => {
  call("evidenceSigner");
  return h.fixture.deps.evidenceSigner.sign(bytes, context);
} };
deps.submitDelivery = async ({ artifact }) => {
  call("delivery");
  keep<Sent>("sent", { artifact, observedAt: ends === "late" ? END : NOW });
  return { status: "accepted", ...delivered };
};
deps.reconcileDelivery = async () => {
  const there = sent();
  return there ? { status: "complete", ...delivered, observedAt: there.observedAt } : absent;
};
deps.resolveDelivery = async () => {
  const there = sent();
  if (!there) return { status: "indeterminate", reason: "nothing is there" };
  const hash = contentHash(there.artifact.cleartextPayload as Record<string, unknown>);
  return { status: "verified", value: { artifact: there.artifact, anchorReceipt: anchorReceipt(`dacs4:entitlement:${fixture.claim.jobId}:0`, hash) } };
};
const { anchorEvidence } = deps;
deps.anchorEvidence = async (input) => {
  call("evidence");
  keep("published", input.evidence);
  return keep("anchored", await anchorEvidence(input));
};
deps.resolveEvidence = async () => ({ status: "verified", value: read("published") });

durability.leaseNowMs = () => NOW + run * 120_000;
durability.reconcileDeliverySubmission = async () => read<Sent>("sent") ? { status: "accepted", ...delivered } : absent;
durability.reconcileEvidencePublication = async () => read<Awaited<ReturnType<typeof anchorEvidence>>>("anchored") ?? absent;
const { publishFinalSessionReceipt } = durability;
durability.publishFinalSessionReceipt = async (input) => {
  call("final");
  const output = await publishFinalSessionReceipt(input);
  writeFileSync(file("final"), "recorded");
  return output;
};
durability.reconcileFinalSessionReceipt = async () => existsSync(file("final"))
  ? { status: "recorded", receipt: h.finalReceipt }
  : absent;
durability.store = {
  ...store,
  claimCheckpoint: async (input) => {
    const result = await store.claimCheckpoint(input);
    if (result.ok) saved(`${input.key}:intent`);
    return result;
  },
  transition: async (input) => {
    const result = await store.transition(input);
    if (result.ok && input.checkpoint) saved(`${input.checkpoint.key}:${input.checkpoint.stage}`);
    return result;
  },
};

console.log(JSON.stringify(await runDurableFulfilmentCore({ ...fixture.request, paymentPermitId: permitId }, deps, durability)));
