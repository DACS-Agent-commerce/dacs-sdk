// The Deliverable wallet journal's admission check and the marker it keeps beside a delegated payment's CREATE
// (payment-evidence-wallet-journal.mjs#guardedCreate). The marker lives in the journal's own `journal_meta` table, keyed by the
// CREATE's logical address, with the value `{ jobId, hash, disposition }`:
// `prepared` (kept, no broadcast invoked), `withheld` (its send stopped before the broadcast was invoked), `sending` (the broadcast
// was about to be invoked, so its fate is read back only) or `applied` (read back applied). It names the kept row and holds no
// signature or copy of the CREATE; it lives as long as that row.
import { paymentScopeRefused, readDelegatedPaymentCreate, readPaymentCreateAdmission } from './seller-payment-resume.mjs';

const PAYMENT_CREATE_KEY = 'payment-create:';
const MAX_PAYMENT_CREATE_MARKER_BYTES = 4096;
// The dispositions whose CREATE provably never reached a broadcast: only the buyer's matching explicit resume sends one.
const RESUMABLE = new Set(['prepared', 'withheld']);
const PAYMENT_MODES = new Set(['direct', 'delegated']);
const markerText = (jobId, hash, disposition) => JSON.stringify({ jobId, hash, disposition });
const sameScope = (a, b) => a !== null && b !== null && a.operationId === b.operationId && a.lane === b.lane && a.hash === b.hash;
const resumeRequired = (txHash) => Object.assign(new Error(`the kept signed CREATE ${txHash} was withheld before any broadcast; only the buyer's explicit resume sends it`), { code: 'explicit_resume_required' });

/** The refusal of a kept CREATE whose broadcast may have reached the node: payment_create_unresolved; it is read back only. */
export const unresolvedSend = (txHash) => Object.assign(new Error(`the kept signed CREATE ${txHash} may have reached the node; it is read back, never sent again`), { code: 'payment_create_unresolved' });

/**
 * The explicit resume scope of a Deliverable call that names payment admission `mode` for `jobId`: null for a fresh call. Throws
 * session_scope_refused unless the seller's private admission of the call running now is exactly that mode and job, and only a
 * delegated call holds the delegated reader.
 */
export function admittedScope(mode, jobId) {
  const admission = readPaymentCreateAdmission(), delegated = readDelegatedPaymentCreate();
  if (!PAYMENT_MODES.has(mode) || admission?.mode !== mode || admission.jobId !== jobId) throw paymentScopeRefused();
  if (mode === 'delegated' ? delegated?.jobId !== jobId : delegated !== null) throw paymentScopeRefused();
  return mode === 'delegated' ? delegated.explicitResumeScope : null;
}

/** Throws TypeError for a delegated call whose marker could pass its bound, checked with the longest hash and disposition. */
export function assertMarkerBound(mode, jobId) {
  if (mode === 'delegated' && (typeof jobId !== 'string' || Buffer.byteLength(markerText(jobId, '0'.repeat(64), 'withheld'), 'utf8') > MAX_PAYMENT_CREATE_MARKER_BYTES)) {
    throw new TypeError(`a delegated Deliverable CREATE needs a job id whose marker fits ${MAX_PAYMENT_CREATE_MARKER_BYTES} bytes`);
  }
}

/**
 * The markers of the journal open on `db`, whose CREATE rows are in `table` and whose id is `journalId`. Returns
 * `{ keepPrepared, markedSend, sendDecision, readWithheldCreateScope, requireWithheldCreateScope, withheldMarkerOf }` (each described below).
 */
