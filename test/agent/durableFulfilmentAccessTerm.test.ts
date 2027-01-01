import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import {
  getSellerFulfilmentStatus,
  runDurableFulfilmentCore,
  sellerFulfilmentCheckpointKey,
} from "../../src/agent/runDurableFulfilmentCore.js";
import {
  runFulfilmentCore,
  type SellerDeliverableSpec,
  type SellerDeliveredArtifact,
} from "../../src/agent/runFulfilmentCore.js";
import { contentHash } from "../../src/canonical/index.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import { NOW, anchorReceipt, defaultArtifact, durableHarness, fixture } from "../helpers/durableFulfilmentHarness.js";
import { crashFulfilmentWorker } from "../helpers/fulfilmentCrash.js";
import { buildTestChild } from "../support/negotiationChild.js";

// The access term rules belong to the two-sided build. The ordinary cases at the end switch it off.
const wire = vi.hoisted(() => ({ on: true }));
vi.mock("../../src/wire/revision.js", () => ({ get phaseOneWire() { return wire.on; } }));

const PHASE = 2;
const WAIT = 60_000;
const HOUR = 3_600_000;
const SPEC: SellerDeliverableSpec = { kind: "entitlement", durationSec: 3_600, renewable: true };
/** The first millisecond at which the entitlement that the preparer keeps is over. */
const END = NOW - 1_000 + HOUR;
const JOB = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const DELIVERY_ID = `delivery:${JOB}:1`;

const TERM_PASSED = {
  decision: "indeterminate",
  code: "access-term-passed-while-waiting",
  reasons: ["the access term passed while waiting"],
  fulfilmentId: expect.any(String) as string,
};

const UNSENT = "the access term ended before anything was sent";
const late = (artifact: SellerDeliveredArtifact) =>
  "the delivery arrived late, at or after the end of its access term; its content hash is " +
  contentHash(artifact.cleartextPayload as Record<string, unknown>);

/** The seller's entitlement of one hour from `startsAt` on. */
function grant(startsAt: number, changes: Record<string, unknown> = {}): SellerDeliveredArtifact {
  const kept = defaultArtifact(SPEC).cleartextPayload as Record<string, unknown>;
  const record = { ...kept, startsAt, endsAt: startsAt + HOUR, ...changes };
  return { kind: "deliver-entitlement", cleartextPayload: record, anchoredValue: structuredClone(record) };
}

type Calls = Map<string, number>;

/** The same functions; each call is counted under its name. */
function counted<T extends object>(target: T, calls: Calls, prefix = ""): T {
  return Object.fromEntries(Object.entries(target).map(([name, value]: [string, unknown]) => {
    if (typeof value !== "function") return [name, value];
    const call = value as (...args: unknown[]) => unknown;
    calls.set(prefix + name, calls.get(prefix + name) ?? 0);
    return [name, (...args: unknown[]) => {
      calls.set(prefix + name, (calls.get(prefix + name) ?? 0) + 1);
      return call.apply(target, args);
    }];
  })) as T;
}

const directories: string[] = [];
afterAll(async () => {
  for (const dir of directories) await rm(dir, { recursive: true, force: true });
});

