// The status command reads the last refusal alongside the wallet rows. It cannot change a claim or release a number.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { confirmationWait } from '../dacs/confirmation-wait.mjs';
import { isFreeTransportRow } from '../devnet-demo/wallet-lane-hold.mjs';
import { STATUS_ROW_LIMIT } from './report-limits.mjs';

const WORK = '$.payload.body.session.nativeEvidenceWork';
// The latest refusal: a buyer's retry is saved beside the operator's refusal.
const REFUSAL = `COALESCE(json_extract(value, '${WORK}.anchorRetryError'), json_extract(value, '${WORK}.anchorError'))`;
// The payment evidence has no recorded signing request, sent attempt, answer or receipt.
const UNSENT = `json_extract(value, '${WORK}.anchorOutcome') = 'not-sent'
      AND json_type(value, '${WORK}.evidenceSigning') IS NULL
      AND json_extract(value, '${WORK}.nativeReceipt') IS NULL
      AND json_extract(value, '${WORK}.anchorAnswer') IS NULL`;
const RESERVATION = 'devnet/signer-reservation/';
const EVIDENCE_JOURNAL = 'seller-payment-evidence.sqlite';

// A history signature can outlive its hold. It says what was saved, never which number is still held.
// `unknown` names a signed record that cannot be read, or is null: it may be any order's.
function walletFacts(rows, artifacts, isLane) {
  const saved = new Map(), held = new Map();
  let unknown = null;
  function note(address, kind, boundJob) {
    const job = /^dacs4:payment:([^:]+):/.exec(address ?? '')?.[1] ?? boundJob;
    if (job && !saved.has(job)) saved.set(job, kind);
  }
  function signedWrite(tx) {
    const { metadata, data } = tx?.content?.data?.[1] ?? {};
    note(metadata?.logicalAddress, 'signed transaction', metadata?.artifactBinding?.jobId ?? data?.jobId);
  }
  for (const [key, row] of rows) {
    if (key.startsWith(RESERVATION) && row?.active) {
      const { operationKey, nonce, signed } = row.active;
      note(operationKey, signed ? 'signed reservation' : 'reservation');
      if (signed) held.set(signed.txHash, { hash: signed.txHash, nonce, kind: 'SettlementEvidence', reason: 'signer_lane_busy' });
    }
    if (key.startsWith('eb/') && row?.state === 'signed' && isLane(row.lane)) {
      const unreadable = 'a signed record of the wallet history cannot be read';
      if (typeof row.bytes !== 'string') unknown = unreadable;
      else {
        try { signedWrite(JSON.parse(Buffer.from(row.bytes, 'base64').toString('utf8'))); } catch { unknown = unreadable; }
      }
    }
    if (row?.signedTransaction) signedWrite(row.signedTransaction);
    if ((isLane(key) || key.startsWith('devnet/native-transfer/')) && !isFreeTransportRow(row)) {
      held.set(row.hash, { hash: row.hash, nonce: row.nonce, reason: 'signer_lane_busy' });
    }
  }
  for (const [, row] of artifacts) {
    note(row?.input?.logicalAddress ?? row?.transaction?.content?.data?.[1]?.metadata?.logicalAddress, 'artifact', row?.input?.artifact?.jobId);
    signedWrite(row?.signedTransaction ?? row?.signedProjection);
  }
  return { saved, held, unknown };
}

function openReadOnly(path) {
  if (!existsSync(path)) return null;
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error('seller state path is not a regular file');
  return new DatabaseSync(path, { readOnly: true });
}

// Only the wallet's active reservation can name a payment record that is still awaiting confirmation.
function confirmationReport(directory, report, rows) {
  for (const [key, row] of rows) {
    const active = row?.active, hash = active?.signed?.txHash;
    if (!key.startsWith(RESERVATION) || active?.operation !== 'payment-evidence' || !hash || active.signed.closed
        || (report.write && report.write.hash !== hash)) continue;
    const write = report.write ?? { hash, nonce: active.nonce, kind: 'SettlementEvidence', reason: 'signer_lane_busy' };
    const unreadable = { ...report, state: 'held', write: { ...write, confirmationWaitUnreadable: true } };
    let db;
    try {
      db = openReadOnly(join(directory, EVIDENCE_JOURNAL));
      if (!db) return unreadable;
      const mark = confirmationWait(db, hash);
      if (!(mark?.code || mark?.waiting) || !db.prepare('SELECT 1 FROM evidence_creates WHERE tx_hash = ? AND nonce = ? AND logical_address = ? AND superseded_at IS NULL')
        .get(hash, active.nonce, active.operationKey)) continue;
      return { ...report, state: 'held', write: { hash, nonce: active.nonce, kind: 'SettlementEvidence',
        tries: mark.count, lastTryAt: mark.lastAt, reason: mark.code ? 'confirmation_refused' : 'awaiting_confirmation' } };
    } catch { return unreadable; } finally { db?.close(); }
  }
  return report;
}

