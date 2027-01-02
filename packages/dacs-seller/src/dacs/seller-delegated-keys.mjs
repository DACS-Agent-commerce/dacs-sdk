// The self-hosted seller's custody of the Ed25519 session keys a buyer's wallet delegates to. Each job has at most one key: a
// random 32-byte seed sealed with AES-256-GCM under the seller-supplied 32-byte encryption key, in a row of the host's private
// transport store, under its state lock. Only the key's claim leaves this module; no seed, key or signer does.
// Every write and every signature runs under the host's lease: the host holds its state lock, has not begun to close and sees no
// KILL or stop request. Reads stay available under KILL and refuse only once the host begins to close or the lock is lost.
// The sweep keeps every key and records one report per job. Reservations reclaim expired two-sided sessions only when their begin
// is at least three hours old and the job has never had a challenge.
// Over that custody's handle, `sellerSessionStore` keeps the session routes' request-ID answer rows, the begin row that holds a
// job, the single use of each bootstrap challenge nonce, and a bounded number of short-lived refusal rows. `sellerCapabilityStore`
// (in seller-delegated-capabilities.mjs) mints the identity route's capability over the same rows.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, isWirePayload, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { addressForClaim, claimForAddress, decodeSignature } from './demos-claims.mjs';
import { twoSidedChallenge } from './seller-challenge-ledger.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import { deepFreeze } from '../util/plain-values.mjs';
import { rangeChallengeFits, scopedRowReader } from './seller-range-rows.mjs';
import { rangeEndAllowed } from './seller-range-scope.mjs';
import { SELLER_RFQ_CHALLENGE_SCOPE_KEYS, SELLER_CONTEXT_SCOPE_KEYS, SellerTransportError, sellerContextScopeHash, sellerStoreInternals } from './seller-transport-auth.mjs';

const ENCRYPTION_KEY_BYTES = 32;
const SEED_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT_VERSION = 1;
const SEED_LABEL = 'session-seed';
// Rows per sweep transaction and per reports page.
const PAGE_SIZE = 100;
// The largest value `seal` takes and the longest DDL `registerSchema` takes.
const MAX_SEALED_BYTES = 8192;
const LABEL = /^[a-z0-9-]{1,64}$/;
const CLAIM_PREFIX = 'did:demos:agent:';
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PROOF_UNAVAILABLE = 'seller_session_retirement_proof_unavailable';
const RETIREMENT_FAILED = 'seller_session_retirement_failed';
const BEGIN_KEYS = ['jobId', 'buyer', 'listingPin', 'expiresAt'];
const SIGN_KEYS = ['jobId', 'request', 'generation', 'lease'];
const META_KEYS = ['label', 'jobId', 'version'];

const refuse = (code, status) => { throw new SellerTransportError(code, status); };
const requestInvalid = () => refuse('seller_session_request_invalid', 400);
const rowInvalid = () => refuse('seller_session_row_invalid', 503);
const hostStopped = () => refuse('seller_stopped', 503);
const uint = (value) => Number.isSafeInteger(value) && value >= 0;
const isPlainObject = (value) => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isMeta = (meta) => exactKeys(meta, META_KEYS) && typeof meta.label === 'string' && LABEL.test(meta.label) && isCanonicalJobId(meta.jobId);
const isClaim = (claim) => { try { return claimForAddress(addressForClaim(claim)) === claim; } catch { return false; } };

// The caller's `delegatedSessions` object, mapped to whether the host's copy of its key has been zero-filled.
const copies = new WeakMap();
// The host lease `openDelegatedCustody` made, mapped to what its handles are built from and the handle built for each key store.
const leases = new WeakMap();

/**
 * Checks the host option `delegatedSessions`: it must be a plain object with exactly `encryptionKey`, a Uint8Array of 32 bytes.
 * Returns that array, unchanged and uncopied. Throws a TypeError of code `seller_session_key_invalid`, naming no bytes, for any
 * other value.
 */
export function validateDelegatedSessions(delegatedSessions) {
  const key = exactKeys(delegatedSessions, ['encryptionKey']) ? delegatedSessions.encryptionKey : undefined;
  if (!(key instanceof Uint8Array) || key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw Object.assign(new TypeError('delegatedSessions must be { encryptionKey } with a Uint8Array of exactly 32 bytes'), { code: 'seller_session_key_invalid' });
  }
  return key;
}

/**
 * Checks the host option `delegatedSessions` and copies its key. Returns a frozen `{ bytes, zero() }`: `bytes` is the host's own
 * copy and `zero()` fills it with zeros. Throws what `validateDelegatedSessions` throws, copying nothing.
 */
export function copyDelegatedKey(delegatedSessions) {
  const key = validateDelegatedSessions(delegatedSessions);
  const bytes = Uint8Array.from(key), copy = { zeroed: false };
  copies.set(delegatedSessions, copy);
  return Object.freeze({ bytes, zero: () => { bytes.fill(0); copy.zeroed = true; } });
}

/**
 * Returns a frozen `{ keyCopyZeroed() }` for the `delegatedSessions` object a host was started with: true once the host's copy
 * of its key was zero-filled, false while it is in use or when no copy was made. It reports a boolean only and never throws.
 */
export function sellerDelegatedKeyProbe(delegatedSessions) {
  const copy = delegatedSessions !== null && typeof delegatedSessions === 'object' ? copies.get(delegatedSessions) : undefined;
  return Object.freeze({ keyCopyZeroed: () => copy?.zeroed === true });
}

const associatedData = ({ label, jobId, version }) => Buffer.from(canonicalize({ label, jobId, version }), 'utf8');
// AES-256-GCM with a fresh 12-byte nonce; the 16-byte tag follows the ciphertext.
function sealWith(key, plaintext, meta) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(meta));
  return { ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]), nonce };
}
// The plaintext of a sealed value, or `seller_session_row_invalid` with no cause for any value that does not authenticate.
function openWith(key, { ciphertext, nonce }, meta) {
  if (meta.version !== FORMAT_VERSION || nonce.byteLength !== NONCE_BYTES || ciphertext.byteLength < TAG_BYTES) rowInvalid();
  let head = null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(meta));
    decipher.setAuthTag(ciphertext.subarray(ciphertext.byteLength - TAG_BYTES));
    head = decipher.update(ciphertext.subarray(0, ciphertext.byteLength - TAG_BYTES));
    return Buffer.concat([head, decipher.final()]);
  } catch {
    return rowInvalid();
  } finally { head?.fill(0); }
}

function privateKeyOf(seed) {
  const pkcs8 = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  try { return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }); } finally { pkcs8.fill(0); }
}
const claimOf = (privateKey) => `${CLAIM_PREFIX}${createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')}`;

// A row's decrypted seed, which the caller zero-fills; `seller_session_row_invalid` unless it opens and derives the row's claim.
function openSeed(key, row) {
  const seed = openWith(key, row, { label: SEED_LABEL, jobId: row.jobId, version: row.version });
  try {
    if (seed.byteLength !== SEED_BYTES || claimOf(privateKeyOf(seed)) !== row.claim) rowInvalid();
    return seed;
  } catch (error) { seed.fill(0); throw error; }
}
function opens(key, row) {
  try { openSeed(key, row).fill(0); return true; } catch (error) {
    if (error instanceof SellerTransportError && error.code === 'seller_session_row_invalid') return false;
    throw error;
  }
}

const rowView = (row) => deepFreeze({ claim: row.claim, scope: { jobId: row.jobId, buyer: row.buyer, seller: row.seller, listingPin: JSON.parse(row.listingPin) },
  generation: row.generation, expiresAt: row.expiresAt, status: row.status, revision: row.revision });

