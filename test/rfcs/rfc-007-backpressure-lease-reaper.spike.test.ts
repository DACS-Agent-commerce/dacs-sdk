// In-memory spike for RFC 007. This file does not import the seller host.
import { describe, expect, it } from "vitest";

const RETRY_AFTER_CAP_SECONDS = 60;

type HoldPhase = "held" | "checkpoint" | "completed" | "compensated" | "reaped";

type RefusalCode = "seller_admission_saturated" | "seller_draining" | "seller_job_held";

interface Refusal {
  readonly ok: false;
  readonly status: 503;
  readonly code: RefusalCode;
  readonly retryAfterSeconds: number;
}

interface Grant {
  readonly ok: true;
  readonly jobId: string;
  readonly holder: string;
  readonly generation: number;
  readonly leaseUntil: number;
}

type Admission = Grant | Refusal;

interface HoldSnapshot {
  readonly jobId: string;
  readonly holder: string;
  readonly generation: number;
  readonly leaseUntil: number;
  readonly phase: HoldPhase;
}

interface DrainReport {
  readonly finished: readonly string[];
  readonly compensated: readonly string[];
  readonly unresolved: readonly string[];
}

interface WorkGate {
  checkpoint(): void;
  heartbeat(): Heartbeat;
}

type Heartbeat =
  | { readonly ok: true; readonly leaseUntil: number }
  | { readonly ok: false; readonly code: "seller_lease_expired" };

interface BackpressureOptions {
  readonly capacity: number;
  readonly leaseMs: number;
  readonly now: () => number;
  readonly schedule?: (delayMs: number, fire: () => void) => () => void;
}

interface Hold {
  jobId: string;
  holder: string;
  generation: number;
  leaseUntil: number;
  phase: HoldPhase;
  task: Promise<void> | null;
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}

function retryAfterSeconds(waitMs: number): number {
  const wholeSeconds = Math.ceil(Math.max(0, waitMs) / 1000);
  return Math.min(RETRY_AFTER_CAP_SECONDS, Math.max(1, wholeSeconds));
}

function refusal(code: RefusalCode, waitMs: number): Refusal {
  return { ok: false, status: 503, code, retryAfterSeconds: retryAfterSeconds(waitMs) };
}

function defaultSchedule(delayMs: number, fire: () => void): () => void {
  const timer = setTimeout(fire, delayMs);
  return () => clearTimeout(timer);
}

class SellerBackpressure {
  private readonly capacity: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly schedule: (delayMs: number, fire: () => void) => () => void;
  private readonly holds = new Map<string, Hold>();
  private nextGeneration = 0;
  private draining = false;
  private exit: Promise<DrainReport> | null = null;

  constructor(options: BackpressureOptions) {
    positiveInteger(options.capacity, "capacity");
    positiveInteger(options.leaseMs, "leaseMs");
    if (typeof options.now !== "function") throw new TypeError("now must be a function");
    this.capacity = options.capacity;
    this.leaseMs = options.leaseMs;
    this.now = options.now;
    this.schedule = options.schedule ?? defaultSchedule;
  }

  occupancy(): number {
    return [...this.holds.values()].filter((hold) => this.occupying(hold)).length;
  }

  snapshot(): readonly HoldSnapshot[] {
    return [...this.holds.values()].map((hold) => ({
      jobId: hold.jobId,
      holder: hold.holder,
      generation: hold.generation,
      leaseUntil: hold.leaseUntil,
      phase: hold.phase,
    }));
  }

  admit(input: { jobId: string; holder: string }): Admission {
    this.requireIdentity(input.jobId, input.holder);
    const existing = this.holds.get(input.jobId);
    if (existing && this.occupying(existing)) {
      const remaining = existing.leaseUntil - this.now();
      if (remaining <= 0) return refusal("seller_job_held", 0);
      if (existing.holder === input.holder) return this.grant(existing);
      return refusal("seller_job_held", remaining);
    }
    if (this.draining) return refusal("seller_draining", this.leaseMs);
    if (this.occupancy() >= this.capacity) {
      return refusal("seller_admission_saturated", this.soonestRemainingMs());
    }
    const hold: Hold = {
      jobId: input.jobId,
      holder: input.holder,
      generation: ++this.nextGeneration,
      leaseUntil: this.now() + this.leaseMs,
      phase: "held",
      task: null,
    };
    this.holds.set(hold.jobId, hold);
    return this.grant(hold);
  }

  heartbeat(jobId: string, holder: string): Heartbeat {
    const hold = this.requireHolder(jobId, holder);
    if (!this.occupying(hold)) throw new Error("seller_hold_inactive");
    if (this.now() >= hold.leaseUntil) return { ok: false, code: "seller_lease_expired" };
    hold.leaseUntil = this.now() + this.leaseMs;
    return { ok: true, leaseUntil: hold.leaseUntil };
  }

  reap(): readonly string[] {
    const released: string[] = [];
    for (const seen of this.snapshot()) {
      const hold = this.holds.get(seen.jobId);
      if (!hold || !this.occupying(hold)) continue;
      if (hold.generation !== seen.generation || hold.leaseUntil !== seen.leaseUntil) continue;
      if (this.now() < hold.leaseUntil) continue;
      hold.phase = "reaped";
      released.push(hold.jobId);
    }
    return released;
  }

