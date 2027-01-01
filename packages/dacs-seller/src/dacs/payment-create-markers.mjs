// The Deliverable journal keeps the last send decision at the logical address, including after the CREATE ends.
// A delegated CREATE starts prepared. A refusal before broadcast leaves it prepared or withheld. A direct replacement
// starts ready for direct recovery. Both record sending before invoking broadcast and await readback from then on.
import { isHostClosed } from '../host-effect-gate.mjs';
import { paymentScopeRefused, readDelegatedPaymentCreate, readPaymentCreateAdmission } from './seller-payment-resume.mjs';
import { createPaymentAdmissions } from './payment-create-admission.mjs';
const PAYMENT_CREATE_KEY = 'payment-create:';
const MAX_PAYMENT_CREATE_MARKER_BYTES = 4096;
const RESUMABLE = new Set(['prepared', 'withheld']); // A CREATE in these dispositions provably never reached a broadcast.
// Lock wait, busy commit, unreadable domain, or failed/timed-out read before broadcast: leave `prepared`.
// `operator_closing` leaves `prepared` only when its cause chain ends at an absent cause, an abort, or one of those waits.
// `approval_required` leaves `prepared` only when its cause chain ends at one of those waits or a closing stop; any other cause writes `withheld`.
const WAIT_INTERRUPTED = new Set([
  'wallet_broadcast_timeout',
  'wallet_journal_busy',
  'wallet_signature_domain_unreadable',
  'journal-busy',
  'tp1_authority_timeout',
  'stop_check_timeout',
  'upstream_unavailable',
]);
const isSqliteBusyOrLocked = (code) => typeof code === 'string' && (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_') || code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_LOCKED_'));
const isAbortError = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
const isOutboundRetryable = (error) => (error?.name === 'OutboundError' || error?.constructor?.name === 'OutboundError')
  && (error.kind === 'timeout' || error.kind === 'unavailable');
const isReadOrLockFailure = (error) => WAIT_INTERRUPTED.has(error?.code) || isSqliteBusyOrLocked(error?.code) || isOutboundRetryable(error);
const isWaitInterrupted = (error) => {
  const seen = new Set();
  let inClosing = false;
  for (let current = error; current && typeof current === 'object' && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (isReadOrLockFailure(current) || (current.code === 'seller_stopped' && isHostClosed(current))) return true;
    if (current.code === 'operator_closing') {
      inClosing = true;
      if (current.cause === undefined || current.cause === null) return true;
      continue;
    }
    if (inClosing && isAbortError(current)) return true;
    if (current.code === 'approval_required' || current.code === 'wallet_not_authorized' || current.code === 'stop_check_failed') {
      if (current.cause === undefined || current.cause === null) return false;
      continue;
    }
    return false;
  }
  return false;
};
const PAYMENT_MODES = new Set(['direct', 'delegated']);
const markerText = (jobId, hash, disposition) => JSON.stringify({ jobId, hash, disposition });
const sameScope = (a, b) => a !== null && b !== null && a.operationId === b.operationId && a.lane === b.lane && a.hash === b.hash;
const resumeRequired = (txHash) => Object.assign(new Error(`CREATE ${txHash} awaits approval with an explicit resume or a verified late payment report`), { code: 'explicit_resume_required' });
// A caller's check that refused before the journal recorded `sending`: this call sent nothing.
const refusedChecks = new WeakSet();
export const refusedBeforeSend = (error) => refusedChecks.has(error);
/** A CREATE without a usable send decision stays on readback (payment_create_unresolved). */
export const unresolvedSend = (txHash) => Object.assign(new Error(`the signed CREATE ${txHash} is held for readback. Check the seller node and original journal before resuming`), { code: 'payment_create_unresolved' });
/** The explicit resume scope of a Deliverable call naming payment admission `mode` for `jobId`: null for a fresh call. Throws
 * session_scope_refused unless the seller's private admission of this call is exactly that mode and job; only a delegated call holds the delegated reader. */