/** A paid order over stores on disk that each `start` opens again, as a new process does. */
async function paidOrder(directory?: string, retainedPermit?: string) {
  const dir = directory ?? await mkdtemp(join(tmpdir(), "dacs-access-term-"));
  if (!directory) directories.push(dir);
  const { claim } = durableHarness(SPEC).fixture;
  const openPermits = () => createFsSellerReceiptStore({ dir: join(dir, "permits") });
  let permitId = retainedPermit;
  if (!permitId) {
    const claimed = await (await openPermits()).claim(claim);
    if (claimed.status !== "claimed") throw new Error(`payment was not claimed: ${claimed.status}`);
    permitId = claimed.permitId;
  }
  const calls: Calls = new Map();
  let sent: { artifact: SellerDeliveredArtifact; observedAt: number } | undefined;

  /** What the clock says and what the host's functions do. A test changes it as time passes. */
  const host = {
    now: NOW,
    grant: grant(NOW - 1_000),
    permitId,
    permitsReadable: true,
    verifier: "reads" as "reads" | "overwrites" | "throws" | "refuses",
    /** Set: the clock says this once the verifier has answered. */
    verifiedAt: undefined as number | undefined,
    signerOverwrites: false,
    /** The process ends right after the permit was used. */
    endsAfterPermit: false,
    afterDeliveryIntent: undefined as (() => void) | undefined,
    absentAt: undefined as number | undefined,
    clockInvalid: false,
    /** Set: the clock says this once the delivery has arrived. */
    arrivesAt: undefined as number | undefined,
    readable: true,
    /** Set: what the reconciler answers instead of what it sees. */
    reconciler: undefined as (() => unknown) | undefined,
    /** Set: what the submission's own reconciler answers. */
    submission: undefined as unknown,
    /** The process ends right after it saved the step in front of the sending. */
    endsBeforeSending: false,
  };

  const start = async () => {
    const permits = await openPermits();
    const store = await createFsFencedSessionStore({ dir: join(dir, "sessions") });
    const h = durableHarness(SPEC, { store });
    let ended = false;
    const signer = h.deps.auditSourceCommitmentSigner;
    const deps = counted({
      ...h.deps,
      nowMs: () => host.clockInvalid ? NaN : host.now,
      prepareDelivery: async () => ({ status: "prepared" as const, delivery: { artifact: structuredClone(host.grant) } }),
      verifyEntitlementSignature: async ({ signedBytes }: { signedBytes: Uint8Array }) => {
        if (host.verifier === "throws") throw new Error("key service is down");
        if (host.verifier === "overwrites") signedBytes.fill(0);
        host.now = host.verifiedAt ?? host.now;
        return host.verifier === "refuses"
          ? { disposition: "invalid" as const, reason: "signature mismatch" }
          : { disposition: "valid" as const };
      },
      submitDelivery: async ({ artifact }: { artifact: Readonly<SellerDeliveredArtifact> }) => {
        if (host.endsBeforeSending) throw new Error("the process ended");
        host.now = host.arrivesAt ?? host.now;
        sent = { artifact: structuredClone(artifact), observedAt: host.now };
        return { status: "accepted" as const, reconciliationId: DELIVERY_ID };
      },
      reconcileDelivery: async () => host.reconciler
        ? host.reconciler() as { status: "absent"; reason: string }
        : sent
          ? { status: "complete" as const, reconciliationId: DELIVERY_ID, observedAt: sent.observedAt }
          : { status: "absent" as const, reason: "nothing was sent" },
      resolveDelivery: async () => sent && host.readable
        ? {
            status: "verified" as const,
            value: {
              artifact: structuredClone(sent.artifact),
              anchorReceipt: anchorReceipt(
                `dacs4:entitlement:${JOB}:0`,
                contentHash(sent.artifact.cleartextPayload as Record<string, unknown>),
              ),
            },
          }
        : { status: "indeterminate" as const, reason: "the node is down" },
      evidenceSigner: counted(h.deps.evidenceSigner, calls, "evidenceSigner."),
      auditSourceCommitmentSigner: counted({
        ...signer,
        sign: async (bytes: Uint8Array, context: Parameters<typeof signer.sign>[1]) => {
          const signature = await signer.sign(bytes, context);
          if (host.signerOverwrites) bytes.fill(0);
          return signature;
        },
      }, calls, "auditSourceCommitmentSigner."),
      receiptStore: counted({
        claim: permits.claim,
        inspectPermit: async (id: string) => {
          if (ended || !host.permitsReadable) throw new Error("the permit store is down");
          return permits.inspectPermit(id);
        },
        consumePermit: async (...input: Parameters<typeof permits.consumePermit>) => {
          const used = await permits.consumePermit(...input);
          if (!host.endsAfterPermit) return used;
          ended = true;
          throw new Error("the process ended");
        },
      }, calls, "receiptStore."),
    }, calls);
    const durability = counted({
      ...h.durability,
      leaseNowMs: () => host.now,
      store: {
        ...store,
        async claimCheckpoint(input: Parameters<typeof store.claimCheckpoint>[0]) {
          const result = await store.claimCheckpoint(input);
          if (result.ok && input.key === sellerFulfilmentCheckpointKey.delivery(PHASE)) host.afterDeliveryIntent?.();
          return result;
        },
      },
      async reconcileDeliverySubmission(input: Parameters<typeof h.durability.reconcileDeliverySubmission>[0]) {
        if (host.submission !== undefined) return host.submission as { status: "absent"; reason: string };
        if (host.absentAt === undefined) return h.durability.reconcileDeliverySubmission(input);
        host.now = host.absentAt;
        return { status: "absent" as const, reason: "nothing was sent" };
      },
    }, calls);
    return {
      store,
      run: () => runDurableFulfilmentCore({ ...h.fixture.request, paymentPermitId: host.permitId }, deps, durability),
      status: () => getSellerFulfilmentStatus(store, claim.jobId, PHASE),
    };
  };

  return {
    claim,
    host,
    calls,
    start,
    /** The entitlement reaches the buyer without this seller's doing, for example from a second sender. */
    arrive: () => { sent = { artifact: structuredClone(host.grant), observedAt: host.now }; },
    permit: async () => (await openPermits()).inspectPermit(permitId),
    /** Every saved file with its text. */
    files: async () => {
      const entries = await readdir(dir, { recursive: true, withFileTypes: true });
      const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
      return Promise.all(paths.map(async (path) => [path, await readFile(path, "utf8")]));
    },
    /** How often each effect was asked for, over all processes. */
    made: () => ({
      payment: calls.get("receiptStore.claim") ?? 0,
      delivery: calls.get("submitDelivery") ?? 0,
      signedEvidence: calls.get("evidenceSigner.sign") ?? 0,
      evidence: calls.get("anchorEvidence") ?? 0,
      final: calls.get("publishFinalSessionReceipt") ?? 0,
    }),
  };
}

