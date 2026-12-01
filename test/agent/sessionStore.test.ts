import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createInMemorySessionStore,
  SESSION_STORE_VERSION,
  type AcquireLeaseResult,
  type BindHashResult,
  type CheckpointClaimInput,
  type CheckpointClaimResult,
  type SessionRecord,
  type SessionStore,
} from "../../src/agent/sessionStore.js";
import type {
  AcquireLeaseResult as RootAcquireLeaseResult,
  BindHashResult as RootBindHashResult,
  CheckpointClaimInput as RootCheckpointClaimInput,
  CheckpointClaimResult as RootCheckpointClaimResult,
} from "../../src/index.js";
import type {
  AcquireLeaseResult as AgentAcquireLeaseResult,
  BindHashResult as AgentBindHashResult,
  CheckpointClaimInput as AgentCheckpointClaimInput,
  CheckpointClaimResult as AgentCheckpointClaimResult,
} from "../../src/agent/index.js";

const fresh = (): SessionStore => createInMemorySessionStore();

describe("SessionStore in-memory conformance (#55)", () => {
  test("create + load; load distinguishes missing", async () => {
    const s = fresh();
    const rec = await s.create({ jobId: "j1", agreementHash: "0xagr", now: 100 });
    expect(rec).toMatchObject({ jobId: "j1", phase: "created", revision: 0, storeVersion: SESSION_STORE_VERSION });
    const loaded = await s.load("j1");
    expect(loaded.status).toBe("ok");
    expect(await s.load("nope")).toEqual({ status: "missing" });
  });

  test("create rejects a duplicate jobId", async () => {
    const s = fresh();
    await s.create({ jobId: "j1" });
    await expect(s.create({ jobId: "j1" })).rejects.toThrow(/already exists/);
  });

  test("compare-and-set: two workers cannot both advance the same phase", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    // Both read revision 0 and try to advance.
    const a = await s.transition({ jobId: "j1", expectedRevision: 0, phase: "settling", now: 1 });
    const b = await s.transition({ jobId: "j1", expectedRevision: 0, phase: "aborted", now: 1 });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.reason).toBe("revision-mismatch");
    const loaded = await s.load("j1");
    expect(loaded.status === "ok" && loaded.record.phase).toBe("settling"); // A won, B rejected
  });

  test("checkpoint intent→outcome is durable for restart replay", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    // Write-ahead intent BEFORE the side effect…
    let r = await s.transition({ jobId: "j1", expectedRevision: 0, checkpoint: { key: "settle:0", stage: "intent", data: { rail: "pay-x402" } }, now: 1 });
    expect(r.ok).toBe(true);
    // …then the outcome AFTER it completes.
    if (r.ok) r = await s.transition({ jobId: "j1", expectedRevision: r.record.revision, checkpoint: { key: "settle:0", stage: "outcome", data: { txHash: "0xpaid" } }, receipt: { kind: "settlement", ref: "0xpaid" }, now: 2 });
    const loaded = await s.load("j1");
    if (loaded.status === "ok") {
      expect(loaded.record.checkpoints.map((c) => c.stage)).toEqual(["intent", "outcome"]);
      expect(loaded.record.receipts).toEqual([{ kind: "settlement", ref: "0xpaid", recordedAt: 2 }]);
    }
  });

  test("semantic checkpoint claim cannot be reacquired after the revision advances", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    const first = await s.claimCheckpoint({
      jobId: "j1",
      key: "settle:0",
      data: { rail: "pay-x402" },
      phase: "settling",
      now: 1,
    });
    expect(first.ok).toBe(true);

    // This worker starts later and therefore observes the revision written by
    // the first claimant. A plain revision CAS would let it append another
    // intent; the semantic claim must still report the in-flight effect as held.
    const staggered = await s.claimCheckpoint({
      jobId: "j1",
      key: "settle:0",
      data: { rail: "pay-x402" },
      phase: "settling",
      now: 2,
    });
    expect(staggered.ok).toBe(false);
    if (!staggered.ok) expect(staggered.reason).toBe("held");

    if (first.ok) {
      await s.transition({
        jobId: "j1",
        expectedRevision: first.record.revision,
        checkpoint: {
          key: "settle:0",
          stage: "outcome",
          data: { txHash: "0xpaid", chainId: "eip155:84532", ok: true },
        },
        now: 3,
      });
    }
    const completed = await s.claimCheckpoint({
      jobId: "j1",
      key: "settle:0",
      now: 4,
    });
    expect(completed.ok).toBe(false);
    if (!completed.ok) expect(completed.reason).toBe("completed");
  });

  test("receipts are immutable: a different ref for a recorded kind is rejected; same ref is idempotent", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    const r1 = await s.transition({ jobId: "j1", expectedRevision: 0, receipt: { kind: "bundle", ref: "0xbundle" }, now: 1 });
    expect(r1.ok).toBe(true);
    const rev = r1.ok ? r1.record.revision : 0;
    // Same ref again → idempotent (no duplicate).
    const same = await s.transition({ jobId: "j1", expectedRevision: rev, receipt: { kind: "bundle", ref: "0xbundle" }, now: 2 });
    expect(same.ok).toBe(true);
    expect(same.ok && same.record.receipts).toHaveLength(1);
    // Different ref for the same kind → rejected.
    const diff = await s.transition({ jobId: "j1", expectedRevision: same.ok ? same.record.revision : 0, receipt: { kind: "bundle", ref: "0xEVIL" }, now: 3 });
    expect(diff.ok).toBe(false);
    if (!diff.ok) expect(diff.reason).toBe("immutable-receipt");
  });

  test("worker lease: only one owner holds it until it expires", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    const a = await s.acquireLease({ jobId: "j1", owner: "worker-A", ttlMs: 1000, now: 0 });
    const b = await s.acquireLease({ jobId: "j1", owner: "worker-B", ttlMs: 1000, now: 500 }); // still live
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    // After A's lease expires, B can take it.
    const bLater = await s.acquireLease({ jobId: "j1", owner: "worker-B", ttlMs: 1000, now: 1001 });
    expect(bLater.ok).toBe(true);
    // The same owner re-acquiring (renewal) always succeeds.
    expect((await s.acquireLease({ jobId: "j1", owner: "worker-B", ttlMs: 1000, now: 1500 })).ok).toBe(true);
  });

  test("a guarded transition is enforced against the lease owner (#67)", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    await s.acquireLease({ jobId: "j1", owner: "A", ttlMs: 1000, now: 0 });
    const cur = await s.load("j1");
    const rev = cur.status === "ok" ? cur.record.revision : 0;
    // A worker WITHOUT the lease cannot advance the guarded phase, even at the right revision.
    const b = await s.transition({ jobId: "j1", expectedRevision: rev, owner: "B", phase: "settling", now: 100 });
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.reason).toBe("lease-held");
    // The lease owner can.
    const a = await s.transition({ jobId: "j1", expectedRevision: rev, owner: "A", phase: "settling", now: 100 });
    expect(a.ok).toBe(true);
  });

  test("transition defaults to the REAL clock: an expired lease never blocks a takeover (#67)", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    // A lease acquired at epoch 0 with a 1ms TTL expired in 1970 — long before the
    // real clock. A transition by a DIFFERENT owner that omits `now` must read the
    // real time and see the lease as expired, not fall back to record.updatedAt
    // (which would freeze `now` at the last write and keep the dead lease "live").
    await s.acquireLease({ jobId: "j1", owner: "A", ttlMs: 1, now: 0 });
    const cur = await s.load("j1");
    const rev = cur.status === "ok" ? cur.record.revision : 0;
    const b = await s.transition({ jobId: "j1", expectedRevision: rev, owner: "B", phase: "settling" });
    expect(b.ok).toBe(true);
  });

  test("anti-replay: an agreement/tx hash cannot be reused across sessions", async () => {
    const s = fresh();
    await s.create({ jobId: "j1" });
    await s.create({ jobId: "j2" });
    expect(await s.bindHash({ hash: "0xagr", jobId: "j1", kind: "agreement" })).toEqual({
      ok: true,
      outcome: "bound",
      boundTo: "j1",
    });
    // Same hash, same session → idempotent.
    expect(await s.bindHash({ hash: "0xagr", jobId: "j1", kind: "agreement" })).toEqual({
      ok: true,
      outcome: "idempotent",
      boundTo: "j1",
    });
    // Same hash, DIFFERENT session → replay, rejected.
    expect(await s.bindHash({ hash: "0xagr", jobId: "j2", kind: "agreement" })).toEqual({
      ok: false,
      reason: "conflict",
      boundTo: "j1",
    });
  });

  test("create binds the agreement hash for anti-replay", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", agreementHash: "0xagr" });
    await s.create({ jobId: "j2" });
    // j2 can't reuse j1's agreement hash.
    expect(await s.bindHash({ hash: "0xagr", jobId: "j2", kind: "agreement" })).toEqual({
      ok: false,
      reason: "conflict",
      boundTo: "j1",
    });
  });

  test("create REJECTS a reused agreement hash instead of overwriting ownership (#67)", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", agreementHash: "0xagr" });
    // Creating a second session with j1's agreement hash must be rejected…
    await expect(s.create({ jobId: "j2", agreementHash: "0xagr" })).rejects.toThrow(
      /anti-replay|already bound/,
    );
    // …and ownership must be unchanged (still j1, not silently flipped to j2).
    expect(await s.bindHash({ hash: "0xagr", jobId: "j2", kind: "agreement" })).toEqual({
      ok: false,
      reason: "conflict",
      boundTo: "j1",
    });
    expect(await s.load("j2")).toEqual({ status: "missing" }); // j2 was NOT persisted
  });

  test("checkpoint payload is primitive-only: a nested/complex value is rejected", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    // A nested object could smuggle a credential into durable state → rejected.
    await expect(
      s.transition({
        jobId: "j1",
        expectedRevision: 0,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        checkpoint: { key: "settle:0", stage: "intent", data: { secret: { apiKey: "sk-live-xyz" } } as any },
        now: 1,
      }),
    ).rejects.toThrow(/checkpoint\.data|string.*finite number/);
    // The rejected write must not have advanced the session.
    const loaded = await s.load("j1");
    expect(loaded.status === "ok" && loaded.record.revision).toBe(0);
  });

  test("list enumerates sessions for status APIs (newest first, phase filter, limit)", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", phase: "completed", now: 1 });
    await s.create({ jobId: "j2", phase: "settling", now: 2 });
    await s.create({ jobId: "j3", phase: "settling", now: 3 });
    expect((await s.list()).map((r) => r.jobId)).toEqual(["j3", "j2", "j1"]);
    expect((await s.list({ phase: "settling" })).map((r) => r.jobId)).toEqual(["j3", "j2"]);
    expect((await s.list({ limit: 1 })).map((r) => r.jobId)).toEqual(["j3"]);
  });

  test("stored records are isolated: mutating a returned record doesn't corrupt the store", async () => {
    const s = fresh();
    const rec = await s.create({ jobId: "j1" });
    rec.phase = "hacked";
    rec.receipts.push({ kind: "bundle", ref: "0xEVIL" });
    const loaded = await s.load("j1");
    expect(loaded.status === "ok" && loaded.record.phase).toBe("created");
    expect(loaded.status === "ok" && loaded.record.receipts).toEqual([]);
  });

  test("acquireLease distinguishes not-found from a live lease and requires the record on success", async () => {
    const s = fresh();
    const missing = await s.acquireLease({ jobId: "missing", owner: "A", ttlMs: 1000, now: 0 });
    expect(missing).toEqual({ ok: false, reason: "not-found" });
    expect(leaseArm(missing)).toBe("not-found");

    await s.create({ jobId: "j1", now: 0 });
    const acquired = await s.acquireLease({ jobId: "j1", owner: "A", ttlMs: 1000, now: 1 });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) throw new Error("lease was not acquired");
    expect(acquired.record.lease).toEqual({ owner: "A", expiresAt: 1001 });
    expect(leaseArm(acquired)).toBe("j1");

    const held = await s.acquireLease({ jobId: "j1", owner: "B", ttlMs: 1000, now: 2 });
    expect(held).toMatchObject({ ok: false, reason: "lease-held" });
    if (held.ok || held.reason !== "lease-held") throw new Error("expected a held lease");
    expect(held.record.lease?.owner).toBe("A");
    expect(leaseArm(held)).toBe("held:A");

    const renewed = await s.acquireLease({ jobId: "j1", owner: "A", ttlMs: 1000, now: 3 });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) throw new Error("owner renewal failed");
    expect(renewed.record.lease).toEqual({ owner: "A", expiresAt: 1003 });
  });

  test("bindHash distinguishes a first bind, an idempotent rebind, and a cross-session conflict", async () => {
    const s = fresh();
    await s.create({ jobId: "j1", now: 0 });
    await s.create({ jobId: "j2", agreementHash: "0xfrom-create", now: 0 });

    const first = await s.bindHash({ hash: "0xagr", jobId: "j1", kind: "agreement" });
    const again = await s.bindHash({ hash: "0xagr", jobId: "j1", kind: "transaction" });
    const conflict = await s.bindHash({ hash: "0xagr", jobId: "j2", kind: "agreement" });
    const created = await s.bindHash({ hash: "0xfrom-create", jobId: "j2", kind: "agreement" });

    expect(first).toEqual({ ok: true, outcome: "bound", boundTo: "j1" });
    expect(again).toEqual({ ok: true, outcome: "idempotent", boundTo: "j1" });
    expect(conflict).toEqual({ ok: false, reason: "conflict", boundTo: "j1" });
    expect(created).toEqual({ ok: true, outcome: "idempotent", boundTo: "j2" });
    expect(hashArm(first)).toBe("bound:j1");
    expect(hashArm(again)).toBe("idempotent:j1");
    expect(hashArm(conflict)).toBe("conflict:j1");
  });
});

