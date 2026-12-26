import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { SellerDeliverableSpec } from "../../src/agent/runFulfilmentCore.js";
import {
  getSellerFulfilmentStatus,
  runDurableFulfilmentCore,
  sellerFulfilmentCheckpointKey,
} from "../../src/agent/runDurableFulfilmentCore.js";
import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import {
  NOW,
  controlledStore,
  durableHarness,
  type DurableHarness,
  type EffectName,
} from "../helpers/durableFulfilmentHarness.js";

const PHASE = 2;
const WAIT = 60_000;

/** What the host's function does with the bytes that it gets, and what it answers. */
interface Use { overwrites: boolean; answer: "valid" | "invalid" | "throws" }
const READS: Use = { overwrites: false, answer: "valid" };

interface HostFunction {
  name: string;
  spec?: SellerDeliverableSpec;
  code: string;
  thrown: string;
  install: (h: DurableHarness, next: () => Use) => void;
}

// The verdict of a verifier that treats its bytes as `use` says.
function verdict(bytes: Uint8Array, use: Use) {
  if (use.answer === "throws") throw new Error("key service is down");
  if (use.overwrites) bytes.fill(0);
  return use.answer === "valid"
    ? { disposition: "valid" as const }
    : { disposition: "invalid" as const, reason: "signature mismatch" };
}

const ENTITLEMENT: HostFunction = {
  name: "entitlement verifier",
  spec: { kind: "entitlement", durationSec: 3_600, renewable: true },
  code: "delivery-preparation-indeterminate",
  thrown: "entitlement signature verification threw: Error: key service is down",
  install: (h, next) => {
    h.deps.verifyEntitlementSignature = async ({ signedBytes }) => verdict(signedBytes, next());
  },
};
const PAYLOAD: HostFunction = {
  name: "payload signature verifier",
  spec: {
    kind: "attested-payload",
    payloadFormat: "application/json",
    verificationMethod: { kind: "self-signed" },
  },
  code: "delivery-preparation-indeterminate",
  thrown: "payload signature verification threw: Error: key service is down",
  install: (h, next) => {
    h.deps.verifyPayloadAttestationSignature = async ({ signedBytes }) => verdict(signedBytes, next());
  },
};
const SIGNER: HostFunction = {
  name: "audit-source signer",
  code: "audit-source-commitment-indeterminate",
  thrown: "audit-source commitment signing failed: Error: key service is down",
  install: (h, next) => {
    const signer = h.deps.auditSourceCommitmentSigner;
    h.deps.auditSourceCommitmentSigner = {
      ...signer,
      sign: async (bytes, context) => {
        const use = next();
        if (use.answer === "throws") throw new Error("key service is down");
        // An invalid signature is one over other bytes.
        const signature = await signer.sign(use.answer === "valid" ? bytes : new Uint8Array(bytes.length), context);
        if (use.overwrites) bytes.fill(0);
        return signature;
      },
    };
  },
};

const directories: string[] = [];
afterAll(async () => {
  for (const dir of directories) await rm(dir, { recursive: true, force: true });
});