const statementsOf = (db) => ({
  rowOf: db.prepare('SELECT * FROM seller_delegated_keys WHERE jobId = ?'),
  insertRow: db.prepare('INSERT INTO seller_delegated_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, \'live\', 1)'),
  livePage: db.prepare('SELECT * FROM seller_delegated_keys WHERE status = \'live\' AND jobId > ? ORDER BY jobId LIMIT ?'),
  reportPage: db.prepare('SELECT jobId, code, at, revision FROM seller_delegated_retirement_reports WHERE jobId > ? ORDER BY jobId LIMIT ?'),
  upsertReport: db.prepare(`INSERT INTO seller_delegated_retirement_reports VALUES (?, ?, ?, ?)
    ON CONFLICT(jobId) DO UPDATE SET code = excluded.code, at = excluded.at, revision = excluded.revision`)
});
// Writes and returns the latest report for a row: proof unavailable for an intact live key, retirement failed for one that does not open.
const reportWithin = ({ upsertReport }, encryptionKey, row, at) => {
  const report = { jobId: row.jobId, code: row.status === 'live' && opens(encryptionKey, row) ? PROOF_UNAVAILABLE : RETIREMENT_FAILED, at, revision: row.revision };
  upsertReport.run(report.jobId, report.code, report.at, report.revision);
  return Object.freeze(report);
};

/**
 * Builds the internals handle of the delegated custody whose `hostLease` `openDelegatedCustody` made, over `keyStore`, a transport
 * store made with `delegatedKeys: true`. Returns the frozen handle the host hands to its own routes: `db`, `transaction(fn)`,
 * `registerSchema(id, ddl)`, `assertLease(lease)`, `now()`, `readSession(jobId)`, `signDelegatedRequest({ jobId, request,
 * generation, lease })`, `reportRetirement(jobId, at)`, `seal(bytes, { label, jobId, version })` and `open({ ciphertext, nonce },
 * { label, jobId, version })`. The same store and lease give the same handle. Every refusal is a SellerTransportError with a fixed
 * code and no cause. Throws a TypeError for a lease `openDelegatedCustody` did not make and for a store without the key tables.
 */
export function sellerDelegatedKeyInternals(keyStore, hostLease) {
  const lease = hostLease !== null && typeof hostLease === 'object' ? leases.get(hostLease) : undefined;
  if (lease === undefined) throw new TypeError('sellerDelegatedKeyInternals needs the host lease of a delegated custody');
  const built = lease.handles.get(keyStore);
  if (built !== undefined) return built;
  const { db, transaction: storeTransaction, delegatedKeys } = sellerStoreInternals(keyStore);
  if (!delegatedKeys) throw new TypeError('sellerDelegatedKeyInternals needs a transport store made with delegatedKeys: true');
  const { encryptionKey, clock, assertReadable } = lease;
  const statements = statementsOf(db), { rowOf } = statements;
  const assertLease = (leaseArgument) => { if (leaseArgument !== hostLease) hostStopped(); hostLease.assertCurrent(); };
  // The lease is checked before the store is touched, and again once its transaction has begun.
  const withinLease = (fn) => { hostLease.assertCurrent(); return storeTransaction(() => { hostLease.assertCurrent(); return fn(); }); };
  const readSession = (jobId) => {
    assertReadable();
    if (!isCanonicalJobId(jobId)) requestInvalid();
    const row = rowOf.get(jobId);
    return row === undefined ? null : rowView(row);
  };
  const tx = Object.freeze({ db, readSession, assertLease });
  const schemas = new Map();
  const registerSchema = (id, ddl) => {
    if (typeof id !== 'string' || !LABEL.test(id) || typeof ddl !== 'string' || ddl.length > MAX_SEALED_BYTES || (schemas.has(id) && schemas.get(id) !== ddl)) requestInvalid();
    if (schemas.has(id)) return;
    withinLease(() => db.exec(ddl));
    schemas.set(id, ddl);
  };
  const transaction = (fn) => {
    hostLease.assertCurrent();
    if (typeof fn !== 'function' || db.inTransaction) requestInvalid();
    return withinLease(() => fn(tx));
  };
  const reportRetirement = (jobId, at) => {
    hostLease.assertCurrent();
    if (!isCanonicalJobId(jobId) || !uint(at)) requestInvalid();
    clock();
    return withinLease(() => {
      const row = rowOf.get(jobId);
      return row === undefined ? refuse('seller_session_unknown_job', 404) : reportWithin(statements, encryptionKey, row, at);
    });
  };
  // Every check and the signature run in one synchronous turn; nothing is signed but the request's own signing bytes.
  // Endpoint proof and wire admission can await after the command gate. Recheck
  // the exact request synchronously before opening a range command's key.
  const checks = new WeakMap();
  const withRequestCheck = async (request, check, sign) => {
    checks.set(request, check);
    try { return await sign(); } finally { checks.delete(request); }
  };
  const signDelegatedRequest = (input) => {
    assertKitOperationAdmitted('sellerDelegatedKey.sign');
    assertLease(input?.lease);
    const { jobId, request, generation } = exactKeys(input, SIGN_KEYS) ? input : requestInvalid();
    if (!isCanonicalJobId(jobId) || !isWirePayload(request, 'request') || !uint(generation)) requestInvalid();
    if (internals.range && generation !== 0) {
      const check = checks.get(request);
      if (!check) conflict();
      checks.delete(request);
      check();
    }
    const signingBytes = wireEnvelopeSigningBytes(request);
    const row = rowOf.get(jobId);
    if (row === undefined) refuse('seller_session_unknown_job', 404);
    if (request.jobId !== jobId || request.buyer !== row.buyer || request.seller !== row.seller || canonicalize(request.listingPin) !== row.listingPin
      || row.status !== 'live') refuse('seller_session_request_conflict', 409);
    const time = clock();
    if (row.expiresAt <= time || request.expiresAt > row.expiresAt || (internals.range && request.expiresAt <= time)) refuse('seller_session_expired', 408);
    if (generation !== row.generation) refuse('seller_session_stale', 409);
    const seed = openSeed(encryptionKey, row);
    try { return Object.freeze({ claim: row.claim, signature: sign(null, signingBytes, privateKeyOf(seed)).toString('base64url') }); } finally { seed.fill(0); }
  };
  const seal = (bytes, meta) => {
    hostLease.assertCurrent();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_SEALED_BYTES || !isMeta(meta) || meta.version !== FORMAT_VERSION) requestInvalid();
    return Object.freeze(sealWith(encryptionKey, bytes, meta));
  };
  const open = (sealed, meta) => {
    hostLease.assertCurrent();
    if (!exactKeys(sealed, ['ciphertext', 'nonce']) || !(sealed.ciphertext instanceof Uint8Array) || !(sealed.nonce instanceof Uint8Array) || !isMeta(meta)) requestInvalid();
    return openWith(encryptionKey, sealed, meta);
  };
  const internals = Object.freeze({ get range() { return sellerStoreInternals(keyStore).range; }, withRequestCheck, db, transaction, registerSchema, assertLease, now: clock, readSession, signDelegatedRequest, reportRetirement, seal, open });
  lease.handles.set(keyStore, internals);
  return internals;
}

/**
 * The host's custody of delegated session keys over `store`, a transport store made with `delegatedKeys: true`. `encryptionKey`
 * is the host's copy of the seller's key, `seller` the Listing's seller claim and `listingPin` its pin. `lockHeld()` is the state
 * lock's ownership proof, `stopped()` the host's stop check (KILL or a stop request) and `closing()` whether close() was called;
 * `now()` is the host clock. Returns a frozen `{ sessions, internals, hostLease }`:
 * - `sessions`, the host's public member: `begin({ jobId, buyer, listingPin, expiresAt }) -> { claim }` makes or replays a job's
 *   key, `state(jobId)` reads its row without decrypting it, `sweep() -> { scanned, reported }` writes each live key's report and
 *   `reports(cursor?) -> { items, nextCursor }` reads them, 100 per page.
 * - `internals`, the handle the host hands to its own routes, built by `sellerDelegatedKeyInternals(store, hostLease)`.
 * - `hostLease`, the token each `lease` argument must be.
 * Every refusal is a SellerTransportError with a fixed code and no cause. Throws a TypeError for a store without the key tables.
 */
