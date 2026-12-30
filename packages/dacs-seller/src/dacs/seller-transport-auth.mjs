import { provenUnpaid, statesUnpaid } from './abandoned-purchase.mjs';
import { SAVED_REQUEST_TABLE, readSavedRequestFromDb, readSellerPaymentRecords, readSellerProfileFacts, validateSavedRequest } from './seller-saved-request.mjs';
import { checkSellerStart, PAYMENT_ATTEMPTS_TABLE, TERMINAL_CONTEXT_STATES } from './seller-start.mjs';
// The seller's transport store and the Agreement-context scope helpers; the wire authenticates each request.
import { randomBytes } from 'node:crypto';
import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, contentHash, createFixedPriceAgreementSigningPlan, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { admitParticipant } from '@kynesyslabs/dacs/ingress/v1';
import { assertRigWrite, readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_HTTP_LIMITS, isTp1WireProfile, rememberNetwork, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { createOrderProof } from './abandoned-purchase.mjs';
import { isCanonicalEd25519Signature } from './demos-claims.mjs';
import { createSellerChallengeLedger } from './seller-challenge-ledger.mjs';
import { assertKitOperationAdmitted, kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { bindPaymentAttempts } from './payment-attempts.mjs';
import { createReservationAccounting } from './seller-reservation-accounting.mjs';
import { DELEGATED_KEY_TABLES, RETIRABLE_RESERVATION } from './seller-transport-schema.mjs';
import { closedUnstartedContext, unstartedOnly } from './unstarted-reservations.mjs';
import { dropEmptyObsoleteTables } from './seller-obsolete-store-tables.mjs';
import { retiredReports, UNPAID_LINE_TABLE, closeUnpaidOrderWithin, lineCompleted, lineKeeps } from './unpaid-order-line.mjs';

const MAX_TRANSPORT_LIFETIME_MS = 60_000;
// The answer of a store that is given no reader of the seller's commitments, which cannot tell a committed order from another.
const NO_COMMITMENT_READER = () => true;
const HASH = /^[0-9a-f]{64}$/;
const isHash = value => typeof value === 'string' && HASH.test(value);
const PROPOSAL = '/dacs/v1/agreements/proposals';
const STATE = '/dacs/v1/agreements/state';
const PAYMENT = '/dacs/v1/payments';
// The Vet and Agreement-context step (seller context route) precedes the
// Agreement, so its envelope carries the hash of the exact context scope in
// the agreementHash slot. It never binds the job's Agreement in peer_jobs.
// Presentations use a seller-issued, durable, single-use challenge bound to
// the context scope without its bundle hash. Exact retained-effect retries
// read their old answer; they never admit another presentation.
const CONTEXT = PATHS.context;
const ENTRY = '/dacs/v1/negotiations/entry';
// The plugin's Agreement-context scope without its own account and operation ids.
export const SELLER_CONTEXT_SCOPE_KEYS = Object.freeze(['source', 'wallet', 'jobId', 'buyer', 'buyerBundleHash', 'seller', 'listingPin', 'rail', 'payee', 'price', 'generatedAt']);
export const SELLER_RFQ_CONTEXT_SCOPE_KEYS = Object.freeze(SELLER_CONTEXT_SCOPE_KEYS.filter(key => key !== 'price' && key !== 'generatedAt'));
export const SELLER_RFQ_CHALLENGE_SCOPE_KEYS = Object.freeze(SELLER_RFQ_CONTEXT_SCOPE_KEYS.filter(key => key !== 'buyerBundleHash'));
export const sellerContextChallengeScope = (value) => { requireJobId(value?.jobId); const { buyerBundleHash, ...scope } = value; return scope; };
export const sellerContextScopeHash = (scope) => { requireJobId(scope?.jobId); return sha256Hex(canonicalize(scope)); };
const READ_ROUTES = new Set([STATE, '/dacs/v1/bundles/buyer-copy']);
const exact = (a, b) => canonicalize(a) === canonicalize(b);
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, expected) => record(v) && Object.keys(v).length === expected.length && expected.every((k) => Object.hasOwn(v, k));
const uint = (v) => Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
const fail = (code, status = 401) => { throw new SellerTransportError(code, status); };
function requireJobId(jobId) {
  if (!isCanonicalJobId(jobId)) fail('peer_job_invalid', 409);
}

/** Transport refusal with a stable code, HTTP status and optional original cause. */
export class SellerTransportError extends Error {
  static isAuthorityTimeout(error) {
    return [error, error?.cause, error?.cause?.cause].some(cause => cause?.code === 'tp1_authority_timeout');
  }
  constructor(code, status = 401, options) { super(code, options); this.code = code; this.status = status; }
}

/** Internal synchronous session read: returns a state or null; throws unavailable 503 with the original cause. */
export function readSellerSessionState(source, jobId) {
  try {
    const state = source({ jobId });
    if (state === null || typeof state === 'string') return state;
    if (typeof state?.then === 'function') Promise.resolve(state).then(undefined, () => {});
    throw new TypeError('sessionState must answer a state string or null', { cause: state });
  } catch (cause) {
    if (cause instanceof SellerTransportError && cause.code === 'session_admission_unavailable' && cause.status === 503) throw cause;
    throw new SellerTransportError('session_admission_unavailable', 503, { cause });
  }
}

/** True for a Listing pin of exactly `{ listingId, version, contentHash }` with a non-empty id, a positive version and a SHA-256 hex hash. */
export function pinValid(pin) {
  return keys(pin, ['listingId', 'version', 'contentHash']) &&
    typeof pin.listingId === 'string' && pin.listingId.length > 0 && pin.listingId.length <= 256 &&
    uint(pin.version) && pin.version > 0 && typeof pin.contentHash === 'string' && isHash(pin.contentHash);
}

function requestIdentity(p) {
  requireJobId(p?.jobId);
  return { jobId: p.jobId, buyer: p.buyer, seller: p.seller, listingPin: p.listingPin, agreementHash: p.agreementHash };
}

/**
 * The seller's own checks of an authenticated request's body against the request's payload (the wire leaves them to the
 * seller): the job and identity it names, and the proposal or payment it carries. Returns nothing; throws a SellerTransportError.
 */
export function validateBody(p, body, { retainedCommitmentWork = false, kind = 'fixed' } = {}) {
  if (!record(body)) fail('peer_body_invalid', 409);
  if (kind !== 'fixed' && kind !== 'rfq') fail('peer_context_mismatch', 409);
  if (p.path === PATHS.contextChallenge) {
    const fields = kind === 'rfq' ? SELLER_RFQ_CHALLENGE_SCOPE_KEYS : SELLER_CONTEXT_SCOPE_KEYS.filter(k => k !== 'buyerBundleHash');
    if (!keys(body, ['scope']) || !keys(body.scope, fields) ||
        body.scope.jobId !== p.jobId || body.scope.buyer !== p.buyer || body.scope.seller !== p.seller ||
        !exact(body.scope.listingPin, p.listingPin) || sellerContextScopeHash(body.scope) !== p.agreementHash) fail('peer_context_mismatch', 409);
    return;
  }
  if (p.path === CONTEXT) {
    const scope = body.scope;
    if (!record(scope) || scope.jobId !== p.jobId) fail('peer_job_mismatch', 409);
    if (!keys(body, ['scope', 'buyerIdentityBundle']) || !keys(scope, kind === 'rfq' ? SELLER_RFQ_CONTEXT_SCOPE_KEYS : SELLER_CONTEXT_SCOPE_KEYS) || scope.buyer !== p.buyer || scope.seller !== p.seller ||
        !exact(scope.listingPin, p.listingPin) || body.buyerIdentityBundle?.presentedBy !== p.buyer || sellerContextScopeHash(scope) !== p.agreementHash) fail('peer_context_mismatch', 409);
    return;
  }
  const identity = body.transportIdentity;
  // A body that names its job twice names the signed one both times, whichever field a consumer reads.
  const namedJobs = [identity?.jobId, body.jobId].filter((named) => named !== undefined);
  if (namedJobs.length === 0 || namedJobs.some((named) => named !== p.jobId)) fail('peer_job_mismatch', 409);
  // The early signature route carries exactly the job, the Agreement and the buyer's signed CREATE, as an object projection or as
  // the JSON text a delegated command carries it in (the route parses that text before it reserves anything). A body that does not
  // is refused here, before the transport reserves an effect, so every send of it is answered the same way, a repeat included.
  // A job that retains early commitment work keeps it: the request reaches recovery, which reconciles that work first.
  if (!retainedCommitmentWork && p.path === PATHS.commitmentSignature) {
    const projection = Object.hasOwn(body, 'signedProjection'), text = Object.hasOwn(body, 'signedProjectionText');
    if (projection && text) fail('bad_request', 400);
    if (!keys(body, ['agreement', 'jobId', projection ? 'signedProjection' : 'signedProjectionText']) || !record(body.agreement)) fail('signature_agreement_invalid', 422);
  }
  if (p.path === PROPOSAL || p.path === STATE) {
    if (!record(identity) || identity.buyer !== p.buyer || identity.seller !== p.seller || identity.agreementHash !== p.agreementHash) fail('peer_agreement_mismatch', 409);
  }
  if (p.path === PROPOSAL) {
    const proposal = body.proposal;
    let plan;
    try { plan = createFixedPriceAgreementSigningPlan(proposal?.plan?.draft); } catch { fail('peer_proposal_invalid', 422); }
    const material = { proposalVersion: proposal.proposalVersion, plan: proposal.plan, buyerContribution: proposal.buyerContribution };
    if (!exact(plan, proposal.plan) || plan.draft.jobId !== p.jobId || !exact(plan.draft.listingRef, p.listingPin) ||
        plan.agreementHash !== p.agreementHash || plan.planHash !== identity.planHash ||
        proposal.proposalHash !== identity.proposalHash || sha256Hex(canonicalize(material)) !== identity.proposalHash ||
        body.buyerIdentityBundle?.presentedBy !== p.buyer ||
        !exact(plan.requiredSigners, [{ role: 'buyer', party: p.buyer }, { role: 'seller', party: p.seller }])) fail('peer_proposal_mismatch', 409);
  }
  if (p.path === PAYMENT && (body.payerPayingKey !== p.buyer || typeof body.txHash !== 'string' || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(body.txHash))) fail('peer_payment_mismatch', 409);
}

// Durable intent precedes effects; ambiguous work stays fenced across restart.
// Lazy context admissions own pre-Agreement jobs and their unpaid-start limits.
const CONTEXT_EFFECT_INDEX = 'CREATE INDEX IF NOT EXISTS peer_context_admissions_effect ON peer_context_admissions(effect)';

// Trusted seller state retains terminal ownership; unknown state retains challenges.
// Read-only membership test for the challenge ledger; nothing may add to it.
export { TERMINAL_CONTEXT_STATES };
const CHALLENGE_RATE_WINDOW_MS = 3600000;
const CLOSURE_SOURCES = new Set(['cleanup', 'effect-path', 'session-observer']);
const NOT_TERMINAL = Object.freeze({ terminal: false, state: null });
const storeInternals = new WeakMap();
// The version `bind` writes into the store's binding.
const STORE_VERSION = '1';
/**
 * The one list of the records behind each reservation limit. Reservation accounting counts only these, so
 * a record any of these tables holds counts against every limit. Each source selects `job`, or a unit's
 * `buyer` and `at`; an owner source also selects the buyer, seller and Listing pin that hold the job.
 * Total records are the accounting rows that still count (see RETIRABLE_RESERVATION).
 */
export const RESERVATION_LEDGER = Object.freeze({
  buyerUnits: Object.freeze(['SELECT buyer, at FROM kit_reservations']),
  jobs: Object.freeze(['SELECT job FROM peer_jobs', 'SELECT job FROM peer_context_admissions', 'SELECT jobId AS job FROM kit_job_holds', 'SELECT jobId AS job FROM kit_context_admissions']),
  contextRecords: Object.freeze(['SELECT job FROM peer_context_admissions', 'SELECT jobId AS job FROM kit_job_holds WHERE context = 1', 'SELECT jobId AS job FROM kit_context_admissions']),
  owners: Object.freeze([
    'SELECT job, buyer, seller, pin FROM kit_job_owners',
    "SELECT job, json_extract(context, '$.buyer') AS buyer, json_extract(context, '$.seller') AS seller, json_extract(context, '$.listingPin') AS pin FROM peer_jobs",
    'SELECT job, buyer, seller, listing_pin AS pin FROM peer_context_admissions',
    'SELECT jobId AS job, buyer, seller, listing_pin AS pin FROM kit_job_holds',
    "SELECT job, json_extract(owner, '$.buyer') AS buyer, json_extract(owner, '$.seller') AS seller, json_extract(owner, '$.listingPin') AS pin FROM kit_slot_retirements WHERE owner IS NOT NULL",
    "SELECT jobId AS job, buyer, json_extract(record, '$.seller') AS seller, json_extract(record, '$.listingPin') AS pin FROM kit_context_admissions"]),
});
const NO_DELEGATION = Object.freeze({ assertStillLive: () => {} });
const NO_VIEW = () => null;
// Admission counts accepted starts across restarts, up to five per buyer and twelve overall per rolling hour.
// With an explicit policy limit, new work before payment leaves three writes when the hourly count is at least six
// and three fee caps when the hourly amount covers at least six capped writes.
const SELLER_CONTEXT_START_LIMITS = Object.freeze({ maxStartsPerHour: 12, maxStartsPerBuyerPerHour: 5 });
/** The store's default window for a buyer's nonces, in milliseconds. */
export const DEFAULT_NONCE_WINDOW_MS = 60_000;
/**
 * The accounting rows that still count at `nowMs`, for a store whose nonce window is `nonceWindowMs`: frozen `{ where, cutoff }`, an
 * SQL condition over `kit_reservations` (unaliased) with one `?` and the value to bind to it, `nowMs` less the longer of one transport
 * lifetime and the nonce window. The purchase capacity's `used` is the count of these rows. Never throws.
 */
export function retainedReservationRead({ nonceWindowMs, nowMs }) {
  return Object.freeze({ where: `NOT (${RETIRABLE_RESERVATION})`, cutoff: nowMs - Math.max(MAX_TRANSPORT_LIFETIME_MS, nonceWindowMs) });
}
/**
 * Opens the private transport journal and the one challenge ledger on its SQLite handle.
 * `generation` names this process (drawn after the seller state lock), `ready` and `stopped` are
 * synchronous booleans, `contextSessionState({ jobId })` is the host's raw synchronous port (DACS-5 name or unknown) that only this
 * store reads, through the one observation adapter (`sellerStoreInternals(store).sessionState`), and
 * `contextStartLimits` are the route's own unpaid-start limits, which the ledger enforces too.
 * `contextRecords` is the counter step 4 of reservation accounting reads; it defaults to the union of the
 * retained context records (old admissions and K1 rows, intent rows included), and only tests replace it.
 * `retainsUnfinishedWork({ jobId, path })` is synchronous and says whether the seller keeps work a retry
 * on that route must finish; an operation that ended without a stored answer lets its job retire only when
 * it answers false, so never when it throws or is not given.
 * `keepsPurchase(jobId)` is synchronous and says whether a retired job keeps its purchase details, which its own late payment report
 * still needs; one that throws keeps them. The job gives its place back either way.
 * `retainsCommitmentWork(jobId)`, `holdsPayment(jobId)` and `retainsOrder(jobId)` are the seller's synchronous readers of its own
 * records: whether it retains commitment work, retains or recorded a payment, and has a record of the order at all. An ended job gives
 * its place back on a completed payments operation, the host's verified delivery (`delivered: true` on a payment view with no
 * open attempt), or proof it was unpaid (`provenUnpaid`). The default readers prove nothing. A store given `retainsCommitmentWork`
 * also keeps the capacity's units of an ended committed order until that delivery or that proof.
 * `operatorEndsSessions: true` says that `contextSessionState` is the operator's own reader. Its terminal name then returns an unpaid
 * ordinary order's place as in Phase 0. A two-sided order still needs its proof.
 * `delegatedKeys: true` adds the delegated session key tables; a store made without it has none.
 * Returns the store, whose `challenges` is the ledger. Throws on an unusable option or storage.
 */
export function createSellerTransportStore({ path, maxRecords = 10000, maxJobs = maxRecords, maxChallenges = maxRecords, maxContextRecords = maxRecords, contextSessionState: readSessionState = () => null,
  readPaymentState = null, buyerAdmission = null, contextStartLimits = SELLER_CONTEXT_START_LIMITS, generation = randomBytes(16).toString('hex'), ready = () => true, stopped = () => false,
  maxNoncesPerBuyerPerWindow = 120, nonceWindowMs = DEFAULT_NONCE_WINDOW_MS, now = () => Date.now(), contextRecords, wireOperationView = NO_VIEW, retainsUnfinishedWork = () => true, keepsPurchase = () => false,
  retainsCommitmentWork = NO_COMMITMENT_READER, holdsPayment = () => true, retainsOrder = () => false, delegatedKeys = false, operatorEndsSessions = false }) {
  if (typeof path !== 'string' || !isAbsolute(path) || !uint(maxRecords) || maxRecords === 0) throw new Error('a persistent absolute path and positive store capacity are required');
  if (!uint(maxJobs) || maxJobs === 0) throw new Error('positive job capacity required');
  if (!uint(maxChallenges) || maxChallenges === 0 || typeof readSessionState !== 'function') throw new Error('positive challenge capacity and seller session-state reader required');
  if (typeof wireOperationView !== 'function' || typeof retainsUnfinishedWork !== 'function') throw new Error('wire operation and unfinished work readers must be functions');
  if (readPaymentState !== null && typeof readPaymentState !== 'function') throw new TypeError('payment state needs a reader');
  if (buyerAdmission !== null && (typeof buyerAdmission?.expected !== 'function' || typeof buyerAdmission?.admitted !== 'function')) throw new TypeError('buyer admission needs both checks');
  if (typeof keepsPurchase !== 'function') throw new Error('the reader of kept purchases must be a function');
  if (![retainsCommitmentWork, holdsPayment, retainsOrder].every(reader => typeof reader === 'function')) throw new Error('the readers of the order\'s records must be functions');
  if (!uint(maxContextRecords) || maxContextRecords === 0) throw new Error('positive context capacity required');
  if (typeof delegatedKeys !== 'boolean') throw new TypeError('delegatedKeys must be boolean');
  if (![maxNoncesPerBuyerPerWindow, nonceWindowMs].every(n => uint(n) && n > 0)) throw new Error('positive nonce limits required');
  if (!['maxStartsPerHour', 'maxStartsPerBuyerPerHour'].every(key => uint(contextStartLimits?.[key]) && contextStartLimits[key] > 0)) throw new TypeError('positive context start limits required');
  const parent = dirname(path);
  if (buyerAdmission) checkSellerStart(dirname(parent), undefined, { now, path, readPaymentState });
  const directory = lstatSync(parent);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0 ||
      directory.uid !== process.getuid?.() || realpathSync(parent) !== parent) throw new Error('transport store needs a private, real host-local directory');
  assertRigWrite();
  try {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) throw new Error('transport store file must be private and regular');
  const db = new DatabaseSync(path, { timeout: 1000 });
  let range = null;
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_meta'").get()) {
      const existingConfig = db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get();
      let saved = {};
      try { saved = JSON.parse(existingConfig?.value ?? '{}'); } catch { /* bind refuses a config that is not its own */ }
      if (existingConfig) readEvidence(saved);
      if (saved.kind === 'rfq') range = saved;
    }
  } catch (error) { db.close(); throw error; }
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000');
  db.exec(`CREATE TABLE IF NOT EXISTS peer_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_jobs (job TEXT PRIMARY KEY, context TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_effects (effect TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, response TEXT);
    CREATE TABLE IF NOT EXISTS peer_effect_jobs (effect TEXT PRIMARY KEY, job TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_purchase_profiles (job TEXT PRIMARY KEY, profile TEXT NOT NULL, kept_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_slot_retirements (job TEXT PRIMARY KEY, job_retired INTEGER NOT NULL DEFAULT 0, context_retired INTEGER NOT NULL DEFAULT 0, owner TEXT);
    CREATE TABLE IF NOT EXISTS kit_job_owners (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL, pin TEXT NOT NULL, agreement_hash TEXT, closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS kit_context_admissions (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, admittedAt INTEGER, state TEXT NOT NULL, rev INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_context_admissions_starts ON kit_context_admissions(admittedAt, buyer);
    CREATE TABLE IF NOT EXISTS kit_job_holds (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
      listing_pin TEXT NOT NULL, context INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_reservations (key TEXT PRIMARY KEY, buyer TEXT NOT NULL, jobId TEXT NOT NULL REFERENCES kit_job_holds(jobId),
      operationId TEXT NOT NULL, route TEXT NOT NULL, allocationId TEXT, class TEXT NOT NULL, requestHash TEXT NOT NULL,
      at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT, rev INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${PAYMENT_ATTEMPTS_TABLE};
    CREATE TABLE IF NOT EXISTS kit_reservation_results (key TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_reservations_buyer_at ON kit_reservations(buyer, at);
    CREATE INDEX IF NOT EXISTS kit_reservations_job ON kit_reservations(jobId);
    CREATE TABLE IF NOT EXISTS kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT NOT NULL, operationId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_late_payment_reports (jobId TEXT NOT NULL, tx TEXT NOT NULL, binding TEXT NOT NULL, reason TEXT, PRIMARY KEY(jobId, tx));
    DROP INDEX IF EXISTS kit_late_payment_open;
    CREATE INDEX IF NOT EXISTS kit_pending_late_reports ON kit_late_payment_reports(jobId, tx) WHERE reason IS NULL;
    CREATE TABLE IF NOT EXISTS kit_terminal_closures (jobId TEXT PRIMARY KEY, state TEXT NOT NULL, observedAt INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('cleanup', 'effect-path', 'session-observer')));
    CREATE INDEX IF NOT EXISTS peer_effect_jobs_job ON peer_effect_jobs(job);`);
  db.exec(SAVED_REQUEST_TABLE);
  db.exec('CREATE TABLE IF NOT EXISTS kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  // One damaged order holds itself, not the seller: it is listed and named at every start, and the others go on.
  const damaged = new Set();
  if (buyerAdmission) for (const { job } of db.prepare(`SELECT job FROM peer_jobs WHERE job NOT IN (SELECT job FROM kit_purchase_profiles)
    AND job NOT IN (SELECT job FROM kit_slot_retirements WHERE job_retired = 1)`).all()) {
    damaged.add(job);
    db.prepare('INSERT OR IGNORE INTO kit_profile_holds VALUES (?, ?)').run(job, now());
    process.stderr.write(`Seller order ${JSON.stringify(job)} held: its saved purchase profile is missing. Nothing is signed, sent or freed for it. Restore the profile and start again.\n`);
  }
  db.exec('CREATE TABLE IF NOT EXISTS kit_payment_requests (key TEXT PRIMARY KEY REFERENCES kit_reservations(key), payload TEXT NOT NULL, wireBody TEXT NOT NULL)');
  if (delegatedKeys) db.exec(DELEGATED_KEY_TABLES);
  db.exec(UNPAID_LINE_TABLE);
  try { dropEmptyObsoleteTables(db, STORE_VERSION); } catch (error) { db.close(); throw error; }
  // rollback: always roll back (a read-only run, such as contextHoldState), or a function that says so for the result.
  // A result that is a Promise or thenable rolls back too.
  function immediate(fn, rollback = false) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (typeof result?.then === 'function') { void Promise.resolve(result).then(undefined, () => {}); throw new TypeError('a store transaction is synchronous'); }
      db.exec((typeof rollback === 'function' ? rollback(result) : rollback) ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
    finally { finalised.clear(); proof.clear(); }
  }
  // Pending observations commit with cleanup in the observing transaction or in a separate transaction after rollback.
  const finalised = new Set(), proof = new Map(), writes = db.prepare('SELECT total_changes()').pluck();
  let proofAt;
  const pending = new Map();
  const closureOf = db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?');
  let cleanupWithin = null;
  function requireBoundCleanup() {
    if (cleanupWithin === null) throw new TypeError('the terminal cleanup is not bound: construct the purchase capacity on this store first');
  }
  function closeTerminalWithin(jobId, state, source) {
    requireBoundCleanup();
    if (!db.inTransaction) throw new TypeError('a terminal closure is recorded in the store transaction');
    if (!TERMINAL_CONTEXT_STATES.has(state) || !CLOSURE_SOURCES.has(source)) throw new TypeError('a closure needs a terminal state and a known source');
    const at = now();
    if (!uint(at)) fail('peer_clock_invalid', 503);
    db.prepare('INSERT OR IGNORE INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(jobId, state, at, source);
    // An order that waits for its final check keeps its units with its place.
    if (!needsUnits(jobId) && !awaitsFinalCheck(jobId) && finishedOrUnpaid(jobId, { allowUncharged: true })) releaseWithin(jobId);
  }
  function releaseWithin(jobId) {
    const cleaned = cleanupWithin(jobId);
    if (typeof cleaned?.then === 'function') { void Promise.resolve(cleaned).then(undefined, () => {}); throw new TypeError('the terminal cleanup is synchronous'); }
  }
  const flushWithin = () => { for (const [jobId, { state, source }] of pending) closeTerminalWithin(jobId, state, source); };
  function flushPending() {
    if (pending.size === 0) return;
    immediate(flushWithin);
    pending.clear();
  }
  // A failed flush keeps its own error, with the refused work's error as its cause, and the observations stay pending.
  function flushAfterRefusal(refusal) {
    try { flushPending(); } catch (failure) {
      if (failure !== refusal && failure instanceof Error && failure.cause === undefined) failure.cause = refusal;
      throw failure;
    }
  }
  // The seller's reader of an ended order's unpaid proof. An order that it names or cannot read gives back its place, units and rows
  // only in `retireUnpaidOrder`, which alone sets `finalCheck` to that order.
  let lineFor = null, finalCheck = null;
  const closeUnpaidOrder = (read) => { lineFor = read; };
  const awaitsFinalCheck = jobId => {
    if (lineFor === null || jobId === finalCheck || reservationLedger.jobRetiredWithin(jobId)) return false;
    try { return Boolean(lineFor(jobId)); } catch { return true; }
  };
  const waiting = new Set();
  function reportHeld(jobId) {
    if (waiting.has(jobId)) return;
    waiting.add(jobId);
    process.stderr.write(`Seller order ${JSON.stringify(jobId)} held: its final unpaid check did not pass. If its saved wire answers or commitment proof are missing, restore them and retry cleanup.\n`);
  }
  function transaction(fn, rollback = false) {
    if (!db.inTransaction) flushPending();
    let result;
    try { result = immediate(() => { const value = fn(); if (!rollback) flushWithin(); return value; }, rollback); } catch (error) { flushAfterRefusal(error); throw error; }
    if (rollback) flushPending(); else pending.clear();
    return result;
  }
  const readPort = jobId => readSellerSessionState(readSessionState, jobId);
  // `proven` is the terminal name the cleanup itself has proof for.
  function contextSessionState({ jobId }, source = 'session-observer', proven = null) {
    requireBoundCleanup();
    const closed = closureOf.get(jobId)?.state ?? null;
    const state = closed ?? pending.get(jobId)?.state ?? proven ?? readPort(jobId);
    if (db.inTransaction && state === 'finalised' && closed === null && !pending.has(jobId) && proven === null) finalised.add(jobId);
    if (TERMINAL_CONTEXT_STATES.has(state) && !pending.has(jobId) && (closed === null || source === 'cleanup') && kitOperationAdmitted()) pending.set(jobId, { state, source });
    if (!db.inTransaction) flushPending();
    return state;
  }
  // With `keepsFinished` the seller itself closes its finished orders, and their buyers still read them while the profile is kept.
  function terminalSession(jobId, route, keepsFinished = false) {
    assertKitOperationAdmitted('terminalSession');
    if (db.inTransaction) throw new TypeError('terminalSession runs outside a store transaction');
    const state = contextSessionState({ jobId }, 'effect-path'), reads = READ_ROUTES.has(route) || [PATHS.bundleRequest, PATHS.bundleCountersignature].includes(route);
    if (keepsFinished && state === 'finalised' && reads && keptProfileText(jobId) !== null) return NOT_TERMINAL;
    if (TERMINAL_CONTEXT_STATES.has(state) && reads && !orderEnded(jobId)) {
      if (keptProfileText(jobId) !== null || priorPurchase(jobId)) return NOT_TERMINAL;
      if (reservationLedger.jobRetiredWithin(jobId) || get('SELECT 1 FROM kit_job_owners WHERE job = ? AND agreement_hash IS NOT NULL', jobId)) fail('PROFILE-JOB-HELD', 503);
    }
    return TERMINAL_CONTEXT_STATES.has(state) ? Object.freeze({ terminal: true, state }) : NOT_TERMINAL;
  }
  function flushTerminalObservations() {
    requireBoundCleanup();
    if (db.inTransaction) throw new TypeError('terminal observations are flushed outside a store transaction');
    flushPending();
  }
  function bindTerminalCleanup(cleanup) {
    if (typeof cleanup !== 'function' || cleanupWithin !== null) throw new TypeError('the terminal cleanup is a function, bound once');
    cleanupWithin = cleanup;
  }
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const readSessionStateWithin = jobId => contextSessionState({ jobId });
  // A finished delivery can have its proof in the seller's records alone. It never completes an open wire attempt.
  const delivered = view => ['none', 'ended'].includes(view?.state) && view.delivered === true;
  const sellerOf = jobId => get(`SELECT seller FROM (${ledgerSources('owners').join(' UNION ALL ')}) WHERE job = ? LIMIT 1`, jobId).seller;
  // A completed commitment step reads as closed only when its view says so and a reader of the order's unpaid proof is bound.
  const stepState = (view, jobId) => view?.state === 'completed' && view.closed === true && lineFor?.(jobId)?.jobId === jobId
    ? 'closed' : view?.state;
  // Whether a commitment step answered without that proof. Without a wire reader the accounting tells which steps answered.
  const commitmentAnswered = (jobId, seller) => [PATHS.commitments, PATHS.commitmentSignature].some(path => {
    const view = wireOperationView({ jobId, seller, path });
    return view ? stepState(view, jobId) === 'completed' : Boolean(get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ? AND state = 'completed' LIMIT 1", jobId, path));
  });
  const deliveredOrUnpaid = jobId => {
    try {
      const seller = sellerOf(jobId);
      const payment = wireOperationView({ jobId, seller, path: PAYMENT });
      if (payment?.state === 'completed') {
        const kind = orderKind(jobId);
        return kind === 'ordinary' || (kind === 'two-sided' && payment.delivered === true);
      }
      if (delivered(payment)) return true;
      const operationState = target => target.path === PAYMENT ? payment?.state : stepState(wireOperationView({ ...target, seller }), jobId);
      const known = retainsOrder(jobId) === true;
      // Without a wire reader the accounting ledger can independently prove completion of every reserved operation.
      // Require a stored answer for each operation and a known unpaid order with no answered commitment. A malformed view is never such proof.
      if (payment === null && known && [PROPOSAL, PATHS.commitments, PATHS.commitmentSignature].every(path => wireOperationView({ jobId, seller, path }) === null)) {
        const answers = db.prepare("SELECT MAX(state = 'completed') AS complete FROM kit_reservations WHERE jobId = ? GROUP BY operationId").all(jobId);
        return answers.length > 0 && answers.every(row => row.complete === 1) && !commitmentAnswered(jobId, seller) && retainsCommitmentWork(jobId) === false && holdsPayment(jobId) === false;
      }
      // Earlier stores kept the purchase steps alongside the context effect. Only the admission's own effect is context alone.
      if (!known && get(`SELECT 1 FROM peer_effect_jobs m WHERE m.job = ?
        ${admissions() ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = m.job AND a.effect = m.effect)' : ''} LIMIT 1`, jobId)) return false;
      return provenUnpaid(jobId, { operationState, retainsCommitmentWork, holdsPayment, retainsOrder: () => known });
    } catch { return false; }
  };
  // A committed order keeps its open slots, and with them its room in the wallet journals, until its delivery is verified or complete
  // records prove that nothing was paid, whatever ended its session. A reader that fails keeps them. A later cleanup pass gives them back.
  const needsUnits = jobId => {
    if (retainsCommitmentWork === NO_COMMITMENT_READER || deliveredOrUnpaid(jobId)) return false;
    try { return retainsCommitmentWork(jobId) !== false || commitmentAnswered(jobId, sellerOf(jobId)); } catch { return true; }
  };
  // An admitted order or a job with effects needs a terminal session and proof of delivery or nonpayment.
  // Empty bindings with no effect, admission or hold are reclaimed separately in reclaimableJobs.
  const sessionEnded = jobId => {
    try { return TERMINAL_CONTEXT_STATES.has(readSessionStateWithin(jobId)); } catch (error) {
      if (error?.code !== 'session_admission_unavailable' || error.status !== 503) throw error;
      return false;
    }
  };
  const orderProof = createOrderProof({ wireOperationView: target => {
    const view = wireOperationView(target);
    if (![PATHS.commitments, PATHS.commitmentSignature].includes(target.path)) return view;
    return view && { ...view, state: stepState(view, target.jobId) };
  }, retainsCommitmentWork, holdsPayment, retainsOrder, readPaymentState,
    sellerOf: jobId => get(`SELECT seller FROM (${ledgerSources('owners').join(' UNION ALL ')}) WHERE job = ? LIMIT 1`, jobId)?.seller,
    ledgerEnded(jobId, known) {
      const answers = db.prepare("SELECT MAX(state = 'completed') AS complete FROM kit_reservations WHERE jobId = ? GROUP BY operationId").all(jobId);
      if (!answers.length) return false;
      return known && answers.every(row => row.complete === 1);
    },
    hasPurchaseEffect: jobId => Boolean(get(`SELECT 1 FROM peer_effect_jobs m WHERE m.job = ?
      ${admissions() ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = m.job AND a.effect = m.effect)' : ''} LIMIT 1`, jobId)) });
  const terminalForReclamation = jobId => sessionEnded(jobId) && !awaitsFinalCheck(jobId) && deliveredOrUnpaid(jobId) && (jobId === finalCheck || orderEnded(jobId));
  // An unpaid order has no payment step and no recorded payment. A completed, open, ended or unreadable one is no such proof.
  // An unpaid order has no payment step and no recorded payment. An ended step needs the watcher's saved rejections, which the
  // retirement compares again. A completed, open or unreadable step is no such proof.
  const neverPaid = ({ jobId, seller, reports }) => {
    let payment;
    try { payment = wireOperationView({ jobId, seller, path: PAYMENT }); } catch { /* Still read the seller record. */ }
    return holdsPayment(jobId) === false
      && (payment?.state === 'none' || (payment?.state === 'ended' && reports?.view?.state === 'ended'))
      && payment.delivered !== true;
  };
  // No commitment step began, no Agreement is bound and the seller retains no commitment work. Anything unreadable is no such proof.
  const neverCommitted = (jobId, seller) => {
    try {
      return retainsCommitmentWork(jobId) === false && !get('SELECT 1 FROM kit_job_owners WHERE job = ? AND agreement_hash IS NOT NULL', jobId)
        && [PROPOSAL, PATHS.commitments, PATHS.commitmentSignature].every(path => wireOperationView({ jobId, seller, path })?.state === 'none');
    } catch { return false; }
  };
  const purchaseProfileText = (profile) => {
    if (!isTp1WireProfile(profile)) fail('tp1_purchase_profile_mismatch', 500);
    return canonicalize(profile);
  };
  const keptProfileText = (jobId) => get('SELECT profile FROM kit_purchase_profiles WHERE job = ?', jobId)?.profile ?? null;
  // The host and the ledger share this read. Never reconstruct a selector
  // from a payment binding and the seller's current profile.
  const storedProfile = jobId => {
    requireJobId(jobId);
    const text = keptProfileText(jobId);
    if (text === null) return undefined;
    const profile = JSON.parse(text);
    if (purchaseProfileText(profile) !== text) fail('tp1_purchase_profile_mismatch', 500);
    return profile;
  };
  const readSavedRequest = jobId => readSavedRequestFromDb(db, transaction, jobId);
  // Only this order's saved buyer admission distinguishes the two-sided path.
  // An ordinary opening can also have a policy digest, but no buyer admission.
  function orderKind(jobId) {
    try {
      const { saved, admission } = readSavedRequestFromDb(db, db.inTransaction ? read => read() : immediate, jobId);
      if (saved === undefined || admission === undefined) return null;
      if (admission !== null) {
        const { admittedAt, ...expected } = admission;
        const party = get('SELECT buyer FROM kit_job_owners WHERE job = ?', jobId)?.buyer ?? admission.party;
        return admitParticipant(expected, { jobId, role: 'buyer', party }, admittedAt).ok ? 'two-sided' : null;
      }
      // A retained Vet operation still names a two-sided job after its copy was retired.
      const context = get('SELECT record FROM kit_context_admissions WHERE jobId = ?', jobId);
      if (context) {
        const row = JSON.parse(context.record);
        if (row.jobId !== jobId) return null;
        if (row.vetOperationId != null) return saved === null ? 'two-sided' : null;
      }
      return 'ordinary';
    } catch { return null; }
  }
  function provenReports(jobId) {
    const owner = get('SELECT seller FROM kit_job_owners WHERE job = ? AND closed = 1', jobId);
    return owner && retiredReports(db, jobId, owner.seller, !buyerAdmission);
  }
  const paymentCharged = jobId => get('SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ?', jobId, PAYMENT)
    || paymentRecorded(jobId);
  const paymentRecorded = jobId => get('SELECT 1 FROM kit_payment_transactions WHERE jobId = ? UNION ALL SELECT 1 FROM kit_late_payment_reports WHERE jobId = ?', jobId, jobId) && !provenReports(jobId);
  // A refused report proves nothing about payment. Once an ordinary order's session has ended, a charge that was only refused
  // no longer bars the full order proof, which must still show that nothing was paid. It never frees an order by itself.
  const barsUnpaidProof = (jobId, state) => Boolean(paymentCharged(jobId)) && (!TERMINAL_CONTEXT_STATES.has(state) || orderKind(jobId) !== 'ordinary'
    || Boolean(get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ? AND state <> 'refused'", jobId, PAYMENT)) || Boolean(paymentRecorded(jobId)));
  const hasOrderReaders = Boolean(readPaymentState && retainsCommitmentWork && holdsPayment && wireOperationView !== NO_VIEW);
  // Returning unused allocation units on the ordinary path does not close an order.
  // Leave the order proof in force for any payment or archived report.
  const unchargedAllocation = jobId => !buyerAdmission && readPaymentState === null && !paymentCharged(jobId)
    && !get('SELECT 1 FROM kit_unpaid_reports WHERE jobId = ? UNION ALL SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?', jobId, jobId);
  // The operator's own word ends an unpaid ordinary order, once its closure is saved or waits to be. Only the Phase 0 checks remain.
  const endedByOperator = jobId => {
    if (!operatorEndsSessions) return false;
    try {
      return TERMINAL_CONTEXT_STATES.has(closureOf.get(jobId)?.state ?? pending.get(jobId)?.state)
        && orderKind(jobId) === 'ordinary' && holdsPayment(jobId) === false;
    } catch { return false; }
  };
  const finishedOrUnpaid = (jobId, { allowUncharged = false } = {}) => jobId === finalCheck
    || (allowUncharged && (unchargedAllocation(jobId) || (endedByOperator(jobId) && !needsUnits(jobId)))) || releaseProof(jobId)?.units === true;
  const orderEnded = jobId => releaseProof(jobId)?.order === true || (endedByOperator(jobId) && deliveredOrUnpaid(jobId));
  const paymentMayBeOpen = jobId => !orderEnded(jobId);
  // Whether a job without its saved profile is held. An ordinary order needs a sign of payment for that; without one it keeps Phase 0's answer.
  const heldWithoutProfile = jobId => {
    if (orderKind(jobId) !== 'ordinary') return paymentMayBeOpen(jobId);
    if (readPaymentState === null || orderEnded(jobId)) return false;
    try {
      const state = readPaymentState(jobId), unpaid = statesUnpaid(state);
      if (get('SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ?', jobId, PAYMENT)) return true;
      return paymentRecorded(jobId) ? !unpaid : state?.paid === true;
    } catch { return true; }
  };
  function releaseProof(jobId) {
    try {
      const current = db.inTransaction ? writes.get() : null;
      if (current !== proofAt) { proof.clear(); proofAt = current; }
      if (proof.has(jobId)) return proof.get(jobId);
      if (db.inTransaction) proof.set(jobId, null);
      const saved = closureOf.get(jobId)?.state, closed = saved ?? pending.get(jobId)?.state;
      const kind = orderKind(jobId);
      if (kind === null) return null;
      // Completion is sufficient for a terminal ordinary order. Preserve the actual
      // payment view: completion alone cannot attest to delivery or nonpayment.
      if (kind === 'ordinary' && TERMINAL_CONTEXT_STATES.has(closed)) {
        const payment = wireOperationView({ jobId, seller: sellerOf(jobId), path: PAYMENT });
        if (payment?.state === 'completed') {
          if (current !== null && writes.get() !== current) return null;
          const completed = { units: true, order: true, payment };
          if (db.inTransaction) proof.set(jobId, completed);
          return completed;
        }
      }
      const live = finalised.has(jobId) ? 'finalised' : readPort(jobId);
      if (closed != null && closed !== live && live !== 'finalised' && !(closed === 'finalised' && live === null)) return null;
      // A failed admission can commit the observation but roll back the retirement.
      // Only a settled context with no Agreement may use that observation with
      // fresh, independent seller and journal proof that nothing was purchased.
      const contextOnly = saved === 'finalised' && live === null && hasOrderReaders &&
        get(`SELECT 1 FROM kit_context_admissions a JOIN kit_job_owners o ON o.job = a.jobId
          WHERE a.jobId = ? AND a.state = 'settled' AND o.agreement_hash IS NULL`, jobId);
      const retired = live === null && retiredUnpaidOwner(jobId, saved) && reservationLedger.jobRetiredWithin(jobId);
      const before = current ?? (retired ? writes.get() : null);
      const facts = orderProof(jobId, !barsUnpaidProof(jobId, closed ?? live), { requireJournal: Boolean(contextOnly || retired) }), delivered = Boolean(facts?.payment);
      const unpaid = facts?.unpaid === true && (closed == null || closed === live || contextOnly || retired) && deliveredOrUnpaid(jobId);
      // A supplied finalisation needs delivery until the closure is durable. A bare session has no purchase to close.
      const final = live === 'finalised' || (closed === 'finalised' && live === null && (saved === 'finalised' || delivered));
      const allocated = () => keptProfileText(jobId) !== null || Boolean(get('SELECT 1 FROM kit_allocations WHERE jobId = ?', jobId));
      const bare = () => emptyBinding(jobId) && !get(`SELECT 1 FROM (${ledgerSources('owners').join(' UNION ALL ')}) WHERE job = ?`, jobId);
      const finalUnits = final && (delivered || unpaid) && facts !== null && (wireOperationView !== NO_VIEW ||
        ((readPaymentState === null || facts.unpaid === true) && (allocated() || bare())));
      const proven = { units: unpaid || finalUnits,
        order: unpaid || (delivered && TERMINAL_CONTEXT_STATES.has(closed ?? live)), payment: facts?.payment };
      if (before !== null && writes.get() !== before) return null;
      if (db.inTransaction) proof.set(jobId, proven);
      return proven;
    } catch { return null; }
  }
  // The gate checks the same saved profile for paid and uncertain work.
  function countProfileHolds(agent, profileGate, seller, local) {
    const jobs = new Set((agent.durableSessions?.() ?? []).map(session => session.jobId));
    for (const { job } of db.prepare(`SELECT job FROM kit_job_owners UNION SELECT job FROM peer_jobs
      UNION SELECT job FROM kit_purchase_profiles UNION SELECT job FROM kit_saved_requests
      UNION SELECT jobId FROM kit_context_admissions UNION SELECT jobId FROM kit_payment_transactions
      UNION SELECT jobId FROM kit_job_holds UNION SELECT job FROM peer_effect_jobs
      ${admissions() ? 'UNION SELECT job FROM peer_context_admissions' : ''}`).iterate()) jobs.add(job);
    let held = 0;
    for (const jobId of jobs) {
      if (damaged.has(jobId) || finishedOrUnpaid(jobId)) continue;
      try {
        const buyer = db.prepare('SELECT buyer FROM kit_job_owners WHERE job = ?').get(jobId)?.buyer;
        const result = profileGate.verify({ role: 'seller', seller, local, jobId, buyer, ...readSavedRequest(jobId), payment: undefined });
        if (result.ok === true) continue;
      } catch { /* unreadable facts keep new purchases closed */ }
      held++;
    }
    return held;
  }
  const readProfileFacts = (jobId, ports) => readSellerProfileFacts({ jobId, readSavedRequest,
    readPayment: () => readSellerPaymentRecords({ ...ports, jobId,
      commitmentProvenUnsigned: ports.provenUnsignedCommitment ? async id => (await ports.provenUnsignedCommitment(id))?.proven === true : ports.commitmentProvenUnsigned }) });
  // Detached tuples and their later job binding share the admitting transaction.
  const keepPurchaseProfileWithin = (jobId, profile, time = now(), savedRequest = null, admission = null) => {
    if (!db.inTransaction) throw new TypeError('tuple write needs the store transaction');
    requireJobId(jobId); if (!uint(time)) fail('peer_clock_invalid', 503);
    const text = purchaseProfileText(profile), kept = keptProfileText(jobId);
    if (kept !== null && kept !== text) fail('tp1_purchase_profile_mismatch', 500);
    const first = kept === null && savedRequest !== null && !get('SELECT 1 FROM peer_jobs WHERE job = ?', jobId) && !get('SELECT 1 FROM kit_saved_requests WHERE job = ?', jobId);
    const copy = first ? validateSavedRequest(savedRequest) : null;
    if (kept === null) run('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)', jobId, text, time);
    if (copy !== null) run('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)', jobId, Buffer.from(copy.bytes), copy.hash, copy.policyDigest, admission === null ? null : canonicalize(admission), time);
  };
  const preAgreement = p => p.path === CONTEXT || (range !== null && p.path === ENTRY);
  const keepJobWithin = (p, profile, time, savedRequest) => {
    if (preAgreement(p)) return;
    claimJobWithin(p);
    keepPurchaseProfileWithin(p.jobId, profile, time, savedRequest);
    run('INSERT INTO peer_jobs VALUES (?, ?)', p.jobId, canonicalize(requestIdentity(p)));
  };
  // The job an accounted reservation charges, with its owner and whether it holds a context record. It is never an
  // Agreement (no job row or tuple) and never leaves while a reservation references it.
  const holdJobWithin = (p, context) => { claimJobWithin(p); run(`INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(jobId) DO UPDATE SET context = MAX(context, excluded.context)`, p.jobId, p.buyer, p.seller, canonicalize(p.listingPin), context || preAgreement(p) ? 1 : 0); };
  function claimJobWithin(p) {
    run(`INSERT INTO kit_job_owners(job, buyer, seller, pin, agreement_hash) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job) DO UPDATE SET agreement_hash = COALESCE(kit_job_owners.agreement_hash, excluded.agreement_hash)`,
    p.jobId, p.buyer, p.seller, canonicalize(p.listingPin), preAgreement(p) ? null : p.agreementHash);
  }
  function settledContext(p) {
    const saved = get("SELECT record FROM kit_context_admissions WHERE jobId = ? AND state = 'settled'", p.jobId);
    const row = saved && JSON.parse(saved.record);
    return row?.state === 'settled' && row.contextOutcome === 'success' && row.jobId === p.jobId
      && row.buyer === p.buyer && row.seller === p.seller && exact(row.listingPin, p.listingPin)
      && (p.path !== ENTRY || row.contextScopeHash === p.agreementHash)
      && keptProfileText(p.jobId) === canonicalize(p.profile);
  }
  function boundFinal(p) {
    if (!isHash(p.agreementHash) || range.boundAgreementHashOf?.(p.jobId) !== p.agreementHash) return false;
    const agreement = range.transportAgreementOf?.(p.jobId);
    const parties = agreement?.parties, signatures = agreement?.signatures;
    return agreement?.derivedFromPattern === 'rfq' && agreement.jobId === p.jobId && record(agreement.listingRef) && exact(agreement.listingRef, p.listingPin)
      && Array.isArray(parties) && parties.length === 2 && parties[0]?.role === 'buyer' && parties[0].primaryClaim === p.buyer
      && parties[1]?.role === 'seller' && parties[1].primaryClaim === p.seller
      && Array.isArray(signatures) && signatures.length === 2
      && parties.every(({ primaryClaim }) => signatures.some(signature => signature?.party === primaryClaim
        && signature.algorithm === 'ed25519' && isCanonicalEd25519Signature(signature.value)))
      && contentHash(agreement) === p.agreementHash;
  }
  const admissions = () => Boolean(get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'peer_context_admissions'"));
  if (admissions()) db.exec(CONTEXT_EFFECT_INDEX);
  // RESERVATION_LEDGER's sources in this store: the context admission table exists only once a first admission commits.
  const activeK1 = (job, slot) => `SELECT 1 FROM kit_context_admissions k WHERE k.jobId = ${job} AND k.state <> 'aborted' AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = k.jobId AND r.${slot}_retired = 1)`;
  const activeHold = job => `SELECT 1 FROM kit_job_holds h WHERE h.jobId = ${job} AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = h.jobId AND r.job_retired = 1)`;
  const paymentTracked = column => readPaymentState === null ? `EXISTS (SELECT 1 FROM kit_saved_requests s WHERE s.job = ${column})` : '1';
  const ledgerSources = (kind) => {
    const hasAdmissions = kind !== 'buyerUnits' && admissions();
    return RESERVATION_LEDGER[kind].filter(sql => hasAdmissions || !sql.includes('peer_context_admissions')).map(sql =>
    kind === 'jobs' && sql === 'SELECT job FROM peer_jobs' ? `${sql} WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = peer_jobs.job AND r.job_retired = 1)` :
    kind !== 'owners' && sql.includes('peer_context_admissions') ? `${sql} WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = peer_context_admissions.job AND r.${kind === 'jobs' ? 'job' : 'context'}_retired = 1)` :
    kind !== 'owners' && sql.includes('kit_job_holds') ? `${sql}${sql.includes('WHERE') ? ' AND' : ' WHERE'} EXISTS (${activeHold('kit_job_holds.jobId')})` :
    kind !== 'owners' && sql.includes('kit_context_admissions') ? `${sql} WHERE EXISTS (${activeK1('kit_context_admissions.jobId', kind === 'jobs' ? 'job' : 'context')})` : sql);
  };
  // Finish the query before asking for proof. The session reader uses this same connection.
  const ledgerJobs = (kind) => `SELECT job FROM (${ledgerSources(kind).join(' UNION ')})`;
  // A retired owner can supply the durable finalisation only. Both readers
  // still need fresh seller and journal proof of nonpayment.
  function retiredUnpaidOwner(job, closed) {
    return closed === 'finalised' && hasOrderReaders && !barsUnpaidProof(job, closed) &&
      Boolean(get(`SELECT 1 FROM kit_job_owners o WHERE job = ? AND closed = 1
        AND NOT EXISTS (SELECT 1 FROM peer_jobs WHERE job = o.job)
        AND NOT EXISTS (SELECT 1 FROM kit_purchase_profiles WHERE job = o.job)
        AND NOT EXISTS (SELECT 1 FROM kit_saved_requests WHERE job = o.job)`, job));
  }
  function retiredOrderEnded(job, closed) {
    if (get('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?', job)) {
      try {
        const proof = provenReports(job);
        if (proof === false) return false;
        // A Phase 0 line without payment attempts has no refusal reports to replay.
        if ((proof || (proof === null && !buyerAdmission)) && holdsPayment(job) === false) return true;
      } catch { return false; }
    }
    if (retiredUnpaidOwner(job, closed)) {
      const before = writes.get();
      const facts = orderProof(job, true, { requireJournal: true });
      const unpaid = facts?.unpaid === true && deliveredOrUnpaid(job);
      if (before !== writes.get()) return false;
      if (!facts?.payment) return unpaid;
    }
    return orderEnded(job);
  }
  function ledgerCount(kind, jobId) {
    const rows = db.prepare(`SELECT * FROM (
      SELECT job, 0 AS retired, NULL AS closed FROM (${ledgerSources(kind).join(' UNION ')})
      UNION ALL SELECT r.job, 1, c.state
      FROM kit_slot_retirements r LEFT JOIN kit_terminal_closures c ON c.jobId = r.job
      WHERE r.job_retired = 1 AND (${paymentTracked('r.job')}
        OR r.job IN (SELECT job FROM kit_purchase_profiles UNION SELECT jobId FROM kit_payment_transactions)
        OR (c.state <> 'finalised' AND NOT EXISTS (SELECT 1 FROM kit_job_owners WHERE job = r.job AND agreement_hash IS NULL))
        ${kind === 'jobs' ? 'OR r.job IN (SELECT job FROM peer_jobs)' : ''})
      ${kind === 'jobs' ? '' : `AND r.job IN (${RESERVATION_LEDGER.contextRecords.filter(sql => admissions() || !sql.includes('peer_context_admissions')).join(' UNION ')})`}
    )${jobId === undefined ? '' : ' WHERE job = ?'}`).all(...(jobId === undefined ? [] : [jobId]));
    const held = new Set();
    for (const { job, retired, closed } of rows) {
      // The same transaction may already have retired the job before the closure is flushed.
      const state = closed ?? pending.get(job)?.state;
      // Phase 0 counts live sources only. A retired terminal order needs no
      // second session observation, but an actual peer job still occupies a job slot.
      if (retired && TERMINAL_CONTEXT_STATES.has(state) && state !== 'finalised' &&
          !get('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?', job)) {
        const kindOfOrder = orderKind(job);
        if (kindOfOrder === null || (kindOfOrder === 'ordinary' && kind === 'jobs' && get('SELECT 1 FROM peer_jobs WHERE job = ?', job))) held.add(job);
        if (kindOfOrder !== 'two-sided') continue;
      }
      // An aborted start has no settled session to close. Recheck its compensation and journal
      // before accepting that retirement, and still require the order's own proof of nonpayment.
      const unstarted = retired && state == null && closedUnstartedContext(db, job, CONTEXT) && unstartedOnly(db, job, wireOperationView);
      if (!retired || (!TERMINAL_CONTEXT_STATES.has(state) && !unstarted) || !retiredOrderEnded(job, closed)) held.add(job);
    }
    return held.size;
  }
  // Whether the wire's own record holds the request's operation under this request's binding: any attempt, whatever its
  // state. An operation is only {seller, jobId, path}, so a request with another context scope or Agreement hash shares
  // it and the wire would refuse it later; only the binding tells it from a retry. No reader, no view or another binding is no record.
  const wireHoldsWithin = (p, paymentRetry = false) => {
    if (READ_ROUTES.has(p.path)) return false;
    const view = wireOperationView({ seller: p.seller, jobId: p.jobId, path: p.path });
    if (view?.binding !== wireOperationBinding(p)) return false;
    if (view.state !== 'completed') return ['pending', 'ended'].includes(view.state);
    // A new nonce can read the bound answer while the retired order still holds its place.
    return !paymentRetry || (view.delivered === true && reservationLedger.jobRetiredWithin(p.jobId));
  };
  let boundProfile;
  function priorPurchase(jobId, profile = boundProfile) {
    const owner = get(`SELECT buyer, seller, agreement_hash AS agreementHash, operationId, tx FROM kit_job_owners
      JOIN kit_payment_transactions ON job = jobId WHERE job = ? AND agreement_hash IS NOT NULL`, jobId);
    if (!isHash(owner?.tx) || !isHash(owner.agreementHash)) return null;
    const target = { jobId, seller: owner.seller, path: PAYMENT };
    try {
      const view = wireOperationView(target);
      if (owner.operationId !== wireOperationId(target) || !['pending', 'ended', 'completed'].includes(view?.state) || !isHash(view.binding)) return null;
      return !profile || view.binding === wireOperationBinding({ ...owner, profile }) ? { profile: profile ? purchaseProfileText(profile) : null } : null;
    } catch { return null; }
  }
  const retainedReservationCount = (time) => {
    const { where, cutoff } = retainedReservationRead({ nonceWindowMs, nowMs: time });
    return get(`SELECT COUNT(*) AS n FROM kit_reservations WHERE ${where}`, cutoff).n;
  };
  const reservationLedger = Object.freeze({
    recordCountWithin: (time) => retainedReservationCount(time),
    reservationCountedWithin: (key, time) => {
      const { where, cutoff } = retainedReservationRead({ nonceWindowMs, nowMs: time });
      return Boolean(get(`SELECT 1 FROM kit_reservations WHERE key = ? AND ${where}`, key, cutoff));
    },
    buyerUnitsWithin: (buyer, time) => get(`SELECT COUNT(*) AS n FROM (${ledgerSources('buyerUnits').join(' UNION ALL ')})
      WHERE buyer = ? AND at > ?`, buyer, time - nonceWindowMs).n,
    jobHeldWithin: (jobId) => ledgerCount('jobs', jobId) > 0,
    jobCountWithin: () => ledgerCount('jobs'),
    contextHeldWithin: (jobId) => ledgerCount('contextRecords', jobId) > 0,
    contextCountWithin: () => ledgerCount('contextRecords'),
    // A job belongs to the buyer, seller and Listing pin of every record that holds it. A job row also fixes the
    // Agreement, which a context step does not carry (its agreementHash slot is the context scope hash).
    jobConflictWithin: (p) => {
      const binding = get(`SELECT (SELECT agreement_hash FROM kit_job_owners WHERE job = ?) AS agreement_hash,
        (SELECT context FROM peer_jobs WHERE job = ?) AS context`, p.jobId, p.jobId);
      if (range && (range.seller !== p.seller || !exact(range.listingPin, p.listingPin))) return true;
      if (p.path === ENTRY && (!range || !settledContext(p))) return true;
      if (!preAgreement(p) && binding.agreement_hash !== null && binding.agreement_hash !== p.agreementHash) return true;
      if (!preAgreement(p) && binding.context !== null && binding.context !== canonicalize(requestIdentity(p))) return true;
      return db.prepare(`SELECT buyer, seller, pin FROM (${ledgerSources('owners').join(' UNION ALL ')}) WHERE job = ?`)
        .all(p.jobId).some(row => row.buyer !== p.buyer || row.seller !== p.seller || canonicalize(JSON.parse(row.pin)) !== canonicalize(p.listingPin));
    },
    // Whether a request's nonce key is spent: its accounting row, or the line that took the place of its order's rows, keeps it.
    requestKeptWithin: key => get('SELECT key FROM kit_reservations WHERE key = ?', key) !== undefined || lineKeeps(db, key),
    jobRetiredWithin: jobId => Boolean(get('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1', jobId)),
    // The wire's own record reopens a closed owner for an ordinary order only, as in phase 0.
    jobClosedWithin: p => get('SELECT closed FROM kit_job_owners WHERE job = ?', p.jobId)?.closed === 1 && !(wireHoldsWithin(p) && orderKind(p.jobId) === 'ordinary'),
    closedPaymentWithin: (p, exactRetry = false) => {
      if (p.path !== PAYMENT || (!exactRetry && (!reservationLedger.jobClosedWithin(p) || reservationLedger.jobRetiredWithin(p.jobId)))) return null;
      if (!TERMINAL_CONTEXT_STATES.has(closureOf.get(p.jobId)?.state)) return null;
      const view = releaseProof(p.jobId)?.payment;
      return view?.state === 'completed' && view.delivered === true && view.binding === wireOperationBinding(p) ? view : null;
    },
    purchaseWithin: (jobId, profile) => {
      const row = get(`SELECT k.profile FROM peer_jobs j LEFT JOIN kit_purchase_profiles k ON k.job = j.job WHERE j.job = ?
      UNION ALL SELECT p.profile FROM kit_job_owners o JOIN kit_purchase_profiles p USING(job) WHERE o.job = ? AND o.agreement_hash IS NOT NULL
      AND (o.closed = 1 OR EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = o.job AND r.job_retired = 1))`, jobId, jobId);
      return row?.profile != null ? row : priorPurchase(jobId, profile) ?? row;
    },
    continuesWithin: (p, tx) => reservationLedger.purchaseWithin(p.jobId) && (READ_ROUTES.has(p.path) || [PATHS.bundleRequest, PATHS.bundleCountersignature].includes(p.path) ||
      (p.path === PAYMENT && get('SELECT 1 FROM kit_payment_transactions WHERE jobId = ? AND tx = ? AND operationId = ?', p.jobId, tx, wireOperationId(p)) && wireHoldsWithin(p, true))) && !orderEnded(p.jobId),
    // A terminal session refuses a fresh proposal or context start; an operation already reserved is a retry, which
    // still reaches the wire for its recover or completed answer. A retry is a row of the operation the wire answered
    // (new, recover, completed) or, still `reserving`, one the wire's own record holds (an attempt, not a nonce key
    // alone: after a crash before publication, or a refusal whose write failed, the wire would answer `new`), and in
    // both cases the wire's record carries this request's binding (another context scope or Agreement hash is a fresh start).
    // With no reader, no record or another binding, the request is refused.
    terminalStartWithin: (p, operationId) => (p.path === PROPOSAL || p.path === CONTEXT) && TERMINAL_CONTEXT_STATES.has(readSessionStateWithin(p.jobId)) &&
      !(get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND operationId = ? AND state IN ('new', 'recover', 'completed', 'reserving')", p.jobId, operationId) && wireHoldsWithin(p)),
    // A retired purchase still owns its payment. Require its closed binding and tuple, no job row, and a known wire state.
    retiredPaymentWithin: p => {
      if (!reservationLedger.jobRetiredWithin(p.jobId) || get('SELECT 1 FROM peer_jobs WHERE job = ?', p.jobId) ||
          !get('SELECT 1 FROM kit_job_owners WHERE job = ? AND closed = 1 AND agreement_hash = ?', p.jobId, p.agreementHash) ||
          keptProfileText(p.jobId) !== canonicalize(p.profile)) return false;
      const view = wireOperationView({ seller: p.seller, jobId: p.jobId, path: PAYMENT });
      return view?.state === 'none' || (['pending', 'ended'].includes(view?.state) && view.binding === wireOperationBinding(p));
    },
    retiredReplayWithin: (p, operationId) => {
      if (READ_ROUTES.has(p.path)) return false;
      if (!get('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1', p.jobId)) return false;
      let completed;
      try { completed = lineCompleted(db, p.jobId, operationId); }
      catch (error) {
        if (error.unreadableJob === p.jobId) fail('peer_reconciliation_conflict', 503);
        throw error;
      }
      // A completed row is durable proof; checked.reserve still verifies the request's binding before replay.
      if (completed || get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND operationId = ? AND state = 'completed'", p.jobId, operationId)) return true;
      const view = wireOperationView({ seller: p.seller, jobId: p.jobId, path: p.path });
      return view?.state === 'completed' && view.binding === wireOperationBinding(p);
    },
    // Only the first proposal, the first payment and a context start make a job; any other route needs its job row.
    unknownJobWithin: (p) => {
      if (preAgreement(p) || reservationLedger.purchaseWithin(p.jobId)) return false;
      if (!range) return p.path !== PROPOSAL && p.path !== PAYMENT;
      return p.path !== PATHS.commitments || !settledContext(p) || !boundFinal(p);
    },
  });
  // An effect with no job binding conservatively prevents job-row reclamation.
  transaction(() => {
    if (admissions()) run('INSERT OR IGNORE INTO peer_effect_jobs SELECT effect, job FROM peer_context_admissions');
  });
  function emptyBinding(job) {
    if (get('SELECT 1 FROM peer_effect_jobs WHERE job = ?', job) ||
        (admissions() && get('SELECT 1 FROM peer_context_admissions WHERE job = ?', job))) return false;
    if (get(`SELECT 1 FROM kit_job_owners WHERE job = ? UNION ALL SELECT 1 FROM kit_saved_requests WHERE job = ?
      UNION ALL SELECT 1 FROM kit_payment_transactions WHERE jobId = ? UNION ALL SELECT 1 FROM kit_reservations WHERE jobId = ?
      UNION ALL SELECT 1 FROM kit_job_holds WHERE jobId = ? UNION ALL SELECT 1 FROM kit_context_admissions WHERE jobId = ?`, job, job, job, job, job, job)) return false;
    return keptProfileText(job) === null;
  }
  // `skip` holds jobs another plan already frees, so one job never counts as leaving twice.
  function reclaimableJobs(needed, jobId, time, skip = new Set()) {
    if (!needed || get('SELECT 1 FROM peer_effects e WHERE NOT EXISTS (SELECT 1 FROM peer_effect_jobs m WHERE m.effect = e.effect) LIMIT 1')) return [];
    const hasAdmissions = admissions();
    const jobs = [];
    for (const { job } of db.prepare(`SELECT j.job FROM peer_jobs j WHERE
      ${jobId === undefined ? '' : 'j.job = ? AND '}
      NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = j.job AND r.job_retired = 1 AND ${paymentTracked('r.job')})
      AND NOT EXISTS (SELECT 1 FROM peer_effect_jobs m WHERE m.job = j.job)
      AND NOT EXISTS (${activeHold('j.job')})
      AND NOT EXISTS (${activeK1('j.job', 'job')})
      ${hasAdmissions ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = j.job)' : ''}
      `).iterate(...(jobId === undefined ? [] : [jobId]))) {
      if (!skip.has(job) && (emptyBinding(job) || terminalForReclamation(job))) jobs.push(job);
      if (jobs.length === needed) break;
    }
    if (time === undefined || jobs.length === needed) return jobs;
    // Complete terminal jobs, admission-only ones included, retire only after the context retention window.
    // Active accounted holds and admission holders fence reclamation.
    for (const { job } of db.prepare(`SELECT job FROM (SELECT job FROM peer_jobs${hasAdmissions ? ' UNION SELECT job FROM peer_context_admissions' : ''}) j
      WHERE (EXISTS (SELECT 1 FROM peer_jobs p WHERE p.job = j.job AND NOT ${paymentTracked('p.job')})
        OR NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = j.job AND r.job_retired = 1))
      AND NOT EXISTS (${activeHold('j.job')})
      AND NOT EXISTS (${activeK1('j.job', 'job')}) AND NOT EXISTS (
      SELECT 1 FROM peer_effect_jobs m LEFT JOIN peer_effects e ON e.effect = m.effect WHERE m.job = j.job
      AND (e.state IS NULL OR e.state <> 'complete'))
      ${hasAdmissions ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = j.job AND a.admitted_at > ?)' : ''}`)
      .iterate(...(hasAdmissions ? [time - CHALLENGE_RATE_WINDOW_MS] : []))) {
      if (!jobs.includes(job) && !skip.has(job) && terminalForReclamation(job)) jobs.push(job);
      if (jobs.length === needed) break;
    }
    return jobs;
  }
  // Plan reclamation with reads only. Full-capacity refusals must execute no
  // mutations, even ones a transaction could roll back. Only terminal context
  // slots may retire; unresolved effects and live requests fence retirement.
  function reclaimableContexts(time, count) {
    if (!admissions()) return [];
    count ??= reservationLedger.contextCountWithin();
    const needed = Math.max(0, count - maxContextRecords + 1);
    if (!needed) return [];
    const rows = [];
    for (const row of db.prepare(`SELECT a.job, a.effect FROM peer_context_admissions a
      JOIN peer_effects e ON e.effect = a.effect WHERE a.admitted_at <= ? AND e.state = 'complete'
      AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = a.job AND r.context_retired = 1)
      AND NOT EXISTS (${activeHold('a.job')})
      AND NOT EXISTS (${activeK1('a.job', 'context')})`).iterate(time - CHALLENGE_RATE_WINDOW_MS)) {
      if (terminalForReclamation(row.job)) rows.push(row);
      if (rows.length === needed) break;
    }
    return rows;
  }
  const dropPurchase = (job, reclaimPeer = false) => {
    run('DELETE FROM kit_payment_requests WHERE key IN (SELECT key FROM kit_reservations WHERE jobId = ?)', job);
    const tracked = readPaymentState !== null || get('SELECT 1 FROM kit_saved_requests WHERE job = ?', job);
    if (!tracked && !reclaimPeer && get('SELECT 1 FROM peer_jobs WHERE job = ?', job)) return;
    let keep = true;
    try { keep = keepsPurchase(job) !== false; } catch { /* retain the late payment tuple */ }
    if (!keep && keptProfileText(job) !== null && run('DELETE FROM kit_purchase_profiles WHERE job = ?', job).changes !== 1) return;
    if (!keep) run('DELETE FROM kit_saved_requests WHERE job = ?', job);
    if (tracked || reclaimPeer) run('DELETE FROM peer_jobs WHERE job = ?', job);
  };
  const unretiredJobs = (time, jobId) => db.prepare(`SELECT job FROM (SELECT jobId AS job FROM kit_context_admissions WHERE state = 'settled' AND admittedAt <= ? UNION SELECT jobId AS job FROM kit_job_holds) candidates
      WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = candidates.job AND r.job_retired = 1 AND r.context_retired = 1)${jobId === undefined ? '' : ' AND job = ?'}`)
    .all(time - CHALLENGE_RATE_WINDOW_MS, ...(jobId === undefined ? [] : [jobId])).map(row => row.job);
  // One order in one transaction: its place, units, rows and line change together once the final check answers true. Any other answer, or an
  // error, rolls all of it back. Returns true, false for an order that stays held, or undefined for one that is not due yet.
  function retireUnpaidOrder(job, time) {
    return immediate(() => {
      let order, unpaid = false;
      try { order = lineFor(job); unpaid = order?.jobId === job && neverPaid(order); } catch { /* An unreadable order stays held. */ }
      finalCheck = unpaid ? job : null;
      // The release is provisional until the exact reports and retained line
      // have both been rechecked. A failed proof rolls back the allocation too.
      try {
        retireSlotsWithin(time, job, { capacity: true, jobs: [] });
        if (!reservationLedger.jobRetiredWithin(job)) return undefined;
        const finish = unpaid ? closeUnpaidOrderWithin({ db, inspect: wireOperationView }, order, () => releaseWithin(job)) : null;
        return finish !== null && finish(retainedReservationRead({ nonceWindowMs, nowMs: time })) === true;
      } finally { finalCheck = null; }
    }, returned => returned !== true);
  }
  // Retires every ended order that is due: unpaid orders one by one, then the others together. An order that stays held neither stops nor
  // rolls back another, and a storage error leaves only after every order has had its turn.
  function retireProvenOrders(time, jobId) {
    const faults = [];
    if (lineFor !== null && uint(time)) for (const job of unretiredJobs(time, jobId).filter(awaitsFinalCheck)) {
      try {
        // The ended session is an observation of its own: its closure is saved before the order's transaction begins.
        const returned = sessionEnded(job) ? retireUnpaidOrder(job, time) : undefined;
        if (returned === true) waiting.delete(job); else if (returned === false) reportHeld(job);
      } catch (error) { reportHeld(job); faults.push(error); }
    }
    return faults;
  }
  function retireSlots(time, jobId, plan) {
    const faults = retireProvenOrders(time, jobId);
    transaction(() => retireSlotsWithin(time, jobId, plan));
    if (faults.length > 0) throw faults[0];
  }
  function retireSlotsWithin(time, jobId, plan) {
    if (!db.inTransaction) throw new TypeError('slot retirement needs the store transaction');
    if (!uint(time)) fail('peer_clock_invalid', 503); if (jobId !== undefined) requireJobId(jobId);
    for (const { job } of db.prepare(`SELECT job FROM kit_slot_retirements r WHERE job_retired = 1
      AND (EXISTS (SELECT 1 FROM kit_saved_requests s WHERE s.job = r.job)
        OR EXISTS (SELECT 1 FROM kit_payment_requests JOIN kit_reservations USING(key) WHERE jobId = r.job)
        ${readPaymentState === null ? '' : 'OR EXISTS (SELECT 1 FROM kit_purchase_profiles p WHERE p.job = r.job) OR EXISTS (SELECT 1 FROM peer_jobs j WHERE j.job = r.job)'})
      ${jobId === undefined ? '' : 'AND job = ?'}`).all(...(jobId === undefined ? [] : [jobId]))) if (terminalForReclamation(job)) dropPurchase(job);
    // A job retired here gives its row back in the same transaction, whatever the caller planned.
    const retired = new Set();
    for (const job of unretiredJobs(time, jobId)) {
      if (get("SELECT 1 FROM kit_context_admissions WHERE jobId = ? AND (state NOT IN ('settled', 'aborted') OR admittedAt > ?)", job, time - CHALLENGE_RATE_WINDOW_MS) ||
          get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND (state NOT IN ('new', 'recover', 'completed', 'refused', 'reserving') OR at > ? OR (route = ? AND at > ?))", job, time - nonceWindowMs, CONTEXT, time - CHALLENGE_RATE_WINDOW_MS) ||
          !unstartedOnly(db, job, wireOperationView) ||
          db.prepare("SELECT route, MIN(state IN ('refused', 'reserving')) AS refused FROM kit_reservations WHERE jobId = ? GROUP BY route HAVING MAX(state = 'completed') = 0").all(job).some(({ route, refused }) => {
            if (READ_ROUTES.has(route)) return false;
            try {
              const view = wireOperationView({ jobId: job, seller: get('SELECT seller FROM kit_job_holds WHERE jobId = ?', job).seller, path: route }), state = view?.state;
              if (route === PAYMENT && state === 'ended' && view.delivered === true) return false;
              return !(state === 'completed' || (state === 'ended' && retainsUnfinishedWork({ jobId: job, path: route }) === false) || (state === 'none' && refused));
            } catch { return true; }
          }) ||
          get("SELECT 1 FROM peer_effect_jobs m LEFT JOIN peer_effects e ON e.effect = m.effect WHERE m.job = ? AND e.state IS NULL", job) ||
          get("SELECT 1 FROM peer_effects e LEFT JOIN peer_effect_jobs m ON m.effect = e.effect WHERE m.effect IS NULL OR (m.job = ? AND e.state <> 'complete')", job) ||
          (admissions() && get('SELECT 1 FROM peer_context_admissions WHERE job = ? AND admitted_at > ?', job, time - CHALLENGE_RATE_WINDOW_MS)) ||
          (!terminalForReclamation(job) && (awaitsFinalCheck(job) || !closedUnstartedContext(db, job, CONTEXT)))) continue;
      run('INSERT INTO kit_slot_retirements(job, job_retired, context_retired) VALUES (?, 1, 1) ON CONFLICT(job) DO UPDATE SET job_retired = 1, context_retired = 1', job);
      run('UPDATE kit_job_owners SET closed = 1 WHERE job = ?', job);
      if (get('SELECT 1 FROM peer_jobs WHERE job = ?', job)) retired.add(job);
      else dropPurchase(job);
    }
    const contexts = (plan?.contexts?.filter(row => terminalForReclamation(row.job)) ?? reclaimableContexts(time, plan?.capacity ? undefined : Number.MAX_SAFE_INTEGER)).filter(row => jobId === undefined || row.job === jobId);
    const freed = new Set([...retired, ...contexts.filter(row => reservationLedger.jobHeldWithin(row.job) && !get('SELECT 1 FROM peer_jobs WHERE job = ?', row.job)).map(row => row.job)]);
    const reclaimed = (plan?.jobs?.filter(job => terminalForReclamation(job) || emptyBinding(job)) ?? reclaimableJobs(plan?.capacity ? Math.max(0, reservationLedger.jobCountWithin() - freed.size - maxJobs + 1) : Number.MAX_SAFE_INTEGER, jobId, time, freed)).filter(job => jobId === undefined || job === jobId);
    const jobs = [...new Set([...retired, ...reclaimed])];
    for (const job of new Set([...jobs, ...contexts.map(row => row.job)])) {
      const owner = get(`SELECT buyer, seller, pin FROM (${ledgerSources('owners').join(' UNION ALL ')}) WHERE job = ? LIMIT 1`, job);
      const contextRetired = Number(Boolean(contexts.some(row => row.job === job) ||
        (jobs.includes(job) && admissions() && get('SELECT 1 FROM peer_context_admissions WHERE job = ?', job))));
      const closed = Number(Boolean(contextRetired || get('SELECT 1 FROM peer_effect_jobs WHERE job = ?', job)));
      if (owner) run(`INSERT INTO kit_slot_retirements(job, job_retired, context_retired, owner) VALUES (?, ?, ?, ?)
        ON CONFLICT(job) DO UPDATE SET job_retired = MAX(job_retired, excluded.job_retired), context_retired = MAX(context_retired, excluded.context_retired), owner = excluded.owner`,
      job, closed, contextRetired, canonicalize({ buyer: owner.buyer, seller: owner.seller, listingPin: JSON.parse(owner.pin) }));
      if (contextRetired && !jobs.includes(job)) dropPurchase(job);
    }
    for (const job of jobs) dropPurchase(job, true);
  }
  function reserveAdmissionWithin(input, time) {
    const p = { ...input, path: CONTEXT };
    if (reservationLedger.jobConflictWithin(p)) fail('peer_job_conflict', 409);
    retireSlotsWithin(time);
    if (reservationLedger.jobRetiredWithin(p.jobId) || get('SELECT closed FROM kit_job_owners WHERE job = ?', p.jobId)?.closed === 1 ||
        get('SELECT 1 FROM kit_context_admissions WHERE jobId = ?', p.jobId) ||
        (admissions() && get('SELECT 1 FROM peer_context_admissions WHERE job = ?', p.jobId))) fail('context_job_closed', 409);
    if (!reservationLedger.jobHeldWithin(p.jobId) && reservationLedger.jobCountWithin() >= maxJobs) fail('peer_job_capacity', 503);
    if (!reservationLedger.contextHeldWithin(p.jobId) && reservationLedger.contextCountWithin() >= maxContextRecords) fail('peer_context_capacity', 503);
    claimJobWithin(p);
  }
  const startsIn = (table, column, since, buyer) => get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} > ?${buyer === undefined ? '' : ' AND buyer = ?'}`, since, ...(buyer === undefined ? [] : [buyer])).n;
  const starts = (since, buyer) => (admissions() ? startsIn('peer_context_admissions', 'admitted_at', since, buyer) : 0) + startsIn('kit_context_admissions', 'admittedAt', since, buyer);
  // The ledger's unpaid-start counts over the union of this journal's admission records and the K1 admission rows (SA-5):
  // a start counts once admitted, compensated ones included; an intent that never admitted has no `admittedAt`.
  function admissionCounts({ jobId } = {}) {
    const time = now(), since = time - CHALLENGE_RATE_WINDOW_MS, contextCount = reservationLedger.contextCountWithin();
    return { contextRecords: jobId !== undefined && reservationLedger.contextHeldWithin(jobId) ? 0 : contextCount,
      starts: starts(since), buyerStarts: buyer => starts(since, buyer) };
  }
  const { maxStartsPerHour, maxStartsPerBuyerPerHour } = contextStartLimits;
  const ledger = createSellerChallengeLedger({ db, transaction, now, generation, ready, stopped, sessionState: contextSessionState, admissionCounts: input => {
      retireSlotsWithin(now(), undefined, { capacity: true, jobs: [] }); return admissionCounts(input);
    },
    limits: { maxChallenges, maxContextRecords, maxPerHour: maxStartsPerHour, maxPerBuyerPerHour: maxStartsPerBuyerPerHour, maxStartsPerHour, maxStartsPerBuyerPerHour }, purchaseProfile: storedProfile });
  // The routes hold a whole request; the ledger keeps its job and buyer. Without a delegation to check
  // (this store's own callers), the final liveness check is a no-op: the context route passes its own. `onIssueWithin` goes to the
  // ledger unchanged, to run inside its issue transaction.
  const challenges = Object.freeze({ ...ledger, purchaseProfile: storedProfile,
    issue: (request, challengeScopeHash, authorization = NO_DELEGATION, onIssueWithin, jobDeadline = null) => {
      // The challenge ledger runs its capacity read inside its own transaction.
      if (lineFor && !db.inTransaction) {
        const faults = retireProvenOrders(now());
        if (faults.length) throw faults[0];
      }
      return ledger.issue({ jobId: request?.jobId, buyer: request?.buyer }, challengeScopeHash, authorization, onIssueWithin, jobDeadline);
    } });
  // Profiles retain purchase identity without holding an execution slot.
  const retainedJobs = () => ledgerJobs('jobs');
  const reservationAccounting = createReservationAccounting({
    store: { get, run, transaction, ledger: reservationLedger, orderKind, holdJobWithin, keepJobWithin, retireSlotsWithin },
    now, limits: { maxRecords, maxJobs, maxContextRecords, maxNoncesPerBuyerPerWindow },
    contextRecords: contextRecords ?? (() => admissionCounts().contextRecords),
  });
  bindPaymentAttempts(reservationAccounting, db, dirname(parent));
  const network = rememberNetwork();
  const store = {
    reservationAccounting,
    readSavedRequest,
    challenges,
    // A marker alone is insufficient while any transport source still holds the job.
    jobSlotReleased: jobId => reservationLedger.jobRetiredWithin(jobId) && !reservationLedger.jobHeldWithin(jobId),
    bind({ seller, listingPin, kind = 'fixed', transportAgreementOf, boundAgreementHashOf }, profile) {
      network.assertWrite();
      if (kind !== 'fixed' && kind !== 'rfq') throw new TypeError('unsupported purchase kind');
      const config = canonicalize(stampEvidence({ storeVersion: STORE_VERSION, seller, listingPin, ...(kind === 'rfq' ? { kind } : {}) }));
      transaction(() => {
        const stored = get('SELECT value FROM peer_meta WHERE key = ?', 'config');
        if (stored && stored.value !== config) throw new Error('transport store belongs to another seller, Listing or schema');
        if (!stored) run('INSERT INTO peer_meta VALUES (?, ?)', 'config', config);
      });
      boundProfile = profile;
      if (kind === 'rfq') range = { seller, listingPin: structuredClone(listingPin), transportAgreementOf, boundAgreementHashOf };
    },
    // The TP-1 tuple kept for a job, or null when none was kept.
    purchaseProfile(jobId) {
      requireJobId(jobId);
      let text = keptProfileText(jobId);
      if (text === null && readPaymentState !== null && boundProfile) {
        try { if (!orderEnded(jobId)) text = priorPurchase(jobId)?.profile ?? null; } catch { return null; }
      }
      return text === null ? null : JSON.parse(text);
    },
    // Whether the job's seller context session has ended; it reads only the session reader (through the observation adapter), so it holds whichever tables accounted the job. An
    // unreadable source is never "not terminal": a throw, a thenable or a non-null non-string answer is refused
    // `session_admission_unavailable` 503 with its cause, and only an explicit null reads as no session.
    sessionTerminal(jobId) {
      requireJobId(jobId);
      return TERMINAL_CONTEXT_STATES.has(contextSessionState({ jobId }));
    },
    /** Classify a policy hold's exact job/effect at startup without changing the journal.
     * Returns absent, complete, pending, uncertain or retry; throws on invalid or inconsistent bindings. */
    contextHoldState({ jobId, effect }) {
      requireJobId(jobId);
      if (!isHash(effect)) fail('peer_context_reconciliation_conflict', 503);
      return transaction(() => {
        const saved = get('SELECT state, status, response FROM peer_effects WHERE effect = ?', effect);
        const mapped = get('SELECT job FROM peer_effect_jobs WHERE effect = ?', effect);
        const admission = admissions() ? get('SELECT effect FROM peer_context_admissions WHERE job = ?', jobId) : null;
        const other = admissions() ? get('SELECT job FROM peer_context_admissions WHERE effect = ? AND job <> ? LIMIT 1', effect, jobId) : null;
        if (!saved && !mapped && admission?.effect !== effect && !other) return 'absent';
        if (!saved || mapped?.job !== jobId || admission?.effect !== effect || other
            || !['complete', 'pending', 'uncertain', 'retry'].includes(saved.state)
            || (saved.state === 'complete' && (!uint(saved.status) || saved.status < 200 || saved.status >= 500
              || typeof saved.response !== 'string' || Buffer.byteLength(saved.response) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes))) {
          fail('peer_context_reconciliation_conflict', 503);
        }
        return saved.state;
      }, true);
    },
    close: () => db.close(),
  };
  const slotReleasedForReplay = jobId => readPaymentState === null
    ? reservationLedger.jobRetiredWithin(jobId) && !get('SELECT 1 FROM peer_jobs WHERE job = ?', jobId)
    : store.jobSlotReleased(jobId);
  storeInternals.set(store, Object.freeze({ get kind() { return range ? 'rfq' : 'fixed'; }, finishedOrUnpaid, paymentMayBeOpen, heldWithoutProfile, orderKind, slotReleasedForReplay, readSavedRequest, readProfileFacts, countProfileHolds, buyerAdmission, db, transaction, challenges, admissionCounts, keepPurchaseProfileWithin, reserveAdmissionWithin, retireSlotsWithin, retireSlots, closeUnpaidOrder, retainedReservationCount, limits: Object.freeze({ maxContextRecords, maxStartsPerHour, maxStartsPerBuyerPerHour }),
    terminalSession, sessionState: contextSessionState, bindTerminalCleanup, flushTerminalObservations,
    // A failed start has no watcher proof, so only an absent payment can release it.
    neverPaid: (jobId, seller) => neverPaid({ jobId, seller }), neverCommitted, delegatedKeys }));
  return store;
}

/**
 * The one SQLite owner behind a store that `createSellerTransportStore` returned: `{ db, transaction, challenges, admissionCounts, keepPurchaseProfileWithin, reserveAdmissionWithin, retireSlotsWithin, retireSlots, closeUnpaidOrder, retainedReservationCount, limits,
 * finishedOrUnpaid, paymentMayBeOpen, heldWithoutProfile, orderKind, slotReleasedForReplay, readSavedRequest, readProfileFacts, countProfileHolds, buyerAdmission, terminalSession, sessionState, bindTerminalCleanup, flushTerminalObservations, neverPaid, delegatedKeys }`. `neverPaid(jobId, seller)` requires
 * both an absent payment operation and no recorded payment. `delegatedKeys` says whether the store has the delegated session key tables, `limits` are the context-record and unpaid-start
 * limits the ledger enforces at issue. `sessionState({ jobId }, source)` is the one observation adapter: it answers a job's closure, else the
 * port's synchronous DACS-5 name or null, and keeps a terminal name (the closure and the capacity's release) with the work that saw it or,
 * when that work is refused, fails or rolls back, in a transaction of its own before the answer leaves. `terminalSession(jobId)` is the
 * synchronous check for purchase work: `{ terminal, state }`, with the closure committed before a terminal answer; it throws a
 * TypeError inside a transaction and the persistence error when a closure cannot be written. `flushTerminalObservations()` commits the
 * observations a failed write left pending. `bindTerminalCleanup(fn)` is called once, by the purchase capacity; the adapter throws a
 * TypeError until then. `closeUnpaidOrder(read)` binds the reader `(jobId) => ({ jobId, seller, proof, proven })` of proven unpaid orders.
 * `retireSlots(time)` runs outside a transaction. It gives back their places, each in a transaction of its own, and then runs
 * `retireSlotsWithin`, which leaves these orders alone.
 * For the seller's own admission modules, which run their reads and writes in that store's immediate transactions; it is not a
 * public export and grants no wire or lease authority. Throws a TypeError for anything else.
 */
export function sellerStoreInternals(store) {
  const internals = typeof store === 'object' && store !== null ? storeInternals.get(store) : undefined;
  if (internals === undefined) throw new TypeError('sellerStoreInternals needs a store from createSellerTransportStore');
  return internals;
}