type Order = Awaited<ReturnType<typeof paidOrder>>;
type Process = Awaited<ReturnType<Order["start"]>>;

const NOTHING_MADE = { payment: 0, delivery: 0, signedEvidence: 0, evidence: 0, final: 0 };
const ALL_MADE = { payment: 0, delivery: 1, signedEvidence: 1, evidence: 1, final: 1 };

/** The order stays open with its permit unused: nothing is delivered or signed, and nothing is saved. */
async function expectOpen(order: Order, process: Process) {
  const result = await process.run();
  expect(result, JSON.stringify(result)).toEqual({ ...TERM_PASSED, safeToRetryDelivery: true });
  expect(order.made()).toEqual(NOTHING_MADE);
  expect(await order.permit()).toEqual({ status: "available", claim: order.claim });
  expect(await process.status()).toEqual({ status: "missing" });
}

/** The order ends in one signed failure, and each later run gives the same answer. */
async function expectEnded(order: Order, process: Process, reason: string, observedAt: number, delivery: 0 | 1 = 0) {
  const result = await process.run();
  expect(result, JSON.stringify(result)).toMatchObject({
    decision: "failed",
    errorClass: "permanent",
    evidence: { outcome: "failure", phase: "deliver-entitlement", reason, observedAt },
    bundleContribution: { phaseSummary: { outcome: "fail", errorClass: "permanent" } },
    consumedPaymentAuthorization: order.claim.authorization,
  });
  expect(result).not.toHaveProperty("evidence.deliverableContentHash");
  expect(await process.run()).toEqual(result);
  expect(await (await order.start()).run()).toEqual(result);
  expect(order.made()).toEqual({ ...ALL_MADE, delivery });
  expect(await process.status()).toMatchObject({ status: "ok", evidence: "outcome" });
  return result;
}