export function openDelegatedCustody({ store, lockHeld, stopped, closing, now, encryptionKey, seller, listingPin }) {
  const pinText = canonicalize(listingPin);
  const held = () => { try { return lockHeld() === true; } catch { return false; } };
  const hostLease = Object.freeze({ assertCurrent() { if (closing() || stopped() || !held()) hostStopped(); } });
  const assertReadable = () => { if (closing() || !held()) hostStopped(); };
  const clock = () => { const time = now(); return uint(time) ? time : refuse('peer_clock_invalid', 503); };
  leases.set(hostLease, { encryptionKey, clock, assertReadable, handles: new WeakMap() });
  const internals = sellerDelegatedKeyInternals(store, hostLease);
  const statements = statementsOf(internals.db), { rowOf, insertRow, livePage, reportPage } = statements;
  const withinLease = (fn) => internals.transaction(() => fn());

  const begin = (input) => {
    hostLease.assertCurrent();
    const { jobId, buyer, listingPin: pin, expiresAt } = exactKeys(input, BEGIN_KEYS) ? input : requestInvalid();
    let samePin = false;
    try { samePin = canonicalize(pin) === pinText; } catch { /* not a pin: refused below */ }
    if (!isCanonicalJobId(jobId) || !isClaim(buyer) || buyer === seller || !samePin || !Number.isSafeInteger(expiresAt)) requestInvalid();
    return withinLease(() => {
      const time = clock(), row = rowOf.get(jobId);
      if (row === undefined) {
        if (expiresAt <= time) requestInvalid();
        const seed = randomBytes(SEED_BYTES);
        try {
          const claim = claimOf(privateKeyOf(seed));
          const { ciphertext, nonce } = sealWith(encryptionKey, seed, { label: SEED_LABEL, jobId, version: FORMAT_VERSION });
          insertRow.run(jobId, buyer, seller, pinText, claim, ciphertext, nonce, FORMAT_VERSION, expiresAt);
          return Object.freeze({ claim });
        } finally { seed.fill(0); }
      }
      if (row.buyer !== buyer || row.listingPin !== pinText || row.expiresAt !== expiresAt) refuse('seller_session_request_conflict', 409);
      if (expiresAt <= time) refuse('seller_session_expired', 408);
      openSeed(encryptionKey, row).fill(0);
      return Object.freeze({ claim: row.claim });
    });
  };
  const sweep = () => {
    hostLease.assertCurrent();
    const at = clock();
    let after = '', scanned = 0;
    for (;;) {
      const page = withinLease(() => livePage.all(after, PAGE_SIZE).map((row) => reportWithin(statements, encryptionKey, row, at)));
      scanned += page.length;
      if (page.length < PAGE_SIZE) return Object.freeze({ scanned, reported: scanned });
      after = page.at(-1).jobId;
    }
  };
  const reports = (cursor) => {
    assertReadable();
    let after = '';
    if (cursor !== undefined) {
      after = typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : null;
      if (!isCanonicalJobId(after) || Buffer.from(after, 'utf8').toString('base64url') !== cursor) requestInvalid();
    }
    const rows = reportPage.all(after, PAGE_SIZE + 1), items = rows.slice(0, PAGE_SIZE);
    return deepFreeze({ items, nextCursor: rows.length > PAGE_SIZE ? Buffer.from(items.at(-1).jobId, 'utf8').toString('base64url') : null });
  };

  const sessions = Object.freeze({ begin, state: internals.readSession, sweep, reports });
  return Object.freeze({ sessions, internals, hostLease });
}

const ROUTES = Object.freeze({ begin: '/dacs/v1/sessions/begin', bootstrap: '/dacs/v1/sessions/bootstrap', identity: '/dacs/v1/sessions/identity' });
const REQUEST_KEYS = ['requestId', 'method', 'path', 'route', 'bodyHash', 'wireBodyHash', 'jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash', 'agreementHash',
  'nonce', 'expiresAt', 'generation'];
const REQUEST_BASE_KEYS = REQUEST_KEYS.filter((key) => key !== 'nonce' && key !== 'expiresAt');
const CHALLENGE_SCOPE_KEYS = SELLER_CONTEXT_SCOPE_KEYS.filter((key) => key !== 'buyerBundleHash');
const RESERVE_KEYS = ['seller', 'jobId', 'buyer', 'requestId', 'route', 'bodyHash', 'delegationHash', 'scope', 'scopeHash', 'challengeScope', 'lease'];
const STAGE_BEGIN_KEYS = ['seller', 'requestId', 'claim', 'request', 'expectedRevision', 'lease'];
const BOOTSTRAP_KEYS = ['seller', 'requestId', 'requestBase', 'delegationExpiresAt', 'expectedRevision', 'lease'];
const COMPLETE_KEYS = ['tx', 'seller', 'requestId', 'expectedRevision', 'proofHeader', 'lease'];
const FROZEN_KEYS = ['seller', 'jobId', 'claim', 'scope', 'challengeScope', 'lease'];
const CONSUME_KEYS = ['tx', 'jobId', 'nonce', 'seller', 'buyer', 'contextScopeHash', 'consumedBy'];
const REFUSAL_KEYS = ['seller', 'requestId', 'route', 'bodyHash', 'jobId', 'buyer', 'request', 'status', 'code', 'message', 'expectedRevision', 'lease'];
const IDENTITY_KEYS = ['jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash'];
// The request members a refusal always leaves null: no command body, Agreement, nonce, expiry or generation backs it.
const REFUSAL_NULL_KEYS = ['wireBodyHash', 'agreementHash', 'nonce', 'expiresAt', 'generation'];
const ANSWER_STATES = ['reserved', 'answer-pending', 'completed'];
const HASH = /^[0-9a-f]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
// An answer's proof header: visible ASCII, as an HTTP header value carries it, of at most 4096 bytes.
const PROOF_HEADER = /^[\x21-\x7e]{1,4096}$/;
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_REFUSAL_MESSAGE_BYTES = 512;
// How long a refusal row replays by its request ID, and how old a reserved row that was never staged gets before it is deleted.
const REFUSAL_RETENTION_MS = 600_000;
const UNSTARTED_RETENTION_MS = 10_800_000;
const UNSTARTED_PER_PASS = 20;
// Unexpired refusal rows allowed per job (the rows with no job count as one job) and per seller.
const REFUSALS_PER_JOB = 16;
const REFUSALS_PER_SELLER = 4096;
// The fixed, nonsecret text stored with each code a session route may stage as a refusal; no other code or text is stored.
const REFUSAL_MESSAGES = Object.freeze({
  unsupported: 'This kind of identity presentation is not supported. The supported kind is per-claim.',
  context_scope_invalid: 'The context scope is not acceptable.',
  context_generated_at: 'The context scope time is outside the allowed window.',
  peer_context_mismatch: 'The identity was not presented by the session buyer.',
  seller_session_request_conflict: 'The request conflicts with an earlier request.',
});
// The seal label of an identity answer, which carries its capability.
const CAPABILITY_LABEL = 'seller-session-capability';
// The request-ID answer rows of the three session routes, the begin row that holds its job (the partial unique index), the one
// use of each bootstrap challenge nonce, and the one capability minted from it. `reserved_at` dates a row's creation;
// `delegation_expires_at` is the verified delegation's expiry. A refusal row may have no job or buyer and has no scopes; it alone
// has `refusal_expires_at`. An identity answer keeps no body: its capability row, named by job and nonce, holds it sealed.
const SESSION_STORE_TABLES = `CREATE TABLE IF NOT EXISTS seller_delegated_answers (seller TEXT NOT NULL, requestId TEXT NOT NULL, jobId TEXT, buyer TEXT,
    route TEXT NOT NULL, bodyHash TEXT NOT NULL, delegationHash TEXT, delegation_expires_at INTEGER, scope TEXT, scopeHash TEXT, challengeScope TEXT,
    scope_expires_at INTEGER CHECK (scope_expires_at IS NULL OR (typeof(scope_expires_at) = 'integer' AND scope_expires_at > 0)), reserved_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'answer-pending', 'completed')), outcome TEXT CHECK (outcome IN ('success', 'refusal')), status INTEGER,
    bodyBytes BLOB, request TEXT, proofHeader TEXT, claim TEXT, nonce TEXT, nonce_expires_at INTEGER, job_hold INTEGER NOT NULL DEFAULT 0 CHECK (job_hold IN (0, 1)),
    refusal_expires_at INTEGER, revision INTEGER NOT NULL CHECK (revision >= 1), PRIMARY KEY (seller, requestId),
    CHECK ((outcome IS 'refusal') = (refusal_expires_at IS NOT NULL)),
    CHECK (outcome IS 'refusal' OR (jobId IS NOT NULL AND buyer IS NOT NULL AND scope IS NOT NULL AND scopeHash IS NOT NULL AND challengeScope IS NOT NULL
      AND scope_expires_at IS NOT NULL)));
  CREATE UNIQUE INDEX IF NOT EXISTS seller_delegated_answers_job_hold ON seller_delegated_answers (seller, jobId)
    WHERE route = '${ROUTES.begin}' AND job_hold = 1;
  CREATE TABLE IF NOT EXISTS seller_delegated_challenge_use (jobId TEXT NOT NULL, nonce TEXT NOT NULL, seller TEXT NOT NULL, buyer TEXT NOT NULL, claim TEXT NOT NULL,
    contextScopeHash TEXT NOT NULL, nonceExpiresAt INTEGER NOT NULL, bootstrapRequestId TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('issued', 'consumed')),
    consumedBy TEXT, revision INTEGER NOT NULL CHECK (revision >= 1), PRIMARY KEY (jobId, nonce));
  CREATE TABLE IF NOT EXISTS seller_replies (jobId TEXT PRIMARY KEY, requestId TEXT NOT NULL, requestHash TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS seller_delegated_capabilities (capabilityDigest TEXT PRIMARY KEY, jobId TEXT NOT NULL, nonce TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1), expiresAt INTEGER NOT NULL, endpoint TEXT NOT NULL, agreementHash TEXT, presentationBytes BLOB NOT NULL,
    sealedCiphertext BLOB NOT NULL, sealedNonce BLOB NOT NULL, delegationHash TEXT NOT NULL, delegation_expires_at INTEGER NOT NULL, scope TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1), UNIQUE (jobId, nonce));`;
