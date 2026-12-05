// The self-hosted seller's custody of the Ed25519 session keys a buyer's wallet delegates to. Each job has at most one key: a
// random 32-byte seed sealed with AES-256-GCM under the seller-supplied 32-byte encryption key, in a row of the host's private
// transport store, under its state lock. Only the key's claim leaves this module; no seed, key or signer does.
// Every write and every signature runs under the host's lease: the host holds its state lock, is not closed and sees no KILL or
// stop request. Reads stay available under KILL and refuse only once the host is closed or the lock is lost.
// Nothing here retires or deletes a key: with no authenticated proof that a purchase is over, the sweep keeps every key and
// records one report per job saying so.
// Over that custody's handle, `sellerSessionStore` keeps the session routes' request-ID answer rows, the begin row that holds a
// job, the single use of each bootstrap challenge nonce, and a bounded number of short-lived refusal rows. `sellerCapabilityStore`
// mints the identity route's capability, gates each delegated command with it, and binds its Agreement.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, isWirePayload, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { addressForClaim, claimForAddress, decodeSignature } from './demos-claims.mjs';
import { deepFreeze } from './seller-challenge-ledger.mjs';
import { SELLER_CONTEXT_SCOPE_KEYS, SellerTransportError, sellerContextScopeHash, sellerStoreInternals } from './seller-transport-auth.mjs';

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

/**
 * Checks the host option `delegatedSessions` and copies its key: it must be a plain object with exactly `encryptionKey`, a
 * Uint8Array of 32 bytes. Returns a frozen `{ bytes, zero() }`: `bytes` is the host's own copy and `zero()` fills it with zeros.
 * Throws a TypeError of code `seller_session_key_invalid`, naming no bytes and copying nothing, for any other value.
 */
