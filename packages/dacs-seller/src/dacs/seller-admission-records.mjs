// The saved rows and outcome classes of a context admission.
import { canonicalize, isAttestationRef, isCanonicalClaimReference, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { boundedCall } from './bounded-call.mjs';
import { sellerStoreInternals } from './seller-transport-auth.mjs';
import { isRecord } from '../util/plain-values.mjs';

// C3 kinds that prove no effect; `executed` proves one. Every other kind, absence and age included, is undetermined.
const NO_EFFECT_KINDS = ['no-intent', 'proven-unsigned', 'never-dispatched', 'retired'];
// K1's triggers (a) to (d) and the cause each leaves on the fenced row.
export const TRIGGER_CODES = { a: 'context_start_failed', b: 'peer_operation_mismatch', c: 'context_delegation_grace', d: 'context_operator_abort' };
const PARTY_VET_NON_PASS = 'party_vet_non_pass';
// An error that names its own refusal (a seller or wire error: a code and an HTTP error status) keeps it; any other local error is an uncertain operation.
export const isRefusal = (error) => typeof error?.code === 'string' && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599;
export const refusalOf = (error) => (isRefusal(error)
  ? { code: error.code, status: error.status } : { code: 'operation_uncertain', status: 503 });
/** A failure as the row stores it: `{ code, status, message }`, with `operation_uncertain` 503 for an error that names no refusal. */
export const storedCause = (cause) => ({ ...refusalOf(cause), message: cause?.message ?? String(cause) });
/**
 * What the per-address evidence kinds of one sink amount to: `'no-effect'` when every kind proves no effect, `'effects-definite'` when
 * every kind proves no effect or an execution and at least one is an execution, and null (undetermined) otherwise.
 */
export function evidenceProof(kinds) {
  const clear = kinds.map((kind) => NO_EFFECT_KINDS.includes(kind));
  if (clear.every(Boolean)) return 'no-effect';
  return kinds.includes('executed') && kinds.every((kind, index) => clear[index] || kind === 'executed') ? 'effects-definite' : null;
}
// boundedCall answers at the deadline or at the work's end, whichever is first. A late hold or lease needs the work's own end too, so
// that is kept beside it: `result` is the bounded answer, `settled` the work's status object (it never rejects, and is no proof of success).
export function boundedWork(work, options) {
  let started;
  const result = boundedCall(() => { started = new Promise((resolve) => resolve(work())); return started; }, options);
  const settled = started.then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }));
  return { result, settled };
}
// A job's stored context admission row, parsed, or null when there is none.
export function readAdmissionRow(db, jobId) {
  const found = db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
  return found ? JSON.parse(found.record) : null;
}
/**
 * A read-only reader of `store`'s context admission rows, usable before the store's admission transaction exists. It returns
 * `(jobId) => projection | null`: the frozen projection createContextAdmissionTransaction's `admissionRecord` answers, or null for
 * a job with no row or an id that is not a canonical job id. It writes nothing. Throws sellerStoreInternals' TypeError for a value
 * that is not a seller transport store.
 */
export function admissionRecordReader(store) {
  const { db } = sellerStoreInternals(store);
  return (jobId) => {
    const row = isCanonicalJobId(jobId) ? readAdmissionRow(db, jobId) : null;
    if (row === null) return null;
    return Object.freeze({ jobId: row.jobId, buyer: row.buyer, seller: row.seller, listingPin: Object.freeze(row.listingPin), contextScopeHash: row.contextScopeHash,
      nonce: row.nonce, presentationHash: row.presentationHash, state: row.state, rev: row.rev, admittedAt: row.admittedAt, contextOutcome: row.contextOutcome });
  };
}
/**
 * A read-only reader of what the Vet cleanup reader checks of a row of `store`: `(jobId) => { jobId, seller, state, vetAddresses, failedStart } | null`,
 * as the row is at each call, null for a job with no row or an id that is not a canonical job id. Throws as admissionRecordReader does.
 */
export function admissionVetRowReader(store) {
  const { db } = sellerStoreInternals(store);
  return (jobId) => {
    const row = isCanonicalJobId(jobId) ? readAdmissionRow(db, jobId) : null;
    return row === null ? null : { jobId: row.jobId, seller: row.seller, state: row.state, vetAddresses: row.vetAddresses,
      failedStart: row.compensation?.cause?.code === TRIGGER_CODES.a };
  };
}
// The presenter of a retained bundle text, only when the text is the very presentation that was attempted.
export function bundlePresenter(text, presentationHash, nonce) {
  try {
    const bundle = JSON.parse(text);
    const exact = isRecord(bundle) && sha256Hex(canonicalize(bundle)) === presentationHash && bundle.sessionNonce === nonce;
    return exact && isCanonicalClaimReference(bundle.presentedBy) ? bundle.presentedBy : null;
  } catch { return null; }
}
const namesVetRecord = (party) => isAttestationRef(party?.vetRecordRef);
const hasExactKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
// The statuses the buyer's reader turns into a named refusal from the `{ error }` envelope (seller-http.mjs); 408 and 429 are retryable, never a refusal.
const isRefusalStatus = (status) => Number.isInteger(status) && status >= 400 && status <= 499 && status !== 408 && status !== 429;
// SA-8's class of a completed context outcome, from the exact stored response `{ status, text }` read as the buyer reads it, and never by the
// absence of a refusal. `success` is only status 200 with exactly `{ disposition: 'present', value: { input, scope } }`, the scope hashing to the
// row's contextScopeHash, for the row's job, naming both Vet records by exact signed-record references. `vet-non-pass` is the explicit
// `party_vet_non_pass` rejection at status 200, or that `error` alone in the envelope of a refusal status; everything else, a text that is no
// JSON object or a status the buyer would not read as that answer included, is `other`.
export function contextOutcomeClass(row, outcome) {
  let answer;
  try { answer = JSON.parse(outcome?.text); } catch { return 'other'; }
  if (!isRecord(answer)) return 'other';
  if (isRefusalStatus(outcome.status)) return answer.disposition === undefined && answer.error === PARTY_VET_NON_PASS ? 'vet-non-pass' : 'other';
  if (outcome.status !== 200) return 'other';
  if (answer.disposition === 'rejected') return answer.code === PARTY_VET_NON_PASS ? 'vet-non-pass' : 'other';
  if (answer.disposition !== 'present' || !hasExactKeys(answer, ['disposition', 'value']) || !hasExactKeys(answer.value, ['input', 'scope'])) return 'other';
  const { scope, input } = answer.value;
  try {
    return input?.jobId === row.jobId && namesVetRecord(input.buyer) && namesVetRecord(input.seller) && sha256Hex(canonicalize(scope)) === row.contextScopeHash ? 'success' : 'other';
  } catch { return 'other'; }
}

// A final refusal is the seller's own completed answer: a refusal status, or an explicit rejection. An answer nobody can read is none.
export function isFinalContextRefusal(outcome) {
  let answer;
  try { answer = JSON.parse(outcome?.text); } catch { return false; }
  return isRecord(answer) && (isRefusalStatus(outcome.status) || (outcome.status === 200 && answer.disposition === 'rejected'));
}