export function createPaymentCreateMarkers({ db, table, journalId }) {
  // The marker of a delegated CREATE kept at `logicalAddress`, or null; unreadable bytes are refused as a storage failure.
  const readMarker = (logicalAddress) => {
    const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(PAYMENT_CREATE_KEY + logicalAddress);
    if (row === undefined) return null;
    try { const { jobId, hash, disposition } = JSON.parse(row.value); if (markerText(jobId, hash, disposition) === row.value) return { jobId, hash, disposition }; } catch { /* refused below */ }
    throw Object.assign(new Error('the payment CREATE marker of this address cannot be read'), { code: 'wallet_journal_unreadable' });
  };
  // Moves a marker on by compare-and-swap of its exact stored value.
  const moveMarker = (logicalAddress, from, disposition) => {
    if (db.prepare('UPDATE journal_meta SET value = ? WHERE key = ? AND value = ?').run(markerText(from.jobId, from.hash, disposition),
      PAYMENT_CREATE_KEY + logicalAddress, markerText(from.jobId, from.hash, from.disposition)).changes !== 1) throw Object.assign(new Error('the payment CREATE marker changed while it was sent'), { code: 'wallet_journal_conflict' });
  };
  const scopeFor = (logicalAddress, hash) => Object.freeze({ operationId: journalId, lane: logicalAddress, hash });

  // Keeps the `prepared` marker of the CREATE `txHash` just kept for `input`, in the caller's transaction, and returns it.
  const keepPrepared = (input, txHash) => {
    const marker = { jobId: input.jobId, hash: txHash, disposition: 'prepared' };
    db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(PAYMENT_CREATE_KEY + input.logicalAddress, markerText(marker.jobId, marker.hash, marker.disposition));
    return marker;
  };
  // A delegated CREATE's send records, or null without a marker: `sending` (its failed write keeps the broadcast from being
  // invoked), and `withheld`, whose failed write leaves the marker as it was, which still reads as never invoked.
  const markedSend = (logicalAddress, marker) => (marker === null ? null : {
    sending: () => moveMarker(logicalAddress, marker, 'sending'),
    withheld: () => { try { moveMarker(logicalAddress, marker, 'withheld'); } catch { /* left as it was */ } },
  });
  // Under the writer lock, what a call with resume scope `scope` may do with the live kept CREATE: send it (`{ marker }`, the
  // marker its send records), or read it back only (`{ readback: true }`). A scope that does not name this resumable CREATE is
  // refused session_scope_refused; a resumable CREATE without one is refused explicit_resume_required. An applied one completes
  // its marker.
  function sendDecision(input, { live, applied }, scope) {
    const marker = readMarker(input.logicalAddress), own = marker?.hash === live.txHash ? marker : null;
    if (own !== null && own.jobId !== input.jobId) throw paymentScopeRefused();
    const resumable = own !== null && RESUMABLE.has(own.disposition);
    if (scope !== null && !(resumable && sameScope(scope, scopeFor(input.logicalAddress, live.txHash)))) throw paymentScopeRefused();
    if (applied) { if (own !== null && own.disposition !== 'applied') moveMarker(input.logicalAddress, own, 'applied'); return { marker: null }; }
    if (own?.disposition === 'sending') return { readback: true };
    if (resumable && scope === null) throw resumeRequired(live.txHash);
    return { marker: own };
  }
  // Read only: the resume scope `{ operationId, lane, hash }` of the live delegated CREATE at `logicalAddress` that never reached a
  // broadcast, or null. Refuses session_scope_refused for another journal or another job's marker.
  async function readWithheldCreateScope({ logicalAddress, jobId, expectedJournalId }) {
    if (expectedJournalId !== journalId) throw paymentScopeRefused();
    const marker = readMarker(logicalAddress);
    if (marker !== null && marker.jobId !== jobId) throw paymentScopeRefused();
    const live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return marker !== null && live?.tx_hash === marker.hash && RESUMABLE.has(marker.disposition) ? scopeFor(logicalAddress, marker.hash) : null;
  }
  // Resolves when `scope` is exactly that resume scope; refuses session_scope_refused otherwise.
  async function requireWithheldCreateScope({ scope, ...where }) {
    if (!sameScope(await readWithheldCreateScope(where), scope ?? null)) throw paymentScopeRefused();
  }
  // Read only and synchronous: 'withheld' when the live CREATE at `logicalAddress` is `jobId`'s and its send stopped before the
  // broadcast was invoked, else null. Unreadable marker bytes are refused as a storage failure.
  function withheldMarkerOf({ logicalAddress, jobId }) {
    const marker = readMarker(logicalAddress);
    if (marker?.disposition !== 'withheld' || marker.jobId !== jobId) return null;
    const live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return live?.tx_hash === marker.hash ? 'withheld' : null;
  }
  return Object.freeze({ keepPrepared, markedSend, sendDecision, readWithheldCreateScope, requireWithheldCreateScope, withheldMarkerOf });
}
