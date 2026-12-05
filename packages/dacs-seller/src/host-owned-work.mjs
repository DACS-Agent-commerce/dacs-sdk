// The work the seller host must see settle before it releases its state, and the deadlines it waits on. A deadline is one timer,
// cancelled on every path that settles before it fires.

// The largest delay `setTimeout` takes, in milliseconds: the upper bound of every host deadline option.
const MAX_DEADLINE_MS = 2147483647;

/** Whether `value` is a positive safe integer of milliseconds no larger than MAX_DEADLINE_MS. */
export const isDeadlineMs = (value) => Number.isSafeInteger(value) && value > 0 && value <= MAX_DEADLINE_MS;

/** Returns `{ expired, cancel() }`: `expired` resolves after `ms` milliseconds (one timer, cleared by `cancel()`); `ms === null` never expires. */
export function startDeadline(ms) {
  if (ms === null) return { expired: new Promise(() => {}), cancel: () => {} };
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return { expired, cancel: () => clearTimeout(timer) };
}

/** Resolves `{ timedOut: false, value }` or `{ timedOut: false, error }` from `promise`, or `{ timedOut: true }` once `deadline` expires first. */
export const withinDeadline = (promise, deadline) => Promise.race([
  Promise.resolve(promise).then((value) => ({ timedOut: false, value }), (error) => ({ timedOut: false, error })),
  deadline.expired.then(() => ({ timedOut: true })),
]);

/**
 * Returns `{ track(name, promise), pending(), failures(), settled(deadline) }`. `track` holds `promise` under `name` until it settles;
 * `pending()` is the sorted unique names still held; `failures()` lists `{ name, cause }` for each rejection, kept after it settled;
 * `settled(deadline)` resolves true once nothing is held (work tracked meanwhile included), false once `deadline` expires first.
 */
export function createOwnedWork() {
  const held = new Set(), failed = [];
  const track = (name, promise) => {
    const entry = { name, done: null };
    held.add(entry);
    entry.done = Promise.resolve(promise).then(() => { held.delete(entry); }, (cause) => { held.delete(entry); failed.push(Object.freeze({ name, cause })); });
  };
  const settled = async (deadline) => {
    while (held.size > 0) if ((await withinDeadline(Promise.all([...held].map((entry) => entry.done)), deadline)).timedOut) return false;
    return true;
  };
  return Object.freeze({ track, pending: () => [...new Set([...held].map((entry) => entry.name))].sort(), failures: () => Object.freeze([...failed]), settled });
}
