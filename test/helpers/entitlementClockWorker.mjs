import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { createInMemoryFencedSessionStore } from "../../dist/agent/fencedSessionStore.js";
import {
  runDurableFulfilmentCore,
  sellerFulfilmentCheckpointKey as key,
} from "../../dist/agent/runDurableFulfilmentCore.js";
import { createFsSellerReceiptStore } from "../../dist/seller/receiptStoreFs.js";

const [dir, step] = process.argv.slice(2);
const { claim, request, agreement, listing, source, artifact, signer, now, block, delivered } = deserialize(readFileSync(0));
const record = (event) => appendFileSync(join(dir, "effects"), event + "\n");
function saved(point) {
  if (step !== point) return;
  writeFileSync(join(dir, "stopped"), point);
  process.kill(process.pid, "SIGKILL");
}

const permits = await createFsSellerReceiptStore({ dir: join(dir, "permits") });
const store = createInMemoryFencedSessionStore();
const writes = [];
function journal(method, input) {
  writes.push([method, input]);
  writeFileSync(join(dir, "session"), serialize(writes));
}
const payment = await permits.claim(claim);
if (payment.status !== "claimed") throw new Error(payment.status);
writeFileSync(join(dir, "permit"), payment.permitId);
record("payment");
saved("payment");

const names = new Map([
  [key.handoff(2), "handoff"], [key.delivery(2), "delivery"], [key.deliveryReconciliation(2), "block"],
]);
const valid = async () => ({ disposition: "valid" });
const pending = async () => ({ status: "indeterminate", reason: "waiting" });
let sent = false;
const result = await runDurableFulfilmentCore({ ...request, paymentPermitId: payment.permitId }, {
  nowMs: () => now,
  auditSourceProfile: "v2",
  resolveAuditSource: async () => ({ status: "verified", value: source }),
  resolveAgreement: async () => ({ status: "verified", value: agreement }),
  resolveListing: async () => ({ status: "verified", value: listing }),
  prepareDelivery: async () => ({ status: "prepared", delivery: { artifact } }),
  verifyAnchorReceipt: valid,
  verifyEntitlementSignature: valid,
  verifyEvidenceSignature: valid,
  verifyAuditSourceCommitmentSignature: valid,
  receiptStore: {
    ...permits,
    async consumePermit(...args) {
      const result = await permits.consumePermit(...args);
      record("consume");
      saved("permit");
      return result;
    },
  },
  auditSourceCommitmentSigner: { ...signer, sign() { record("audit"); return "c2ln"; } },
  evidenceSigner: { ...signer, sign() { record("evidence"); return "c2ln"; } },
  async submitDelivery() {
    record("send");
    sent = true;
    saved("send");
    return { status: "accepted", reconciliationId: block.reconciliationId };
  },
  reconcileDelivery: async () => sent ? block : { status: "absent", reason: "nothing submitted" },
  // The second read of the delivery names the block of the first one.
  resolveDelivery: async () => sent ? delivered : pending(),
  anchorEvidence: pending,
  resolveEvidence: pending,
}, {
  workerId: "first",
  leaseTtlMs: 60_000,
  leaseNowMs: () => now,
  store: {
    ...store,
    async create(input) {
      const result = await store.create(input);
      journal("create", input);
      saved("session");
      return result;
    },
    async acquireLease(input) {
      const result = await store.acquireLease(input);
      if (result.ok) journal("acquireLease", input);
      if (result.ok) saved("lease");
      return result;
    },
    async renewLease(input) {
      const result = await store.renewLease(input);
      if (result.ok) journal("renewLease", input);
      return result;
    },
    async bindSessionAuthorization(input) {
      const result = await store.bindSessionAuthorization(input);
      if (result.ok) journal("bindSessionAuthorization", input);
      if (result.ok) saved("binding");
      return result;
    },
    async claimCheckpoint(input) {
      const result = await store.claimCheckpoint(input);
      if (result.ok) journal("claimCheckpoint", input);
      if (result.ok) saved(names.get(input.key) + " intent");
      return result;
    },
    async transition(input) {
      const result = await store.transition(input);
      if (result.ok) journal("transition", input);
      if (result.ok && input.checkpoint) saved(names.get(input.checkpoint.key) + " outcome");
      if (result.ok && input.receipt) saved(input.receipt.kind + " receipt");
      return result;
    },
  },
  reconcileDeliverySubmission: pending,
  reconcileEvidencePublication: pending,
  reconcilePayloadAttestation: pending,
  publishFinalSessionReceipt: pending,
  reconcileFinalSessionReceipt: pending,
});
if (result.decision === "indeterminate") saved(result.code);
throw new Error(JSON.stringify(result));