/** The order waits with its permit used, because nothing proves what became of the delivery. */
async function expectUndecided(order: Order, process: Process, code: string) {
  const result = await process.run();
  expect(result, JSON.stringify(result)).toMatchObject({ decision: "indeterminate", code, safeToRetryDelivery: false });
  expect(order.made()).toEqual({ ...NOTHING_MADE, delivery: order.made().delivery });
  expect(await order.permit()).toMatchObject({
    status: "already-consumed", claim: order.claim, handoff: { candidate: { status: "prepared" } },
  });
  expect(await process.status()).not.toHaveProperty("lease");
  const loaded = await process.store.load(order.claim.jobId);
  if (loaded.status !== "ok") throw new Error(`session is ${loaded.status}`);
  expect(loaded.record.receipts.map((receipt) => receipt.kind)).toEqual(["agreement", "settlement"]);
  const keys = loaded.record.checkpoints.map((checkpoint) => checkpoint.key);
  for (const end of ["terminalFailureSource", "evidencePublication", "finalReceipt", "result"] as const) {
    expect(keys).not.toContain(sellerFulfilmentCheckpointKey[end](PHASE));
  }
}

async function expectCompleted(order: Order, process: Process) {
  const done = await process.run();
  expect(done, JSON.stringify(done)).toMatchObject({ decision: "completed", evidence: { outcome: "success" } });
  expect(await process.run()).toEqual(done);
  expect(order.made()).toEqual(ALL_MADE);
}

/** Hands in a fresh entitlement after a restart, and expects it to complete the order. */
async function expectFreshOneCompletes(order: Order) {
  order.host.grant = grant(order.host.now);
  await expectCompleted(order, await order.start());
  expect(await order.permit()).toMatchObject({ handoff: { candidate: { delivery: { artifact: order.host.grant } } } });
}

// Each order has its own folder, so the tests run side by side.
async function restartWithIntent(name: string) {
  const dir = await crashFulfilmentWorker(import.meta.url, name, async (path, crash) => {
    const order = await paidOrder(path);
    await writeFile(join(path, "permit-id"), order.host.permitId);
    order.host.afterDeliveryIntent = () => {
      expect(order.made()).toEqual(NOTHING_MADE);
      crash();
    };
    await (await order.start()).run();
  });
  const order = await paidOrder(dir, await readFile(join(dir, "permit-id"), "utf8"));
  order.host.now = END - 10;
  return order;
}

test("rechecks the access term after a saved intent and five seconds of reconciliation", async ({ task }) => {
  const order = await restartWithIntent(task.name);
  order.host.absentAt = order.host.now + 5_000;
  const restarted = await order.start();
  expect(await restarted.status()).toMatchObject({ status: "ok", delivery: "intent" });
  const result = await restarted.run();
  expect(order.calls.get("reconcileDeliverySubmission")).toBe(1);
  expect(order.made()).toEqual(NOTHING_MADE);
  expect(result).toEqual({ ...TERM_PASSED, safeToRetryDelivery: false, consumedPaymentAuthorization: order.claim.authorization });
  expect(await (await order.start()).run()).toEqual(result);
  expect(await restarted.status()).toMatchObject({ delivery: "intent", evidence: "not-started" });
  expect(order.made()).toEqual(NOTHING_MADE);
}, WAIT);

test("submits a recovered intent once when absence is proven one millisecond before the end", async ({ task }) => {
  const order = await restartWithIntent(task.name);
  order.host.absentAt = END - 1;
  await expectCompleted(order, await order.start());
  expect(order.calls.get("reconcileDeliverySubmission")).toBe(1);
  expect(order.host.now).toBe(END - 1);
}, WAIT);

test.each(["at the end", "with an invalid clock"])("keeps a fresh intent open %s", async (moment) => {
  const order = await paidOrder();
  order.host.now = END - 10;
  order.host.afterDeliveryIntent = () => {
    if (moment === "at the end") order.host.now = END;
    else order.host.clockInvalid = true;
  };
  const worker = await order.start();
  const result = await worker.run();
  expect(order.made()).toEqual(NOTHING_MADE);
  expect(result).toMatchObject(moment === "at the end" ? TERM_PASSED : { decision: "indeterminate" });
  expect(await worker.status()).toMatchObject({ delivery: "intent", evidence: "not-started" });
}, WAIT);