/** An order whose payment is claimed, over stores on disk that each `start` opens again as a new process does. */
async function paidOrder(host: HostFunction) {
  const dir = await mkdtemp(join(tmpdir(), "dacs-changed-bytes-"));
  directories.push(dir);
  const { claim } = durableHarness(host.spec).fixture;
  // The permit store on disk keeps JSON only, so the order with raw bytes uses the harness's store, which outlives the process.
  const kept = host.spec?.kind === "attested-payload" ? controlledStore(claim) : undefined;
  const openPermits = async () => kept ?? createFsSellerReceiptStore({ dir: join(dir, "permits") });
  const claimed = await (await openPermits()).claim(claim);
  if (claimed.status !== "claimed") throw new Error(`payment was not claimed: ${claimed.status}`);
  const { permitId } = claimed;
  const processes: DurableHarness["counts"][] = [];
  let payment = 0;
  const count = (name: EffectName) => processes.reduce((sum, counts) => sum + counts[name], 0);

  return {
    claim,
    /** How often each effect was asked for, over all processes. */
    made: () => ({ payment, payload: count("payload"), delivery: count("delivery"), evidence: count("evidence"), final: count("final") }),
    permit: async () => (await openPermits()).inspectPermit(permitId),
    /** Every saved file with its text. */
    files: async () => {
      const entries = await readdir(dir, { recursive: true, withFileTypes: true });
      const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
      return Promise.all(paths.map(async (path) => [path, await readFile(path, "utf8")]));
    },
    start: async (useOf: (call: number) => Use) => {
      const permits = await openPermits();
      const store = await createFsFencedSessionStore({ dir: join(dir, "sessions") });
      const h = durableHarness(host.spec, { store });
      processes.push(h.counts);
      const signed = { evidence: 0, auditSource: 0 };
      let calls = 0;
      host.install(h, () => useOf(calls += 1));
      h.deps.receiptStore = {
        claim: (input) => { payment += 1; return permits.claim(input); },
        inspectPermit: (id) => permits.inspectPermit(id),
        consumePermit: (id, handoff) => permits.consumePermit(id, handoff),
      };
      h.deps.reconcileDelivery = async () => count("delivery") === 0
        ? { status: "absent", reason: "nothing was delivered" }
        : { status: "complete", reconciliationId: "delivery:01J8ME0SXKQ4T9V2RC5HJ6WX7D:1", observedAt: NOW };
      const { evidenceSigner, auditSourceCommitmentSigner } = h.deps;
      h.deps.evidenceSigner = { ...evidenceSigner,
        sign: (bytes, context) => { signed.evidence += 1; return evidenceSigner.sign(bytes, context); } };
      h.deps.auditSourceCommitmentSigner = { ...auditSourceCommitmentSigner,
        sign: (bytes, context) => { signed.auditSource += 1; return auditSourceCommitmentSigner.sign(bytes, context); } };
      const request = { ...h.fixture.request, paymentPermitId: permitId };
      return {
        store,
        signed,
        run: () => runDurableFulfilmentCore(request, h.deps, h.durability),
        status: () => getSellerFulfilmentStatus(store, claim.jobId, PHASE),
      };
    },
  };
}

type Order = Awaited<ReturnType<typeof paidOrder>>;

const NOTHING_MADE = { payment: 0, payload: 0, delivery: 0, evidence: 0, final: 0 };

/** Starts a new process whose function only reads its bytes, and expects the order to end with one of each effect. */
async function expectCompletedAfterRestart(order: Order, host: HostFunction, auditSource: 0 | 1) {
  const restarted = await order.start(() => READS);
  const done = await restarted.run();
  expect(done, JSON.stringify(done)).toMatchObject({ decision: "completed", evidence: { outcome: "success" } });
  expect(await restarted.run()).toEqual(done);
  expect(order.made()).toEqual({ payment: 0, payload: host === PAYLOAD ? 1 : 0, delivery: 1, evidence: 1, final: 1 });
  expect(restarted.signed).toEqual({ evidence: 1, auditSource });
  expect(await order.permit()).toMatchObject({
    status: "already-consumed", claim: order.claim, handoff: { candidate: { status: "prepared" } },
  });
  const status = await restarted.status();
  expect(status).toMatchObject({
    status: "ok", phase: `seller:delivery-completed:${PHASE}`, delivery: "outcome", evidence: "outcome",
  });
  expect(status).not.toHaveProperty("lease");
}

