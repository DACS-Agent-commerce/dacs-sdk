import "../wire/private/revision.js";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { describe, expect, onTestFinished, test } from "vitest";
import { createInMemoryFencedSessionStore } from "../../src/agent/fencedSessionStore.js";
import { runDurableFulfilmentCore } from "../../src/agent/runDurableFulfilmentCore.js";
import {
  runFulfilmentCore,
  type SellerDeliveryReconciliation,
  type SellerFulfilmentDeps,
} from "../../src/agent/runFulfilmentCore.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import { NOW, durableHarness, fixture } from "../helpers/durableFulfilmentHarness.js";

const SPEC = { kind: "entitlement", durationSec: 3_600, renewable: true } as const;
const START = NOW - 1_000;
const PAYMENT = NOW - 2_000;
const ID = `delivery:${fixture(SPEC).agreement.jobId}:1`;
const SESSION = "access-start-before-session-update";
const FUTURE = "access-start-in-future";
const BLOCK = "delivery-block-before-access-start";

function signatures(record: (event: string) => void) {
  const valid = async () => ({ disposition: "valid" as const });
  return {
    signAudit: () => { record("audit"); return "c2ln"; },
    signEvidence: () => { record("evidence"); return "c2ln"; },
    verifyAuditSourceCommitmentSignature: valid,
    verifyEvidenceSignature: valid,
  };
}

function observation(sent: boolean, observedAt: number): SellerDeliveryReconciliation {
  return sent
    ? { status: "complete", reconciliationId: ID, blockNumber: 111, observedAt }
    : { status: "absent", reason: "nothing submitted" };
}

function resolveAtBlock(
  resolve: SellerFulfilmentDeps["resolveDelivery"],
  observedAt: number,
): SellerFulfilmentDeps["resolveDelivery"] {
  return async (input) => {
    const result = await resolve(input);
    if (result.status !== "verified" || !result.value.anchorReceipt.blockRef) return result;
    return {
      ...result,
      value: {
        ...result.value,
        anchorReceipt: {
          ...result.value.anchorReceipt,
          blockRef: { ...result.value.anchorReceipt.blockRef, height: "111", timestamp: observedAt },
        },
      },
    };
  };
}

const events = (dir: string) => readFileSync(join(dir, "effects"), "utf8").trim().split("\n");
const used = ["payment", "audit", "consume"];
const sent = [...used, "send"];
const completed = [...sent, "evidence", "publish", "finish"];

type Store = ReturnType<typeof createInMemoryFencedSessionStore>;
type Write = "create" | "acquireLease" | "renewLease" | "bindSessionAuthorization" | "claimCheckpoint" | "transition";
type SavedOrder = { dir: string; store: Store };

/** Replay the worker's committed session writes, including lease generations, into a fresh store. */
async function restore(dir: string): Promise<SavedOrder> {
  const store = createInMemoryFencedSessionStore();
  const file = join(dir, "session");
  if (existsSync(file)) {
    const writes = deserialize(readFileSync(file)) as [Write, Parameters<Store[Write]>[0]][];
    for (const [method, input] of writes) {
      const apply = store[method] as (value: typeof input) => Promise<object>;
      const result = await apply(input);
      if ("ok" in result) expect(result, method).toMatchObject({ ok: true });
    }
  }
  return { dir, store };
}

async function reopen(
  { dir, store }: SavedOrder,
  now: number,
  sessionTime: number,
  blockTime: number,
  atAbsence = now,
) {
  const record = (event: string) => appendFileSync(join(dir, "effects"), event + "\n");
  const permits = await createFsSellerReceiptStore({ dir: join(dir, "permits") });
  const h = durableHarness(SPEC, { store });
  const paymentPermitId = readFileSync(join(dir, "permit"), "utf8");
  h.fixture.session.lastUpdatedAt = sessionTime;
  const { signAudit, signEvidence, ...checks } = signatures(record);
  return runDurableFulfilmentCore({ ...h.fixture.request, paymentPermitId }, {
    ...h.deps,
    ...checks,
    nowMs: () => now,
    receiptStore: {
      ...permits,
      async consumePermit(...args) {
        const result = await permits.consumePermit(...args);
        record("consume");
        return result;
      },
    },
    auditSourceCommitmentSigner: { ...h.deps.auditSourceCommitmentSigner, sign: signAudit },
    evidenceSigner: { ...h.deps.evidenceSigner, sign: signEvidence },
    async submitDelivery() {
      record("send");
      return { status: "accepted", reconciliationId: ID };
    },
    reconcileDelivery: async () => observation(events(dir).includes("send"), blockTime),
    resolveDelivery: resolveAtBlock(h.deps.resolveDelivery, blockTime),
    async anchorEvidence(input) {
      record("publish");
      return h.deps.anchorEvidence(input);
    },
  }, {
    ...h.durability,
    leaseNowMs: () => NOW + 120_000,
    async reconcileDeliverySubmission() {
      if (events(dir).includes("send")) return { status: "accepted", reconciliationId: ID };
      now = atAbsence;
      return { status: "absent", reason: "nothing submitted" };
    },
    async publishFinalSessionReceipt(input) {
      record("finish");
      return h.durability.publishFinalSessionReceipt(input);
    },
  });
}