/** Exhaustive over every acquireLease arm, including the required success record. */
function leaseArm(result: AcquireLeaseResult): string {
  if (result.ok) return result.record.jobId;
  switch (result.reason) {
    case "not-found":
      return "not-found";
    case "lease-held":
      return `held:${result.record.lease?.owner ?? ""}`;
    case "corrupt":
      return "corrupt";
    case "unsupported":
      return "unsupported";
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** Exhaustive over a fresh bind, an idempotent bind, and a conflict. */
function hashArm(result: BindHashResult): string {
  if (result.ok) return `${result.outcome}:${result.boundTo}`;
  switch (result.reason) {
    case "conflict":
      return `conflict:${result.boundTo}`;
    default: {
      const unreachable: never = result.reason;
      return unreachable;
    }
  }
}

test("F-12: lease, hash-bind, and checkpoint result types are public discriminated unions", () => {
  expectTypeOf<AcquireLeaseResult>().toEqualTypeOf<RootAcquireLeaseResult>();
  expectTypeOf<AcquireLeaseResult>().toEqualTypeOf<AgentAcquireLeaseResult>();
  expectTypeOf<BindHashResult>().toEqualTypeOf<RootBindHashResult>();
  expectTypeOf<BindHashResult>().toEqualTypeOf<AgentBindHashResult>();
  expectTypeOf<CheckpointClaimInput>().toEqualTypeOf<RootCheckpointClaimInput>();
  expectTypeOf<CheckpointClaimInput>().toEqualTypeOf<AgentCheckpointClaimInput>();
  expectTypeOf<CheckpointClaimResult>().toEqualTypeOf<RootCheckpointClaimResult>();
  expectTypeOf<CheckpointClaimResult>().toEqualTypeOf<AgentCheckpointClaimResult>();

  expectTypeOf<Extract<AcquireLeaseResult, { ok: true }>>().toEqualTypeOf<{
    ok: true;
    record: SessionRecord;
  }>();
  expectTypeOf<Extract<AcquireLeaseResult, { reason: "not-found" }>>().toEqualTypeOf<{
    ok: false;
    reason: "not-found";
  }>();
  expectTypeOf<Extract<AcquireLeaseResult, { reason: "lease-held" }>>().toEqualTypeOf<{
    ok: false;
    reason: "lease-held";
    record: SessionRecord;
  }>();
  expectTypeOf<Extract<AcquireLeaseResult, { reason: "corrupt" | "unsupported" }>>().toEqualTypeOf<{
    ok: false;
    reason: "corrupt" | "unsupported";
  }>();

  expectTypeOf<Extract<BindHashResult, { outcome: "bound" }>>().toEqualTypeOf<{
    ok: true;
    outcome: "bound";
    boundTo: string;
  }>();
  expectTypeOf<Extract<BindHashResult, { outcome: "idempotent" }>>().toEqualTypeOf<{
    ok: true;
    outcome: "idempotent";
    boundTo: string;
  }>();
  expectTypeOf<Extract<BindHashResult, { reason: "conflict" }>>().toEqualTypeOf<{
    ok: false;
    reason: "conflict";
    boundTo: string;
  }>();

  expectTypeOf<Awaited<ReturnType<SessionStore["acquireLease"]>>>().toEqualTypeOf<AcquireLeaseResult>();
  expectTypeOf<Awaited<ReturnType<SessionStore["bindHash"]>>>().toEqualTypeOf<BindHashResult>();
  expectTypeOf<Awaited<ReturnType<SessionStore["claimCheckpoint"]>>>().toEqualTypeOf<CheckpointClaimResult>();

  const claim: CheckpointClaimInput = { jobId: "j1", key: "settle:0" };
  const claimResult: CheckpointClaimResult = { ok: false, reason: "not-found" };
  expect(claim.key).toBe("settle:0");
  expect(claimResult.ok).toBe(false);
});