export function copyDelegatedKey(delegatedSessions) {
  const key = exactKeys(delegatedSessions, ['encryptionKey']) ? delegatedSessions.encryptionKey : undefined;
  if (!(key instanceof Uint8Array) || key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw Object.assign(new TypeError('delegatedSessions must be { encryptionKey } with a Uint8Array of exactly 32 bytes'), { code: 'seller_session_key_invalid' });
  }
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

/**
 * The host's custody of delegated session keys over `store`, a transport store made with `delegatedKeys: true`. `encryptionKey`
 * is the host's copy of the seller's key, `seller` the Listing's seller claim and `listingPin` its pin. `lockHeld()` is the state
 * lock's ownership proof, `stopped()` the host's stop check (KILL or a stop request) and `closing()` whether the host is closed;
 * `now()` is the host clock. Returns a frozen `{ sessions, internals, hostLease }`:
 * - `sessions`, the host's public member: `begin({ jobId, buyer, listingPin, expiresAt }) -> { claim }` makes or replays a job's
 *   key, `state(jobId)` reads its row without decrypting it, `sweep() -> { scanned, reported }` writes each live key's report and
 *   `reports(cursor?) -> { items, nextCursor }` reads them, 100 per page.
 * - `internals`, the handle the host hands to its own routes: `db`, `transaction(fn)`, `registerSchema(id, ddl)`,
 *   `assertLease(lease)`, `now()`, `readSession(jobId)`, `signDelegatedRequest({ jobId, request, generation, lease })`,
 *   `reportRetirement(jobId, at)`, `seal(bytes, { label, jobId, version })` and `open({ ciphertext, nonce }, { label, jobId, version })`.
 * - `hostLease`, the token each `lease` argument must be.
 * Every refusal is a SellerTransportError with a fixed code and no cause. Throws a TypeError for a store without the key tables.
 */
export function openDelegatedCustody({ store, lockHeld, stopped, closing, now, encryptionKey, seller, listingPin }) {
  const { db, transaction: storeTransaction, delegatedKeys } = sellerStoreInternals(store);
  if (!delegatedKeys) throw new TypeError('openDelegatedCustody needs a transport store made with delegatedKeys: true');
  const pinText = canonicalize(listingPin);
  const held = () => { try { return lockHeld() === true; } catch { return false; } };
  const hostLease = Object.freeze({ assertCurrent() { if (closing() || stopped() || !held()) hostStopped(); } });
  const assertReadable = () => { if (closing() || !held()) hostStopped(); };
  const assertLease = (lease) => { if (lease !== hostLease) hostStopped(); hostLease.assertCurrent(); };
  const clock = () => { const time = now(); return uint(time) ? time : refuse('peer_clock_invalid', 503); };
  const withinLease = (fn) => storeTransaction(() => { hostLease.assertCurrent(); return fn(); });
  const rowOf = db.prepare('SELECT * FROM seller_delegated_keys WHERE jobId = ?');
  const insertRow = db.prepare('INSERT INTO seller_delegated_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, \'live\', 1)');
  const livePage = db.prepare('SELECT * FROM seller_delegated_keys WHERE status = \'live\' AND jobId > ? ORDER BY jobId LIMIT ?');
  const reportPage = db.prepare('SELECT jobId, code, at, revision FROM seller_delegated_retirement_reports WHERE jobId > ? ORDER BY jobId LIMIT ?');
  const upsertReport = db.prepare(`INSERT INTO seller_delegated_retirement_reports VALUES (?, ?, ?, ?)
    ON CONFLICT(jobId) DO UPDATE SET code = excluded.code, at = excluded.at, revision = excluded.revision`);
  // The latest report for a row: proof unavailable for an intact live key, retirement failed for one that does not open.
  const reportWithin = (row, at) => {
    const report = { jobId: row.jobId, code: row.status === 'live' && opens(encryptionKey, row) ? PROOF_UNAVAILABLE : RETIREMENT_FAILED, at, revision: row.revision };
    upsertReport.run(report.jobId, report.code, report.at, report.revision);
    return Object.freeze(report);
  };
  const readSession = (jobId) => {
    assertReadable();
    if (!isCanonicalJobId(jobId)) requestInvalid();
    const row = rowOf.get(jobId);
    return row === undefined ? null : rowView(row);
  };
  const tx = Object.freeze({ db, readSession, assertLease });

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
      const page = withinLease(() => livePage.all(after, PAGE_SIZE).map((row) => reportWithin(row, at)));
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

  const schemas = new Map();
  const registerSchema = (id, ddl) => {
    if (typeof id !== 'string' || !LABEL.test(id) || typeof ddl !== 'string' || ddl.length > MAX_SEALED_BYTES || (schemas.has(id) && schemas.get(id) !== ddl)) requestInvalid();
    if (schemas.has(id)) return;
    withinLease(() => db.exec(ddl));
    schemas.set(id, ddl);
  };
  const transaction = (fn) => {
    if (typeof fn !== 'function' || db.inTransaction) requestInvalid();
    return withinLease(() => fn(tx));
  };
  const reportRetirement = (jobId, at) => {
    hostLease.assertCurrent();
    if (!isCanonicalJobId(jobId) || !uint(at)) requestInvalid();
    clock();
    return withinLease(() => {
      const row = rowOf.get(jobId);
      return row === undefined ? refuse('seller_session_unknown_job', 404) : reportWithin(row, at);
    });
  };
  // Every check and the signature run in one synchronous turn; nothing is signed but the request's own signing bytes.
  const signDelegatedRequest = (input) => {
    assertKitOperationAdmitted('sellerDelegatedKey.sign');
    assertLease(input?.lease);
    const { jobId, request, generation } = exactKeys(input, SIGN_KEYS) ? input : requestInvalid();
    if (!isCanonicalJobId(jobId) || !isWirePayload(request, 'request') || !uint(generation)) requestInvalid();
    const signingBytes = wireEnvelopeSigningBytes(request);
    const row = rowOf.get(jobId);
    if (row === undefined) refuse('seller_session_unknown_job', 404);
    if (request.jobId !== jobId || request.buyer !== row.buyer || request.seller !== row.seller || canonicalize(request.listingPin) !== row.listingPin
      || row.status !== 'live') refuse('seller_session_request_conflict', 409);
    if (row.expiresAt <= clock() || request.expiresAt > row.expiresAt) refuse('seller_session_expired', 408);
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

  const sessions = Object.freeze({ begin, state: readSession, sweep, reports });
  const internals = Object.freeze({ db, transaction, registerSchema, assertLease, now: clock, readSession, signDelegatedRequest, reportRetirement, seal, open });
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
// Unexpired refusal rows allowed per job (the rows with no job count as one job) and per seller.
const REFUSALS_PER_JOB = 16;
const REFUSALS_PER_SELLER = 4096;
// The fixed, nonsecret text stored with each code a session route may stage as a refusal; no other code or text is stored.
const REFUSAL_MESSAGES = Object.freeze({
  context_scope_invalid: 'The context scope is not acceptable.',
  context_generated_at: 'The context scope time is outside the allowed window.',
  peer_context_mismatch: 'The identity was not presented by the session buyer.',
  seller_session_request_conflict: 'The request conflicts with an earlier request.',
});
/**
 * The nine Base paths a delegated capability may call: the seven command routes and the two context routes. The commitment
 * signature route is not delegated. A capability's `allowedRoutes` come only from this frozen array.
 */
export const DELEGATED_COMMAND_ROUTES = Object.freeze(['proposals', 'state', 'commitments', 'payments', 'bundleRequest', 'bundleCountersignature',
  'bundleBuyerCopy', 'contextChallenge', 'context'].map((name) => DACS_SELLER_HTTP_PATHS[name]));
const CAPABILITY_LABEL = 'seller-session-capability';
// A capability is a bearer of 32 random bytes as unpadded base64url.
const BEARER_BYTES = 32;
const BEARER = /^[A-Za-z0-9_-]{43}$/;
// The largest identity presentation kept: half the 64 KiB request bound, so the context body that carries it still fits.
const MAX_PRESENTATION_BYTES = 32 * 1024;
const MAX_ENDPOINT_LENGTH = 2048;
const MINT_KEYS = ['store', 'jobId', 'nonce', 'presentationHash', 'presentationBytes', 'scope', 'verifiedEndpoint', 'requestId', 'request', 'expectedRevision', 'lease'];
const MINT_SCOPE_KEYS = ['buyer', 'seller', 'jobId', 'listingPin', 'contextScopeHash', 'allowedRoutes', 'expiresAt'];
const GATE_KEYS = ['capability', 'delegation', 'requestId', 'route', 'bodyHash', 'now', 'lease'];
const BIND_KEYS = ['jobId', 'capabilityDigest', 'agreementHash', 'expectedGeneration', 'lease'];
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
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
  CREATE TABLE IF NOT EXISTS seller_delegated_capabilities (capabilityDigest TEXT PRIMARY KEY, jobId TEXT NOT NULL, nonce TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1), expiresAt INTEGER NOT NULL, endpoint TEXT NOT NULL, agreementHash TEXT, presentationBytes BLOB NOT NULL,
    sealedCiphertext BLOB NOT NULL, sealedNonce BLOB NOT NULL, delegationHash TEXT NOT NULL, delegation_expires_at INTEGER NOT NULL, scope TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1), UNIQUE (jobId, nonce));`;
// An answer row; an identity row also carries its capability's generation, expiry and sealed answer.
const ANSWER_ROW_SQL = `SELECT a.*, c.generation AS capability_generation, c.expiresAt AS capability_expires_at, c.sealedCiphertext, c.sealedNonce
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
  return Object.freeze({ requestId: row.requestId, route: row.route, bodyHash: row.bodyHash, state: row.state, outcome: row.outcome, status: row.status,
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
 * - `readAnswerRow({ seller, requestId, lease })`: null or the frozen
 *   `{ requestId, route, bodyHash, state, outcome, status, bodyBytes, request, revision, proofHeader }`. An identity answer is held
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
 * - `stageRefusalAnswer({ seller, requestId, route, bodyHash, jobId, buyer, request, status, code, message, expectedRevision, lease })`:
 *   stages the canonical body `{ error: code, message }` with an HTTP status of 400 to 599 as a refusal row that holds no job and
 *   replays for 600 s. It inserts one with `expectedRevision` null, stages a reserved row at that revision, and returns any staged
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
  const answerRow = db.prepare(ANSWER_ROW_SQL);
  const holdingBegin = db.prepare(HOLDING_BEGIN_SQL);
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
  const ledgerNonce = db.prepare('SELECT jobId, buyer, challengeScopeHash FROM kit_challenges WHERE nonce = ?');
  const insertRefusal = db.prepare(`INSERT INTO seller_delegated_answers (seller, requestId, jobId, buyer, route, bodyHash, reserved_at, state, outcome, status,
    bodyBytes, request, refusal_expires_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 'answer-pending', 'refusal', ?, ?, ?, ?, 1)`);
  const stageRefusal = db.prepare(`UPDATE seller_delegated_answers SET state = 'answer-pending', outcome = 'refusal', status = ?, bodyBytes = ?, request = ?,
    refusal_expires_at = ?, revision = revision + 1 WHERE seller = ? AND requestId = ? AND state = 'reserved' AND revision = ?`);
  const jobRefusals = db.prepare(`SELECT count(*) AS count FROM seller_delegated_answers
    WHERE seller = ? AND jobId IS ? AND outcome = 'refusal' AND refusal_expires_at > ?`);
  const sellerRefusals = db.prepare('SELECT count(*) AS count FROM seller_delegated_answers WHERE seller = ? AND outcome = \'refusal\' AND refusal_expires_at > ?');
  const deleteExpiredRefusals = db.prepare('DELETE FROM seller_delegated_answers WHERE seller = ? AND outcome = \'refusal\' AND refusal_expires_at <= ?');
  const deleteStaleReserved = db.prepare('DELETE FROM seller_delegated_answers WHERE seller = ? AND state = \'reserved\' AND reserved_at <= ?');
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
    if (jobId !== null) releaseHold.run(seller, jobId, time);
  };

  const reservePreCapability = (input) => {
    if (!exactKeys(input, RESERVE_KEYS)) requestInvalid();
    const { seller, jobId, buyer, requestId, route, bodyHash, delegationHash, scope, scopeHash, challengeScope, lease } = input;
    const begin = route === ROUTES.begin;
    if (!isClaim(seller) || !isCanonicalJobId(jobId) || !isClaim(buyer) || !isRequestId(requestId) || !Object.values(ROUTES).includes(route) || !isHash(bodyHash)
      || !isHash(scopeHash) || (begin ? delegationHash !== null : !isHash(delegationHash)) || !isPlainObject(scope)
      || !exactKeys(challengeScope, CHALLENGE_SCOPE_KEYS) || !isLeaseToken(lease)) requestInvalid();
    const scopeText = canonicalText(scope), challengeText = canonicalText(challengeScope);
    if (challengeScope.jobId !== jobId || challengeScope.buyer !== buyer || challengeScope.seller !== seller || sha256Hex(scopeText) !== scopeHash
      || sellerContextScopeHash(challengeScope) !== scope.contextScopeHash) conflict();
    return transaction((tx) => {
      tx.assertLease(lease);
      const time = now();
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
      || (challengeScope !== undefined && !exactKeys(challengeScope, CHALLENGE_SCOPE_KEYS))) requestInvalid();
    const [scopeText, challengeText] = [scope, challengeScope].map((value) => (value === undefined ? undefined : canonicalText(value)));
    return transaction((tx) => {
      tx.assertLease(lease);
      const session = tx.readSession(jobId), row = holdingBegin.get(seller, jobId);
      if (!liveClaim(session, claim) || row?.claim !== claim) return null;
      const storedScope = storedJson(row.scope), storedChallenge = storedJson(row.challengeScope);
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
  const stageRefusalAnswer = (input) => {
    assertLease(input?.lease);
    if (!exactKeys(input, REFUSAL_KEYS)) requestInvalid();
    const { seller, requestId, route, bodyHash, jobId, buyer, request, status, code, message, expectedRevision } = input;
    if (!isClaim(seller) || !isRequestId(requestId) || !Object.values(ROUTES).includes(route) || !isHash(bodyHash)
      || !((jobId === null && buyer === null) || (isCanonicalJobId(jobId) && isClaim(buyer))) || !Number.isInteger(status) || status < 400 || status > 599
      || typeof code !== 'string' || !REFUSAL_CODE.test(code) || !isRefusalMessage(message) || (expectedRevision !== null && !uint(expectedRevision))
      || refusalFormProblem(input, request)) requestInvalid();
    const requestText = canonicalText(request);
    if (!Object.hasOwn(REFUSAL_MESSAGES, code) || REFUSAL_MESSAGES[code] !== message) refuse('seller_session_refusal_message', 400);
    const bodyBytes = Buffer.from(canonicalize({ error: code, message }), 'utf8');
    return transaction(() => {
      const row = answerRow.get(seller, requestId), time = now();
      if (row !== undefined && (row.route !== route || row.bodyHash !== bodyHash || row.jobId !== jobId || row.buyer !== buyer)) conflict();
      if (row !== undefined && row.state !== 'reserved') return stagedAnswer(row);
      if ((row === undefined ? expectedRevision !== null : row.revision !== expectedRevision) || identityProblem(input)) conflict();
      if (jobRefusals.get(seller, jobId, time).count >= REFUSALS_PER_JOB || sellerRefusals.get(seller, time).count >= REFUSALS_PER_SELLER) {
        refuse('seller_session_refusal_capacity', 429);
      }
      const expiresAt = time + REFUSAL_RETENTION_MS;
      if (row === undefined) insertRefusal.run(seller, requestId, jobId, buyer, route, bodyHash, time, status, bodyBytes, requestText, expiresAt);
      else if (stageRefusal.run(status, bodyBytes, requestText, expiresAt, seller, requestId, expectedRevision).changes !== 1) conflict();
      return Object.freeze({ status, bodyBytes: Buffer.from(bodyBytes), revision: row === undefined ? 1 : expectedRevision + 1 });
    });
  };

  // Reads the use row, then the live session, then the clock; only the update's own state and revision condition decides the race.
  const consumeChallengeUse = (input) => {
    if (!exactKeys(input, CONSUME_KEYS)) requestInvalid();
    const { tx, jobId, nonce, seller, buyer, contextScopeHash, consumedBy } = input;
    if (!isOpenTransaction(tx) || !isCanonicalJobId(jobId) || !isHash(nonce) || !isClaim(seller) || !isClaim(buyer) || !isHash(contextScopeHash)
      || !isRequestId(consumedBy)) requestInvalid();
    const use = useRow.get(jobId, nonce);
    if (use?.state !== 'issued' || use.seller !== seller || use.buyer !== buyer || use.contextScopeHash !== contextScopeHash) conflict();
    if (!liveClaim(tx.readSession(jobId), use.claim) || use.nonceExpiresAt <= now() || consumeUse.run(consumedBy, jobId, nonce, use.revision).changes !== 1) conflict();
    return Object.freeze({ nonceExpiresAt: use.nonceExpiresAt, bootstrapRequestId: use.bootstrapRequestId });
  };

  return Object.freeze({ reservePreCapability, readAnswerRow, completeAnswerRow, stageBeginAnswer, bootstrapAnswerOnIssue, readFrozenBegin, stageRefusalAnswer,
    consumeChallengeUse, REFUSAL_MESSAGES, delegatedDigest, delegationDigest });
}

const presentationInvalid = () => refuse('seller_session_presentation_invalid', 400);
const capabilityExpired = () => refuse('seller_session_capability_expired', 408);
const isEndpoint = (value) => typeof value === 'string' && value.length <= MAX_ENDPOINT_LENGTH && URL.canParse(value);
// The `sessionNonce` of identity presentation bytes that are canonical UTF-8 JSON of at most 32 KiB; undefined for any other value.
function presentationNonce(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PRESENTATION_BYTES) return undefined;
  try {
    const text = STRICT_UTF8.decode(bytes), value = JSON.parse(text);
    return isPlainObject(value) && canonicalize(value) === text ? value.sessionNonce : undefined;
  } catch { return undefined; }
}
// True unless `scope` is a mint's closed scope: two claims, a job ID, a Listing pin record, a context hash, the delegated command
// routes and a safe-integer expiry.
const mintScopeProblem = (scope) => !exactKeys(scope, MINT_SCOPE_KEYS) || !isClaim(scope.buyer) || !isClaim(scope.seller) || !isCanonicalJobId(scope.jobId)
  || !isPlainObject(scope.listingPin) || !isHash(scope.contextScopeHash) || !Number.isSafeInteger(scope.expiresAt)
  || canonicalText(scope.allowedRoutes) !== canonicalize(DELEGATED_COMMAND_ROUTES);

/**
 * The capability side of the session routes over `internals`, the handle `openDelegatedCustody` returns, beside `sellerSessionStore`
 * over the same handle; it registers the same tables. Each member takes one closed argument object and runs in one transaction of
 * the handle that first asserts its `lease`. Refusals are SellerTransportErrors of fixed code and no cause, thrown before any write:
 * `seller_session_request_invalid` for a missing or malformed member, `seller_session_request_conflict` for one that disagrees with a
 * stored binding, `seller_session_row_invalid` for a stored row that fails its own checks, `seller_session_presentation_invalid` for
 * an identity presentation that fails its checks, `seller_session_capability_expired` once the handle's clock reaches a capability's
 * or its delegation's expiry, and `seller_stopped` for a `lease` that is not the host's current one. Returns a frozen store:
 * - `mintCapability({ store, jobId, nonce, presentationHash, presentationBytes, scope, verifiedEndpoint, requestId, request,
 *   expectedRevision, lease })` -> `{ capability, generation, expiresAt, status, bodyBytes }`. For the reserved identity row, in one
 *   commit: consumes the nonce's challenge use through `store` (the session store), stores the capability with the exact presentation
 *   bytes, `verifiedEndpoint` and the bootstrap's delegation, stages the answer `{ capability, scope, generation, expiresAt, request }`
 *   sealed, and advances the job's generation by one. `scope` is `{ buyer, seller, jobId, listingPin, contextScopeHash, allowedRoutes,
 *   expiresAt }` as the begin row holding the job has them, with `DELEGATED_COMMAND_ROUTES`; `request` is the fifteen-member request
 *   with `generation` null and `expiresAt` the bootstrap's stored delegation expiry. The answer's expiry is the earliest of the
 *   session, nonce, delegation and scope expiries. A staged row returns its answer without minting again.
 * - `requireDelegatedCapability({ capability, delegation, requestId, route, bodyHash, now, lease })` -> `{ jobId, scope, generation }`:
 *   the command gate. The capability must be unexpired and of the live session's generation, `route` one of its routes, and the
 *   delegation the one stored at bootstrap, naming the session's key. `scope` is `{ buyer, seller, listingPin, contextScopeHash,
 *   agreementHash, allowedRoutes, identityPresentationHash, endpoint }`. `now` is not read: the handle's clock decides.
 * - `readIdentityPresentation({ jobId, capabilityDigest, lease })` -> `{ presentationBytes, presentationHash, nonce, expiresAt }`: a
 *   copy of the presentation bytes an unexpired capability of the live generation stores.
 * - `bindDelegatedAgreement({ jobId, capabilityDigest, agreementHash, expectedGeneration, lease })` -> `{ agreementHash, generation }`:
 *   binds the Agreement once; the same hash again returns the stored pair, and another hash is a conflict.
 * - `readBootstrapDelegation({ jobId, nonce, lease })` -> `{ delegationHash, delegationExpiresAt, consumed }`: the delegation that the
 *   completed bootstrap answer of the nonce's challenge use stored, and whether that nonce is consumed.
 * `capabilityDigest` is the session store's `delegatedDigest` of the capability's UTF-8 bytes.
 */
export function sellerCapabilityStore(internals) {
  const { db, transaction, registerSchema, now, seal, open } = internals;
  registerSchema('delegated-session-store', SESSION_STORE_TABLES);
  const answerRow = db.prepare(ANSWER_ROW_SQL);
  const holdingBegin = db.prepare(HOLDING_BEGIN_SQL);
  const useRow = db.prepare(USE_ROW_SQL);
  const capabilityOf = db.prepare('SELECT * FROM seller_delegated_capabilities WHERE capabilityDigest = ?');
  const insertCapability = db.prepare('INSERT INTO seller_delegated_capabilities VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1)');
  const stageIdentity = db.prepare(`UPDATE seller_delegated_answers SET state = 'answer-pending', outcome = 'success', status = 200, request = ?, claim = ?,
    nonce = ?, nonce_expires_at = ?, delegation_expires_at = ?, revision = revision + 1 WHERE seller = ? AND requestId = ? AND state = 'reserved' AND revision = ?`);
  const advanceGeneration = db.prepare(`UPDATE seller_delegated_keys SET generation = generation + 1, revision = revision + 1
    WHERE jobId = ? AND status = 'live' AND revision = ? AND generation = ?`);
  const bindRow = db.prepare('UPDATE seller_delegated_capabilities SET agreementHash = ?, revision = revision + 1 WHERE capabilityDigest = ? AND agreementHash IS NULL AND revision = ?');

  // The completed bootstrap answer a challenge use names, with its delegation; a refusal or an altered row is no bootstrap answer.
  const bootstrapOf = (use) => {
    const row = answerRow.get(use.seller, use.bootstrapRequestId);
    if (row?.route !== ROUTES.bootstrap) conflict();
    if (row.outcome === 'refusal') rowInvalid();
    if (row.state !== 'completed' || row.claim !== use.claim) conflict();
    answerView(row);
    if (!isHash(row.delegationHash) || !Number.isSafeInteger(row.delegation_expires_at) || row.nonce !== use.nonce) rowInvalid();
    return row;
  };
  // The only generation writer: one conditional update of the live session at the revision and generation read in this transaction.
  const advanceDelegatedGeneration = ({ tx, jobId, expectedRevision, expectedGeneration, lease }) => {
    tx.assertLease(lease);
    const session = tx.readSession(jobId);
    if (session?.status !== 'live' || session.revision !== expectedRevision || session.generation !== expectedGeneration || session.expiresAt <= now()
      || advanceGeneration.run(jobId, expectedRevision, expectedGeneration).changes !== 1) conflict();
    return Object.freeze({ generation: expectedGeneration + 1, revision: expectedRevision + 1 });
  };
  // True when a mint scope disagrees with the begin row holding its job.
  const scopeConflict = (scope, begin) => scope.buyer !== begin.buyer || scope.seller !== begin.seller || scope.expiresAt !== begin.scope_expires_at
    || canonicalText(scope.listingPin) !== canonicalize(storedJson(begin.challengeScope).listingPin) || scope.contextScopeHash !== storedJson(begin.scope).contextScopeHash;
  // A staged identity row's answer, for a mint retried with the same nonce, presentation and request.
  const mintedAnswer = (row, { nonce, presentationHash, request }) => {
    if (row.outcome !== 'success') conflict();
    const opened = openedIdentityBody(open, row);
    try {
      const staged = answerView({ ...row, bodyBytes: opened }), body = JSON.parse(opened.toString('utf8'));
      if (request.expiresAt !== row.delegation_expires_at) requestInvalid();
      if (row.nonce !== nonce || body.scope.identityPresentationHash !== presentationHash || !exactKeys(request, REQUEST_KEYS) || request.generation !== null
        || projectionProblem(row, ROUTES.identity, { ...request, expiresAt: staged.request.expiresAt, generation: staged.request.generation })) conflict();
      return Object.freeze({ capability: body.capability, generation: body.generation, expiresAt: body.expiresAt, status: staged.status, bodyBytes: staged.bodyBytes });
    } finally { opened.fill(0); }
  };

  const mintCapability = (input) => {
    if (!exactKeys(input, MINT_KEYS)) requestInvalid();
    const { store, jobId, nonce, presentationHash, presentationBytes, scope, verifiedEndpoint, requestId, request, expectedRevision, lease } = input;
    if (typeof store?.consumeChallengeUse !== 'function' || !isCanonicalJobId(jobId) || !isHash(nonce) || !isHash(presentationHash) || mintScopeProblem(scope)
      || !isEndpoint(verifiedEndpoint) || !isRequestId(requestId) || !isPlainObject(request) || !Number.isSafeInteger(request.expiresAt) || !uint(expectedRevision)
      || !isLeaseToken(lease)) requestInvalid();
    if (presentationNonce(presentationBytes) !== nonce || sha256Hex(presentationBytes) !== presentationHash) presentationInvalid();
    if (scope.jobId !== jobId) conflict();
    const random = randomBytes(BEARER_BYTES), capability = random.toString('base64url');
    random.fill(0);
    return transaction((tx) => {
      tx.assertLease(lease);
      const session = tx.readSession(jobId), seller = session?.scope.seller ?? null, row = answerRow.get(seller, requestId);
      if (row?.route !== ROUTES.identity || row.jobId !== jobId) conflict();
      if (row.state !== 'reserved') return mintedAnswer(row, input);
      const begin = holdingBegin.get(seller, jobId);
      if (row.revision !== expectedRevision || !liveClaim(session, begin?.claim) || scopeConflict(scope, begin)) conflict();
      store.consumeChallengeUse({ tx, jobId, nonce, seller, buyer: begin.buyer, contextScopeHash: scope.contextScopeHash, consumedBy: requestId });
      const use = useRow.get(jobId, nonce), bootstrap = bootstrapOf(use);
      if (bootstrap.delegationHash !== row.delegationHash) conflict();
      if (request.expiresAt !== bootstrap.delegation_expires_at) requestInvalid();
      const expiresAt = Math.min(session.expiresAt, use.nonceExpiresAt, bootstrap.delegation_expires_at, begin.scope_expires_at), generation = session.generation + 1;
      const stored = { ...request, expiresAt, generation };
      if (!exactKeys(request, REQUEST_KEYS) || request.generation !== null
        || projectionProblem({ ...row, nonce, capability_expires_at: expiresAt, capability_generation: generation }, ROUTES.identity, stored)) conflict();
      const capabilityScope = { buyer: begin.buyer, seller, listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, allowedRoutes: DELEGATED_COMMAND_ROUTES,
        identityPresentationHash: presentationHash };
      const bodyBytes = Buffer.from(canonicalize({ capability, scope: { ...capabilityScope, jobId, agreementHash: null, expiresAt, generation,
        delegationHash: bootstrap.delegationHash }, generation, expiresAt, request: stored }), 'utf8');
      try {
        const sealed = seal(bodyBytes, capabilityMeta(jobId));
        insertCapability.run(delegatedDigest(Buffer.from(capability, 'utf8')), jobId, nonce, generation, expiresAt, verifiedEndpoint, presentationBytes, sealed.ciphertext,
          sealed.nonce, bootstrap.delegationHash, bootstrap.delegation_expires_at, canonicalize(capabilityScope));
        if (stageIdentity.run(canonicalize(stored), session.claim, nonce, use.nonceExpiresAt, bootstrap.delegation_expires_at, seller, requestId, expectedRevision).changes !== 1
          || advanceDelegatedGeneration({ tx, jobId, expectedRevision: session.revision, expectedGeneration: session.generation, lease }).generation !== generation) conflict();
        return Object.freeze({ capability, generation, expiresAt, status: 200, bodyBytes: Buffer.from(bodyBytes) });
      } finally { bodyBytes.fill(0); }
    });
  };

  // The capability row a bearer digest names, with its stored scope; an unknown digest is a conflict.
  const capabilityRow = (digest) => {
    const row = capabilityOf.get(digest);
    return row === undefined ? conflict() : { ...row, scope: storedJson(row.scope) };
  };
  const liveGeneration = (session, row) => session?.status === 'live' && session.generation === row.generation;
  const assertUnexpired = (row) => { const time = now(); if (row.expiresAt <= time || row.delegation_expires_at <= time) capabilityExpired(); };
  const presentationIntact = (row) => sha256Hex(row.presentationBytes) === row.scope.identityPresentationHash && presentationNonce(row.presentationBytes) === row.nonce;

  const requireDelegatedCapability = (input) => {
    if (!exactKeys(input, GATE_KEYS)) requestInvalid();
    const { capability, delegation, requestId, route, bodyHash, lease } = input;
    if (typeof capability !== 'string' || !BEARER.test(capability) || !isRequestId(requestId) || typeof route !== 'string' || !isHash(bodyHash)
      || !isLeaseToken(lease)) requestInvalid();
    const delegationHash = delegationDigest(delegation), { payload } = delegation;
    return transaction((tx) => {
      tx.assertLease(lease);
      const row = capabilityRow(delegatedDigest(Buffer.from(capability, 'utf8'))), { scope } = row, session = tx.readSession(row.jobId);
      if (!liveGeneration(session, row)) conflict();
      assertUnexpired(row);
      // The delegation hash already binds the parties, job, Listing pin and session key; each is still compared with the session's.
      if (!scope.allowedRoutes.includes(route) || delegationHash !== row.delegationHash || payload.expiresAt !== row.delegation_expires_at || payload.buyer !== scope.buyer
        || payload.seller !== scope.seller || payload.jobId !== row.jobId || canonicalize(payload.listingPin) !== canonicalize(scope.listingPin)
        || `${CLAIM_PREFIX}${payload.sessionPublicKey}` !== session.claim) conflict();
      if (!presentationIntact(row)) rowInvalid();
      return deepFreeze({ jobId: row.jobId, generation: row.generation, scope: { buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
        contextScopeHash: scope.contextScopeHash, agreementHash: row.agreementHash, allowedRoutes: scope.allowedRoutes,
        identityPresentationHash: scope.identityPresentationHash, endpoint: row.endpoint } });
    });
  };

  const readIdentityPresentation = (input) => {
    if (!exactKeys(input, ['jobId', 'capabilityDigest', 'lease']) || !isCanonicalJobId(input.jobId) || !isLeaseToken(input.lease)) requestInvalid();
    if (!isHash(input.capabilityDigest)) presentationInvalid();
    return transaction((tx) => {
      tx.assertLease(input.lease);
      const found = capabilityOf.get(input.capabilityDigest), row = found === undefined ? null : { ...found, scope: storedJson(found.scope) };
      if (row?.jobId !== input.jobId || row.expiresAt <= now() || !liveGeneration(tx.readSession(input.jobId), row) || !presentationIntact(row)) presentationInvalid();
      return Object.freeze({ presentationBytes: Buffer.from(row.presentationBytes), presentationHash: row.scope.identityPresentationHash, nonce: row.nonce,
        expiresAt: row.expiresAt });
    });
  };

  const bindDelegatedAgreement = (input) => {
    if (!exactKeys(input, BIND_KEYS)) requestInvalid();
    const { jobId, capabilityDigest, agreementHash, expectedGeneration, lease } = input;
    if (!isCanonicalJobId(jobId) || !isHash(capabilityDigest) || !isHash(agreementHash) || !uint(expectedGeneration) || !isLeaseToken(lease)) requestInvalid();
    return transaction((tx) => {
      tx.assertLease(lease);
      const row = capabilityRow(capabilityDigest);
      if (row.jobId !== jobId) conflict();
      assertUnexpired(row);
      if (!liveGeneration(tx.readSession(jobId), row) || row.generation !== expectedGeneration || (row.agreementHash ?? agreementHash) !== agreementHash) conflict();
      if (row.agreementHash === null && bindRow.run(agreementHash, capabilityDigest, row.revision).changes !== 1) conflict();
      return Object.freeze({ agreementHash, generation: row.generation });
    });
  };

  const readBootstrapDelegation = (input) => {
    if (!exactKeys(input, ['jobId', 'nonce', 'lease']) || !isCanonicalJobId(input.jobId) || !isHash(input.nonce) || !isLeaseToken(input.lease)) requestInvalid();
    return transaction((tx) => {
      tx.assertLease(input.lease);
      const use = useRow.get(input.jobId, input.nonce);
      if (use === undefined || !liveClaim(tx.readSession(input.jobId), use.claim)) conflict();
      const row = bootstrapOf(use);
      return Object.freeze({ delegationHash: row.delegationHash, delegationExpiresAt: row.delegation_expires_at, consumed: use.state === 'consumed' });
    });
  };

  return Object.freeze({ mintCapability, requireDelegatedCapability, readIdentityPresentation, bindDelegatedAgreement, readBootstrapDelegation });
}
