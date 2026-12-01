// The operations whose effect pass observed a stop, recorded at <dataDirectory>/effects/suspensions/<sha256Hex(operationId)>/<seq>.json.
// Records are only appended: removing KILL, a restart or the guard switched back on changes none; only `resumeIfLatest` clears one.
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { WireError } from '@kynesyslabs/dacs/wire';
import { DEFAULT_HISTORY_IO, SUSPENSIONS_ROOT, createAppendOnlyLanes } from './effect-history.mjs';

/** Most records one operation's lane keeps; a lane at the bound refuses appends and counts as suspended. */
export const MAX_SUSPENSION_RECORDS = 256;
/** The refusal codes a suspension records as its cause: the stop, a failed, timed-out or invalid stop check, the guard switched off, the client's KILL. */
export const SUSPENSION_CAUSES = Object.freeze(['seller_stopped', 'stop_check_failed', 'stop_check_timeout', 'stop_check_invalid', 'kit_operation_guard_off', 'writes_stopped']);
/** The effect boundary checks that can observe a stop. */
export const SUSPENSION_BOUNDARIES = Object.freeze(['EB1', 'EB2', 'EB5r', 'EB8f']);
const MAX_OPERATION_ID_LENGTH = 256;
// Most root entries suspensionState reads; one item stands for every entry past it.
const MAX_SUSPENSION_ENTRIES = 4096;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MEMBERS = { suspended: 'boundary,cause,lane,observedAt,operationId,seq,state', resumed: 'lane,of,operationId,requestHash,seq,state' };

const unavailable = (detail, cause) => new WireError('eb_history_unavailable', 500, detail, cause);

/** Whether `operationId` is one the effect boundary accepts: a non-empty string of at most 256 characters. Never throws. */
export const isOperationId = (operationId) => typeof operationId === 'string' && operationId !== '' && operationId.length <= MAX_OPERATION_ID_LENGTH;

const laneOf = (operationId) => { if (isOperationId(operationId)) return sha256Hex(operationId); throw new TypeError(`operationId must be a non-empty string of at most ${MAX_OPERATION_ID_LENGTH} characters`); };

// One record against the one before it: exact members in canonical form, and a `resumed` record directly after the
// `suspended` record it clears. A record of another operation than the lane's is a foreign entry.
function parseSuspensionRecord(text, seq, lane, previous) {
  let record;
  try { record = JSON.parse(text); } catch (cause) { throw unavailable(`suspension record ${seq} of lane ${lane} is not valid JSON`, cause); }
  const valid = record !== null && typeof record === 'object' && `${canonicalize(record)}\n` === text && Object.keys(record).sort().join() === MEMBERS[record.state]
    && record.seq === seq && record.lane === lane && isOperationId(record.operationId) && (record.state === 'suspended'
      ? SUSPENSION_CAUSES.includes(record.cause) && SUSPENSION_BOUNDARIES.includes(record.boundary) && Number.isSafeInteger(record.observedAt) && record.observedAt >= 0
      : record.of === seq - 1 && previous?.state === 'suspended' && typeof record.requestHash === 'string' && SHA256_HEX.test(record.requestHash));
  if (!valid) throw unavailable(`suspension record ${seq} of lane ${lane} is not a valid record`);
  if (sha256Hex(record.operationId) !== lane) throw Object.assign(unavailable(`suspension record ${seq} of lane ${lane} names another operation`), { problem: 'foreign-entry' });
  return Object.freeze(record);
}

const lanesOver = (dataDirectory, io) => createAppendOnlyLanes({ dataDirectory, root: SUSPENSIONS_ROOT, parseRecord: parseSuspensionRecord, maxRecords: MAX_SUSPENSION_RECORDS, io });

/**
 * The suspension store under `<dataDirectory>/effects/suspensions/`; `now()` is the host's wall clock in milliseconds and `io`
 * the effect history's filesystem steps. `latest(operationId)` resolves the last record (null when never suspended) after a
 * sync. `suspend({ operationId, cause, boundary })` appends a `suspended` record `{ seq, lane, operationId, state, cause,
 * boundary, observedAt }` unless the latest already is one, and resolves `{ record, created }` once it and its directories are
 * synced. `resumeIfLatest({ operationId, of, requestHash })`, the compare-and-set run under the boundary's fence, appends
 * `{ seq, lane, operationId, state: 'resumed', of, requestHash }` only while the latest record is suspension `of`, else
 * resolves null. Reads reject `eb_history_unavailable` for an unreadable, gapped, oversized, foreign or out-of-chain lane;
 * `suspend` rejects `eb_persist_failed` with the cause kept; a malformed argument throws TypeError.
 */