  run(admission: Grant, work: (gate: WorkGate) => Promise<void>): Promise<void> {
    const hold = this.requireHolder(admission.jobId, admission.holder);
    if (hold.generation !== admission.generation) throw new Error("seller_admission_stale");
    if (hold.task) throw new Error("seller_hold_running");
    const task = (async () => {
      await work({
        checkpoint: () => {
          if (hold.phase === "held") hold.phase = "checkpoint";
        },
        heartbeat: () => this.heartbeat(hold.jobId, hold.holder),
      });
      if (hold.phase === "held" || hold.phase === "checkpoint") hold.phase = "completed";
    })();
    hold.task = task;
    return task;
  }

  drain(options?: { deadlineMs?: number }): Promise<DrainReport> {
    if (this.exit) return this.exit;
    this.draining = true;
    const watched = [...this.holds.values()].filter((hold) => this.occupying(hold));
    this.exit = new Promise((resolve) => {
      let settled = false;
      let cancelDeadline = () => {};
      const finish = (report: DrainReport) => {
        if (settled) return;
        settled = true;
        cancelDeadline();
        resolve(report);
      };
      void Promise.all(watched.map((hold) => hold.task ?? Promise.resolve())).then(() => {
        finish({
          finished: watched.filter((hold) => hold.phase === "completed").map((hold) => hold.jobId),
          compensated: [],
          unresolved: watched.filter((hold) => this.occupying(hold)).map((hold) => hold.jobId),
        });
      });
      if (options?.deadlineMs !== undefined) {
        cancelDeadline = this.schedule(options.deadlineMs, () => {
          const compensated: string[] = [];
          const unresolved: string[] = [];
          for (const hold of watched) {
            if (hold.phase === "checkpoint") unresolved.push(hold.jobId);
            else if (hold.phase === "held") {
              hold.phase = "compensated";
              compensated.push(hold.jobId);
            }
          }
          finish({
            finished: watched.filter((hold) => hold.phase === "completed").map((hold) => hold.jobId),
            compensated,
            unresolved,
          });
        });
      }
    });
    return this.exit;
  }

  private occupying(hold: Hold): boolean {
    return hold.phase === "held" || hold.phase === "checkpoint";
  }

  private grant(hold: Hold): Grant {
    return {
      ok: true,
      jobId: hold.jobId,
      holder: hold.holder,
      generation: hold.generation,
      leaseUntil: hold.leaseUntil,
    };
  }

  private soonestRemainingMs(): number {
    let soonest = this.leaseMs;
    for (const hold of this.holds.values()) {
      if (!this.occupying(hold)) continue;
      soonest = Math.min(soonest, Math.max(0, hold.leaseUntil - this.now()));
    }
    return soonest;
  }

  private requireIdentity(jobId: string, holder: string): void {
    if (jobId === "" || holder === "") throw new TypeError("jobId and holder are required");
  }

  private requireHolder(jobId: string, holder: string): Hold {
    this.requireIdentity(jobId, holder);
    const hold = this.holds.get(jobId);
    if (!hold || hold.holder !== holder) throw new Error("seller_hold_mismatch");
    return hold;
  }
}