// An answer row; an identity row also carries its capability's generation, expiry and sealed answer.
// The buyer's begin proof lasts to the scope end. Each bootstrap for that claim also bounds a repeat.
const ANSWER_ROW_SQL = `SELECT a.*, c.generation AS capability_generation, c.expiresAt AS capability_expires_at, c.sealedCiphertext, c.sealedNonce,
    CASE WHEN a.route = '${ROUTES.begin}' THEN (
      SELECT CASE WHEN count(*) = 0 THEN a.scope_expires_at ELSE min(CASE WHEN b.route = '${ROUTES.bootstrap}' AND b.scopeHash = a.scopeHash
        AND b.claim = a.claim AND b.jobId = a.jobId AND b.buyer = a.buyer AND b.outcome = 'success'
        AND b.nonce = u.nonce AND r.scopeHash = b.scopeHash AND r.buyer = b.buyer AND r.outcome = 'success'
        AND typeof(r.delegation_expires_at) = 'integer' THEN r.delegation_expires_at ELSE 0 END) END
      FROM seller_delegated_challenge_use u LEFT JOIN seller_delegated_answers b ON b.seller = u.seller AND b.requestId = u.bootstrapRequestId
      LEFT JOIN seller_delegated_answers r ON r.seller = b.seller AND r.jobId = b.jobId AND r.claim = b.claim AND r.route = b.route AND r.nonce = b.nonce
      WHERE u.jobId = a.jobId AND u.seller = a.seller AND u.claim = a.claim
    ) ELSE a.delegation_expires_at END AS permission_end
  FROM seller_delegated_answers a LEFT JOIN seller_delegated_capabilities c ON a.route = '${ROUTES.identity}' AND c.jobId = a.jobId AND c.nonce = a.nonce
  WHERE a.seller = ? AND a.requestId = ?`;
const HOLDING_BEGIN_SQL = `SELECT * FROM seller_delegated_answers WHERE seller = ? AND jobId = ? AND route = '${ROUTES.begin}' AND job_hold = 1`;
const USE_ROW_SQL = 'SELECT * FROM seller_delegated_challenge_use WHERE jobId = ? AND nonce = ?';

const conflict = () => refuse('seller_session_request_conflict', 409);
const isHash = (value) => typeof value === 'string' && HASH.test(value);
const isRequestId = (value) => typeof value === 'string' && REQUEST_ID.test(value);
const isLeaseToken = (value) => value !== null && typeof value === 'object';
// The canonical text of a caller's JSON value; one that has no canonical form is a malformed request.
const canonicalText = (value) => { try { return canonicalize(value); } catch { return requestInvalid(); } };
// A stored JSON column, read only when it is exactly its own canonical text.
const storedJson = (text) => {
  try { const value = JSON.parse(text); if (canonicalize(value) === text) return value; } catch { /* refused below */ }
  return rowInvalid();
};

const scopedRows = scopedRowReader({ storedJson, rowInvalid });

const liveClaim = (session, claim) => session?.status === 'live' && session.claim === claim;
const delegatedDigest = (bytes) => (bytes instanceof Uint8Array ? sha256Hex(bytes) : requestInvalid());
// The digest of a wallet delegation `{ payload, signature }`, canonical, with its hex or base64url signature as unpadded base64url.
function delegationDigest(delegation) {
  if (!exactKeys(delegation, ['payload', 'signature']) || !isPlainObject(delegation.payload) || typeof delegation.signature !== 'string') requestInvalid();
  let signature = null;
  try { signature = decodeSignature(delegation.signature).toString('base64url'); } catch { requestInvalid(); }
  return delegatedDigest(Buffer.from(canonicalText({ payload: delegation.payload, signature }), 'utf8'));
}

// The fifteen-member request a writer stores for `row`, each member from what the row recorded when it was reserved and staged; an
// identity row's expiry and generation are its capability's.
function derivedRequest(row) {
  const tail = row.route === ROUTES.begin ? { nonce: null, expiresAt: row.scope_expires_at, generation: null }
    : row.route === ROUTES.bootstrap ? { nonce: row.nonce, expiresAt: Math.min(row.nonce_expires_at, row.delegation_expires_at), generation: null }
      : { nonce: row.nonce, expiresAt: row.capability_expires_at, generation: row.capability_generation };
  return { requestId: row.requestId, method: 'POST', path: row.route, route: row.route, bodyHash: row.bodyHash, wireBodyHash: null,
    jobId: row.jobId, buyer: row.buyer, seller: row.seller, listingPin: storedJson(row.challengeScope).listingPin, contextScopeHash: storedJson(row.scope).contextScopeHash,
    agreementHash: null, ...tail };
}
const noIdentity = (request) => IDENTITY_KEYS.every((key) => request[key] === null);
// True unless `request` has the refusal form for `binding`'s request ID, route and body hash: the fifteen members, the unused ones
// null, and the five identity members all null or a canonical job ID, two claims, a Listing pin record and a context hash.
function refusalFormProblem(binding, request) {
  if (!exactKeys(request, REQUEST_KEYS) || request.requestId !== binding.requestId || request.method !== 'POST' || request.path !== binding.route
    || request.route !== binding.route || request.bodyHash !== binding.bodyHash || REFUSAL_NULL_KEYS.some((key) => request[key] !== null)) return true;
  return !noIdentity(request) && !(isCanonicalJobId(request.jobId) && isClaim(request.buyer) && isClaim(request.seller) && isPlainObject(request.listingPin)
    && isHash(request.contextScopeHash));
}
// True unless `request` has exactly the fifteen members, each equal to the one derived for `row` on `route`. A refusal row's request
// has the refusal form, and identity members, if any, naming the row's own job, buyer and seller; no other row is read for it.
function projectionProblem(row, route, request) {
  if (row.outcome === 'refusal') {
    return row.route !== route || refusalFormProblem(row, request)
      || (!noIdentity(request) && (request.jobId !== row.jobId || request.buyer !== row.buyer || request.seller !== row.seller));
  }
  const expected = row.route === route ? derivedRequest(row) : null;
  if (expected === null || !exactKeys(request, REQUEST_KEYS)) return true;
  try { return canonicalize(request) !== canonicalize(expected); } catch { return true; }
}

