import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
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
async function paidOrder() {
  const dir = await mkdtemp(join(tmpdir(), "dacs-access-term-"));
  directories.push(dir);
  const { claim } = durableHarness(SPEC).fixture;
  const openPermits = () => createFsSellerReceiptStore({ dir: join(dir, "permits") });
  const claimed = await (await openPermits()).claim(claim);
  if (claimed.status !== "claimed") throw new Error(`payment was not claimed: ${claimed.status}`);
  const { permitId } = claimed;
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
    /** Set: the clock says this once the delivery has arrived. */
    arrivesAt: undefined as number | undefined,
    readable: true,
  };

  const start = async () => {
    const permits = await openPermits();
    const store = await createFsFencedSessionStore({ dir: join(dir, "sessions") });
    const h = durableHarness(SPEC, { store });
    let ended = false;
    const signer = h.deps.auditSourceCommitmentSigner;
    const deps = counted({
      ...h.deps,
      nowMs: () => host.now,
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
        host.now = host.arrivesAt ?? host.now;
        sent = { artifact: structuredClone(artifact), observedAt: host.now };
        return { status: "accepted" as const, reconciliationId: DELIVERY_ID };
      },
      reconcileDelivery: async () => sent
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
    const durability = counted({ ...h.durability, leaseNowMs: () => host.now }, calls);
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

/** The order stays open for its ended term: nothing is delivered or signed, and no final state is saved. */
async function expectOpen(order: Order, process: Process, permit: "unused" | "used", delivery: 0 | 1 = 0) {
  const result = await process.run();
  expect(result, JSON.stringify(result)).toEqual({
    ...TERM_PASSED,
    safeToRetryDelivery: permit === "unused",
    ...(permit === "used" ? { consumedPaymentAuthorization: order.claim.authorization } : {}),
    ...(delivery ? { recovery: { action: "reconcile-delivery", reconciliationId: DELIVERY_ID } } : {}),
  });
  expect(order.made()).toEqual({ ...NOTHING_MADE, delivery });
  if (permit === "unused") {
    expect(await order.permit()).toEqual({ status: "available", claim: order.claim });
    expect(await process.status()).toEqual({ status: "missing" });
    return;
  }
  expect(await order.permit()).toMatchObject({
    status: "already-consumed", claim: order.claim, handoff: { candidate: { status: "prepared" } },
  });
  const status = await process.status();
  expect(status).toMatchObject({ status: "ok", delivery: delivery ? "outcome" : "not-started", evidence: "not-started" });
  expect(status).not.toHaveProperty("lease");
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
    await expectOpen(order, waiting, "unused");
    await expectOpen(order, waiting, "unused");
    const restarted = await order.start();
    await expectOpen(order, restarted, "unused");
    order.host.now += 1_000 * HOUR;
    await expectOpen(order, restarted, "unused");
    expect(await order.files()).toEqual(saved);
    // Each try asked the preparer once. It handed in the entitlement that it keeps.
    expect(order.calls.get("prepareDelivery")).toBe(6);
    await expectFreshOneCompletes(order);
  }, WAIT);

  test("stays open with its permit used and nothing sent when the verifier overwrites its bytes", async () => {
    const order = await paidOrder();
    order.host.endsAfterPermit = true;
    expect(await (await order.start()).run()).toMatchObject({ decision: "indeterminate", code: "payment-permit-store-unavailable" });
    Object.assign(order.host, { endsAfterPermit: false, verifier: "overwrites" });
    const waiting = await order.start();
    expect(await waiting.run()).toMatchObject({ decision: "indeterminate", code: "delivery-preparation-indeterminate" });

    Object.assign(order.host, { now: END + HOUR, verifier: "reads" });
    await expectOpen(order, waiting, "used");
    await expectOpen(order, waiting, "used");
    const restarted = await order.start();
    await expectOpen(order, restarted, "used");
    // The permit is bound to the entitlement that was kept with it, so the preparer isn't asked again.
    order.host.grant = grant(order.host.now);
    await expectOpen(order, restarted, "used");
    expect(order.calls.get("prepareDelivery")).toBe(1);
  }, WAIT);

  test("keeps the permit unused when the verifier answers only after the term is over", async () => {
    const order = await paidOrder();
    order.host.verifiedAt = END;
    const process = await order.start();
    await expectOpen(order, process, "unused");
    expect(order.calls.get("auditSourceCommitmentSigner.sign")).toBe(1);
    order.host.verifiedAt = undefined;
    await expectOpen(order, await order.start(), "unused");
    await expectFreshOneCompletes(order);
  }, WAIT);

  describe.each([
    ["one millisecond before the end", END - 1, false],
    ["at the end", END, true],
  ] as const)("%s", (_at, now, open) => {
    test(open ? "it waits with its permit unused" : "it is prepared, sent and completed", async () => {
      const order = await paidOrder();
      order.host.now = now;
      const process = await order.start();
      if (!open) return expectCompleted(order, process);
      await expectOpen(order, process, "unused");
      return expectOpen(order, await order.start(), "unused");
    }, WAIT);

    test(open ? "it waits with its permit used and sends nothing" : "it is sent and completed with its permit used", async () => {
      const order = await paidOrder();
      order.host.endsAfterPermit = true;
      await (await order.start()).run();
      Object.assign(order.host, { endsAfterPermit: false, now });
      const process = await order.start();
      if (!open) return expectCompleted(order, process);
      await expectOpen(order, process, "used");
      return expectOpen(order, await order.start(), "used");
    }, WAIT);

    test(open ? "an arriving delivery doesn't count as delivered" : "an arriving delivery counts as delivered", async () => {
      const order = await paidOrder();
      Object.assign(order.host, { now: END - 2, arrivesAt: now });
      const process = await order.start();
      if (!open) return expectCompleted(order, process);
      await expectOpen(order, process, "used", 1);
      return expectOpen(order, await order.start(), "used", 1);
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
    for (let run = 0; run < 3; run += 1) await expectOpen(order, unused, "unused");
    Object.assign(order.host, { now: NOW, endsAfterPermit: true });
    await (await order.start()).run();
    Object.assign(order.host, { now: END, endsAfterPermit: false });
    const used = await order.start();
    for (let run = 0; run < 3; run += 1) await expectOpen(order, used, "used");

    // The host hands in no function that refunds or renews, and the preparer is asked once for each try with an unused permit.
    expect([...order.calls.keys()].filter((name) => /refund|renew|return/iu.test(name))).toEqual([]);
    expect(order.calls.get("prepareDelivery")).toBe(4);
    expect([...order.calls].filter(([, count]) => count > 0).map(([name]) => name).sort()).toEqual([
      "auditSourceCommitmentSigner.sign", "leaseNowMs", "nowMs", "prepareDelivery",
      "receiptStore.consumePermit", "receiptStore.inspectPermit", "reconcileDelivery", "resolveAgreement",
      "resolveAuditSource", "resolveListing", "verifyAuditSourceCommitmentSignature", "verifyEntitlementSignature",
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
    await expectOpen(order, await order.start(), "unused");
  }, WAIT);
});

describe("runFulfilmentCore with a used permit and nothing sent", () => {
  test.each<[string, () => number, number, object]>([
    ["one millisecond before the end", () => END - 1, 1, { decision: "completed" }],
    ["at the end", () => END, 0, { ...TERM_PASSED, safeToRetryDelivery: false }],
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
