/**
 * RFC 002 spike. Self-contained prototype of DeadlineBudget / withDeadline.
 * Production timers are unchanged. Contract: docs/rfcs/rfc-002-deadline-abort-middleware.md.
 *
 * The scheduler injected here is the only timer primitive. It must not invoke
 * its callback before returning. Production will pass setTimeout / clearTimeout.
 */
import { expect, it } from "vitest";

const NODE_TIMER_MIN_MS = 1;
const NODE_TIMER_MAX_MS = 2_147_483_647;

class DeadlineExceeded extends Error {
  constructor(message = "deadline exceeded") {
    super(message);
    this.name = "DeadlineExceeded";
  }
}

function clampNodeTimerMs(delayMs: number): number {
  if (!Number.isFinite(delayMs)) {
    throw new TypeError("timer delay must be a finite number");
  }
  if (delayMs < NODE_TIMER_MIN_MS) return NODE_TIMER_MIN_MS;
  if (delayMs > NODE_TIMER_MAX_MS) return NODE_TIMER_MAX_MS;
  return Math.trunc(delayMs);
}

/**
 * What a signed 32-bit timer slot does with a delay. ToInt32(2^31) is
 * -2147483648, and Node v22.23.4 then arms 1 ms (TimeoutOverflowWarning:
 * "Timeout duration was set to 1.").
 */
function signed32TimerSlot(delayMs: number): number {
  const slot = Math.trunc(delayMs) | 0;
  return slot < 1 ? 1 : slot;
}

interface DeadlineBudget {
  readonly deadlineAt: number;
  remaining(now: number): number;
}

function createDeadlineBudget(timeoutMs: number, now: number): DeadlineBudget {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive finite number");
  }
  const deadlineAt = now + timeoutMs;
  if (!Number.isFinite(deadlineAt)) {
    throw new TypeError("deadline is not a finite timestamp");
  }
  return {
    deadlineAt,
    remaining(at: number): number {
      return deadlineAt - at;
    },
  };
}

type CancelTimer = () => void;
type ScheduleTimer = (delayMs: number, fire: () => void) => CancelTimer;

interface DeadlineHop {
  readonly signal: AbortSignal;
  /** Logical hop allowance in ms. May be longer than one timer slot. */
  readonly hopMs: number;
  /** Delay currently armed on the timer primitive. */
  armedMs: number;
}

interface WithDeadlineOptions {
  budget: DeadlineBudget;
  now: () => number;
  schedule: ScheduleTimer;
  signal?: AbortSignal;
  /** Per-attempt cap. The hop uses min(cap, remaining), not a fresh budget. */
  perHopMs?: number;
}

function composeDeadlineSignal(deadline: AbortSignal, caller?: AbortSignal): AbortSignal {
  return caller === undefined ? deadline : AbortSignal.any([deadline, caller]);
}

function withDeadline<T>(
  work: (hop: DeadlineHop) => Promise<T>,
  options: WithDeadlineOptions,
): Promise<T> {
  if (options.perHopMs !== undefined &&
      (!Number.isFinite(options.perHopMs) || options.perHopMs <= 0)) {
    throw new TypeError("perHopMs must be a positive finite number");
  }
  const caller = options.signal;
  if (caller?.aborted) return Promise.reject(caller.reason);

  const started = options.now();
  const remaining = options.budget.remaining(started);
  if (remaining <= 0) return Promise.reject(new DeadlineExceeded("deadline already expired"));

  const hopMs = options.perHopMs === undefined
    ? remaining
    : Math.min(options.perHopMs, remaining);
  if (!Number.isFinite(hopMs) || hopMs <= 0) {
    return Promise.reject(new DeadlineExceeded("deadline already expired"));
  }

  const hopDeadlineAt = started + hopMs;
  const deadlineController = new AbortController();
  const signal = composeDeadlineSignal(deadlineController.signal, caller);
  const hop: DeadlineHop = { signal, hopMs, armedMs: 0 };
  let cancel: CancelTimer = () => {};

  const expire = (): void => {
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(new DeadlineExceeded("deadline exceeded"));
    }
  };

  const arm = (): void => {
    if (signal.aborted) return;
    const left = Math.min(hopDeadlineAt, options.budget.deadlineAt) - options.now();
    if (left <= 0) {
      expire();
      return;
    }
    const delay = clampNodeTimerMs(left);
    if (!Number.isInteger(delay) || delay < NODE_TIMER_MIN_MS || delay > NODE_TIMER_MAX_MS) {
      throw new TypeError("refusing to arm a timer outside 1..2147483647 ms");
    }
    hop.armedMs = delay;
    cancel = options.schedule(delay, () => {
      if (signal.aborted) return;
      const still = Math.min(hopDeadlineAt, options.budget.deadlineAt) - options.now();
      if (still <= 0) expire();
      else arm();
    });
  };

  arm();

  let stopWaiting = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    stopWaiting = () => signal.removeEventListener("abort", onAbort);
  });

  const operation = Promise.resolve().then(() => work(hop));
  return Promise.race([operation, aborted]).then((value) => {
    if (signal.aborted) throw signal.reason;
    return value;
  }, (error: unknown) => {
    throw signal.aborted ? signal.reason : error;
  }).finally(() => {
    cancel();
    stopWaiting();
  });
}

function manualClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let time = start;
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
}

interface ArmedTimer {
  readonly delay: number;
  fire: () => void;
  cleared: boolean;
}

function recordingScheduler(): {
  readonly armed: number[];
  readonly pending: ArmedTimer[];
  schedule: ScheduleTimer;
} {
  const armed: number[] = [];
  const pending: ArmedTimer[] = [];
  return {
    armed,
    pending,
    schedule(delayMs: number, fire: () => void): CancelTimer {
      const entry: ArmedTimer = { delay: delayMs, fire, cleared: false };
      armed.push(delayMs);
      pending.push(entry);
      return () => {
        entry.cleared = true;
      };
    },
  };
}

function expectTimerRange(delays: readonly number[]): void {
  for (const delay of delays) {
    expect(Number.isInteger(delay)).toBe(true);
    expect(delay).toBeGreaterThanOrEqual(NODE_TIMER_MIN_MS);
    expect(delay).toBeLessThanOrEqual(NODE_TIMER_MAX_MS);
  }
}

function hangUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

it.each([
  [0, NODE_TIMER_MIN_MS],
  [-5, NODE_TIMER_MIN_MS],
  [0.2, NODE_TIMER_MIN_MS],
  [1, NODE_TIMER_MIN_MS],
  [1.9, NODE_TIMER_MIN_MS],
  [NODE_TIMER_MAX_MS, NODE_TIMER_MAX_MS],
  [NODE_TIMER_MAX_MS + 1, NODE_TIMER_MAX_MS],
  [2 ** 32, NODE_TIMER_MAX_MS],
  [Number.MAX_SAFE_INTEGER, NODE_TIMER_MAX_MS],
] as const)("clamps %s ms into the signed 32-bit timer slot as %s", (input, expected) => {
  expect(clampNodeTimerMs(input)).toBe(expected);
});

it("rejects a non-finite delay and a non-positive budget instead of arming 1 ms", () => {
  expect(() => clampNodeTimerMs(Number.POSITIVE_INFINITY)).toThrow(TypeError);
  expect(() => clampNodeTimerMs(Number.NaN)).toThrow(TypeError);
  expect(() => createDeadlineBudget(0, 0)).toThrow(TypeError);
  expect(() => createDeadlineBudget(-1, 0)).toThrow(TypeError);
});

it("does not arm the 1 ms collapse a signed 32-bit slot makes of 2^31", () => {
  expect(signed32TimerSlot(NODE_TIMER_MAX_MS + 1)).toBe(1);
  expect(signed32TimerSlot(2 ** 32 - 1)).toBe(1);
  expect(clampNodeTimerMs(NODE_TIMER_MAX_MS + 1)).toBe(NODE_TIMER_MAX_MS);
  expect(clampNodeTimerMs(2 ** 32 - 1)).toBe(NODE_TIMER_MAX_MS);
});

it("re-arms the remainder of a budget that does not fit in one timer slot", async () => {
  const clock = manualClock(0);
  const budget = createDeadlineBudget(NODE_TIMER_MAX_MS + 10_000, clock.now());
  const timers = recordingScheduler();
  let status: "pending" | "settled" = "pending";
  const pending = withDeadline(
    ({ signal }) => hangUntilAbort(signal),
    { budget, now: clock.now, schedule: timers.schedule },
  );
  void pending.then(() => {
    status = "settled";
  }, () => {
    status = "settled";
  });

  expect(timers.armed).toEqual([NODE_TIMER_MAX_MS]);
  expectTimerRange(timers.armed);
  const first = timers.pending[0];
  if (first === undefined) throw new Error("expected the first chunk to be armed");
  clock.advance(first.delay);
  first.fire();
  await Promise.resolve();
  expect(status).toBe("pending");
  expect(timers.armed).toEqual([NODE_TIMER_MAX_MS, 10_000]);
  expectTimerRange(timers.armed);

  const second = timers.pending[1];
  if (second === undefined) throw new Error("expected the remainder to be armed");
  clock.advance(second.delay);
  second.fire();
  await expect(pending).rejects.toBeInstanceOf(DeadlineExceeded);
  expect(status).toBe("settled");
});

it("propagates the remaining budget across retries", async () => {
  const clock = manualClock(5_000);
  const budget = createDeadlineBudget(10_000, clock.now());
  const timers = recordingScheduler();
  const seen: number[] = [];

  for (;;) {
    if (budget.remaining(clock.now()) <= 0) break;
    await withDeadline(async ({ hopMs }) => {
      seen.push(hopMs);
      clock.advance(hopMs);
      throw new Error("rpc unavailable");
    }, {
      budget,
      now: clock.now,
      perHopMs: 4_000,
      schedule: timers.schedule,
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "rpc unavailable") return;
      throw error;
    });
  }

  expect(seen).toEqual([4_000, 4_000, 2_000]);
  expect(timers.armed).toEqual([4_000, 4_000, 2_000]);
  expectTimerRange(timers.armed);
  expect(seen.reduce((sum, hop) => sum + hop, 0)).toBe(10_000);
  expect(budget.remaining(clock.now())).toBe(0);

  const extra = recordingScheduler();
  await expect(withDeadline(async () => "should not start", {
    budget,
    now: clock.now,
    perHopMs: 4_000,
    schedule: extra.schedule,
  })).rejects.toBeInstanceOf(DeadlineExceeded);
  expect(extra.armed).toEqual([]);
});

