// The host's one readiness: whether it takes a new purchase now, and every cause that holds it back. Discovery, the
// admission transaction and every signed route read this one answer.

// The closed causes, in the fixed order `current()` reports them.
const CAUSES = Object.freeze(['draining', 'kill_present', 'journal_unavailable', 'kit_admission_cleanup_pending', 'kit_journal_accounting_mismatch',
  'kit_capacity_drain', 'kit_operation_guard_off']);

// Whether a provider holds its cause: only an answer of exactly `false` lets it go. A throw, a promise (its rejection handled) or any
// other value holds it, so an unknown answer is "not ready".
function holds(providers, cause) {
  let answer;
  try { answer = providers[cause](); } catch { return true; }
  if (typeof answer?.then === 'function') Promise.resolve(answer).then(undefined, () => {});
  return answer !== false;
}

/**
 * The host's readiness over `providers`: one synchronous function per cause, keyed by the cause (`draining`, `kill_present`,
 * `journal_unavailable`, `kit_admission_cleanup_pending`, `kit_journal_accounting_mismatch`, `kit_capacity_drain`,
 * `kit_operation_guard_off`), each answering `false` while its cause does not hold. Returns a frozen `{ current() }`: each call asks
 * every provider again and returns a frozen `{ ready, causes }`, where `causes` is the frozen list of the causes that hold, in that
 * order, and `ready` is true only when it is empty. `current()` never throws; it keeps nothing between calls and writes nothing.
 */
export function createHostReadiness(providers) {
  return Object.freeze({
    current() {
      const causes = Object.freeze(CAUSES.filter((cause) => holds(providers, cause)));
      return Object.freeze({ ready: causes.length === 0, causes });
    },
  });
}