describe.concurrent("a paid order whose access term ended while it waited", () => {
  test.each([
    ["the entitlement verifier overwrites its bytes", "delivery-preparation-indeterminate", { verifier: "overwrites" }, { verifier: "reads" }],
    ["the audit-source signer overwrites its bytes", "audit-source-commitment-indeterminate", { signerOverwrites: true }, { signerOverwrites: false }],
    ["the verifier is out until the term is over", "delivery-preparation-indeterminate", { verifier: "throws" }, { verifier: "reads" }],
  ] as const)("stays open with its permit unused when %s, and a fresh entitlement completes it", async (_waits, code, fault, repair) => {
    const order = await paidOrder();
    const saved = await order.files();
    Object.assign(order.host, fault);
    const waiting = await order.start();
    expect(await waiting.run()).toMatchObject({ decision: "indeterminate", code });
    order.host.now = END + HOUR;
    const late = await waiting.run();
    // An ended entitlement never gets as far as the signer.
    expect(late).toMatchObject("signerOverwrites" in fault ? TERM_PASSED : { decision: "indeterminate", code });

    Object.assign(order.host, repair);
    await expectOpen(order, waiting);
    await expectOpen(order, waiting);
    const restarted = await order.start();
    await expectOpen(order, restarted);
    order.host.now += 1_000 * HOUR;
    await expectOpen(order, restarted);
    expect(await order.files()).toEqual(saved);
    // Each try asked the preparer once. It handed in the entitlement that it keeps.
    expect(order.calls.get("prepareDelivery")).toBe(6);
    await expectFreshOneCompletes(order);
  }, WAIT);

  test("ends as failed with its permit used and nothing sent, once the verifier reads again", async () => {
    const order = await paidOrder();
    order.host.endsAfterPermit = true;
    expect(await (await order.start()).run()).toMatchObject({ decision: "indeterminate", code: "payment-permit-store-unavailable" });
    Object.assign(order.host, { endsAfterPermit: false, verifier: "overwrites" });
    const waiting = await order.start();
    expect(await waiting.run()).toMatchObject({ decision: "indeterminate", code: "delivery-preparation-indeterminate" });

    Object.assign(order.host, { now: END + HOUR, verifier: "reads" });
    const ended = await expectEnded(order, waiting, UNSENT, END);
    // The permit is bound to the entitlement that was kept with it, so the preparer isn't asked again.
    order.host.grant = grant(order.host.now);
    order.arrive();
    expect(await (await order.start()).run()).toEqual(ended);
    expect(order.calls.get("prepareDelivery")).toBe(1);
  }, WAIT);

  /** An order whose permit is used, with nothing sent, once its term is over. */
  async function usedAndOver(fault: Partial<Order["host"]> = { endsAfterPermit: true }) {
    const order = await paidOrder();
    Object.assign(order.host, fault);
    await (await order.start()).run();
    Object.assign(order.host, { endsAfterPermit: false, endsBeforeSending: false, now: END });
    return order;
  }

  test.each<[string, () => unknown]>([
    ["doesn't know", () => ({ status: "indeterminate", reason: "the node is down" })],
    ["still waits", () => ({ status: "pending", reason: "not included yet" })],
    ["fails", () => { throw new Error("no connection"); }],
    ["gives no answer", () => undefined],
    ["gives a proof without a reason", () => ({ status: "absent" })],
  ])("stays open with its permit used while the reconciler %s", async (_what, reconciler) => {
    const order = await usedAndOver();
    order.host.reconciler = reconciler;
    const process = await order.start();
    await expectUndecided(order, process, "delivery-reconciliation-pending");
    await expectUndecided(order, process, "delivery-reconciliation-pending");
    order.host.reconciler = undefined;
    await expectEnded(order, await order.start(), UNSENT, END);
  }, WAIT);

  test.each<[string, unknown, string]>([
    ["was accepted", { status: "accepted", reconciliationId: DELIVERY_ID }, "delivery-reconciliation-pending"],
    ["can't be read", { status: "indeterminate", reason: "the node is down" }, "delivery-reconciliation-pending"],
    ["was never made", { status: "absent", reason: "nothing under this key" }, TERM_PASSED.code],
  ])("asks for a submission that was begun and stays open: it %s", async (_what, submission, code) => {
    const order = await usedAndOver({ endsBeforeSending: true });
    expect(await (await order.start()).status()).toMatchObject({ delivery: "intent" });
    order.calls.set("submitDelivery", 0);
    order.host.submission = submission;
    const process = await order.start();
    await expectUndecided(order, process, code);
    await expectUndecided(order, await order.start(), code);
    expect(order.calls.get("submitDelivery")).toBe(0);
  }, WAIT);

  test("keeps the permit unused when the verifier answers only after the term is over", async () => {
    const order = await paidOrder();
    order.host.verifiedAt = END;
    const process = await order.start();
    await expectOpen(order, process);
    expect(order.calls.get("auditSourceCommitmentSigner.sign")).toBe(1);
    order.host.verifiedAt = undefined;
    await expectOpen(order, await order.start());
    await expectFreshOneCompletes(order);
  }, WAIT);

  describe.each([
    ["one millisecond before the end", END - 1, false],
    ["at the end", END, true],
  ] as const)("%s", (_at, now, over) => {
    test(over ? "it waits with its permit unused" : "it is prepared, sent and completed", async () => {
      const order = await paidOrder();
      order.host.now = now;
      const process = await order.start();
      if (!over) return expectCompleted(order, process);
      await expectOpen(order, process);
      return expectOpen(order, await order.start());
    }, WAIT);

    test(over ? "it ends as failed with its permit used and sends nothing" : "it is sent and completed with its permit used", async () => {
      const order = await paidOrder();
      order.host.endsAfterPermit = true;
      await (await order.start()).run();
      Object.assign(order.host, { endsAfterPermit: false, now });
      const process = await order.start();
      if (!over) return expectCompleted(order, process);
      return void await expectEnded(order, process, UNSENT, END);
    }, WAIT);

    test(over ? "an arriving delivery is recorded as late and ends the order as failed" : "an arriving delivery counts as delivered", async () => {
      const order = await paidOrder();
      Object.assign(order.host, { now: END - 2, arrivesAt: now });
      const process = await order.start();
      if (!over) return expectCompleted(order, process);
      return void await expectEnded(order, process, late(order.host.grant), END, 1);
    }, WAIT);
  });

  test("a delivery that arrived in time is completed after the end, and isn't sent again", async () => {
    const order = await paidOrder();
    order.host.readable = false;
    expect(await (await order.start()).run()).toMatchObject({ decision: "indeterminate", code: "delivery-resolution-pending" });
    Object.assign(order.host, { now: END + HOUR, readable: true });
    await expectCompleted(order, await order.start());
  }, WAIT);

  test("starts no refund and no renewal", async () => {
    const order = await paidOrder();
    order.host.now = END;
    const unused = await order.start();
    for (let run = 0; run < 3; run += 1) await expectOpen(order, unused);
    Object.assign(order.host, { now: NOW, endsAfterPermit: true });
    await (await order.start()).run();
    Object.assign(order.host, { now: END, endsAfterPermit: false });
    await expectEnded(order, await order.start(), UNSENT, END);

    // The host hands in no function that refunds or renews, and the preparer is asked once for each try with an unused permit.
    expect([...order.calls.keys()].filter((name) => /refund|renew|return/iu.test(name))).toEqual([]);
    expect(order.calls.get("prepareDelivery")).toBe(4);
    expect([...order.calls].filter(([, count]) => count > 0).map(([name]) => name).sort()).toEqual([
      "anchorEvidence", "auditSourceCommitmentSigner.sign", "evidenceSigner.sign", "leaseNowMs", "nowMs",
      "prepareDelivery", "publishFinalSessionReceipt", "receiptStore.consumePermit", "receiptStore.inspectPermit",
      "reconcileDelivery", "resolveAgreement", "resolveAuditSource", "resolveEvidence", "resolveListing",
      "verifyAnchorReceipt", "verifyAuditSourceCommitmentSignature", "verifyEntitlementSignature", "verifyEvidenceSignature",
    ]);
    expect(order.calls.get("auditSourceCommitmentSigner.sign")).toBe(1);
    expect(order.calls.get("receiptStore.consumePermit")).toBe(1);
  }, WAIT);

  test.each([
    ["names another buyer", { grantee: "did:demos:other" }, "reads", "entitlement is not bound to its parties and DeliverableSpec"],
    ["is a renewal", { renewalSeq: 1 }, "reads", "entitlement is not bound to its parties and DeliverableSpec"],
    ["has a wrong signature", {}, "refuses", "signature mismatch"],
  ] as const)("ends with one signed failure when its ended entitlement also %s", async (_wrong, changes, verifier, reason) => {
    const order = await paidOrder();
    Object.assign(order.host, { now: END, grant: grant(NOW - 1_000, changes), verifier });
    const refused = await (await order.start()).run();
    expect(refused, JSON.stringify(refused)).toMatchObject({
      decision: "failed", errorClass: "permanent", evidence: { outcome: "failure", reason },
    });
    expect(order.made()).toEqual({ ...ALL_MADE, delivery: 0 });
  }, WAIT);
});

