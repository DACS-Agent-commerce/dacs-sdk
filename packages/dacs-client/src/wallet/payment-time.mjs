import { normalizeDemosAddress } from '../dacs/read-only-address.mjs';
import { paymentOrderKind } from '../host/purchase-ops.mjs';
import { nativePayloadDigest } from './payload-helpers.mjs';

// A new service installs a fresh reader for the reopened journal. Only checked
// handoffs may supply a duration. Never persist a duration or reset the start.
const sources = new WeakMap(), readers = new WeakMap();
export function bindPaymentStore(journal, db) { sources.set(journal, db); }
export function registerPaymentClock(db, read) { readers.set(db, read); }
export async function timedPayment(journal, address, transfer) {
  const db = sources.get(journal);
  if (!db) {
    const explicit = times.get(journal)?.get(address);
    // Ending the unnamed hold must not give a retry of the named payment a fresh deadline.
    return explicit && (transfer ? explicit.payloadDigest === transfer.payloadDigest : !explicit.finished) ? true : null;
  }
  const rows = db.prepare(`SELECT o.id, o.account_id, o.terms, o.state, c.payload,
      EXISTS (SELECT 1 FROM operation_events e WHERE e.operation_id = o.id
        AND e.type = 'payment_handoff' AND json_type(e.data, '$.proofStart') IS NOT NULL) AS has_start
    FROM write_coordinates c JOIN operations o ON c.operation_id = o.id
    WHERE c.from_address = ? AND (? IS NULL OR c.expected_nonce = ?)
      AND o.status IN ('payment_handoff', 'payment_uncertain')`).all(address, transfer?.nonce ?? null, transfer?.nonce ?? null);
  // A reused nonce alone cannot identify the order. The proof checkpoint
  // survives damage to the terms and must never authorize an untimed lease.
  const paired = row => paymentOrderKind({ terms: JSON.parse(row.terms), state: JSON.parse(row.state) });
  const guarded = row => row.has_start || paired(row);
  if (!transfer) return rows.some(guarded) ? false : null;
  let match;
  for (const row of rows) {
    if (await nativePayloadDigest(JSON.parse(row.payload).content) !== transfer.payloadDigest) continue;
    if (match && (guarded(match) || guarded(row))) return false;
    match = row;
  }
  if (!match) return rows.some(guarded) ? false : null;
  if (!paired(match)) return match.has_start ? false : null;
  return { row: match, read: readers.get(db) };
}

const jsonObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// A reopen already has signed bytes. Only their own open purchase may impose a
// clock, even if another handoff by this payer is also waiting for readback.
export async function retainedPayment(journal, address, transfer) {
  const db = sources.get(journal);
  if (!db) return timedPayment(journal, address, transfer);
  const rows = db.prepare(`SELECT o.id, o.account_id, o.terms, c.from_address, c.payload, c.expected_nonce
    FROM write_coordinates c JOIN operations o ON c.operation_id = o.id
    WHERE c.expected_nonce = ? AND o.status IN ('payment_handoff', 'payment_uncertain')`).all(transfer.nonce);
  let own;
  for (const row of rows) {
    if (normalizeDemosAddress(row.from_address) !== normalizeDemosAddress(address)
      || await nativePayloadDigest(JSON.parse(row.payload).content) !== transfer.payloadDigest) continue;
    if (own) return false;
    own = row;
  }
  if (!own) return false;
  const terms = JSON.parse(own.terms);
  if (!jsonObject(terms)) return false;
  if (!Object.hasOwn(terms, 'protocol')) return null;
  const { protocol } = terms;
  if (!jsonObject(protocol)) return false;
  if (!Object.hasOwn(protocol, 'partyCheck')) return null;
  return protocol.partyCheck === 'two-sided' ? { row: own, read: readers.get(db) } : false;
}

const times = new WeakMap();
export const standaloneClock = (journal, address) => sources.has(journal) ? undefined : times.get(journal)?.get(address);
export const clearPaymentTime = (journal, address, digest) => digest && times.get(journal)?.get(address)?.payloadDigest === digest && times.get(journal).delete(address);

/** Remember the current payment for this payer. Read the remaining duration only when a lease is requested. */
export function setPaymentTime(journal, address, payloadDigest, left) {
  if (!times.has(journal)) times.set(journal, new Map());
  times.get(journal).set(address, { payloadDigest, left });
}

/** Whole milliseconds for this exact payment, bounded by the lease. */
export function paymentTimeLeft(journal, address, payloadDigest, mostMs) {
  const time = times.get(journal)?.get(address);
  if (!time || time.payloadDigest !== payloadDigest) return 0;
  let left;
  try { left = time.left(); } catch { return 0; }
  return Number.isSafeInteger(left) && left > 0 ? Math.min(left, mostMs) : 0;
}
