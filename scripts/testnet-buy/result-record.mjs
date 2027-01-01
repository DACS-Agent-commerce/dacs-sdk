// The testnet buy driver's result record: one JSON line built from allowlisted fields, closed value sets and short
// code tokens, written once to a file handle the caller opened exclusively. It never holds a message, a cause, a URL,
// a path, an authority or an address.
import { stampEvidence } from '@kynesyslabs/dacs/rig';
import { isPurchaseOperationId } from '@kynesyslabs/dacs-client';

const FORMAT = 'dacs-testnet-buy-result/v1';
const RECORD_MAX_BYTES = 65_536;
const CODE_TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;
const KNOWN_UPPER_CODES = new Set(['ADMISSION-NOT-LISTED']);
const UNKNOWN_CODE = 'unknown_error';
const TRANSACTION_HASH = /^[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The one next step after an unknown outcome: read back from the same state directory before any new buy. */
export const UNKNOWN_OUTCOME_ACTION = 'readback_same_state_dir_before_new_buy';
/** Fixed stop action when waiting for the seller's commitment reaches its limit without paying. */
export const CONTINUE_SAME_COMMAND_ACTION = 'continue_same_command';
const STEPS = new Set([
  'seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'prepare', 'agreement-begin-request',
  'agreement-begin-accept', 'agreement-identity', 'agreement-delegation', 'agreement-identity-accept', 'agreement-context-accept',
  'agreement-plan', 'agreement-submit', 'payment-approval', 'payment-handoff', 'payment-report',
  'verify-deal-poll', 'readback', 'seller-stop',
]);
const OUTCOMES = new Set(['ok', 'refused', 'incomplete', 'unknown']);
const READS = new Set(['verify-deal', 'status']);
const RESULTS = new Set(['verified', 'refused', 'unknown', 'incomplete']);
const STOP_REASONS = new Set(['none', 'deadline', 'refused', 'unknown-outcome', 'operator-interrupt']);
// A handle is marked before its first write, so a second call never appends or overwrites.
const writtenHandles = new WeakSet();

const invalid = (why) => Object.assign(new TypeError(`result record ${why}`), { code: 'result_record_invalid' });

function known(values, value, name) {
  if (!values.has(value)) throw invalid(`${name} is not a known value`);
  return value;
}

// An absent code stays absent; a present one that is not a code token (or known uppercase code) becomes `unknown_error`.
const codeField = (key, value) => (value === undefined ? {} : { [key]: typeof value === 'string' && (CODE_TOKEN.test(value) || KNOWN_UPPER_CODES.has(value)) ? value : UNKNOWN_CODE });
const codesOf = (entry) => ({ ...codeField('code', entry?.code), ...codeField('causeCode', entry?.causeCode) });

function listOf(value, name, entryOf) {
  if (!Array.isArray(value)) throw invalid(`${name} must be a list`);
  return value.map(entryOf);
}

function isoTime(value, name) {
  // The round trip refuses a well-shaped string that is no real time, such as month 13.
  if (typeof value !== 'string' || !ISO_TIME.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw invalid(`${name} must be an ISO time in UTC`);
  }
  return value;
}

const stepEntry = (entry) => ({ step: known(STEPS, entry?.step, 'step'), outcome: known(OUTCOMES, entry?.outcome, 'step outcome'), ...codesOf(entry) });
const readbackEntry = (entry) => ({ read: known(READS, entry?.read, 'read'), result: known(RESULTS, entry?.result, 'read result'), ...codesOf(entry) });

function transactionEntry(entry) {
  const step = known(STEPS, entry?.step, 'transaction step');
  if (typeof entry.hash !== 'string' || !TRANSACTION_HASH.test(entry.hash)) throw invalid('transaction hash must be 64 lowercase hex characters');
  return { step, hash: entry.hash };
}

function stopEntry(stop) {
  const reason = known(STOP_REASONS, stop?.reason, 'stop reason');
  if (reason !== 'unknown-outcome') {
    const codes = codesOf(stop);
    if (reason === 'refused' && codes.code === 'agreement_commit_pending') {
      if (stop.action !== undefined && stop.action !== CONTINUE_SAME_COMMAND_ACTION) throw invalid(`stop action must be ${CONTINUE_SAME_COMMAND_ACTION}`);
      return { reason, ...codes, action: CONTINUE_SAME_COMMAND_ACTION };
    }
    if (stop.action !== undefined) throw invalid('stop action is only for an unknown outcome');
    return { reason, ...codes };
  }
  const codes = { ...codesOf(stop), ...codeField('closeCode', stop.closeCode) };
  if (codes.code === 'token_window_elapsed' && stop.action === undefined) return { reason, ...codes };
  if (stop.action !== undefined && stop.action !== UNKNOWN_OUTCOME_ACTION) throw invalid(`stop action must be ${UNKNOWN_OUTCOME_ACTION}`);
  return { reason, ...codes, action: UNKNOWN_OUTCOME_ACTION };
}

function buildRecord(record) {
  const { purchaseId } = record;
  if (purchaseId !== null && !isPurchaseOperationId(purchaseId)) throw invalid('purchaseId must be null or a purchase operation id');
  const exitCode = record.seller?.exitCode;
  if (exitCode !== null && !Number.isInteger(exitCode)) throw invalid('seller exitCode must be an integer or null');
  return {
    format: FORMAT,
    startedAt: isoTime(record.startedAt, 'startedAt'),
    endedAt: isoTime(record.endedAt, 'endedAt'),
    purchaseId,
    steps: listOf(record.steps, 'steps', stepEntry),
    transactions: listOf(record.transactions, 'transactions', transactionEntry),
    readback: listOf(record.readback, 'readback', readbackEntry),
    stop: stopEntry(record.stop),
    seller: { exitCode },
  };
}

/**
 * writeResultRecord(handle, record) writes the run's result as one UTF-8 JSON line to a `node:fs/promises` FileHandle
 * and syncs it. The line is built fresh from the allowlisted fields of `record` only; `code`, `causeCode` and `closeCode` that are
 * not code tokens are written as `unknown_error`, and an unknown outcome carries the fixed readback action except for
 * `token_window_elapsed`, which can omit that action. Passive readback has ended, but a
 * matching buy can still resume a handed-out payment from the same state directory. Under a
 * rig profile the line also carries the profile's stamp, `networkProfile`. Throws TypeError `result_record_invalid`, before
 * any write, for a value outside the format or a line over 65,536 bytes, and Error `result_record_written` when this handle
 * was already written to.
 */
export async function writeResultRecord(handle, record) {
  if (writtenHandles.has(handle)) throw Object.assign(new Error('the result record was already written to this file'), { code: 'result_record_written' });
  const line = `${JSON.stringify(stampEvidence(buildRecord(record)))}\n`;
  if (Buffer.byteLength(line, 'utf8') > RECORD_MAX_BYTES) throw invalid(`is over ${RECORD_MAX_BYTES} bytes`);
  writtenHandles.add(handle);
  await handle.writeFile(line, 'utf8');
  await handle.sync();
}