// What the payment evidence journal in `directory` says of an order, by `of(job, journal)`: `{ saved }`, undefined when the journal was read
// and keeps no CREATE of it, or `{ unknown }`, why the journal cannot say.
function evidenceJournal(directory) {
  let db = null, unknown = null;
  try {
    db = openReadOnly(join(directory, EVIDENCE_JOURNAL));
    if (db === null) unknown = `${EVIDENCE_JOURNAL} is missing`;
  } catch { unknown = `${EVIDENCE_JOURNAL} cannot be read`; }
  function of(job, journal) {
    if (unknown !== null) return { unknown };
    const prefix = `dacs4:payment:${job}:`;
    try {
      if (journal && db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get()?.value !== journal) return { unknown: `${EVIDENCE_JOURNAL} is not the file this order was recorded with` };
      return { saved: db.prepare('SELECT 1 FROM evidence_creates WHERE substr(logical_address, 1, ?) = ? LIMIT 1').get(prefix.length, prefix) ? 'signed CREATE' : undefined };
    } catch { return { unknown: `${EVIDENCE_JOURNAL} cannot be read` }; }
  }
  return { of, close: () => db?.close() };
}

// The paid orders whose latest attempt the approval refused for now, by order, each with the count of all of them.
function approvalWaits(db) {
  return db.prepare(`SELECT job AS jobId, json_extract(${REFUSAL}, '$.approvalWait') AS reason, COUNT(*) OVER () AS total
    FROM seller_jobs WHERE instr(value, '"approvalWait"') > 0
    AND json_extract(${REFUSAL}, '$.code') = 'approval_required'
    AND json_extract(${REFUSAL}, '$.approvalWait') IS NOT NULL AND ${UNSENT} ORDER BY job LIMIT ${STATUS_ROW_LIMIT}`).all();
}

/**
 * `report` (findHeldWrite) with what the seller's saved orders in `directory` say of payment evidence that waits: `paymentWait` the write
 * and the order that waits for it, `savedEvidence` what is saved of that order's own evidence, and `evidenceUnknown`, in words, why the saved
 * records cannot show whether it was signed. Without the last two the records were read and hold no signature of it.
 */
export function withEvidenceWait(directory, report, rows, isLane, artifacts = []) {
  report = confirmationReport(directory, report, rows);
  const db = openReadOnly(join(directory, 'seller', 'seller-state.sqlite'));
  if (!db) return report;
  let evidence;
  try {
    const refused = approvalWaits(db), named = refused.length > 0 ? { approvalWaits: refused } : {};
    const waiting = db.prepare(`SELECT job, json_extract(${REFUSAL}, '$.blockingHash') AS hash,
      json_extract(value, '${WORK}.walletJournal') AS journal
      FROM seller_jobs WHERE instr(value, '"blockingHash"') > 0
      AND json_extract(${REFUSAL}, '$.code') = 'signer_lane_busy' AND ${UNSENT}`);
    let facts, fallback = report;
    for (const { job, hash, journal } of waiting.iterate()) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) continue;
      facts ??= walletFacts(rows, artifacts, isLane);
      const write = report.write ?? facts.held.get(hash) ?? facts.held.values().next().value;
      evidence ??= evidenceJournal(directory);
      const kept = facts.saved.has(job) ? { saved: facts.saved.get(job) } : evidence.of(job, journal), { saved } = kept;
      const unknown = saved ? null : kept.unknown ?? facts.unknown;
      const result = write ? { state: 'held', write } : { ...report };
      if (saved) result.savedEvidence = { jobId: job, saved };
      if (unknown) result.evidenceUnknown = unknown;
      if (write?.hash === hash) return { ...result, ...named, paymentWait: { hash, jobId: job } };
      if (saved || fallback === report) fallback = result;
    }
    return { ...fallback, ...named };
  } finally { evidence?.close(); db.close(); }
}