describe("an ended access term without a payment that is proven", () => {
  test("is refused for its unknown permit", async () => {
    const order = await paidOrder();
    const saved = await order.files();
    Object.assign(order.host, { now: END, permitId: "permit-of-nobody" });
    expect(await (await order.start()).run()).toEqual({
      decision: "rejected",
      code: "payment-permit-invalid",
      reasons: ["payment permit is unknown, stale, or superseded"],
    });
    expect(order.made()).toEqual(NOTHING_MADE);
    expect(order.calls.get("prepareDelivery")).toBe(0);
    expect(await order.files()).toEqual(saved);
  }, WAIT);

  test("waits while the permit store can't be read, and says so", async () => {
    const order = await paidOrder();
    const saved = await order.files();
    Object.assign(order.host, { now: END, permitsReadable: false });
    expect(await (await order.start()).run()).toEqual({
      decision: "indeterminate",
      code: "durable-permit-inspection-failed",
      reasons: ["Error: the permit store is down"],
      safeToRetryDelivery: false,
    });
    expect(order.made()).toEqual(NOTHING_MADE);
    expect(order.calls.get("prepareDelivery")).toBe(0);
    expect(await order.files()).toEqual(saved);
    order.host.permitsReadable = true;
    await expectOpen(order, await order.start());
  }, WAIT);
});

