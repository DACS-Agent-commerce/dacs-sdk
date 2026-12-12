// Unshipped test helper: the one table of directories the kit creates under dataDirectory through initHistory, each with the
// composition that owns it and a driver that makes it, and a filesystem seam that records each completed create and sync.
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_HISTORY_IO, createEffectHistory } from '../../src/dacs/effect-history.mjs';
import { createOperationSuspensions } from '../../src/dacs/operation-suspension.mjs';
import { createResumeProofLedger } from '../../src/dacs/resume-proof-ledger.mjs';

/** The effect history lane the history driver writes. */
export const LANE = 'lane-1';
const PIN = 'dacs-demos-testnet-identity/2026-10-21';
const record = (state, extra = {}) => ({ state, operationId: 'op-1', pinVersion: PIN, artifactHash: createHash('sha256').update(Buffer.from('AQIDBA==', 'base64')).digest('hex'), ...extra });
/** The two records the history driver appends, in order. */
export const SIGNED = record('signed', { bytes: 'AQIDBA==' });
export const STARTED = record('dispatch-started');
const PROOF_KEYS = Object.freeze(['a'.repeat(64), 'b'.repeat(64)]);
const PROOF_TIME = 1_780_000_000_000;
const TEMPORARY = /\.\d+\.[0-9a-f]+\.tmp$/;
/** The operation the suspension driver suspends, and its lane: the sha256 of the id. */
export const SUSPENDED_OPERATION = 'demo/artifact/TEST-suspended';
export const SUSPENSION_LANE = createHash('sha256').update(SUSPENDED_OPERATION).digest('hex');
const suspensionsOver = (dataDirectory, io) => createOperationSuspensions({ dataDirectory, now: () => PROOF_TIME, io });
const suspendOnce = (dataDirectory, io) => suspensionsOver(dataDirectory, io).suspend({ operationId: SUSPENDED_OPERATION, cause: 'seller_stopped', boundary: 'EB2' });

/**
 * Each driver makes its paths under `dataDirectory` through `io` and pushes each acknowledged item onto `acknowledged`, and an
 * `{ type: 'ack' }` event onto `events`, as its caller is told it is durable. `retry` repeats the work the way its caller does after
 * a failure and resolves the items then durable; `durable(dataDirectory)` reads them back after a restart.
 */
export const DRIVERS = Object.freeze({
  history: {
    async run(dataDirectory, io, acknowledged, events) {
      const history = createEffectHistory({ dataDirectory, io });
      for (const next of [SIGNED, STARTED]) {
        acknowledged.push((await history.append(LANE, next)).record.seq);
        events?.push({ type: 'ack', path: LANE });
      }
    },
    // The boundary reads the lane (which re-syncs what it lists) and appends only when nothing is there.
    async retry(dataDirectory, io) {
      const history = createEffectHistory({ dataDirectory, io });
      let retained = await history.read(LANE);
      if (retained.length === 0) retained = [(await history.append(LANE, SIGNED)).record];
      return retained.map((entry) => entry.seq);
    },
    durable: async (dataDirectory) => (await createEffectHistory({ dataDirectory }).read(LANE)).map((entry) => entry.seq),
  },
  proofs: {
    async run(dataDirectory, io, acknowledged, events) {
      const ledger = createResumeProofLedger({ dataDirectory, io });
      for (const key of PROOF_KEYS) {
        if (await ledger.claim(key, PROOF_TIME + 30_000, PROOF_TIME)) acknowledged.push(key);
        events?.push({ type: 'ack', path: key });
      }
    },
    // The verifier claims the same proof again: a file linked before the failure answers false and stays consumed.
    async retry(dataDirectory, io) {
      await createResumeProofLedger({ dataDirectory, io }).claim(PROOF_KEYS[0], PROOF_TIME + 30_000, PROOF_TIME);
      return PROOF_KEYS.filter((key) => existsSync(`${dataDirectory}/resume-proofs/${key}`));
    },
    durable: async (dataDirectory) => PROOF_KEYS.filter((key) => existsSync(`${dataDirectory}/resume-proofs/${key}`)),
  },
  // The record a stop the effect boundary observed is written as: acknowledged once `suspend` resolves.
  suspensions: {
    async run(dataDirectory, io, acknowledged, events) {
      acknowledged.push((await suspendOnce(dataDirectory, io)).record.seq);
      events?.push({ type: 'ack', path: SUSPENSION_LANE });
    },
    // The next observation suspends the operation again: it re-syncs a record that is there and appends one that is not.
    retry: async (dataDirectory, io) => [(await suspendOnce(dataDirectory, io)).record.seq],
    durable: async (dataDirectory) => { const latest = await suspensionsOver(dataDirectory).latest(SUSPENDED_OPERATION); return latest === null ? [] : [latest.seq]; },
  },
});

/** The one table of directories created under dataDirectory: `{ path, owner, driver }`. */
export const PATH_OWNERS = Object.freeze([
  { path: 'effects', owner: 'effect-history: the history root', driver: 'history' },
  { path: `effects/${LANE}`, owner: 'effect-history: one lane', driver: 'history' },
  { path: 'resume-proofs', owner: 'resume-proof-ledger: consumed explicit resume proofs', driver: 'proofs' },
  { path: 'effects/suspensions', owner: 'operation-suspension: the suspension root', driver: 'suspensions' },
  { path: `effects/suspensions/${SUSPENSION_LANE}`, owner: 'operation-suspension: one operation', driver: 'suspensions' },
]);

const createdPath = (event) => (event.type === 'link' || event.type === 'mkdir' ? event.path : null);
/** The created paths in `events` that no later completed sync of their parent covers. */
export function uncovered(events) {
  return events.flatMap((event, index) => {
    const path = createdPath(event);
    return path !== null && !events.slice(index + 1).some((later) => later.type === 'syncDirectory' && later.path === dirname(path)) ? [path] : [];
  });
}
/** The model of power loss: keeps only what a completed parent sync covers (files first, then directories, deepest first). */
export function applyPowerLoss(events) {
  for (const path of uncovered(events).sort((a, b) => b.length - a.length)) rmSync(path, { recursive: true, force: true });
}

/** The filesystem seam: records each completed create and sync in `events`; `fail(event, events)` may return an error to throw
 * instead of performing the step, and the directory sync of `skipSyncOf` is left out. */
export function tracedIo(events, { fail = null, skipSyncOf = null } = {}) {
  const step = async (type, path, run) => {
    const error = fail?.({ type, path }, events);
    if (error) throw error;
    const result = await run();
    events.push({ type, path });
    return result;
  };
  return {
    ...DEFAULT_HISTORY_IO,
    mkdir: (path) => step('mkdir', path, () => DEFAULT_HISTORY_IO.mkdir(path)),
    list: (path) => step('list', path, () => DEFAULT_HISTORY_IO.list(path)),
    sync: {
      file: async (handle, path) => {
        events.push({ type: 'write', path });
        return step('syncFile', path, () => DEFAULT_HISTORY_IO.sync.file(handle, path));
      },
      directory: async (path) => {
        const temporary = events.findLast((entry) => entry.type === 'write');
        const published = temporary?.path.replace(TEMPORARY, '');
        if (published && existsSync(published) && !events.some((entry) => entry.type === 'link' && entry.path === published))
          events.push({ type: 'link', path: published });
        return path === skipSyncOf ? undefined : step('syncDirectory', path, () => DEFAULT_HISTORY_IO.sync.directory(path));
      },
    },
  };
}
