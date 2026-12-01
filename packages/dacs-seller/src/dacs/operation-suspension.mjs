// The kit's operation suspensions: when an effect pass observes a stop or the operation guard switched off, the operation
// it was about to act for is recorded as suspended, durably and in order, at
// <dataDirectory>/effects/suspensions/<sha256Hex(operationId)>/<seq>.json. Records are only appended; removing KILL, a
// restart or the guard switched back on changes none of them. Only a compare-and-set on the latest record can clear one.
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { WireError } from '@kynesyslabs/dacs/wire';
import { DEFAULT_HISTORY_IO, SUSPENSIONS_ROOT, createAppendOnlyLanes } from './effect-history.mjs';

/** Most records one operation's lane keeps; a lane at the bound refuses appends and counts as suspended. */
export const MAX_SUSPENSION_RECORDS = 256;
/** The refusal codes a suspension records as its cause: the stop, the failed, timed-out or invalid stop check, the guard, and the client's KILL refusal. */
export const SUSPENSION_CAUSES = Object.freeze(['seller_stopped', 'stop_check_failed', 'stop_check_timeout', 'stop_check_invalid', 'kit_operation_guard_off', 'writes_stopped']);
/** The effect boundary checks that can observe a stop. */
export const SUSPENSION_BOUNDARIES = Object.freeze(['EB1', 'EB2', 'EB5r', 'EB8f']);
/** The longest operation id the effect boundary accepts. */
export const MAX_OPERATION_ID_LENGTH = 256;
// Most entries suspensionState lists under the root; one item stands for every entry past it.
const MAX_SUSPENSION_ENTRIES = 4096;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SUSPENDED_MEMBERS = ['boundary', 'cause', 'lane', 'observedAt', 'operationId', 'seq', 'state'].join();
const RESUMED_MEMBERS = ['lane', 'of', 'operationId', 'requestHash', 'seq', 'state'].join();

const unavailable = (detail, cause) => new WireError('eb_history_unavailable', 500, detail, cause);
const persistFailed = (detail, cause) => new WireError('eb_persist_failed', 500, detail, cause);

/** Whether `operationId` is an id the effect boundary accepts: a non-empty string of at most 256 characters. Never throws. */
export const isOperationId = (operationId) => typeof operationId === 'string' && operationId !== '' && operationId.length <= MAX_OPERATION_ID_LENGTH;

function laneOf(operationId) {
  if (!isOperationId(operationId)) throw new TypeError(`operationId must be a non-empty string of at most ${MAX_OPERATION_ID_LENGTH} characters`);
  return sha256Hex(operationId);
}

// One record, checked against the one before it: exact members in canonical form, a lane named for its operation, and a
// `resumed` record directly after the `suspended` record it clears.
function parseSuspensionRecord(text, seq, lane, previous) {
  let record;
  try { record = JSON.parse(text); } catch (cause) { throw unavailable(`suspension record ${seq} of lane ${lane} is not valid JSON`, cause); }
  const valid = record !== null && typeof record === 'object' && !Array.isArray(record) && `${canonicalize(record)}\n` === text
    && record.seq === seq && record.lane === lane && isOperationId(record.operationId)
    && (record.state === 'suspended'
      ? Object.keys(record).sort().join() === SUSPENDED_MEMBERS && SUSPENSION_CAUSES.includes(record.cause)
        && SUSPENSION_BOUNDARIES.includes(record.boundary) && Number.isSafeInteger(record.observedAt) && record.observedAt >= 0
      : record.state === 'resumed' && Object.keys(record).sort().join() === RESUMED_MEMBERS && record.of === seq - 1
        && previous?.state === 'suspended' && typeof record.requestHash === 'string' && SHA256_HEX.test(record.requestHash));
  if (!valid) throw unavailable(`suspension record ${seq} of lane ${lane} is not a valid record`);
  if (sha256Hex(record.operationId) !== lane || (previous !== undefined && previous.operationId !== record.operationId))
    throw Object.assign(unavailable(`suspension record ${seq} of lane ${lane} belongs to another operation`), { problem: 'foreign-entry' });
  return Object.freeze(record);
}

const lanesOver = (dataDirectory, io) => createAppendOnlyLanes({ dataDirectory, root: SUSPENSIONS_ROOT, parseRecord: parseSuspensionRecord,
  maxRecords: MAX_SUSPENSION_RECORDS, io });

/**
 * The suspension store over `<dataDirectory>/effects/suspensions/`; `now()` is the host's wall clock in milliseconds and `io` the
 * effect history's filesystem steps. Returns:
 * - `latest(operationId)`: the operation's last record, or null for one never suspended, after syncing its directories;
 * - `suspend({ operationId, cause, boundary })`: appends a `suspended` record `{ seq, lane, operationId, state, cause, boundary,
 *   observedAt }` unless the latest record already is one; resolves `{ record, created }` only once the record and its
 *   directories are synced;
 * - `resumeIfLatest({ operationId, of, requestHash })`: the compare-and-set that appends `{ seq, lane, operationId, state:
 *   'resumed', of, requestHash }` only while the latest record is the `suspended` record `of`; resolves that record, or null
 *   with nothing written. Callers run it under the effect boundary's fence.
 * `latest` and `resumeIfLatest` reject `eb_history_unavailable` for a lane that is unreadable, truncated, oversized, gapped,
 * foreign or out of chain; `suspend` rejects `eb_persist_failed` with the cause kept. Every method throws TypeError for a
 * malformed id, cause, boundary or hash, and the factory for a missing `dataDirectory` or `now`.
 */