describe.concurrent("an order whose process is killed after each saved step", () => {
  const child = "test/fixtures/access-term-child";
  /** Runs processes until one answers, and expects the same answer from one more. */
  async function runToAnswer(ends: string) {
    const dir = mkdtempSync(join(tmpdir(), "dacs-access-term-kill-"));
    directories.push(dir);
    buildTestChild(join(dir, "built"), child);
    writeFileSync(join(dir, "built/src/wire/revision.js"), "export const phaseOneWire = true;\n");
    const run = () => new Promise<{ killed: boolean; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [join(dir, "built", `${child}.js`), dir, ends], (error, stdout, stderr) =>
        resolve({ killed: error?.signal === "SIGKILL", stdout, stderr }));
    });
    let kills = 0;
    let next = await run();
    for (; next.killed && kills < 40; kills += 1) next = await run();
    expect(next.stdout, next.stderr).not.toBe("");
    const result = JSON.parse(next.stdout) as unknown;
    expect(JSON.parse((await run()).stdout)).toEqual(result);
    const lines = (name: string) => readFileSync(join(dir, name), "utf8").trim().split("\n");
    expect(kills).toBe(lines("steps").length);
    return { dir, result, lines };
  }

  test("stays open with the same answer when a submission was begun and never made", async () => {
    const { dir, result, lines } = await runToAnswer("seller:delivery:2:intent");
    expect(result).toMatchObject({ ...TERM_PASSED, fulfilmentId: expect.any(String) as string, safeToRetryDelivery: false });
    expect(lines("steps").at(-1)).toBe("seller:delivery:2:intent");
    expect(existsSync(join(dir, "calls"))).toBe(false);
  }, WAIT);

  test.each([
    ["its permit is used and nothing was begun", "permit", UNSENT, 0],
    ["the entitlement arrives at its end", "late", late(defaultArtifact(SPEC)), 1],
  ] as const)("ends once with the same signed failure when %s", async (_when, ends, reason, delivery) => {
    const { result, lines } = await runToAnswer(ends);
    expect(result).toMatchObject({ decision: "failed", evidence: { outcome: "failure", reason, observedAt: END } });
    expect(lines("steps")).toEqual(expect.arrayContaining([
      "permit", "seller:delivery-reconciliation:2:intent", "seller:delivery-reconciliation:2:outcome",
      "seller:evidence-publication:2:intent", "seller:terminal-failure-source:2:outcome",
      "seller:evidence-publication:2:outcome", "seller:final-receipt:2:outcome", "seller:result:2:outcome",
    ]));
    expect(lines("calls").sort()).toEqual([
      ...Array.from({ length: delivery }, () => "delivery"), "evidence", "evidenceSigner", "final",
    ]);
  }, WAIT);
});

