// Included payments whose amount or signature form needs a manual check, kept so that an operator
// can check each transfer on the chain and settle it with the buyer. The seller ends an unpaid order for
// payment-amount-mismatch only if the record lists that transfer.
// Each order has one file, named by the SHA-256 of its job id, `{ jobId, payments }` with each payment
// `{ txHash, code, firstSeenAt, lastSeenAt }` in the order first seen. Once serving, only the holder of the order's job lock writes it.
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { readFileUpTo, replaceFile, syncDirectory } from '../devnet-demo/durable-file.mjs';
import { initHistory } from './effect-history.mjs';

/** The directory of the records, in the seller's durable directory. */
export const PAYMENTS_TO_CHECK_DIRECTORY = 'payments-to-check';
/** The payment intake's reason for an included transfer whose amount cannot be read. */
export const AMOUNT_UNREADABLE = 'demos-amount-unreadable';
/** The fulfilment's code for a paid order whose two reads of the sent delivery name different blocks or bytes. */
export const DELIVERY_READS_DIFFER = 'delivery-reads-differ';
/**
 * The intake's reasons, and the late report's, for a transfer that can be money this seller has or will have to settle by hand: an
 * unreadable amount or signature form, an inclusion after the deadline or the session's end or before the commitment, another amount,
 * another payer than the buyer (a second wallet), or a delivery missing from the restored journal. The last one is a verified payment
 * whose order stays open until the reads of its delivery agree.
 */
export const PAYMENT_REVIEW_CODES = new Set([AMOUNT_UNREADABLE, 'demos-hash-only-signature', 'payment-after-deadline', 'payment-before-finalized-commitment',
  'payment-amount-mismatch', 'demos-transfer-party-or-identity-mismatch', 'late_payment_after_end', 'delivery-record-missing', DELIVERY_READS_DIFFER]);
/** The most payments one order's record holds; one reported after that is not kept. */
export const PAYMENTS_PER_ORDER = 8;

// A payment seen again is written again only this long after its last write, so frequent asks do not write each time.
const LAST_SEEN_STEP_MS = 3_600_000;
const RECORD_MAX_BYTES = 4_096;
const TX_HASH = /^[0-9a-f]{64}$/;

// Under the host lock, before serving, the agent has already authenticated and restored the saved sessions.
export async function reviewMissingDeliveries({ db, hasRestoredDelivery, inspectPayment, recordReview, stopped }) {
  let count = 0;
  for (const { jobId, tx: txHash } of db.prepare('SELECT tx, jobId FROM kit_payment_transactions').iterate()) {
    if (++count % 128 === 0) await new Promise(resolve => setImmediate(resolve));
    if (stopped()) break;
    let source = 'seller session';
    try {
      if (hasRestoredDelivery(jobId)) continue;
      source = 'wire-journal';
      const payment = inspectPayment(jobId);
      if (payment.state !== 'completed') continue;
      // The order can have earlier refused reports. Only a completed DEM answer
      // identifies which claim settled it. Keep the warning for older answers.
      if (payment.outcome?.status === 200) {
        const { settlementId } = JSON.parse(payment.outcome.text);
        if (typeof settlementId === 'string' && /^demos:[0-9a-f]{64}$/.test(settlementId)
          && settlementId !== 'demos:' + txHash) continue;
      }
      source = 'payments-to-check';
      if (await recordReview({ jobId, txHash, code: 'delivery-record-missing' })) continue;
    } catch (error) { source += ' ' + (error?.code ?? 'unreadable'); }
    process.stderr.write(`seller-payments: could not check delivery ${JSON.stringify({ jobId, txHash, source })}\n`);
  }
}

const recordName = (jobId) => `${createHash('sha256').update(jobId).digest('hex')}.json`;
const hasFields = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === names;
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const isPayment = (value) => hasFields(value, 'code,firstSeenAt,lastSeenAt,txHash') && typeof value.txHash === 'string' && TX_HASH.test(value.txHash)
  && PAYMENT_REVIEW_CODES.has(value.code) && isTime(value.firstSeenAt) && isTime(value.lastSeenAt) && value.firstSeenAt <= value.lastSeenAt;

/** Returns the record `{ jobId, payments }` that `bytes` of the file `name` hold, or null when they are not a valid record of that file's order. */
export function parsePaymentsToCheck(bytes, name) {
  if (bytes.length > RECORD_MAX_BYTES) return null;
  let record;
  try { record = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  return hasFields(record, 'jobId,payments') && isCanonicalJobId(record.jobId) && recordName(record.jobId) === name
    && Array.isArray(record.payments) && record.payments.length > 0 && record.payments.length <= PAYMENTS_PER_ORDER
    && record.payments.every(isPayment) && new Set(record.payments.map(({ txHash }) => txHash)).size === record.payments.length ? record : null;
}

async function readPayments(path, name) {
  let bytes;
  try { bytes = await readFileUpTo(path, RECORD_MAX_BYTES); } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const record = parsePaymentsToCheck(bytes, name);
  if (record === null) throw new Error(`${path} is not a valid record of payments to check`);
  return record.payments;
}

/**
 * Keeps in `directory` (created with its first record; its parent must exist) that the payment `txHash` (64 lowercase hex) of order
 * `jobId` was seen at `at` with the intake reason `code`. It writes for a payment not kept yet, and for a kept one at most once an
 * hour, each time in one synced step; past PAYMENTS_PER_ORDER it keeps no further payment. Throws on a filesystem error and on a
 * file that is not a valid record, which it leaves as it is. Resolves to whether the record names the payment.
 */
export async function recordPaymentToCheck({ directory, jobId, txHash, at, code = AMOUNT_UNREADABLE }) {
  if (!PAYMENT_REVIEW_CODES.has(code)) throw new TypeError('unknown payment review reason');
  if (typeof txHash !== 'string' || !TX_HASH.test(txHash)) throw new TypeError('invalid payment review hash');
  const name = recordName(jobId), path = join(directory, name);
  const payments = await readPayments(path, name);
  const kept = payments.find((payment) => payment.txHash === txHash);
  // A startup warning about the order cannot supersede a reason observed for this transfer.
  if (kept && code === 'delivery-record-missing' && kept.code !== code) return true;
  const changed = kept?.code === 'delivery-record-missing' && kept.code !== code;
  if (kept ? !changed && at - kept.lastSeenAt < LAST_SEEN_STEP_MS : payments.length === PAYMENTS_PER_ORDER) return kept !== undefined;
  if (changed && at - kept.lastSeenAt < LAST_SEEN_STEP_MS) at = kept.lastSeenAt;
  const next = kept ? payments.map((payment) => (payment === kept ? { ...kept, code, lastSeenAt: at } : payment))
    : [...payments, { txHash, code, firstSeenAt: at, lastSeenAt: at }];
  await initHistory(directory);
  await replaceFile(path, `${JSON.stringify({ jobId, payments: next })}\n`);
  return true;
}

/** Removes the verified transfer, keeping a delivery disagreement until delivery is ready. Without a hash, removes the whole record. */
export async function removePaymentsToCheck({ directory, jobId, txHash, deliveryPending = false }) {
  if (txHash !== undefined) {
    const name = recordName(jobId), saved = await readPayments(join(directory, name), name);
    const payments = saved.filter(payment => payment.txHash !== txHash || (deliveryPending && payment.code === DELIVERY_READS_DIFFER));
    if (payments.length === saved.length) return;
    if (payments.length) return replaceFile(join(directory, name), `${JSON.stringify({ jobId, payments })}\n`);
  }
  try { await unlink(join(directory, recordName(jobId))); } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  await syncDirectory(directory);
}