export function createOperationSuspensions({ dataDirectory, now, io = DEFAULT_HISTORY_IO }) {
  if (typeof dataDirectory !== 'string' || dataDirectory === '') throw new TypeError('dataDirectory must be a non-empty string');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  const lanes = lanesOver(dataDirectory, io);
  const latest = async (operationId) => (await lanes.read(laneOf(operationId))).at(-1) ?? null;

  async function suspend({ operationId, cause, boundary }) {
    const lane = laneOf(operationId);
    if (!SUSPENSION_CAUSES.includes(cause) || !SUSPENSION_BOUNDARIES.includes(boundary)) throw new TypeError('cause and boundary must be a recorded stop code and check');
    try {
      // Reading the lane re-syncs its directories, so a suspension found from an earlier call is durable when it is answered.
      const last = (await lanes.read(lane)).at(-1);
      if (last?.state === 'suspended') return { record: last, created: false };
      const observedAt = now();
      if (!Number.isSafeInteger(observedAt) || observedAt < 0) throw new TypeError('now() must answer a non-negative integer of milliseconds');
      return await lanes.append(lane, { operationId, state: 'suspended', cause, boundary, observedAt });
    } catch (error) {
      throw error?.code === 'eb_persist_failed' ? error : persistFailed(`the suspension of ${operationId} could not be made durable`, error);
    }
  }

  async function resumeIfLatest({ operationId, of, requestHash }) {
    const lane = laneOf(operationId);
    if (!Number.isSafeInteger(of) || typeof requestHash !== 'string' || !SHA256_HEX.test(requestHash)) throw new TypeError('of must be a sequence number and requestHash 64 lower-case hex');
    const last = (await lanes.read(lane)).at(-1);
    if (last?.state !== 'suspended' || last.seq !== of) return null;
    return (await lanes.append(lane, { operationId, state: 'resumed', of, requestHash })).record;
  }

  return Object.freeze({ latest, suspend, resumeIfLatest });
}

const UNAVAILABLE_DETAIL = Object.freeze({ operationId: null, state: 'unavailable', cause: null, boundary: null, observedAt: null, acknowledged: false });
const unavailableItem = (problem) => Object.freeze({ ...UNAVAILABLE_DETAIL, problem });

// The item for one lane: its latest state, the suspension it names, and whether it read back whole after syncing.
async function laneItem(root, lanes, name, io) {
  if (!SHA256_HEX.test(name) || !(await io.lstat(join(root, name))).isDirectory()) return unavailableItem('foreign-entry');
  let read;
  try { read = await lanes.readExisting(name); } catch (error) {
    const problem = Object.getOwnPropertyDescriptor(error ?? {}, 'problem')?.value;
    return unavailableItem(typeof problem === 'string' ? problem : 'lane-unreadable');
  }
  const { records, syncFailed } = read ?? { records: [] };
  const last = records.at(-1);
  if (last === undefined) return null;
  const { cause, boundary, observedAt } = last.state === 'suspended' ? last : records[last.of - 1];
  const problem = syncFailed ? 'sync-failed' : records.length >= MAX_SUSPENSION_RECORDS ? 'lane-full' : null;
  return Object.freeze({ operationId: last.operationId, state: last.state, cause, boundary, observedAt, acknowledged: !syncFailed, problem });
}

/**
 * Reports every operation suspension under `<dataDirectory>/effects/suspensions/` without creating or writing anything: a
 * promise of a frozen array of frozen `{ operationId, state: 'suspended' | 'resumed' | 'unavailable', cause, boundary,
 * observedAt, acknowledged, problem }`, one per lane. `acknowledged` is true only for a lane that read back whole after its
 * directories synced in this call. A `resumed` item carries the cleared suspension's cause, boundary and time; an
 * `unavailable` item has null for those and for `operationId`. `problem` is null, or one of 'root-unreadable' (the only
 * item), 'entry-limit' (one item for every entry past 4096), 'foreign-entry', 'lane-unreadable', 'lane-invalid',
 * 'sync-failed' or 'lane-full'. A missing root answers []. `io` is the effect history's filesystem steps. Never rejects.
 */
export async function suspensionState(dataDirectory, { io = DEFAULT_HISTORY_IO } = {}) {
  const root = join(dataDirectory, ...SUSPENSIONS_ROOT);
  let names;
  try { names = await io.list(root); } catch (error) {
    return Object.freeze(error?.code === 'ENOENT' ? [] : [unavailableItem('root-unreadable')]);
  }
  try {
    if (!Array.isArray(names)) throw new TypeError('the root listing is not a list of names');
    await io.sync.directory(root);
    await io.sync.directory(join(dataDirectory, SUSPENSIONS_ROOT[0]));
  } catch { return Object.freeze([unavailableItem('root-unreadable')]); }
  const lanes = lanesOver(dataDirectory, io);
  const items = [];
  for (const name of [...names].sort().slice(0, MAX_SUSPENSION_ENTRIES)) {
    try {
      const item = await laneItem(root, lanes, name, io);
      if (item !== null) items.push(item);
    } catch { items.push(unavailableItem('lane-unreadable')); }
  }
  if (names.length > MAX_SUSPENSION_ENTRIES) items.push(unavailableItem('entry-limit'));
  return Object.freeze(items);
}