// The closed view of an answer row, or null. A staged row's request is checked again against the row's own recorded values.
function answerView(row) {
  if (row === undefined) return null;
  const staged = row.state !== 'reserved', request = staged ? storedJson(row.request) : null;
  if (!ANSWER_STATES.includes(row.state) || (row.state === 'completed') !== (row.proofHeader !== null) || (staged && (!(row.bodyBytes instanceof Uint8Array)
    || row.bodyBytes.byteLength > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes || !uint(row.status) || projectionProblem(row, row.route, request)))) rowInvalid();
  if (row.scope !== null && (storedJson(row.scope).expiresAt !== row.scope_expires_at || sha256Hex(row.scope) !== row.scopeHash)) rowInvalid();
  return Object.freeze({ requestId: row.requestId, route: row.route, bodyHash: row.bodyHash, state: row.state, outcome: row.outcome, status: row.status,
    scopeExpiresAt: row.scope === null ? null : row.scope_expires_at, permissionExpiresAt: row.permission_end,
    bodyBytes: staged ? Buffer.from(row.bodyBytes) : null, request: request === null ? null : deepFreeze(request), revision: row.revision, proofHeader: row.proofHeader });
}

const capabilityMeta = (jobId) => ({ label: CAPABILITY_LABEL, jobId, version: FORMAT_VERSION });
// The opened answer of a staged identity row read with its capability, which the caller zero-fills, or null for any other row;
// `seller_session_row_invalid` when the sealed answer is missing or does not open.
function openedIdentityBody(open, row) {
  if (row?.route !== ROUTES.identity || row.outcome !== 'success') return null;
  if (!(row.sealedCiphertext instanceof Uint8Array) || !(row.sealedNonce instanceof Uint8Array)) rowInvalid();
  return open({ ciphertext: row.sealedCiphertext, nonce: row.sealedNonce }, capabilityMeta(row.jobId));
}
// The answer view of a row read with ANSWER_ROW_SQL: an identity answer is opened, copied into the view, and its opened buffer zeroed.
function sealedAnswerView(open, row) {
  const opened = openedIdentityBody(open, row);
  try { return answerView(opened === null ? row : { ...row, bodyBytes: opened }); } finally { opened?.fill(0); }
}

/**
 * The session routes' store over `internals`, the handle `openDelegatedCustody` returns; it registers its tables when made. Each
 * entry takes one closed argument object and refuses with a SellerTransportError of fixed code and no cause, before any write:
 * `seller_session_request_invalid` for a missing, malformed or noncanonical member, `seller_session_request_conflict` for one that
 * disagrees with a stored binding, `seller_session_row_invalid` for a stored row that fails its own checks, `seller_stopped` for a
 * `lease` that is not the host's current one. Returns a frozen store:
 * - `reservePreCapability({ seller, jobId, buyer, requestId, route, bodyHash, delegationHash, scope, scopeHash, challengeScope, lease })`
 *   reserves a session request ID, or returns its existing row; the answer is the `readAnswerRow` view, whose `state` says which.
 *   A different begin ID for a job whose begin row holds it is refused; a held begin is released once its `scope.expiresAt` passes.
 *   Like `stageBeginAnswer`, it first deletes the seller's expired refusal rows and its reserved rows older than 600 s.
 *   Each pass also removes up to 20 successful two-sided begins at least three hours old, with their keys and retirement reports.
 *   The scope must have expired, the job must have no challenge use, and the live generation-zero key must match the
 *   job, seller, buyer, claim and scope expiry.
 * - `readAnswerRow({ seller, requestId, lease })`: null or the frozen
 *   `{ requestId, route, bodyHash, state, outcome, status, bodyBytes, request, revision, proofHeader, scopeExpiresAt, permissionExpiresAt }`. An identity answer is held
 *   sealed with its capability; this read and `completeAnswerRow` return an opened copy, and a sealed answer that does not open
 *   throws `seller_session_row_invalid`.
 * - `completeAnswerRow({ tx, seller, requestId, expectedRevision, proofHeader, lease })`, inside the handle's transaction: completes an
 *   answer-pending row at that revision and returns `{ status, bodyBytes, proofHeader }`; a completed row returns its stored triple.
 * - `stageBeginAnswer({ seller, requestId, claim, request, expectedRevision, lease })`: stages the begin answer `{ claim, request }` for
 *   the job's live session and holds the job; returns `{ status, bodyBytes, revision }`, the stored ones for a staged row.
 * - `bootstrapAnswerOnIssue({ seller, requestId, requestBase, delegationExpiresAt, expectedRevision, lease })`: the
 *   `onIssueWithin(answer, db)` callback for the challenge ledger's issue transaction, which records the nonce's single use and stages
 *   `{ sessionNonce, expiresAt, request }` with the earlier of the nonce and delegation expiries.
 * - `readFrozenBegin({ seller, jobId, claim, scope?, challengeScope?, lease })`: null or the holding begin row's frozen
 *   `{ requestId, route, bodyHash, scope, scopeHash, challengeScope, expiresAt, revision }`; a supplied scope must equal the stored one.
 * - `stageRefusalAnswer({ seller, requestId, route, bodyHash, jobId, buyer, request, status, code, message, expectedRevision, lease, delegationExpiresAt? })`:
 *   stages the canonical body `{ error: code, message }` with an HTTP status of 400 to 599 as a refusal row that holds no job and
 *   is retained for 600 s. It inserts one with `expectedRevision` null, stages a reserved row at that revision, and returns any staged
 *   row with the same route, body hash, job and buyer unchanged; returns `{ status, bodyBytes, revision }`. `jobId` and `buyer`
 *   are both null or the admitted ones. `request` is the fifteen-member request with `wireBodyHash`, `agreementHash`, `nonce`,
 *   `expiresAt` and `generation` null, and its job, buyer, seller, Listing pin and context hash those of the begin row holding the
 *   job for a bootstrap or identity refusal, else null. A code outside `REFUSAL_MESSAGES` or another text throws
 *   `seller_session_refusal_message`; a 17th unexpired refusal for the job (or for no job) or a 4097th for the seller throws
 *   `seller_session_refusal_capacity`.
 * - `REFUSAL_MESSAGES`: the frozen `{ code: text }` table of the codes a refusal may store.
 * - `consumeChallengeUse({ tx, jobId, nonce, seller, buyer, contextScopeHash, consumedBy })`, inside the handle's transaction: marks the
 *   nonce's use consumed once and returns `{ nonceExpiresAt, bootstrapRequestId }`.
 * - `delegatedDigest(bytes)`: the lower-case SHA-256 hex of a Uint8Array.
 * - `delegationDigest({ payload, signature })`: the digest of the canonical delegation with its signature as unpadded base64url.
 */
