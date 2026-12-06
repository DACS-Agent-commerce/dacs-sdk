// The running host's side of the operator's approval files. Each live ask is published under `approvals/pending/` and granted
// only by the operator's decision for that ask's own random approvalId, read while the ask is live and its operation still open.
// A restart forgets every ask, so no file from an earlier run can grant anything.
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, syncDirectory } from '../devnet-demo/durable-file.mjs';
import { operatorClosingError } from '../devnet-demo/operator-approval.mjs';
import { OperationError } from '../operations.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { APPROVAL_ASK_MAX_LIFETIME_MS, APPROVAL_POLL_INTERVAL_MS, approvalIdOfName, approvalPaths, askSummary, parseDecision } from './approval-files.mjs';
import { ensurePrivateDirectory } from './init.mjs';
import { APPROVAL_SUMMARY_MAX_BYTES, readBoundedDirectory, readBoundedFile } from './report-limits.mjs';

const SYSTEM_CLOCK = Object.freeze({ wall: () => Date.now(), monotonic: () => performance.now() });
// An unref'd interval, so a start that fails never stays alive for it.
const UNREF_TIMER = Object.freeze({ every(ms, run) { const handle = setInterval(run, ms); handle.unref(); return () => clearInterval(handle); } });

const report = (code) => { process.stderr.write(`seller-approvals: ${JSON.stringify(sellerDiagnostic(code))}\n`); };
const fileOf = (directory, approvalId) => join(directory, `${approvalId}.json`);

// Removes a dead run's files before this host asks anything: every pending ask, and every decision. An over-bound or unreadable
// pending directory refuses the start (the operator would see dead asks as open), as does an unreadable decisions directory; an
// over-bound decisions directory is only reported, as no earlier decision can match a new ask's approvalId.
async function clearDeadFiles(paths) {
  const pending = await readBoundedDirectory(paths.pending), decisions = await readBoundedDirectory(paths.decisions);
  if (pending.state === 'incomplete') throw Object.assign(new OperationError('report_limit_exceeded', 'more pending approval files than the host reads'), { cause: pending.cause });
  const unreadable = [pending, decisions].find(({ state }) => state === 'unreadable');
  if (unreadable) throw new Error(`an approvals directory cannot be read: ${unreadable.cause}`, { cause: unreadable.cause });
  if (decisions.state === 'incomplete') report('report_limit_exceeded');
  const files = (listing, directory, named) => (listing.entries ?? []).filter(({ kind, name }) => kind === 'file' && named(name)).map(({ name }) => join(directory, name));
  for (const path of [...files(pending, paths.pending, () => true), ...files(decisions, paths.decisions, approvalIdOfName)]) await unlink(path);
  await syncDirectory(paths.pending);
  await syncDirectory(paths.decisions);
}

/**
 * Opens the approval channel over `<dataDirectory>/approvals/`, under the host's lock: creates its private directories (0700)
 * and removes a dead run's pending asks and decisions. `signal` (the host's manual approval signal) ends it; `clock` is `{ wall,
 * monotonic }` and `timer.every(ms, run)` returns a cancel function, both the system's by default. Resolves frozen
 * `{ authorize, close, closed, endSignal }`:
 * - `authorize({ approvalHash, request, notice?, operation?, attemptId? })` publishes the ask's summary under a fresh approvalId
 *   and resolves true (approve) or false (decline) only for a decision of exactly that approvalId and hash, read before the
 *   decision expires, before the ask's monotonic deadline (APPROVAL_ASK_MAX_LIFETIME_MS at most, and a poll before the end of a
 *   pass it is asked in) and while `operation.isOpen()`. Every other ending rejects operatorClosingError with detail `stopped`,
 *   `operation_closed`, `approval_ask_expired` or `approval_ask_unpublished` (the publication's error as cause); an ask with
 *   no operation, or a closed one, publishes nothing;
 * - `close()` ends every live ask `stopped` and the poll, once; `closed` resolves once their pending files are removed;
 * - `endSignal` aborts when `signal` aborts or `close()` runs.
 * Rejects OperationError `report_limit_exceeded` for more pending files than REPORT_DIRECTORY_MAX_ENTRIES, an Error with the
 * reader's cause for a directory it cannot read, and the private-directory creator's refusals.
 */