it("keeps the caller reason when the deadline signal aborts afterwards", () => {
  const reason = "operator-stop";
  const caller = new AbortController();
  const deadline = new AbortController();
  const signal = composeDeadlineSignal(deadline.signal, caller.signal);
  caller.abort(reason);
  deadline.abort(new DeadlineExceeded());
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toBe(reason);
  expect(deadline.signal.reason).toBeInstanceOf(DeadlineExceeded);
});

it("returns a pre-aborted caller reason and arms no timer", async () => {
  const reason = new Error("buyer cancelled");
  const caller = AbortSignal.abort(reason);
  const clock = manualClock(0);
  const timers = recordingScheduler();
  await expect(withDeadline(async () => "started", {
    budget: createDeadlineBudget(60_000, clock.now()),
    now: clock.now,
    schedule: timers.schedule,
    signal: caller,
  })).rejects.toBe(reason);
  expect(timers.armed).toEqual([]);
});

it("keeps an in-flight caller reason when the deadline timer fires afterwards", async () => {
  const reason = "operator-stop";
  const caller = new AbortController();
  const clock = manualClock(0);
  const timers = recordingScheduler();
  const pending = withDeadline(
    ({ signal }) => hangUntilAbort(signal),
    {
      budget: createDeadlineBudget(NODE_TIMER_MAX_MS + 5_000, clock.now()),
      now: clock.now,
      schedule: timers.schedule,
      signal: caller.signal,
    },
  );

  expect(timers.armed).toEqual([NODE_TIMER_MAX_MS]);
  caller.abort(reason);
  const chunk = timers.pending[0];
  if (chunk === undefined) throw new Error("expected the chunk timer");
  clock.advance(chunk.delay);
  chunk.fire();
  await expect(pending).rejects.toBe(reason);
});

it("prefers the caller abort reason over the work's own error", async () => {
  const reason = new Error("buyer cancelled");
  const caller = new AbortController();
  const clock = manualClock(0);
  const timers = recordingScheduler();
  await expect(withDeadline(async () => {
    caller.abort(reason);
    throw new Error("rpc unavailable");
  }, {
    budget: createDeadlineBudget(10_000, clock.now()),
    now: clock.now,
    perHopMs: 4_000,
    schedule: timers.schedule,
    signal: caller.signal,
  })).rejects.toBe(reason);
  expect(timers.armed).toEqual([4_000]);
});

it("rejects with DeadlineExceeded when the hop budget runs out", async () => {
  const clock = manualClock(0);
  const timers = recordingScheduler();
  const pending = withDeadline(
    ({ signal }) => hangUntilAbort(signal),
    {
      budget: createDeadlineBudget(2_500, clock.now()),
      now: clock.now,
      schedule: timers.schedule,
    },
  );
  expect(timers.armed).toEqual([2_500]);
  clock.advance(2_500);
  const timer = timers.pending[0];
  if (timer === undefined) throw new Error("expected the hop timer");
  timer.fire();
  const error: unknown = await pending.then(() => {
    throw new Error("hop resolved");
  }, (reason) => reason);
  expect(error).toBeInstanceOf(DeadlineExceeded);
  expect((error as DeadlineExceeded).name).toBe("DeadlineExceeded");
});

it("stops a retry series on the caller reason without arming another hop", async () => {
  const reason = new Error("buyer cancelled");
  const caller = new AbortController();
  const clock = manualClock(0);
  const budget = createDeadlineBudget(10_000, clock.now());
  const timers = recordingScheduler();
  let attempts = 0;

  const run = async (): Promise<void> => {
    for (;;) {
      if (caller.signal.aborted) throw caller.signal.reason;
      if (budget.remaining(clock.now()) <= 0) return;
      attempts += 1;
      try {
        await withDeadline(async () => {
          if (attempts === 2) caller.abort(reason);
          clock.advance(1_000);
          throw new Error("rpc unavailable");
        }, {
          budget,
          now: clock.now,
          perHopMs: 4_000,
          schedule: timers.schedule,
          signal: caller.signal,
        });
      } catch (error) {
        if (caller.signal.aborted) throw caller.signal.reason;
        if (error instanceof Error && error.message === "rpc unavailable") continue;
        throw error;
      }
    }
  };

  await expect(run()).rejects.toBe(reason);
  expect(attempts).toBe(2);
  expect(timers.armed).toEqual([4_000, 4_000]);
  expectTimerRange(timers.armed);
});