export function admittedScope(mode, jobId) {
  const admission = readPaymentCreateAdmission(), delegated = readDelegatedPaymentCreate();
  if (!PAYMENT_MODES.has(mode) || admission?.mode !== mode || admission.jobId !== jobId) throw paymentScopeRefused();
  if (mode === 'delegated' ? delegated?.jobId !== jobId : delegated !== null) throw paymentScopeRefused();
  return mode === 'delegated' ? delegated.explicitResumeScope : null;
}
/** Throws TypeError for a delegated call whose marker could pass its bound, checked with the longest hash and disposition. */
export function assertMarkerBound(mode, jobId) {
  if (mode === 'delegated' && (typeof jobId !== 'string' || Buffer.byteLength(markerText(jobId, '0'.repeat(64), 'withheld'), 'utf8') > MAX_PAYMENT_CREATE_MARKER_BYTES)) throw new TypeError(`a delegated Deliverable CREATE needs a job id whose marker fits ${MAX_PAYMENT_CREATE_MARKER_BYTES} bytes`);
}
/** The marker members of the journal open on `db`, whose CREATE rows are in `table` and whose id is `journalId`. */
export function createPaymentCreateMarkers({ db, table, journalId }) {
  const admissions = createPaymentAdmissions(db);
  const delegated = (admission, hash) => admission === null || (admission.mode === 'delegated' && admission.hash === hash);
  // The send decision kept at `logicalAddress`, or null; unreadable bytes are refused as a storage failure.
  const readMarker = (logicalAddress) => {
    const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(PAYMENT_CREATE_KEY + logicalAddress);
    if (row === undefined) return null;
    try {
      const { jobId, hash, disposition } = JSON.parse(row.value);
      if (typeof jobId === 'string' && typeof hash === 'string' && typeof disposition === 'string'
          && markerText(jobId, hash, disposition) === row.value) return { jobId, hash, disposition };
    } catch { /* refused below */ }
    throw Object.assign(new Error('the CREATE marker cannot be read. Check the original seller journal before resuming'), { code: 'wallet_journal_unreadable' });
  };
  // Moves a marker on by compare-and-swap of its exact stored value.
  const compareMarker = (logicalAddress, from, disposition) => {
    const changed = db.prepare(`UPDATE journal_meta SET value = ? WHERE key = ? AND value = ?
      AND EXISTS (SELECT 1 FROM ${table} WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL)`)
      .run(markerText(from.jobId, from.hash, disposition), PAYMENT_CREATE_KEY + logicalAddress, markerText(from.jobId, from.hash, from.disposition), logicalAddress, from.hash);
    if (changed.changes !== 1) throw Object.assign(new Error('the payment CREATE marker changed while it was sent'), { code: 'wallet_journal_conflict' });
  };
  const moveMarker = (logicalAddress, from, disposition) => {
    if (disposition !== 'applied' && from.disposition !== 'direct' && !RESUMABLE.has(from.disposition)) throw unresolvedSend(from.hash);
    compareMarker(logicalAddress, from, disposition);
  };
  const scopeFor = (logicalAddress, hash) => Object.freeze({ operationId: journalId, lane: logicalAddress, hash });
  // A direct replacement keeps its own send decision. Only a direct call may claim it.
  const keepPrepared = (input, txHash, mode, replacement) => {
    const prior = readMarker(input.logicalAddress);
    if (prior && !db.prepare(`SELECT 1 FROM ${table} WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NOT NULL`).get(input.logicalAddress, prior.hash)) {
      throw Object.assign(new Error('the journal needs the prior payment CREATE end record'), { code: 'wallet_journal_conflict' });
    }
    const direct = mode === 'direct';
    admissions.keep(input.logicalAddress, txHash, direct && replacement ? 'replacement' : mode);
    if (direct && !replacement) return null;
    const marker = { jobId: input.jobId, hash: txHash, disposition: direct ? 'direct' : 'prepared' };
    db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(PAYMENT_CREATE_KEY + input.logicalAddress, markerText(marker.jobId, marker.hash, marker.disposition)); return marker;
  };
  // Bind the journal's send step once for both ordinary and marked CREATEs.
  function markedSend({ activeRig, network, locked, assertLiveRow, authorizationOf, approvalWait, keptUnsent,
    approvesAhead, approveSendAhead, readSignatureDomain, readTimeoutMs, withDeadline, broadcast }) {
    const broadcastTimedOut = (txHash, started) => Object.assign(new Error(started
      ? `broadcasting the kept signed CREATE ${txHash} did not settle in ${readTimeoutMs} ms; its fate is not known`
      : `the wait to broadcast the kept signed CREATE ${txHash} expired after ${readTimeoutMs} ms. This call did not start a broadcast`),
    { code: 'wallet_broadcast_timeout' });
    // A refusal waits at most one read budget for its own transaction, including time in the writer queue.
    async function recordStop(logicalAddress, marker, reason, committed) {
      const deadline = performance.now() + readTimeoutMs;
      try {
        await withDeadline((signal) => {
          const check = () => { if (signal.aborted || performance.now() >= deadline) throw reason; };
          return locked(() => {
            check();
            if (!committed && marker.disposition === 'direct') return;
            if (!committed) return moveMarker(logicalAddress, marker, 'withheld');
            assertLiveRow({ logicalAddress, txHash: marker.hash });
            compareMarker(logicalAddress, { ...marker, disposition: 'sending' }, marker.disposition === 'direct' ? 'direct' : isWaitInterrupted(reason) ? 'prepared' : 'withheld');
          }, check);
        }, () => reason);
      } catch { /* The stored marker still decides whether a resume is possible. */ }
    }
    // Ask outside the lock. Commit sending under the lock, then check again without yielding before broadcast.
    async function sendSigned(signed, permit, input, beforeSend, marker = null) {
      network.assertWrite();
      const retained = { signedTransaction: signed.signedTransaction, txHash: signed.txHash };
      let sending = false;
      const sendNow = async (extra) => {
        if (activeRig()) await readSignatureDomain();
        try { await beforeSend?.(); }
        catch (error) { if (error !== null && typeof error === 'object') refusedChecks.add(error); throw error; }
        network.assertWrite();
        const deadline = performance.now() + readTimeoutMs;
        let broadcastStarted = false;
        const timedOut = () => broadcastTimedOut(retained.txHash, broadcastStarted);
        return withDeadline(async (signal) => {
          const checkWait = () => {
            if (approvalWait.aborted) throw keptUnsent(retained.txHash, approvalWait.reason);
            if (signal.aborted || performance.now() >= deadline) throw timedOut();
          };
          const check = () => {
            network.assertWrite();
            permit();
            if (!marker) return;
            assertLiveRow({ logicalAddress: input.logicalAddress, txHash: retained.txHash });
            checkWait();
          };
          if (marker) {
            await locked(() => { check(); moveMarker(input.logicalAddress, marker, 'sending'); }, checkWait);
            sending = true;
          }
          // Only the call that committed sending can attest that its final check stopped it before broadcast.
          try { check(); } catch (error) {
            if (sending) await recordStop(input.logicalAddress, marker, error, true);
            throw error;
          }
          broadcastStarted = true;
          return broadcast(retained, { signal, ...extra });
        }, timedOut);
      };
      try {
        if (!approvesAhead) return await sendNow({});
        const authorize = authorizationOf(permit, { logicalAddress: input.logicalAddress, txHash: retained.txHash });
        if (approvalWait.aborted) throw keptUnsent(retained.txHash, approvalWait.reason);
        permit();
        let approval;
        try { ({ approval } = await approveSendAhead(retained, { signal: approvalWait, authorize })); }
        catch (error) { throw approvalWait.aborted ? keptUnsent(retained.txHash, error) : error; }
        try { return await sendNow({ approval, authorize, jobId: input.jobId }); } finally { await approval.release(); }
      } catch (error) { if (marker && !sending && !isWaitInterrupted(error)) await recordStop(input.logicalAddress, marker, error, false); throw error; }
    }
    return sendSigned;
  }
  // Under the writer lock, decide whether to send the live CREATE, read it back or complete its marker.
  // With none live, check the retained hashes and tell the signing path whether this is a replacement.
  function sendDecision(input, { live, applied }, scope, ended) {
    const marker = readMarker(input.logicalAddress);
    if (marker !== null && marker.jobId !== input.jobId) throw paymentScopeRefused();
    if (scope !== null && !sameScope(scope, scopeFor(input.logicalAddress, scope.hash))) throw paymentScopeRefused();
    const admission = admissions.read(input.logicalAddress);
    if (!live) {
      // Match the retained hashes under the lock. The signing round checks fresh proofs, which may be read before the lock.
      const proved = ended(input.logicalAddress);
      if (marker?.disposition === 'applied' || (marker?.disposition === 'sending' && !proved.some(row => row.txHash === marker.hash))) {
        throw Object.assign(new Error('the journal needs the retained payment CREATE and its end record'), { code: 'wallet_journal_conflict' });
      }
      for (const saved of [marker, scope, admission]) {
        if (saved && !proved.some((row) => row.txHash === saved.hash)) throw unresolvedSend(saved.hash);
      }
      return { replacement: proved.length > 0 };
    }
    const own = marker?.hash === live.txHash ? marker : null;
    const resumable = own !== null && delegated(admission, live.txHash) && RESUMABLE.has(own.disposition);
    if (scope !== null && (!resumable || scope.hash !== live.txHash)) throw paymentScopeRefused();
    if (applied) { if (own !== null && own.disposition !== 'applied') moveMarker(input.logicalAddress, own, 'applied'); return { marker: null }; }
    if (resumable) {
      if (scope === null || (own.disposition === 'withheld' && readDelegatedPaymentCreate()?.recoverOnly)) throw resumeRequired(live.txHash);
      return { marker: own };
    }
    if (admission?.hash === live.txHash && readDelegatedPaymentCreate() === null) {
      if (admission.mode === 'direct' && marker === null) return { marker: null };
      if (admission.mode === 'replacement' && own?.disposition === 'direct') return { marker: own };
    }
    return { readback: true };
  }
  // Read only: the resume scope of the live delegated CREATE at `logicalAddress` that never reached a broadcast, or null; refuses a foreign journal or job.
  async function readWithheldCreateScope({ logicalAddress, jobId, expectedJournalId }) {
    if (expectedJournalId !== journalId) throw paymentScopeRefused();
    const marker = readMarker(logicalAddress);
    if (marker !== null && marker.jobId !== jobId) throw paymentScopeRefused();
    const live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return marker !== null && live?.tx_hash === marker.hash && delegated(admissions.read(logicalAddress), marker.hash) && RESUMABLE.has(marker.disposition) ? scopeFor(logicalAddress, marker.hash) : null;
  }
  // Resolves when `scope` is exactly that resume scope; refuses session_scope_refused otherwise.
  async function requireWithheldCreateScope({ scope, ...where }) {
    if (!sameScope(await readWithheldCreateScope(where), scope ?? null)) throw paymentScopeRefused();
  }
  // Read the job's live, unsent CREATE disposition synchronously. Unreadable marker bytes are a storage failure.
  function withheldMarkerOf({ logicalAddress, jobId }) {
    const marker = readMarker(logicalAddress);
    if (marker === null || marker.jobId !== jobId || !RESUMABLE.has(marker.disposition)) return null;
    const live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return live?.tx_hash === marker.hash && delegated(admissions.read(logicalAddress), marker.hash) ? marker.disposition : null;
  }
  return Object.freeze({ keepPrepared, markedSend, sendDecision, readWithheldCreateScope, requireWithheldCreateScope, withheldMarkerOf });
}