function afterSave(
  name: string,
  step: string,
  wait: (order: SavedOrder) => Promise<void>,
  check: (order: SavedOrder) => Promise<void>,
) {
  describe("durable access times", () => {
    test(name, async () => {
      const dir = mkdtempSync(join(tmpdir(), "access-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const { claim, request, agreement, listing, auditSource: source, artifact, deps } = fixture(SPEC);
      if (step === SESSION) source.session.lastUpdatedAt = START + 1;
      const { algorithm, signer } = deps.auditSourceCommitmentSigner;
      const worker = fileURLToPath(new URL("../helpers/entitlementClockWorker.mjs", import.meta.url));
      const privateBuild = new URL("../wire/privateProfile.mjs", import.meta.url).href;
      const child = spawnSync(process.execPath, ["--import", privateBuild, worker, dir, step], {
        timeout: 60_000,
        killSignal: "SIGKILL",
        input: serialize({
          claim, request, agreement, listing, source, artifact, signer: { algorithm, signer },
          now: NOW, block: observation(true, START - 1),
          delivered: await resolveAtBlock(deps.resolveDelivery, START - 1)({} as never),
        }),
      });
      expect(child.error).toBeUndefined();
      expect(child.signal, child.stderr?.toString()).toBe("SIGKILL");
      expect(readFileSync(join(dir, "stopped"), "utf8")).toBe(step);
      const saved = await restore(dir);
      await wait(saved);
      await check(saved);
    }, 90_000);
  });
}

for (const step of [
  "payment", "permit", "session", "lease", "binding", "handoff intent", "handoff outcome",
  "agreement receipt", "settlement receipt", "delivery intent",
]) {
  const unused = step === "payment";
  afterSave(`checks the current clock after restarting at the ${step} save`, step, async (order) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const waiting = await reopen(order, START - 1, PAYMENT, NOW);
      expect(waiting, JSON.stringify(waiting)).toMatchObject({
        decision: "indeterminate", code: FUTURE, safeToRetryDelivery: unused,
      });
      expect(events(order.dir)).toEqual(unused ? ["payment"] : used);
    }
  }, async (order) => {
    // A used permit retains its own session even when the host advances.
    const done = await reopen(order, NOW, unused ? PAYMENT : NOW, NOW);
    expect(done, JSON.stringify(done)).toMatchObject({ decision: "completed" });
    expect(events(order.dir)).toEqual(completed);
  });
}

afterSave("checks the start when reconciliation confirms no delivery", "delivery intent", async (order) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const waiting = await reopen(order, NOW, PAYMENT, START, START - 1);
    expect(events(order.dir)).toEqual(used);
    expect(waiting).toMatchObject({
      decision: "indeterminate", code: FUTURE, safeToRetryDelivery: false,
      reasons: ["the access term starts after the current clock"],
    });
  }
}, async (order) => {
  expect(await reopen(order, START, PAYMENT, START)).toMatchObject({ decision: "completed" });
  expect(events(order.dir)).toEqual(completed);
});

afterSave("requires a steady clock within the term at submission", "delivery intent", async (order) => {
  const waiting = await reopen(order, NOW, PAYMENT, START, START);
  expect(events(order.dir)).toEqual(used);
  expect(waiting).toMatchObject({
    decision: "indeterminate", code: "delivery-submission-ambiguous", safeToRetryDelivery: false,
  });
}, async (order) => {
  expect(await reopen(order, NOW, PAYMENT, NOW)).toMatchObject({ decision: "completed" });
  expect(events(order.dir)).toEqual(completed);
});

afterSave("rechecks the session update with an unused permit across restarts", SESSION, async (order) => {
  expect(await reopen(order, NOW, START + 1, NOW)).toMatchObject({ decision: "indeterminate", code: SESSION });
  expect(events(order.dir)).toEqual(["payment"]);
}, async (order) => {
  expect(await reopen(order, NOW, START, NOW)).toMatchObject({ decision: "completed" });
  expect(events(order.dir)).toEqual(completed);
});

async function expectEarlyBlock(order: SavedOrder, blockTime: number) {
  const answer = await reopen(order, NOW, NOW, blockTime);
  expect(answer, JSON.stringify(answer)).toMatchObject({
    decision: "indeterminate", code: BLOCK, safeToRetryDelivery: false,
    recovery: { action: "reconcile-delivery", reconciliationId: ID },
  });
  expect(events(order.dir)).toEqual(sent);
}

