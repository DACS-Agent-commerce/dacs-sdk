// The seller's own copy of the buyer's signed opening request (or delegation), kept with this seller's admission record for the job,
// and the reads that decide from both and from the payment records whether a job may go on.
// Whatever can't be read is `undefined`, never `null`: `null` says that there is none.
import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { sellerDiagnostic, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

export const MAX_SAVED_REQUEST_BYTES = DACS_SELLER_HTTP_LIMITS.maxHeaderLength;
export const PROFILE_READ_ATTEMPTS = 3;
export const PROFILE_JOB_HELD = 'PROFILE-JOB-HELD';
export const PROFILE_JOB_HELD_MESSAGE = 'This job is held because its saved opening request is missing or unreadable; an operator must inspect it.';

const HEX64 = /^[0-9a-f]{64}$/;
/** Whether `value` is 64 lower-case hex characters. */
export const isHex64 = (value) => typeof value === 'string' && HEX64.test(value);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const UNKNOWN_FACTS = Object.freeze({ jobSaved: undefined, saved: undefined, admission: undefined, payment: undefined });

// The table has no foreign key: a clean-up that doesn't know it deletes the job's other rows and leaves the copy.
export const SAVED_REQUEST_TABLE = `CREATE TABLE IF NOT EXISTS kit_saved_requests (
  job TEXT PRIMARY KEY,
  bytes BLOB NOT NULL CHECK (typeof(bytes) = 'blob' AND length(bytes) > 0 AND length(bytes) <= ${MAX_SAVED_REQUEST_BYTES}),
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  policy_digest TEXT NOT NULL CHECK (length(policy_digest) = 64),
  admission TEXT CHECK (admission IS NULL OR length(admission) BETWEEN 1 AND 2048),
  kept_at INTEGER NOT NULL
);`;

/** The saved admission record as an object, null when none was saved, undefined when the saved text isn't one canonical object. The profile gate checks its members. */
function readAdmission(text) {
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    return isPlainObject(record) && canonicalize(record) === text ? Object.freeze(record) : undefined;
  } catch { return undefined; }
}

/**
 * The canonical bytes and SHA-256 of the buyer's signed opening request, or of the delegation it carries, from an opened wire envelope
 * and its header. Throws SellerTransportError 401, whose text never holds anything the buyer sent, or a TypeError without an envelope.
 */
export function extractOpeningRequest(opened, header) {
  if (!isPlainObject(opened) || !isPlainObject(opened.payload)) throw new TypeError('an opened wire envelope is required');
  const delegated = opened.delegation !== null && opened.delegation !== undefined;
  const invalid = () => new SellerTransportError(delegated ? 'peer_delegation_invalid' : 'peer_envelope_invalid', 401);
  let signed;
  if (delegated) {
    if (!isPlainObject(opened.delegation) || !isPlainObject(opened.delegation.payload) || typeof opened.delegation.signature !== 'string') throw invalid();
    signed = { payload: opened.delegation.payload, signature: opened.delegation.signature };
  } else {
    if (typeof header !== 'string' || header.length > MAX_SAVED_REQUEST_BYTES) throw invalid();
    let signature;
    try { signature = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))?.signature; } catch { signature = null; }
    if (typeof signature !== 'string' || signature.length === 0) throw invalid();
    signed = { payload: opened.payload, signature };
  }
  let bytes;
  try { bytes = Buffer.from(canonicalize(signed), 'utf8'); } catch { throw invalid(); }
  if (bytes.byteLength > MAX_SAVED_REQUEST_BYTES) throw new SellerTransportError('peer_envelope_too_large', 401);
  return Object.freeze({ bytes: Uint8Array.from(bytes), hash: sha256Hex(bytes) });
}

/** What the store saves for `opened`: its opening request with the policy it was opened under, or null while the host has no policy digest. */
export function savedRequestFor(policyDigest, opened, header) {
  return policyDigest === null ? null : Object.freeze({ ...extractOpeningRequest(opened, header), policyDigest });
}

/** Whether `bytes`, `hash` and `policyDigest` are a copy this module can have made: the size, the forms, and the hash of these bytes. */
const isUsableCopy = (bytes, hash, policyDigest) => bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= MAX_SAVED_REQUEST_BYTES
  && isHex64(hash) && isHex64(policyDigest) && sha256Hex(bytes) === hash;

/** Checks `{ bytes, hash, policyDigest }` before it is saved. Returns a frozen copy with its own bytes, or throws SellerTransportError 500. */
export function validateSavedRequest(savedRequest) {
  const { bytes, hash, policyDigest } = isPlainObject(savedRequest) ? savedRequest : {};
  const copy = bytes instanceof Uint8Array ? Uint8Array.from(bytes) : null;
  if (!isUsableCopy(copy, hash, policyDigest)) throw new SellerTransportError('saved_request_invalid', 500);
  return Object.freeze({ bytes: copy, hash, policyDigest });
}