export function createOperationSuspensions({ dataDirectory, now, io = DEFAULT_HISTORY_IO }) {
  if (typeof dataDirectory !== 'string' || typeof now !== 'function') throw new TypeError('createOperationSuspensions needs a dataDirectory and now()');
  const lanes = lanesOver(dataDirectory, io);
  const latest = async (operationId) => (await lanes.read(laneOf(operationId))).at(-1) ?? null;
  return Object.freeze({
    latest,
    async suspend({ operationId, cause, boundary }) {
      const lane = laneOf(operationId);
      if (!SUSPENSION_CAUSES.includes(cause) || !SUSPENSION_BOUNDARIES.includes(boundary)) throw new TypeError('cause and boundary must be a stop code and an effect boundary check');
      try {
        // Reading the lane syncs its directories, so a suspension an earlier call left is durable when it is answered.
        const last = (await lanes.read(lane)).at(-1);
        if (last?.state === 'suspended') return { record: last, created: false };
        return await lanes.append(lane, { operationId, state: 'suspended', cause, boundary, observedAt: now() });
      } catch (error) {
        throw error?.code === 'eb_persist_failed' ? error : new WireError('eb_persist_failed', 500, `the suspension of ${operationId} could not be made durable`, error);
      }
    },
    async resumeIfLatest({ operationId, of, requestHash }) {
      const lane = laneOf(operationId);
      if (!Number.isSafeInteger(of) || !SHA256_HEX.test(requestHash ?? '')) throw new TypeError('of must be a sequence number and requestHash 64 lower-case hex');
      const last = await latest(operationId);
      if (last?.state !== 'suspended' || last.seq !== of) return null;
      return (await lanes.append(lane, { operationId, state: 'resumed', of, requestHash })).record;
    },
  });
}

const unavailableItem = (problem) => Object.freeze({ operationId: null, state: 'unavailable', cause: null, boundary: null, observedAt: null, acknowledged: false, problem });

// One lane's item: its latest state and the suspension it names, read whole and acknowledged only after its sync in this call.
async function laneItem(root, lanes, name, io) {
  if (!SHA256_HEX.test(name) || !(await io.lstat(join(root, name))).isDirectory()) return unavailableItem('foreign-entry');
  let read;
  try { read = await lanes.readExisting(name); } catch (error) {
    const problem = Object.getOwnPropertyDescriptor(error ?? {}, 'problem')?.value;
    return unavailableItem(typeof problem === 'string' ? problem : 'lane-unreadable');
  }
  const last = read?.records.at(-1);
  if (last === undefined) return null;
  const { cause, boundary, observedAt } = last.state === 'suspended' ? last : read.records[last.of - 1];
  const problem = read.syncFailed ? 'sync-failed' : read.records.length >= MAX_SUSPENSION_RECORDS ? 'lane-full' : null;
  return Object.freeze({ operationId: last.operationId, state: last.state, cause, boundary, observedAt, acknowledged: !read.syncFailed, problem });
}

/**
 * Reports the suspensions under `<dataDirectory>/effects/suspensions/` (`io` as the store's), creating and writing nothing:
 * frozen `{ operationId, state: 'suspended' | 'resumed' | 'unavailable', cause, boundary, observedAt, acknowledged, problem }`
 * items, one per lane, [] for a missing root. `acknowledged` is true only for a lane read back whole after its directories
 * synced in this call; a `resumed` item carries the cleared suspension's cause, boundary and time, an `unavailable` one nulls.
 * `problem` is null, 'root-unreadable' (the only item), 'entry-limit' (past 4096 entries), 'foreign-entry', 'lane-unreadable',
 * 'lane-invalid', 'sync-failed' or 'lane-full'. Never rejects.
 */
export async function suspensionState(dataDirectory, { io = DEFAULT_HISTORY_IO } = {}) {
  const root = join(dataDirectory, ...SUSPENSIONS_ROOT);
  let names;
  try {
    names = [...await io.list(root)].sort();
    await io.sync.directory(root);
    await io.sync.directory(join(dataDirectory, SUSPENSIONS_ROOT[0]));
  } catch (error) { return Object.freeze(error?.code === 'ENOENT' && names === undefined ? [] : [unavailableItem('root-unreadable')]); }
  const lanes = lanesOver(dataDirectory, io);
  const items = [];
  for (const name of names.slice(0, MAX_SUSPENSION_ENTRIES)) {
    const item = await laneItem(root, lanes, name, io).catch(() => unavailableItem('lane-unreadable'));
    if (item !== null) items.push(item);
  }
  if (names.length > MAX_SUSPENSION_ENTRIES) items.push(unavailableItem('entry-limit'));
  return Object.freeze(items);
}