for (const step of ["send", "delivery outcome", "block intent", "block outcome"]) {
  afterSave(
    `keeps an early block open across a restart at the ${step} save`,
    step,
    (order) => expectEarlyBlock(order, START - 1),
    (order) => expectEarlyBlock(order, NOW),
  );
}

/** Recreate the application from the receipt, the unchanged grant and the delivery service's answer. */
function course() {
  let f = fixture(SPEC);
  const effects: string[] = [];
  const { signAudit, signEvidence, ...checks } = signatures((event) => effects.push(event));
  const host = {
    now: NOW, session: PAYMENT, block: NOW, verifierReady: true,
    losePermitReply: false, waitingForBlock: false, effects,
    restart() {
      const receipt = structuredClone(f.store.handoffValue);
      f = fixture(SPEC);
      if (receipt) {
        f.store.consumed = true;
        f.store.handoffValue = receipt;
      }
    },
    run(changes: Partial<SellerFulfilmentDeps> = {}, permit = f.request.paymentPermitId) {
      f.session.lastUpdatedAt = host.session;
      return runFulfilmentCore({ ...f.request, paymentPermitId: permit }, {
        ...f.deps,
        ...checks,
        nowMs: () => host.now,
        verifyEntitlementSignature: async () => host.verifierReady
          ? { disposition: "valid" }
          : { disposition: "indeterminate", reason: "waiting for verifier" },
        evidenceSigner: { ...f.deps.evidenceSigner, sign: signEvidence },
        auditSourceCommitmentSigner: { ...f.deps.auditSourceCommitmentSigner, sign: signAudit },
        receiptStore: {
          claim: async () => { throw new Error("payment already claimed"); },
          inspectPermit: (id) => f.store.inspectPermit(id),
          async consumePermit(id, handoff) {
            const result = await f.store.consumePermit(id, handoff);
            effects.push("consume");
            if (host.losePermitReply) throw new Error("lost reply");
            return result;
          },
        },
        async submitDelivery() {
          effects.push("send");
          return { status: "accepted", reconciliationId: ID };
        },
        reconcileDelivery: async () => effects.includes("send") && host.waitingForBlock
          ? { status: "pending", reason: "waiting for block", reconciliationId: ID }
          : observation(effects.includes("send"), host.block),
        resolveDelivery: resolveAtBlock(f.deps.resolveDelivery, host.block),
        ...changes,
      });
    },
  };
  return host;
}

test("requires a proven payment before considering access times or a delivery block", async () => {
  const order = course();
  order.now = START - 1;
  await expect(order.run({}, "unknown")).resolves.toMatchObject({ decision: "rejected", code: "payment-permit-invalid" });
  order.session = START + 1;
  order.now = NOW;
  await expect(order.run({
    reconcileDelivery: async () => observation(true, START - 1),
  })).resolves.toMatchObject({ decision: "rejected", code: "delivery-effect-before-permit-consumption" });
  expect(order.effects).toEqual([]);
});

test.each([
  ["missing", undefined, "entitlement signature verifier is unavailable"],
  ["throwing", () => { throw new Error("offline"); }, "entitlement signature verification threw: Error: offline"],
  ["malformed", () => ({ disposition: "indeterminate" as const, reason: "" }),
    "entitlement signature verifier returned a malformed disposition"],
  ["pending", () => ({ disposition: "indeterminate" as const, reason: "pending" }), "pending"],
] as const)("waits for a %s verifier when the access start is in the future", async (_, verify, reason) => {
  const order = course();
  order.now = START - 1;
  expect(await order.run({ verifyEntitlementSignature: verify })).toMatchObject({
    decision: "indeterminate", code: "delivery-preparation-indeterminate", reasons: [reason], safeToRetryDelivery: true,
  });
  expect(order.effects).toEqual([]);
  order.restart();
  expect(await order.run()).toMatchObject({ decision: "indeterminate", code: FUTURE });
  expect(order.effects).toEqual([]);
  order.now = START;
  order.block = START;
  expect(await order.run()).toMatchObject({ decision: "completed" });
  expect(order.effects).toEqual(["audit", "consume", "send", "evidence"]);
});

test("refuses an ambiguous signed record even with a session update and no verifier", async () => {
  const order = course();
  order.session = START + 1;
  const { artifact } = fixture(SPEC);
  Object.assign(artifact.cleartextPayload as object, { extra: undefined });
  artifact.anchoredValue = structuredClone(artifact.cleartextPayload);
  const result = await order.run({
    prepareDelivery: async () => ({ status: "prepared", delivery: { artifact } }),
    verifyEntitlementSignature: undefined,
  });
  expect(result).toMatchObject({
    decision: "failed", errorClass: "permanent",
    evidence: { outcome: "failure", reason: "entitlement is not bound to its parties and DeliverableSpec" },
  });
  expect(order.effects).toEqual(["audit", "consume", "evidence"]);
});