/**
 * Reads `{ jobSaved, saved, admission }` for `jobId` in one read transaction on `transport.sqlite`. Three answers stay apart: no row
 * gives `saved: null`; a damaged row or a missing table gives `saved: undefined`; a database error is thrown. Without the table
 * `jobSaved` is true or undefined, never false, because the copy counts as the job's row too.
 */
export function readSavedRequestFromDb(db, transaction, jobId) {
  if (!isCanonicalJobId(jobId)) throw new SellerTransportError('peer_job_invalid', 409);
  return transaction(() => {
    const hasProfile = db.prepare('SELECT 1 FROM kit_purchase_profiles WHERE job = ?').get(jobId) !== undefined;
    const hasPeerJob = db.prepare('SELECT 1 FROM peer_jobs WHERE job = ?').get(jobId) !== undefined;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_saved_requests'").get() === undefined) {
      return Object.freeze({ jobSaved: hasProfile || hasPeerJob || undefined, saved: undefined, admission: undefined });
    }
    const row = db.prepare('SELECT bytes, hash, policy_digest, admission FROM kit_saved_requests WHERE job = ?').get(jobId);
    const jobSaved = hasProfile || hasPeerJob || row !== undefined;
    if (row === undefined) return Object.freeze({ jobSaved, saved: null, admission: null });
    const admission = readAdmission(row.admission);
    if (!isUsableCopy(row.bytes, row.hash, row.policy_digest)) return Object.freeze({ jobSaved, saved: undefined, admission });
    return Object.freeze({ jobSaved, saved: Object.freeze({ bytes: Uint8Array.from(row.bytes), hash: row.hash, policyDigest: row.policy_digest }), admission });
  }, true);
}

function sameStarted(a, b) {
  if (a === b) return true;
  return isPlainObject(a) && isPlainObject(b) && a.jobId === b.jobId;
}

function sameProof(a, b) {
  if (a === b) return true;
  return isPlainObject(a) && isPlainObject(b) && a.jobId === b.jobId && a.txHash === b.txHash;
}

function samePayment(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return isPlainObject(a) && isPlainObject(b) && sameStarted(a.started, b.started) && sameProof(a.proof, b.proof);
}

const saysUnpaid = (payment) => payment?.started === null && payment.proof === null;

// `null` when no commitment was asked for, `{ jobId }` when one was, undefined when the answers are unclear.
async function readStarted(jobId, { retainsCommitmentWork, hasFinalizedCommitment, commitmentProvenUnsigned }) {
  const asked = hasFinalizedCommitment !== null;
  const retained = retainsCommitmentWork(jobId), finalized = asked && hasFinalizedCommitment(jobId);
  if (typeof retained !== 'boolean' || typeof finalized !== 'boolean') return undefined;
  if (!retained && !finalized) return asked ? null : undefined;
  // Work that is kept counts as none only when no commitment is final and the wallet journal proves that nothing was signed.
  if (asked && !finalized && commitmentProvenUnsigned !== null && (await commitmentProvenUnsigned(jobId)) === true) return null;
  return Object.freeze({ jobId });
}

// `null` when no payment is recorded, `{ jobId, txHash }` for this job's own credited payment with its permit, undefined for anything else.
async function readProof(jobId, { retainsPaymentWork, settlementBoundTo, paymentInfo, settlementJob, inspectPermit }) {
  const hasWork = retainsPaymentWork(jobId), bound = settlementBoundTo(jobId);
  if (typeof hasWork !== 'boolean' || typeof bound !== 'boolean') return undefined;
  if (!hasWork && !bound) return null;
  const info = paymentInfo(jobId), txHash = String(info?.txHash).toLowerCase().replace(/^0x/, '');
  if (!info?.settlementId || settlementJob(info.settlementId) !== jobId || !isHex64(txHash) || typeof info.permitId !== 'string') return undefined;
  const permit = await inspectPermit(info.permitId);
  if (permit?.status !== 'available' && permit?.status !== 'already-consumed') return undefined;
  return permit.claim?.jobId === jobId ? Object.freeze({ jobId, txHash }) : undefined;
}

/**
 * Reads the seller's two payment records `{ started, proof }` for `jobId` from seller state, the receipt store and the wallet journal.
 * A reader that throws or gives an answer of another form makes its record undefined, never null. `hasFinalizedCommitment` and
 * `commitmentProvenUnsigned` are optional; without `hasFinalizedCommitment` an unretained commitment returns undefined, and a kept
 * commitment counts as started unless `commitmentProvenUnsigned` returns true.
 */