describe("a paid order whose access term is over", () => {
  test.each([
    ["an ordinary one with an unused permit ends as failed", false, false, 0],
    ["a two-sided one with an unused permit stays open", true, false, 0],
    ["an ordinary one with a used permit still sends once", false, true, 1],
    ["a two-sided one with a used permit ends unsent", true, true, 0],
  ] as const)("%s", async (_name, twoSided, used, sends) => {
    wire.on = twoSided;
    try {
      const f = fixture(SPEC, used);
      let sent = 0;
      const { submitDelivery } = f.deps;
      f.deps.nowMs = () => END;
      f.deps.submitDelivery = (input) => { sent += 1; return submitDelivery(input); };
      f.deps.reconcileDelivery = async () => sent
        ? { status: "complete", reconciliationId: DELIVERY_ID, observedAt: END }
        : { status: "absent", reason: "nothing was sent" };
      expect(await runFulfilmentCore(f.request, f.deps)).toMatchObject(twoSided && !used
        ? { decision: "indeterminate", code: "access-term-passed-while-waiting", safeToRetryDelivery: true }
        : { decision: "failed", evidence: { outcome: "failure", reason: twoSided
          ? UNSENT : "entitlement is not bound to its parties and DeliverableSpec" } });
      expect(sent).toBe(sends);
    } finally { wire.on = true; }
  });
});

describe("runFulfilmentCore with a used permit and nothing sent", () => {
  test.each<[string, () => number, number, object]>([
    ["one millisecond before the end", () => END - 1, 1, { decision: "completed" }],
    ["at the end", () => END, 0, { decision: "failed", evidence: { outcome: "failure", reason: UNSENT, observedAt: END } }],
    ["long after the end", () => END + HOUR, 0, { decision: "failed", evidence: { outcome: "failure", reason: UNSENT, observedAt: END } }],
    ["that throws", () => { throw new Error("no clock"); }, 0, { decision: "indeterminate", code: "clock-failed" }],
    ["that gives no time", () => Number.NaN, 0, { decision: "indeterminate", code: "clock-invalid" }],
  ])("asks a clock %s right before the sending", async (_clock, nowMs, sends, answer) => {
    const f = fixture(SPEC, true);
    let sent = 0;
    const { submitDelivery } = f.deps;
    f.deps.nowMs = nowMs;
    f.deps.submitDelivery = (input) => { sent += 1; return submitDelivery(input); };
    f.deps.reconcileDelivery = async () => sent
      ? { status: "complete", reconciliationId: DELIVERY_ID, observedAt: nowMs() }
      : { status: "absent", reason: "nothing was sent" };
    expect(await runFulfilmentCore(f.request, f.deps)).toMatchObject(answer);
    expect(sent).toBe(sends);
  });

  test("waits while the permit store can't be read", async () => {
    const f = fixture(SPEC, true);
    f.deps.nowMs = () => END;
    f.deps.receiptStore = { ...f.deps.receiptStore, inspectPermit: async () => { throw new Error("the permit store is down"); } };
    expect(await runFulfilmentCore(f.request, f.deps)).toEqual({
      decision: "indeterminate",
      code: "payment-permit-store-unavailable",
      reasons: ["Error: the permit store is down"],
      safeToRetryDelivery: true,
    });
  });
});