export async function openApprovalChannel({ dataDirectory, signal, clock = SYSTEM_CLOCK, timer = UNREF_TIMER }) {
  const paths = approvalPaths(dataDirectory);
  for (const path of [paths.root, paths.pending, paths.decisions, paths.aborts]) await ensurePrivateDirectory(path);
  await syncDirectory(dataDirectory);
  await syncDirectory(paths.root);
  await clearDeadFiles(paths);
  const asks = new Map(), removals = new Set(), halt = new AbortController(), endSignal = AbortSignal.any([signal, halt.signal]);
  let polling = null, resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  // Settles a live ask once: it leaves the table first, then its pending file is removed once its publication settled.
  const settle = (ask, end) => {
    if (asks.get(ask.approvalId) !== ask) return;
    asks.delete(ask.approvalId);
    end();
    const removal = ask.published.then((published) => published && unlink(fileOf(paths.pending, ask.approvalId)).then(() => syncDirectory(paths.pending)))
      .catch(() => report('approval_ask_cleanup_failed')).finally(() => removals.delete(removal));
    removals.add(removal);
  };
  const closeAsk = (ask, detail, cause) => settle(ask, () => { ask.operation.endAsk(detail); ask.reject(operatorClosingError(detail, cause)); });
  // The ask's deadline and operation, checked at each poll and again in the same synchronous step that grants a decision.
  const stillLive = (ask) => {
    if (clock.monotonic() >= ask.deadline) closeAsk(ask, 'approval_ask_expired');
    else if (!ask.operation.isOpen()) closeAsk(ask, 'operation_closed');
    return asks.get(ask.approvalId) === ask;
  };
  const pollAsk = async (ask) => {
    if (!stillLive(ask)) return;
    const read = await readBoundedFile(fileOf(paths.decisions, ask.approvalId));
    const decision = read.state === 'ok' && read.bytes.length <= APPROVAL_SUMMARY_MAX_BYTES ? parseDecision(read.bytes) : null;
    if (decision?.approvalId !== ask.approvalId || decision.approvalHash !== ask.approvalHash || !(clock.wall() < decision.expiresAt)) return;
    if (asks.get(ask.approvalId) === ask && stillLive(ask)) settle(ask, () => ask.resolve(decision.decision === 'approve'));
  };
  // One poll at a time; the tick answers the poll it started or joined.
  const cancelPoll = timer.every(APPROVAL_POLL_INTERVAL_MS, () =>
    (polling ??= (async () => { for (const ask of [...asks.values()]) await pollAsk(ask); })().catch(() => {}).finally(() => { polling = null; })));

  function authorize({ approvalHash, request, notice, operation, attemptId }) {
    if (endSignal.aborted) return Promise.reject(operatorClosingError('stopped'));
    if (!operation?.isOpen()) return Promise.reject(operatorClosingError('operation_closed'));
    const lifetime = Math.min(APPROVAL_ASK_MAX_LIFETIME_MS, operation.askWindowMs() - APPROVAL_POLL_INTERVAL_MS);
    if (!(lifetime > 0)) return Promise.reject(operatorClosingError('approval_ask_expired'));
    return new Promise((resolve, reject) => {
      const approvalId = randomUUID(), content = request?.content ?? {};
      const ask = { approvalId, approvalHash, operation, deadline: clock.monotonic() + lifetime, resolve, reject };
      const summary = (shown) => JSON.stringify(askSummary({ approvalId, approvalHash, attemptId: attemptId ?? null, artifactKind: content.artifactKind ?? null,
        jobId: content.jobId ?? null, totalOs: content.debit?.totalOs ?? null, notice: shown, expiresAt: clock.wall() + lifetime }));
      const text = Buffer.byteLength(summary(notice ?? null)) > APPROVAL_SUMMARY_MAX_BYTES ? summary(null) : summary(notice ?? null);
      asks.set(approvalId, ask);
      ask.published = publishFileExclusive(fileOf(paths.pending, approvalId), text).then((published) => {
        if (!published) closeAsk(ask, 'approval_ask_unpublished');
        return published;
      }, (cause) => { closeAsk(ask, 'approval_ask_unpublished', cause); return false; });
    });
  }
  const close = () => {
    if (!halt.signal.aborted) {
      halt.abort();
      cancelPoll();
      for (const ask of [...asks.values()]) closeAsk(ask, 'stopped');
      (async () => { while (removals.size > 0 || polling !== null) await Promise.allSettled([...removals, polling]); })().then(resolveClosed);
    }
    return closed;
  };
  if (endSignal.aborted) close(); else endSignal.addEventListener('abort', close, { once: true });
  return Object.freeze({ authorize, close, closed, endSignal });
}