export async function readSellerPaymentRecords({
  jobId, retainsCommitmentWork, hasFinalizedCommitment = null, commitmentProvenUnsigned = null,
  retainsPaymentWork, settlementBoundTo, paymentInfo, settlementJob, inspectPermit,
}) {
  if (!isCanonicalJobId(jobId)) return undefined;
  let started, proof;
  try { started = await readStarted(jobId, { retainsCommitmentWork, hasFinalizedCommitment, commitmentProvenUnsigned }); } catch { started = undefined; }
  try { proof = await readProof(jobId, { retainsPaymentWork, settlementBoundTo, paymentInfo, settlementJob, inspectPermit }); } catch { proof = undefined; }
  return Object.freeze({ started, proof });
}

/**
 * Reads the payment records before and after one read of `{ jobSaved, saved, admission }`, up to three times while they change.
 * Never throws: a failed read, or records that keep changing, makes every fact undefined. "Unpaid" is an answer only when no look
 * of this read said anything else.
 */
export async function readSellerProfileFacts({ jobId, readPayment, readSavedRequest }) {
  for (let attempt = 0; attempt < PROFILE_READ_ATTEMPTS; attempt += 1) {
    let first, stored, second;
    try {
      first = await readPayment(jobId);
      stored = readSavedRequest(jobId);
      second = await readPayment(jobId);
    } catch {
      return UNKNOWN_FACTS;
    }
    if (!isPlainObject(stored)) return UNKNOWN_FACTS;
    if (samePayment(first, second)) {
      if (attempt > 0 && saysUnpaid(first)) return UNKNOWN_FACTS;
      return Object.freeze({ jobSaved: stored.jobSaved, saved: stored.saved, admission: stored.admission, payment: first });
    }
  }
  return UNKNOWN_FACTS;
}

// Whether these facts prove that nothing was paid: both records say none, and the job's own rows could be read.
const provenUnpaid = (facts) => saysUnpaid(facts?.payment) && typeof facts.jobSaved === 'boolean' && facts.saved !== undefined;

const gateFacts = (facts) => ({ jobSaved: facts?.jobSaved, saved: facts?.saved, admission: facts?.admission, payment: facts?.payment });

/**
 * Asked before a commitment is asked for. Returns `{ ok: true, session }` for an unpaid job whose saved request and saved admission the
 * profile gate accepts, else `{ ok: false, code }`. The admission comes from `facts` alone, whatever `input` holds.
 */
export function checkPreCommitmentGate({ facts, profileGate, input }) {
  if (provenUnpaid(facts) && facts.saved === null) return Object.freeze({ ok: false, code: 'PROFILE-JOB-MISSING' });
  const verified = profileGate.verify({ ...input, ...gateFacts(facts) });
  if (!verified.ok) return Object.freeze({ ok: false, code: verified.error.code });
  const enabled = profileGate.enable(verified.value);
  if (!enabled.ok) return Object.freeze({ ok: false, code: enabled.error.code });
  return Object.freeze({ ok: true, session: enabled.value });
}

/** The unsigned 503 answer and the seller's diagnostic for a held job. */
export function formatProfileJobHeldAnswer(jobId) {
  return Object.freeze({
    status: 503,
    body: Object.freeze({ error: PROFILE_JOB_HELD, message: PROFILE_JOB_HELD_MESSAGE }),
    diagnostic: Object.freeze(sellerDiagnostic(PROFILE_JOB_HELD, { jobId })),
  });
}

/** The refusal of a held job. Writes one log line that names the job; a log that fails changes nothing. */
export function heldJobRefusal(jobId, log = writeDiagnosticLine, message = PROFILE_JOB_HELD_MESSAGE) {
  const { status, body, diagnostic } = formatProfileJobHeldAnswer(jobId);
  try { log(`seller-profile-gate: ${JSON.stringify(diagnostic)}`); } catch { /* the answer goes out all the same */ }
  return Object.assign(new SellerTransportError(body.error, status), { message });
}

/**
 * Asked for an opened request before its route reserves or signs anything. `buyer` is the job's buyer in the seller's own records, or
 * null when they name none. Throws for a held job only: one the gate calls held, or one that isn't proven unpaid and that the gate
 * gives no session. The route decides about every other one.
 */
export async function refuseHeldJob({ jobId, buyer, readFacts, profileGate, input, log }) {
  if (!isCanonicalJobId(jobId)) throw new SellerTransportError('peer_job_invalid', 409);
  let facts;
  try { facts = await readFacts(jobId); } catch { facts = UNKNOWN_FACTS; }
  const verified = profileGate.verify({ ...input, jobId, buyer, ...gateFacts(facts) });
  if (verified.ok || (verified.error.code !== PROFILE_JOB_HELD && provenUnpaid(facts))) return;
  const message = verified.error.code.startsWith('PROFILE-LOCAL-') ? 'This job is held because the seller profile setting is missing or unusable.'
    : buyer == null ? 'This job is held because its recorded buyer is missing.' : PROFILE_JOB_HELD_MESSAGE;
  throw heldJobRefusal(jobId, log, message);
}