function granted(admission: Admission): Grant {
  if (!admission.ok) throw new Error(admission.code);
  return admission;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("RFC 007 seller backpressure spike", () => {
  it("rejects admission at capacity with a bounded Retry-After", () => {
    let clock = 0;
    const seller = new SellerBackpressure({ capacity: 1, leaseMs: 120_000, now: () => clock });
    const first = granted(seller.admit({ jobId: "job-a", holder: "holder-a" }));
    const retry = granted(seller.admit({ jobId: "job-a", holder: "holder-a" }));
    expect(retry).toEqual(first);
    expect(seller.occupancy()).toBe(1);

    const saturated = seller.admit({ jobId: "job-b", holder: "holder-b" });
    expect(saturated).toEqual({
      ok: false,
      status: 503,
      code: "seller_admission_saturated",
      retryAfterSeconds: 60,
    });
    expect(seller.occupancy()).toBe(1);
    expect(seller.snapshot().map((hold) => hold.jobId)).toEqual(["job-a"]);

    const short = new SellerBackpressure({ capacity: 1, leaseMs: 1_500, now: () => 0 });
    granted(short.admit({ jobId: "job-a", holder: "holder-a" }));
    expect(short.admit({ jobId: "job-b", holder: "holder-b" })).toMatchObject({
      code: "seller_admission_saturated",
      retryAfterSeconds: 2,
    });

    clock = 10_000;
    const running = seller.run(first, async () => {});
    return running.then(() => {
      expect(seller.occupancy()).toBe(0);
      const next = granted(seller.admit({ jobId: "job-b", holder: "holder-b" }));
      expect(next.generation).not.toBe(first.generation);
      expect(seller.occupancy()).toBe(1);
    });
  });

  it("reaps an expired lease and leaves an active lease unchanged", () => {
    let clock = 0;
    const seller = new SellerBackpressure({ capacity: 2, leaseMs: 1_000, now: () => clock });
    const active = granted(seller.admit({ jobId: "job-a", holder: "holder-a" }));
    const expired = granted(seller.admit({ jobId: "job-b", holder: "holder-b" }));
    clock = 500;
    expect(seller.heartbeat(active.jobId, active.holder)).toEqual({ ok: true, leaseUntil: 1_500 });
    expect(() => seller.heartbeat(active.jobId, "other-holder")).toThrow(/seller_hold_mismatch/);
    clock = 1_000;
    const before = seller.snapshot().find((hold) => hold.jobId === active.jobId);
    expect(before).toEqual({
      jobId: "job-a",
      holder: "holder-a",
      generation: active.generation,
      leaseUntil: 1_500,
      phase: "held",
    });
    expect(seller.heartbeat(expired.jobId, expired.holder)).toEqual({
      ok: false,
      code: "seller_lease_expired",
    });
    expect(seller.admit({ jobId: "job-c", holder: "holder-c" })).toMatchObject({
      code: "seller_admission_saturated",
    });

    expect(seller.reap()).toEqual(["job-b"]);
    expect(seller.snapshot().find((hold) => hold.jobId === active.jobId)).toEqual(before);
    expect(seller.snapshot().find((hold) => hold.jobId === expired.jobId)?.phase).toBe("reaped");
    expect(seller.reap()).toEqual([]);
    expect(seller.occupancy()).toBe(1);

    const replacement = granted(seller.admit({ jobId: expired.jobId, holder: "holder-c" }));
    expect(replacement.generation).not.toBe(expired.generation);
    expect(seller.admit({ jobId: active.jobId, holder: "holder-c" })).toMatchObject({
      code: "seller_job_held",
      retryAfterSeconds: 1,
    });
  });

  it("stops new admission and waits for in-flight completion before drain resolves", async () => {
    let clock = 0;
    const seller = new SellerBackpressure({ capacity: 2, leaseMs: 5_000, now: () => clock });
    const admission = granted(seller.admit({ jobId: "job-a", holder: "holder-a" }));
    const gate = deferred();
    let finished = false;
    const running = seller.run(admission, async (work) => {
      work.heartbeat();
      await gate.promise;
      finished = true;
    });
    const drained = seller.drain();
    let drainSettled = false;
    void drained.then(() => {
      drainSettled = true;
    });
    await flush();
    expect(drainSettled).toBe(false);
    expect(finished).toBe(false);
    expect(seller.admit({ jobId: "job-b", holder: "holder-b" })).toEqual({
      ok: false,
      status: 503,
      code: "seller_draining",
      retryAfterSeconds: 5,
    });

    clock = 4_000;
    expect(seller.heartbeat(admission.jobId, admission.holder)).toEqual({ ok: true, leaseUntil: 9_000 });
    clock = 5_000;
    expect(seller.reap()).toEqual([]);
    expect(seller.snapshot().find((hold) => hold.jobId === admission.jobId)?.phase).toBe("held");

    gate.resolve();
    await drained;
    await running;
    expect(drainSettled).toBe(true);
    expect(finished).toBe(true);
    await expect(drained).resolves.toEqual({ finished: ["job-a"], compensated: [], unresolved: [] });
  });

  it("compensates a pre-checkpoint hold at the drain deadline and leaves a checkpointed hold", async () => {
    const queued: Array<() => void> = [];
    const seller = new SellerBackpressure({
      capacity: 2,
      leaseMs: 5_000,
      now: () => 0,
      schedule: (_delayMs, fire) => {
        queued.push(fire);
        return () => {};
      },
    });
    const open = granted(seller.admit({ jobId: "job-open", holder: "holder-open" }));
    const checkpoint = granted(seller.admit({ jobId: "job-checkpoint", holder: "holder-checkpoint" }));
    const openGate = deferred();
    const checkpointGate = deferred();
    const openRun = seller.run(open, async () => {
      await openGate.promise;
    });
    const checkpointRun = seller.run(checkpoint, async (work) => {
      work.checkpoint();
      await checkpointGate.promise;
    });
    const before = seller.snapshot().find((hold) => hold.jobId === checkpoint.jobId);
    expect(before?.phase).toBe("checkpoint");

    const drained = seller.drain({ deadlineMs: 5_000 });
    expect(queued).toHaveLength(1);
    queued[0]?.();
    await expect(drained).resolves.toEqual({
      finished: [],
      compensated: ["job-open"],
      unresolved: ["job-checkpoint"],
    });
    expect(seller.snapshot().find((hold) => hold.jobId === open.jobId)?.phase).toBe("compensated");
    expect(seller.snapshot().find((hold) => hold.jobId === checkpoint.jobId)).toEqual(before);
    expect(seller.occupancy()).toBe(1);

    openGate.resolve();
    checkpointGate.resolve();
    await openRun;
    await checkpointRun;
    expect(seller.snapshot().find((hold) => hold.jobId === open.jobId)?.phase).toBe("compensated");
    expect(seller.snapshot().find((hold) => hold.jobId === checkpoint.jobId)?.phase).toBe("completed");
  });
});
