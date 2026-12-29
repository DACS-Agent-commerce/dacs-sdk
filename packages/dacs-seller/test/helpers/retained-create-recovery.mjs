// Unshipped test helper for the read-time resend of a retained CREATE: the isolated anchor over a signed CREATE whose fake
// readback answers pending, and a recovery host whose passes are the production session's own runCreate over the real KILL check.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anchorFixture, passThroughRunCreate, recordCommitmentApprovals, signSdkCreate } from './anchor-isolated-fixture.mjs';
import { privateDataDirectory } from './seller-node-wallet-world.mjs';
import { anchorOptions, importSpiedWalletSession } from './artifact-anchor-spy.mjs';
import { countTries } from './transport-tries.mjs';
import { walletSessionWorld } from './seller-wallet-session-world.mjs';

const { createStopCheck } = await import('../../src/kill-switch.mjs');

/** The job of the retained CREATE `pendingCreate` publishes. */
export const RETAINED_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
/** The seller's first wait between two confirmations of the same signed CREATE. */
const CONFIRMATION_INTERVAL_MS = 600_000;

/**
 * `runCreate` with `counts.runCreates` counted on each call; its pre-pass stop hook (`recordStoppedBeforePass`) is forwarded
 * unchanged, as the anchor requires of its runCreate.
 */
export function countedRunCreate(runCreate, counts) {
  return Object.assign((op, work) => { counts.runCreates++; return runCreate(op, work); },
    { recordStoppedBeforePass: (stop) => runCreate.recordStoppedBeforePass(stop) });
}

/**
 * The isolated anchor (anchorFixture) after it published the RETAINED_JOB commitment: its wallet signed the CREATE and kept it in
 * the source journal, then failed its answer, and the intent is issued with that hash. Readback answers pending and every
 * recovery send is counted, so a resend-enabled read reaches the first resend; `tries.due()` makes the next one due. `stopped` is the anchor's stop check. With
 * `publishThrough` (a runCreate) the publication runs in its passes, and a throw of `afterSign` after the signature ends the
 * publication; otherwise its runCreate passes through. With `resendDue` the seller can read its recorded approval of
 * each CREATE, as from its ledger, and the first interval between two confirmations of the retained one has passed.
 */
export async function pendingCreate(t, stopped, { afterSign = null, publishThrough = null, resendDue = false } = {}) {
  const counts = { recoveries: 0, runCreates: 0 }, resends = [];
  let time = 1800000000000;
  const w = await anchorFixture({ signRpc: async () => 'rpc-auth', now: () => time });
  if (resendDue) recordCommitmentApprovals(w);
  w.controls.stopped = stopped;
  if (publishThrough !== null) w.controls.runCreate = publishThrough;
  w.source.binding = async () => ({ disposition: 'pending' });
  w.source.recoverStorageWrite = async ({ signedTransaction }) => { counts.recoveries++; resends.push(structuredClone(signedTransaction)); return {}; };
  const tries = countTries(w.source);
  w.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction);
    await w.sourceJournal.put(`source/${request.jobId}`, { stage: 'signed', hash: signedTransaction.hash, signedTransaction });
    afterSign?.();
    return { success: false, error: { code: 'internal_error' } };
  };
  const published = await w.publish(w.open(), RETAINED_JOB).then(() => null, (error) => error);
  if (publishThrough === null && published !== null) throw published;
  const [key, row] = [...w.journal.rows].find(([name]) => name.startsWith('demo/artifact/'));
  const signed = await w.sourceJournal.get(`source/${RETAINED_JOB}`);
  await w.journal.put(key, { ...await w.journal.get(key), stage: 'issued', hash: signed.hash });
  if (resendDue) time += CONFIRMATION_INTERVAL_MS;
  w.controls.runCreate = countedRunCreate(passThroughRunCreate, counts);
  const recoveryRow = () => w.journal.rows.get(`demo/recovery/${signed.hash}`) ?? null;
  const input = { logicalAddress: row.input.logicalAddress, artifactKind: row.input.artifactKind };
  const read = (authorizeResend = async () => true) => w.open().readRetained(input, { resend: true, authorizeResend });
  const passive = () => w.open().readRetained(input, { resend: false });
  // The same read with the caller's own options, as a host passes them to its anchor.
  const readWith = (options) => w.open().readRetained(input, options);
  return { w, counts, resends, recoveryRow, read, passive, readWith, signed, input, published, publicationKey: key, tries };
}

/**
 * The real stop check of `directory` with a shutdown flag a test can set and clear (the process-wide one cannot be undone): the
 * answers and `shutdownOnly` of createStopCheck, plus `close()` and `reopen()`. Pass it as `recoveryHost`'s `stopCheck`.
 */
export function closableStopCheck(directory) {
  const real = createStopCheck(directory);
  let closing = false;
  const isStopped = () => real() || closing;
  return Object.assign(isStopped, { shutdownOnly: () => closing && !real(), close: () => { closing = true; }, reopen: () => { closing = false; } });
}

/**
 * The production session finalized over the real KILL check of a private data directory, through the wallet-session module
 * copy whose composed anchor options are recorded. `runCreate` is the runCreate that session's last finalize gave its anchor
 * (createSellerCreatePass's, with its pre-pass stop hook), so a restart's is used after it. `stop(operationId)` has a pass of
 * that id observe KILL at its EB2 and removes KILL again; `restart()` restarts the host's stages over the same files.
 */
export async function recoveryHost(t, { stopCheck = createStopCheck } = {}) {
  const { createSellerWalletSession: spiedPort } = await importSpiedWalletSession();
  const directory = privateDataDirectory(t), kill = join(directory, 'KILL'), isStopped = stopCheck(directory);
  const world = await walletSessionWorld(t, { directory, createPort: spiedPort, stopped: isStopped });
  await world.finalize();
  const current = () => anchorOptions.at(-1).runCreate;
  const runCreate = Object.assign((op, work) => current()(op, work), { recordStoppedBeforePass: (stop) => current().recordStoppedBeforePass(stop) });
  const createKill = () => writeFileSync(kill, ''), removeKill = () => rmSync(kill, { force: true });
  return { world, directory, runCreate, createKill, removeKill, isStopped, restart: () => world.restart(),
    async stop(operationId) {
      createKill();
      try {
        await assert.rejects(runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, async () => {}), { code: 'seller_stopped' });
      } finally { removeKill(); }
    } };
}