export function sellerSessionStore(internals) {
  const { db, transaction, registerSchema, assertLease, now, readSession, open } = internals;
  registerSchema('delegated-session-store', SESSION_STORE_TABLES);
  const answerRow = scopedRows(internals, ANSWER_ROW_SQL);
  const holdingBegin = scopedRows(internals, HOLDING_BEGIN_SQL);
  const releaseHold = db.prepare(`UPDATE seller_delegated_answers SET job_hold = 0
    WHERE seller = ? AND jobId = ? AND route = '${ROUTES.begin}' AND job_hold = 1 AND scope_expires_at <= ?`);
  const insertReserved = db.prepare(`INSERT INTO seller_delegated_answers (seller, requestId, jobId, buyer, route, bodyHash, delegationHash, scope, scopeHash,
    challengeScope, scope_expires_at, reserved_at, state, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1)`);
  const stageRow = db.prepare(`UPDATE seller_delegated_answers SET state = 'answer-pending', outcome = 'success', status = 200, bodyBytes = ?, request = ?, claim = ?,
    nonce = ?, nonce_expires_at = ?, delegation_expires_at = ?, job_hold = ?, revision = revision + 1
    WHERE seller = ? AND requestId = ? AND state = 'reserved' AND revision = ?`);
  const completeRow = db.prepare(`UPDATE seller_delegated_answers SET state = 'completed', proofHeader = ?, revision = revision + 1
    WHERE seller = ? AND requestId = ? AND state = 'answer-pending' AND revision = ?`);
  const useRow = db.prepare(USE_ROW_SQL);
  const insertUse = db.prepare('INSERT INTO seller_delegated_challenge_use VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'issued\', NULL, 1)');
  const consumeUse = db.prepare(`UPDATE seller_delegated_challenge_use SET state = 'consumed', consumedBy = ?, revision = revision + 1
    WHERE jobId = ? AND nonce = ? AND state = 'issued' AND revision = ?`);
  const ledgerNonce = db.prepare('SELECT state, jobId, buyer, challengeScopeHash, expiresAt FROM kit_challenges WHERE nonce = ?');
  const insertRefusal = db.prepare(`INSERT INTO seller_delegated_answers (seller, requestId, jobId, buyer, route, bodyHash, reserved_at, state, outcome, status,
    bodyBytes, request, refusal_expires_at, delegation_expires_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 'answer-pending', 'refusal', ?, ?, ?, ?, ?, 1)`);
  const stageRefusal = db.prepare(`UPDATE seller_delegated_answers SET state = 'answer-pending', outcome = 'refusal', status = ?, bodyBytes = ?, request = ?,
    refusal_expires_at = ?, delegation_expires_at = ?, revision = revision + 1 WHERE seller = ? AND requestId = ? AND state = 'reserved' AND revision = ?`);
  const jobRefusals = db.prepare(`SELECT count(*) AS count FROM seller_delegated_answers
    WHERE seller = ? AND jobId IS ? AND outcome = 'refusal' AND refusal_expires_at > ?`);
  const sellerRefusals = db.prepare('SELECT count(*) AS count FROM seller_delegated_answers WHERE seller = ? AND outcome = \'refusal\' AND refusal_expires_at > ?');
  const deleteExpiredRefusals = db.prepare('DELETE FROM seller_delegated_answers WHERE seller = ? AND outcome = \'refusal\' AND refusal_expires_at <= ?');
  const deleteStaleReserved = db.prepare('DELETE FROM seller_delegated_answers WHERE seller = ? AND state = \'reserved\' AND reserved_at <= ?');
  const unstarted = db.prepare(`SELECT a.requestId, a.jobId, p.profile FROM seller_delegated_answers a
    JOIN seller_delegated_keys k USING (jobId, seller, buyer, claim)
    JOIN kit_purchase_profiles p ON p.job = a.jobId
    WHERE a.seller = ? AND a.route = '${ROUTES.begin}' AND a.outcome = 'success' AND a.reserved_at <= ? AND a.scope_expires_at <= ? AND k.expiresAt = a.scope_expires_at
    AND k.status = 'live' AND k.generation = 0 AND NOT EXISTS (SELECT 1 FROM seller_delegated_challenge_use u WHERE u.jobId = a.jobId)`);
  const deleteAnswer = db.prepare('DELETE FROM seller_delegated_answers WHERE seller = ? AND requestId = ?');
  const deleteKey = db.prepare('DELETE FROM seller_delegated_keys WHERE jobId = ?');
  const deleteReport = db.prepare('DELETE FROM seller_delegated_retirement_reports WHERE jobId = ?');
  const isOpenTransaction = (tx) => exactKeys(tx, ['db', 'readSession', 'assertLease']) && tx.db === db && db.inTransaction;
  const view = (row) => sealedAnswerView(open, row);

  // Moves a reserved row at `expectedRevision` to answer-pending with its canonical success answer; anything but one changed row conflicts.
  const stage = (row, expectedRevision, answer, request, { claim, nonce = null, nonceExpiresAt = null, delegationExpiresAt = null, hold = 0 }) => {
    const bodyBytes = Buffer.from(canonicalize(answer), 'utf8');
    if (bodyBytes.byteLength > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) requestInvalid();
    if (stageRow.run(bodyBytes, canonicalize(request), claim, nonce, nonceExpiresAt, delegationExpiresAt, hold, row.seller, row.requestId, expectedRevision).changes !== 1) conflict();
    return Object.freeze({ status: 200, bodyBytes: Buffer.from(bodyBytes), revision: expectedRevision + 1 });
  };
  const stagedAnswer = (row) => { const staged = view(row); return Object.freeze({ status: staged.status, bodyBytes: staged.bodyBytes, revision: staged.revision }); };
  // Run at the start of every reservation and begin stage: deletes the seller's expired refusal rows and its reserved rows of any route
  // that were never staged within the refusal retention, then releases the begin hold of `jobId`, if given, once its scope has expired.
  const releasePass = (seller, jobId, time) => {
    deleteExpiredRefusals.run(seller, time);
    deleteStaleReserved.run(seller, time - REFUSAL_RETENTION_MS);
    // Count only eligible begins and finish reading before deleting from the same tables.
    const eligible = [];
    for (const { requestId, jobId: begun, profile } of unstarted.iterate(seller, time - UNSTARTED_RETENTION_MS, time)) {
      // A damaged or unrecognized tuple gives no permission to erase this job.
      try {
        const saved = JSON.parse(profile);
        if (canonicalize(saved) !== profile || !twoSidedProfile(saved)) continue;
      } catch { continue; }
      eligible.push({ requestId, begun });
      if (eligible.length === UNSTARTED_PER_PASS) break;
    }
    for (const { requestId, begun } of eligible) {
      deleteAnswer.run(seller, requestId);
      deleteKey.run(begun);
      deleteReport.run(begun);
    }
    if (jobId !== null) releaseHold.run(seller, jobId, time);
  };

  const reservePreCapability = (input) => {
    if (!exactKeys(input, RESERVE_KEYS)) requestInvalid();
    const { seller, jobId, buyer, requestId, route, bodyHash, delegationHash, scope, scopeHash, challengeScope, lease } = input;
    const begin = route === ROUTES.begin;
    if (!isClaim(seller) || !isCanonicalJobId(jobId) || !isClaim(buyer) || !isRequestId(requestId) || !Object.values(ROUTES).includes(route) || !isHash(bodyHash)
      || !isHash(scopeHash) || (begin ? delegationHash !== null : !isHash(delegationHash)) || !isPlainObject(scope)
      || !(internals.range ? rangeChallengeFits(internals.range, scope, challengeScope) : exactKeys(challengeScope, CHALLENGE_SCOPE_KEYS)) || !isLeaseToken(lease)) requestInvalid();
    const scopeText = canonicalText(scope), challengeText = canonicalText(challengeScope);
    if (challengeScope.jobId !== jobId || challengeScope.buyer !== buyer || challengeScope.seller !== seller || sha256Hex(scopeText) !== scopeHash
      || sellerContextScopeHash(challengeScope) !== scope.contextScopeHash) conflict();
    return transaction((tx) => {
      tx.assertLease(lease);
      const time = now();
      if (begin && internals.range && !rangeEndAllowed(internals.range, scope.expiresAt, time)) requestInvalid();
      releasePass(seller, begin ? jobId : null, time);
      const row = answerRow.get(seller, requestId);
      if (row !== undefined) {
        if (row.jobId !== jobId || row.buyer !== buyer || row.route !== route || row.bodyHash !== bodyHash || row.delegationHash !== delegationHash
          || row.scope !== scopeText || row.challengeScope !== challengeText) conflict();
        return view(row);
      }
      if (begin && holdingBegin.get(seller, jobId) !== undefined) conflict();
      insertReserved.run(seller, requestId, jobId, buyer, route, bodyHash, delegationHash, scopeText, scopeHash, challengeText, scope.expiresAt, time);
      return view(answerRow.get(seller, requestId));
    });
  };

  const readAnswerRow = (input) => {
    if (!exactKeys(input, ['seller', 'requestId', 'lease']) || !isClaim(input.seller) || !isRequestId(input.requestId) || !isLeaseToken(input.lease)) requestInvalid();
    return transaction((tx) => { tx.assertLease(input.lease); return view(answerRow.get(input.seller, input.requestId)); });
  };

  const completeAnswerRow = (input) => {
    if (!exactKeys(input, COMPLETE_KEYS)) requestInvalid();
    const { tx, seller, requestId, expectedRevision, proofHeader, lease } = input;
    if (!isOpenTransaction(tx) || !isClaim(seller) || !isRequestId(requestId) || !uint(expectedRevision) || typeof proofHeader !== 'string'
      || !PROOF_HEADER.test(proofHeader) || !isLeaseToken(lease)) requestInvalid();
    tx.assertLease(lease);
    const row = view(answerRow.get(seller, requestId));
    if (row === null || row.state === 'reserved') conflict();
    if (row.state === 'completed') return Object.freeze({ status: row.status, bodyBytes: row.bodyBytes, proofHeader: row.proofHeader });
    if (row.revision !== expectedRevision || completeRow.run(proofHeader, seller, requestId, expectedRevision).changes !== 1) conflict();
    return Object.freeze({ status: row.status, bodyBytes: row.bodyBytes, proofHeader });
  };

  const stageBeginAnswer = (input) => {
    if (!exactKeys(input, STAGE_BEGIN_KEYS)) requestInvalid();
    const { seller, requestId, claim, request, expectedRevision, lease } = input;
    if (!isClaim(seller) || !isRequestId(requestId) || !isClaim(claim) || !isPlainObject(request) || !uint(expectedRevision) || !isLeaseToken(lease)) requestInvalid();
    // A request with no canonical form is malformed, not one that disagrees with the row.
    canonicalText(request);
    return transaction((tx) => {
      tx.assertLease(lease);
      const row = answerRow.get(seller, requestId);
      if (row?.route !== ROUTES.begin) conflict();
      releasePass(seller, row.jobId, now());
      if (row.state !== 'reserved') {
        if (row.claim !== claim || projectionProblem(row, ROUTES.begin, request)) conflict();
        return stagedAnswer(row);
      }
      const session = tx.readSession(row.jobId), pin = storedJson(row.challengeScope).listingPin;
      if (row.revision !== expectedRevision || !liveClaim(session, claim) || session.scope.buyer !== row.buyer || session.scope.seller !== row.seller
        || canonicalize(session.scope.listingPin) !== canonicalize(pin) || session.expiresAt !== row.scope_expires_at || projectionProblem(row, ROUTES.begin, request)
        || holdingBegin.get(seller, row.jobId) !== undefined) conflict();
      return stage(row, expectedRevision, { claim, request }, request, { claim, hold: 1 });
    });
  };

  // Creates the challenge use of a bootstrap's nonce, or confirms the one that exists: its bound columns must agree and it must be unconsumed.
  const createChallengeUse = (use) => {
    const row = useRow.get(use.jobId, use.nonce);
    if (row === undefined) {
      insertUse.run(use.jobId, use.nonce, use.seller, use.buyer, use.claim, use.contextScopeHash, use.nonceExpiresAt, use.bootstrapRequestId);
    } else if (row.state !== 'issued' || ['seller', 'buyer', 'claim', 'contextScopeHash', 'nonceExpiresAt'].some((key) => row[key] !== use[key])) conflict();
  };

  const bootstrapAnswerOnIssue = (input) => {
    if (!exactKeys(input, BOOTSTRAP_KEYS)) requestInvalid();
    const { seller, requestId, requestBase, delegationExpiresAt, expectedRevision, lease } = input;
    if (!isClaim(seller) || !isRequestId(requestId) || !isPlainObject(requestBase) || !Number.isSafeInteger(delegationExpiresAt) || delegationExpiresAt <= 0
      || !uint(expectedRevision) || !isLeaseToken(lease)) requestInvalid();
    const baseText = canonicalText(requestBase);
    // Runs inside the ledger's open issue transaction on the same database: it opens no transaction of its own, and a throw rolls back the issue.
    return (answer, issueDb) => {
      if (!exactKeys(answer, ['sessionNonce', 'expiresAt']) || !isHash(answer.sessionNonce) || !uint(answer.expiresAt) || issueDb !== db || !db.inTransaction) requestInvalid();
      assertLease(lease);
      const row = answerRow.get(seller, requestId);
      if (row?.route !== ROUTES.bootstrap || !exactKeys(requestBase, REQUEST_BASE_KEYS)) conflict();
      const nonce = answer.sessionNonce, request = { ...JSON.parse(baseText), nonce, expiresAt: Math.min(answer.expiresAt, delegationExpiresAt) };
      const recorded = { ...row, nonce, nonce_expires_at: answer.expiresAt, delegation_expires_at: delegationExpiresAt };
      if (projectionProblem(recorded, ROUTES.bootstrap, request)) conflict();
      if (row.state !== 'reserved') {
        if (row.nonce !== nonce || row.delegation_expires_at !== delegationExpiresAt || answerView(row).request.expiresAt !== request.expiresAt) conflict();
        return;
      }
      const begin = holdingBegin.get(seller, row.jobId), session = readSession(row.jobId), issued = ledgerNonce.get(nonce);
      if (row.revision !== expectedRevision || begin?.scope !== row.scope || begin.challengeScope !== row.challengeScope || !liveClaim(session, begin.claim)
        || issued?.jobId !== row.jobId || issued.buyer !== row.buyer || issued.challengeScopeHash !== sellerContextScopeHash(storedJson(row.challengeScope))) conflict();
      createChallengeUse({ jobId: row.jobId, nonce, seller: begin.seller, buyer: begin.buyer, claim: session.claim, contextScopeHash: storedJson(begin.scope).contextScopeHash,
        nonceExpiresAt: answer.expiresAt, bootstrapRequestId: requestId });
      stage(row, expectedRevision, { sessionNonce: nonce, expiresAt: request.expiresAt, request }, request,
        { claim: session.claim, nonce, nonceExpiresAt: answer.expiresAt, delegationExpiresAt });
    };
  };

  const readFrozenBegin = (input) => {
    if (!isPlainObject(input) || !Object.keys(input).every((key) => FROZEN_KEYS.includes(key))) requestInvalid();
    const { seller, jobId, claim, scope, challengeScope, lease } = input;
    if (!isClaim(seller) || !isCanonicalJobId(jobId) || !isClaim(claim) || !isLeaseToken(lease) || (scope !== undefined && !isPlainObject(scope))
      || (challengeScope !== undefined && !exactKeys(challengeScope, internals.range ? SELLER_RFQ_CHALLENGE_SCOPE_KEYS : CHALLENGE_SCOPE_KEYS))) requestInvalid();
    const [scopeText, challengeText] = [scope, challengeScope].map((value) => (value === undefined ? undefined : canonicalText(value)));
    return transaction((tx) => {
      tx.assertLease(lease);
      const session = tx.readSession(jobId), row = holdingBegin.get(seller, jobId);
      if (!liveClaim(session, claim) || row?.claim !== claim || (internals.range && session.expiresAt !== row.scope_expires_at)) return null;
      const storedScope = storedJson(row.scope), storedChallenge = storedJson(row.challengeScope);
      if (!uint(row.scope_expires_at) || storedScope.expiresAt !== row.scope_expires_at) rowInvalid();
      if (storedChallenge.jobId !== row.jobId || sha256Hex(row.scope) !== row.scopeHash || sellerContextScopeHash(storedChallenge) !== storedScope.contextScopeHash) rowInvalid();
      if (row.buyer !== session.scope.buyer || row.seller !== session.scope.seller || canonicalize(storedChallenge.listingPin) !== canonicalize(session.scope.listingPin)) return null;
      if (scope !== undefined && !exactKeys(scope, Object.keys(storedScope))) requestInvalid();
      if ((scopeText !== undefined && scopeText !== row.scope) || (challengeText !== undefined && challengeText !== row.challengeScope)) conflict();
      return deepFreeze({ requestId: row.requestId, route: row.route, bodyHash: row.bodyHash, scope: storedScope, scopeHash: row.scopeHash, challengeScope: storedChallenge,
        expiresAt: row.scope_expires_at, revision: row.revision });
    });
  };

  // True unless a refusal's identity members are those of the begin row holding `jobId` (whose buyer must be `buyer`) for a bootstrap or
  // identity refusal, or all null for a begin refusal, a refusal with no job, or a job no begin row holds.
  const identityProblem = ({ seller, route, jobId, buyer, request }) => {
    const held = route === ROUTES.begin || jobId === null ? undefined : holdingBegin.get(seller, jobId);
    const expected = held === undefined ? {} : derivedRequest(held);
    return (held !== undefined && held.buyer !== buyer) || IDENTITY_KEYS.some((key) => canonicalize(request[key]) !== canonicalize(expected[key] ?? null));
  };
  const isRefusalMessage = (message) => typeof message === 'string' && Buffer.byteLength(message, 'utf8') <= MAX_REFUSAL_MESSAGE_BYTES && !/\p{Cc}/u.test(message);

  // The lease is asserted before anything else, and the handle's transaction checks the host again; a staged row is returned before
  // the identity and capacity checks, which run only for a write.
  const refusalWithin = (input) => {
    assertLease(input?.lease);
    const delegationEnd = input?.delegationExpiresAt;
    if (!exactKeys(input, delegationEnd === undefined ? REFUSAL_KEYS : [...REFUSAL_KEYS, 'delegationExpiresAt'])
      || (delegationEnd !== undefined && (!uint(delegationEnd) || delegationEnd === 0 || input.route === ROUTES.begin))) requestInvalid();
    const { seller, requestId, route, bodyHash, jobId, buyer, request, status, code, message, expectedRevision } = input;
    if (!isClaim(seller) || !isRequestId(requestId) || !Object.values(ROUTES).includes(route) || !isHash(bodyHash)
      || !((jobId === null && buyer === null) || (isCanonicalJobId(jobId) && isClaim(buyer))) || !Number.isInteger(status) || status < 400 || status > 599
      || typeof code !== 'string' || !REFUSAL_CODE.test(code) || !isRefusalMessage(message) || (expectedRevision !== null && !uint(expectedRevision))
      || refusalFormProblem(input, request)) requestInvalid();
    const requestText = canonicalText(request);
    if (!Object.hasOwn(REFUSAL_MESSAGES, code) || REFUSAL_MESSAGES[code] !== message) refuse('seller_session_refusal_message', 400);
    const bodyBytes = Buffer.from(canonicalize({ error: code, message }), 'utf8');
    return () => {
      const row = answerRow.get(seller, requestId), time = now();
      if (row !== undefined && (row.route !== route || row.bodyHash !== bodyHash || row.jobId !== jobId || row.buyer !== buyer)) conflict();
      if (row !== undefined && row.state !== 'reserved') return stagedAnswer(row);
      if ((row === undefined ? expectedRevision !== null : row.revision !== expectedRevision) || identityProblem(input)) conflict();
      if (jobRefusals.get(seller, jobId, time).count >= REFUSALS_PER_JOB || sellerRefusals.get(seller, time).count >= REFUSALS_PER_SELLER) {
        refuse('seller_session_refusal_capacity', 429);
      }
      const expiresAt = time + REFUSAL_RETENTION_MS;
      if (row === undefined) insertRefusal.run(seller, requestId, jobId, buyer, route, bodyHash, time, status, bodyBytes, requestText, expiresAt, delegationEnd ?? null);
      else if (stageRefusal.run(status, bodyBytes, requestText, expiresAt, delegationEnd ?? null, seller, requestId, expectedRevision).changes !== 1) conflict();
      return Object.freeze({ status, bodyBytes: Buffer.from(bodyBytes), revision: row === undefined ? 1 : expectedRevision + 1 });
    };
  };

  const stageRefusalAnswer = (input) => transaction(refusalWithin(input));

  // The attempt holds the write lock. A conflict or a refusal that cannot be staged rolls back both marks.
  const consumeUseOnAttempt = ({ jobId, nonce, consumedBy, refusal, lease }) => (_answer, attemptDb) => {
    if (attemptDb !== db || !db.inTransaction) requestInvalid();
    assertLease(lease);
    if (refusal.jobId !== jobId || refusal.requestId !== consumedBy || refusal.route !== ROUTES.identity) requestInvalid();
    const use = useRow.get(jobId, nonce);
    if (use === undefined || consumeUse.run(consumedBy, jobId, nonce, use.revision).changes !== 1) conflict();
    refusalWithin(refusal)();
  };

  // Reads the use row, then the live session, then the clock; only the update's own state and revision condition decides the race.
  const consumeChallengeUse = (input) => {
    if (!exactKeys(input, CONSUME_KEYS)) requestInvalid();
    const { tx, jobId, nonce, seller, buyer, contextScopeHash, consumedBy } = input;
    if (!isOpenTransaction(tx) || !isCanonicalJobId(jobId) || !isHash(nonce) || !isClaim(seller) || !isClaim(buyer) || !isHash(contextScopeHash)
      || !isRequestId(consumedBy)) requestInvalid();
    const use = useRow.get(jobId, nonce);
    // The ledger's own state and a readable clock are asked for a two-sided start or a price range alone.
    const strict = twoSidedChallenge(db, jobId) || Boolean(internals.range), issued = ledgerNonce.get(nonce);
    if (strict && (issued?.state !== 'issued' || issued.jobId !== jobId || issued.buyer !== buyer || issued.challengeScopeHash !== contextScopeHash)) conflict();
    if (use?.state !== 'issued' || (internals.range && issued.expiresAt !== use.nonceExpiresAt) || use.seller !== seller || use.buyer !== buyer || use.contextScopeHash !== contextScopeHash) conflict();
    if (!liveClaim(tx.readSession(jobId), use.claim)) conflict();
    const time = now();
    if (strict && !uint(time)) refuse('peer_clock_invalid', 503);
    if (use.nonceExpiresAt <= time || consumeUse.run(consumedBy, jobId, nonce, use.revision).changes !== 1) conflict();
    return Object.freeze({ nonceExpiresAt: use.nonceExpiresAt, bootstrapRequestId: use.bootstrapRequestId });
  };

  return Object.freeze({ reservePreCapability, readAnswerRow, completeAnswerRow, stageBeginAnswer, bootstrapAnswerOnIssue, readFrozenBegin, stageRefusalAnswer,
    consumeChallengeUse, consumeUseOnAttempt, REFUSAL_MESSAGES, delegatedDigest, delegationDigest });
}

/**
 * The session store's row rules that `sellerCapabilityStore` (seller-delegated-capabilities.mjs) builds on over the same tables: its
 * refusals, input checks, digests, the answer-row validators and identity opener, the table DDL and the row reads. The session
 * routes (seller-delegated-sessions.mjs) use only its refusal and input checks.
 */
export const delegatedSessionRows = Object.freeze({ refuse, requestInvalid, rowInvalid, conflict, uint, isPlainObject, exactKeys, isClaim, isHash, isRequestId,
  isLeaseToken, canonicalText, storedJson, scopedRows, liveClaim, delegatedDigest, delegationDigest, projectionProblem, answerView, openedIdentityBody, capabilityMeta, ROUTES,
  REQUEST_KEYS, CLAIM_PREFIX, SESSION_STORE_TABLES, ANSWER_ROW_SQL, HOLDING_BEGIN_SQL, USE_ROW_SQL });