// Each order has its own folder, so the tests run side by side.
describe.concurrent("a paid order whose host function changes the bytes that it was given", () => {
  test.each([ENTITLEMENT, PAYLOAD, SIGNER])("waits through three tries of the $name and is completed once it only reads", async (host) => {
    const order = await paidOrder(host);
    const use: Use = { overwrites: true, answer: "valid" };
    const waiting = await order.start(() => use);
    const saved = await order.files();
    for (const answer of ["valid", "invalid", "valid"] as const) {
      use.answer = answer;
      expect(await waiting.run()).toEqual({
        decision: "indeterminate",
        code: host.code,
        reasons: [`${host.name} mutated its exact inputs`],
        fulfilmentId: expect.any(String) as string,
        safeToRetryDelivery: true,
      });
      expect(order.made()).toEqual(NOTHING_MADE);
      expect(waiting.signed.evidence).toBe(0);
      expect(await order.permit()).toEqual({ status: "available", claim: order.claim });
      expect(await waiting.status()).toEqual({ status: "missing" });
      expect(await order.files()).toEqual(saved);
    }
    await expectCompletedAfterRestart(order, host, 1);
  }, WAIT);

  test.each([
    { host: ENTITLEMENT, from: 2, step: "the delivery", code: "delivery-verification-indeterminate", payload: 0, delivery: 1 },
    { host: PAYLOAD, from: 2, step: "the payload record", code: "payload-attestation-publication-pending", payload: 1, delivery: 0 },
    { host: PAYLOAD, from: 3, step: "the delivery", code: "delivery-verification-indeterminate", payload: 1, delivery: 1 },
  ])("waits when the $host.name changes them after $step was sent, and sends nothing twice", async ({ host, from, code, payload, delivery }) => {
    const order = await paidOrder(host);
    const waiting = await order.start((call) => call < from ? READS : { overwrites: true, answer: call % 2 === 0 ? "invalid" : "valid" });
    const reason = `${host.name} mutated its exact inputs`;
    const later = { code: "delivery-preparation-indeterminate", reasons: [`retained fulfilment candidate is not valid: ${reason}`] };
    for (const expected of [{ code, reasons: [reason] }, later, later, later]) {
      const result = await waiting.run();
      expect(result, JSON.stringify(result)).toMatchObject({
        decision: "indeterminate",
        ...expected,
        safeToRetryDelivery: false,
        consumedPaymentAuthorization: order.claim.authorization,
      });
      expect(result).not.toHaveProperty("evidence");
      expect(order.made()).toEqual({ ...NOTHING_MADE, payload, delivery });
      expect(waiting.signed).toEqual({ evidence: 0, auditSource: 1 });
      const status = await waiting.status();
      expect(status).toMatchObject({ status: "ok", delivery: delivery === 1 ? "outcome" : "not-started", evidence: "not-started" });
      expect(status).not.toHaveProperty("lease");
      const loaded = await waiting.store.load(order.claim.jobId);
      if (loaded.status !== "ok") throw new Error(`session is ${loaded.status}`);
      const keys = loaded.record.checkpoints.map((checkpoint) => checkpoint.key);
      for (const end of ["dpaTerminalFailure", "terminalFailureSource", "evidencePublication", "finalReceipt", "result"] as const) {
        expect(keys).not.toContain(sellerFulfilmentCheckpointKey[end](PHASE));
      }
    }
    await expectCompletedAfterRestart(order, host, 0);
  }, WAIT);

  test.each([ENTITLEMENT, PAYLOAD])("ends with one signed failure when the $name only reads them and answers invalid", async (host) => {
    const order = await paidOrder(host);
    const process = await order.start(() => ({ overwrites: false, answer: "invalid" }));
    const refused = await process.run();
    expect(refused, JSON.stringify(refused)).toMatchObject({
      decision: "failed",
      errorClass: "permanent",
      evidence: { outcome: "failure", reason: "signature mismatch" },
      consumedPaymentAuthorization: order.claim.authorization,
    });
    expect(order.made()).toEqual({ ...NOTHING_MADE, evidence: 1, final: 1 });
    expect(process.signed).toEqual({ evidence: 1, auditSource: 1 });
    expect(await order.permit()).toMatchObject({
      status: "already-consumed", handoff: { candidate: { status: "preparation-failed", reason: "signature mismatch" } },
    });
  }, WAIT);

  test.each([
    { host: ENTITLEMENT, answer: "throws", reason: ENTITLEMENT.thrown },
    { host: PAYLOAD, answer: "throws", reason: PAYLOAD.thrown },
    { host: SIGNER, answer: "throws", reason: SIGNER.thrown },
    { host: SIGNER, answer: "invalid", reason: "signature mismatch" },
  ] as const)("waits when the $host.name only reads them: $answer", async ({ host, answer, reason }) => {
    const order = await paidOrder(host);
    const process = await order.start(() => ({ overwrites: false, answer }));
    expect(await process.run()).toMatchObject({
      decision: "indeterminate", code: host.code, reasons: [reason], safeToRetryDelivery: true,
    });
    expect(order.made()).toEqual(NOTHING_MADE);
    expect(process.signed.evidence).toBe(0);
    expect(await order.permit()).toEqual({ status: "available", claim: order.claim });
  }, WAIT);
});
