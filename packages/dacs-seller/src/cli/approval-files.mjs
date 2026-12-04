// The operator approval files under `<dataDirectory>/approvals/`: the asks the running host publishes in `pending/` and the
// decisions the operator publishes in `decisions/`, each one small JSON record named by its approvalId, and the operator's abort
// requests in `aborts/`, each named by its jobId. No I/O here.
import { join } from 'node:path';
import { admitRawJson, isCanonicalJobId } from '@kynesyslabs/dacs';
import { APPROVAL_SUMMARY_MAX_BYTES } from './report-limits.mjs';

/** The approvals directory, relative to the data directory. */
export const APPROVALS_DIRECTORY = 'approvals';
/** How long a decision may be used after it was made, in milliseconds. */
export const APPROVAL_DECISION_TTL_MS = 600_000;
/** The longest an ask stays open, by the host's monotonic clock, in milliseconds. */
export const APPROVAL_ASK_MAX_LIFETIME_MS = 600_000;
/** How often the host reads the decision of each open ask, in milliseconds. */
export const APPROVAL_POLL_INTERVAL_MS = 1_000;
/** The system's clocks as an ask reads them: `wall()` (Date.now) and `monotonic()` (performance.now), in milliseconds. */
export const SYSTEM_CLOCK = Object.freeze({ wall: () => Date.now(), monotonic: () => performance.now() });
/** An ask's poll timer: `every(ms, run)` runs `run` every `ms` on an unref'd interval and returns its cancel function. */
export const UNREF_TIMER = Object.freeze({ every(ms, run) { const handle = setInterval(run, ms); handle.unref(); return () => clearInterval(handle); } });
/** The formats of a pending ask summary, of an operator's decision and of an operator's abort request. */
export const APPROVAL_ASK_FORMAT = 'dacs-seller-approval-ask/v1';
export const APPROVAL_DECISION_FORMAT = 'dacs-seller-approval-decision/v1';
export const APPROVAL_ABORT_FORMAT = 'dacs-seller-approval-abort/v1';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const DECISION_KEYS = ['format', 'approvalId', 'approvalHash', 'decision', 'decidedAt', 'expiresAt'];
const ASK_KEYS = ['format', 'approvalId', 'approvalHash', 'attemptId', 'artifactKind', 'jobId', 'totalOs', 'notice', 'expiresAt'];
const ABORT_KEYS = ['format', 'jobId', 'requestedAt'];
const idOfName = (name) => (typeof name === 'string' && name.endsWith('.json') ? name.slice(0, -'.json'.length) : '');

/** Returns frozen `{ root, pending, decisions, aborts }`, the approval directories of `dataDirectory`. */
export function approvalPaths(dataDirectory) {
  const root = join(dataDirectory, APPROVALS_DIRECTORY);
  return Object.freeze({ root, pending: join(root, 'pending'), decisions: join(root, 'decisions'), aborts: join(root, 'aborts') });
}

/** Returns the approvalId a `<lowercase v4 uuid>.json` file name carries, else null (a publication's temporary included). */
export function approvalIdOfName(name) {
  const id = idOfName(name);
  return UUID_V4.test(id) ? id : null;
}

/** Returns the jobId a `<canonical jobId>.json` file name carries, else null (a publication's temporary included). */
export function jobIdOfAbortName(name) {
  const id = idOfName(name);
  return isCanonicalJobId(id) ? id : null;
}

// The strict JSON object in `bytes` (at most APPROVAL_SUMMARY_MAX_BYTES) with exactly `keys`, the first being its `format`, else null.
function recordOf(bytes, format, keys) {
  let value;
  try { value = admitRawJson(bytes, { maxBytes: APPROVAL_SUMMARY_MAX_BYTES }); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.format !== format) return null;
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)) ? value : null;
}
// recordOf's record when it also names a v4 approvalId and a 64-hex approvalHash, else null.
function approvalRecordOf(bytes, format, keys) {
  const value = recordOf(bytes, format, keys);
  return value !== null && UUID_V4.test(value.approvalId) && HASH.test(value.approvalHash) ? value : null;
}

/** Returns the decision record `{ format, approvalId, approvalHash, decision, decidedAt, expiresAt }`, which expires APPROVAL_DECISION_TTL_MS after `decidedAt`. */
export const decisionRecord = ({ approvalId, approvalHash, decision, decidedAt }) =>
  ({ format: APPROVAL_DECISION_FORMAT, approvalId, approvalHash, decision, decidedAt, expiresAt: decidedAt + APPROVAL_DECISION_TTL_MS });

/** Returns the decision record in `bytes`, or null: other keys, a bad id, hash or decision, or an unsafe, empty or over-long lifetime. */
export function parseDecision(bytes) {
  const value = approvalRecordOf(bytes, APPROVAL_DECISION_FORMAT, DECISION_KEYS);
  if (value === null || (value.decision !== 'approve' && value.decision !== 'decline')) return null;
  const safe = Number.isSafeInteger(value.decidedAt) && Number.isSafeInteger(value.expiresAt), lifetime = value.expiresAt - value.decidedAt;
  return safe && lifetime > 0 && lifetime <= APPROVAL_DECISION_TTL_MS ? value : null;
}

/** Returns the public summary of one live ask; `expiresAt` is a wall-clock estimate for display, as the host's deadline is monotonic. */
export const askSummary = ({ approvalId, approvalHash, attemptId, artifactKind, jobId, totalOs, notice, expiresAt }) =>
  ({ format: APPROVAL_ASK_FORMAT, approvalId, approvalHash, attemptId, artifactKind, jobId, totalOs, notice, expiresAt });

/** Returns the ask summary in `bytes` (its texts strings or null, `expiresAt` a safe integer), or null when it is not one. */
export function parseAskSummary(bytes) {
  const value = approvalRecordOf(bytes, APPROVAL_ASK_FORMAT, ASK_KEYS);
  const texts = value && [value.attemptId, value.artifactKind, value.jobId, value.totalOs, value.notice].every((text) => text === null || typeof text === 'string');
  return texts && Number.isSafeInteger(value.expiresAt) ? value : null;
}

/** Returns the operator's request `{ format, jobId, requestedAt }` that the host compensate `jobId`'s context admission. */
export const abortRecord = (jobId, requestedAt) => ({ format: APPROVAL_ABORT_FORMAT, jobId, requestedAt });

/** Returns the abort request in `bytes` for `jobId`, the job its file is named by, or null: other keys, another job, or a `requestedAt` that is not a non-negative safe integer. */
export function parseAbort(bytes, jobId) {
  const value = recordOf(bytes, APPROVAL_ABORT_FORMAT, ABORT_KEYS);
  return value !== null && value.jobId === jobId && Number.isSafeInteger(value.requestedAt) && value.requestedAt >= 0 ? value : null;
}