test.each([
  ["a start before payment", { startsAt: PAYMENT - 1, endsAt: PAYMENT - 1 + 3_600_000 }],
  ["a longer duration", { endsAt: START + 3_600_001 }],
  ["another job", { jobId: "another" }],
  ["another buyer", { grantee: "did:demos:another" }],
  ["another seller", { grantor: "did:demos:another" }],
  ["a renewal", { renewalSeq: 1 }],
  ["a changed record", {}],
  ["an invalid signature", {}],
] as const)("keeps a permanent refusal for %s alongside a session update", async (fault, fields) => {
  const order = course();
  order.session = START + 1;
  const { artifact } = fixture(SPEC);
  Object.assign(artifact.cleartextPayload as object, fields);
  if (fault === "a changed record") Object.assign(artifact.anchoredValue as object, { renewalSeq: 1 });
  else artifact.anchoredValue = structuredClone(artifact.cleartextPayload);
  const result = await order.run({
    prepareDelivery: async () => ({ status: "prepared", delivery: { artifact } }),
    verifyEntitlementSignature: async () => fault === "an invalid signature"
      ? { disposition: "invalid", reason: "signature mismatch" }
      : { disposition: "valid" },
  });
  expect(result).toMatchObject({ decision: "failed", errorClass: "permanent", evidence: { outcome: "failure" } });
  if (fault === "an invalid signature") {
    expect(result).toMatchObject({ evidence: { reason: "entitlement is not bound to its parties and DeliverableSpec" } });
  }
  expect(order.effects).toEqual(["audit", "consume", "evidence"]);
});

test("checks the submitted bytes even when the block precedes the access term", async () => {
  const order = course();
  order.block = START - 1;
  const other = fixture(SPEC);
  Object.assign(other.artifact.cleartextPayload as object, { extra: "different" });
  other.artifact.anchoredValue = structuredClone(other.artifact.cleartextPayload);
  expect(await order.run({ resolveDelivery: resolveAtBlock(other.deps.resolveDelivery, order.block) })).toMatchObject({
    decision: "failed", errorClass: "permanent",
    evidence: { outcome: "failure", reason: "resolved delivery differs from the validated submitted candidate" },
  });
  expect(order.effects).toEqual(["audit", "consume", "send", "evidence"]);
});

async function checkCourse(seed: number) {
  let state = seed;
  const draw = (count: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(state / 0x1_0000_0000 * count);
  };
  const order = course();
  const waiting = async (code?: string) => {
    const result = await order.run();
    expect(result, `course ${seed}`).toMatchObject({ decision: "indeterminate", ...(code ? { code } : {}) });
    if (draw(2)) order.restart();
  };
  order.verifierReady = false;
  await waiting("delivery-preparation-indeterminate");
  order.verifierReady = true;
  const steps = 1 + draw(3);
  for (let i = 0; i < steps; i++) {
    const advanced = draw(2) === 1;
    order.session = advanced ? START + 1 + draw(999) : PAYMENT;
    order.now = advanced ? NOW + draw(9_000) : START - 1 - draw(999);
    await waiting(advanced ? SESSION : FUTURE);
    expect(order.effects).toEqual([]);
  }

  order.now = NOW;
  order.session = PAYMENT;
  order.losePermitReply = true;
  await waiting();
  order.restart();
  order.session = NOW + draw(1_000);
  order.now = START - 1 - draw(999);
  await waiting(FUTURE);
  expect(order.effects).toEqual(["audit", "consume"]);

  order.now = NOW + draw(1_000);
  order.waitingForBlock = true;
  await waiting();
  expect(order.effects).toEqual(["audit", "consume", "send"]);
  order.waitingForBlock = false;
  order.restart();
  const early = draw(4) === 0;
  order.block = early ? START - 1 - draw(999) : START + draw(1_001);
  order.now += draw(10_000);
  if (early) {
    await waiting(BLOCK);
    order.restart();
    await waiting(BLOCK);
    expect(order.effects).toEqual(["audit", "consume", "send"]);
  } else {
    expect(await order.run()).toMatchObject({ decision: "completed", evidence: { outcome: "success" } });
    expect(order.effects).toEqual(["audit", "consume", "send", "evidence"]);
  }
}

test.each(Array.from({ length: 400 }, (_, batch) => batch * 5 + 1))(
  "keeps paid orders open and submits once in five clock courses from seed %i",
  async (first) => {
    for (let seed = first; seed < first + 5; seed++) await checkCourse(seed);
  },
);
