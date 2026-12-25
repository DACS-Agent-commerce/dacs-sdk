// The deadline of a whole fixture run. A clock is monotonic milliseconds and an alarm at an absolute time.
export const HARNESS_RUN_TIMEOUT_MS = 1_200_000;

export const realClock = Object.freeze({
  now: () => performance.now(),
  arm(deadline, alarm) {
    const timer = setTimeout(alarm, deadline - performance.now());
    return () => clearTimeout(timer);
  },
});

/** A clock that moves only through `set`, which calls each alarm that is due once. */
export function createManualClock() {
  const alarms = new Set();
  let time = 0;
  return { now: () => time,
    arm(deadline, alarm) {
      const armed = { deadline, alarm };
      alarms.add(armed);
      return () => alarms.delete(armed);
    },
    set(value) {
      time = value;
      for (const armed of [...alarms]) if (armed.deadline <= time && alarms.delete(armed)) armed.alarm();
    } };
}

/** Reads the clock once and calls `onTimeout` when `timeoutMs` have passed, unless it is closed first. */
export function createRunDeadline({ clock, timeoutMs, onTimeout }) {
  const deadline = clock.now() + timeoutMs;
  return { deadline, close: clock.arm(deadline, onTimeout) };
}
