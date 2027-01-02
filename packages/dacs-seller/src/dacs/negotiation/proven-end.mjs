import { deadlineOf } from '@kynesyslabs/dacs/negotiate';
import { needsDecision } from './talk-schema.mjs';
import { pendingTurnsOf, waitEnd } from './wait-end.mjs';

// The time a closed deal still has for its first commitment request.
export const CLOSE_GRACE_MS = 21 * 60_000;
// The ends of the lifecycle record, by their names in the talk.
const LIFECYCLE_ENDS = new Map([['rejected', 'rejected'], ['aborted', 'aborted'], ['max-turns', 'max-turns'], ['timed-out', 'timeout']]);

/**
 * The end without a deal that this seller's saved talk `row` and lifecycle `record` (null before the talk opened) prove
 * by themselves, or undefined. A cause saved in the talk stands on its own only with one of these:
 * - the seller's saved stop, or the talk's last time has passed;
 * - the lifecycle record has ended too;
 * - a saved contradiction, or no number left for a message;
 * - the wait has ended by the rule of the timer and the worker.
 * Without a saved cause only an ended lifecycle counts, once nothing is left to send or to take.
 */
export function provenEnd(row, record, now) {
  const { terminalCause, closedAt, B } = row, at = Math.max(now, row.lastClock ?? 0);
  if (row.purchase || (row.staged !== undefined && !Array.isArray(row.staged))) return undefined;
  if (terminalCause === 'stopped') return row.stopped === true ? terminalCause : undefined;
  // After closure only the clock counts, with the time the buyer still has for its first commitment request.
  if (closedAt !== undefined) return terminalCause === 'late' && at > B + CLOSE_GRACE_MS ? terminalCause : undefined;
  const ended = LIFECYCLE_ENDS.get(record?.session.status), pending = pendingTurnsOf(record);
  if (terminalCause === undefined) {
    if (pending.length || record?.draft || row.heldAbort) return undefined;
    return row.staged?.some(needsDecision) ? undefined : ended;
  }
  const broken = terminalCause === 'channel-failure' && (row.contradictions?.length > 0 || row.outboxExhausted === true);
  return at > B || ended || broken || waitEnd({ row, record, pending, now: at, deadlineOf }).ended ? terminalCause : undefined;
}
