// The self-hosted seller's custody of the Ed25519 session keys a buyer's wallet delegates to. Each job has at most one key: a
// random 32-byte seed sealed with AES-256-GCM under the seller-supplied 32-byte encryption key, in a row of the host's private
// transport store, under its state lock. Only the key's claim leaves this module; no seed, key or signer does.
// Every write and every signature runs under the host's lease: the host holds its state lock, has not begun to close and sees no
// KILL or stop request. Reads stay available under KILL and refuse only once the host begins to close or the lock is lost.
// Nothing here retires or deletes a key: with no authenticated proof that a purchase is over, the sweep keeps every key and
// records one report per job saying so.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { canonicalize, isCanonicalJobId } from '@kynesyslabs/dacs';
import { isWirePayload, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { addressForClaim, claimForAddress } from './demos-claims.mjs';
import { deepFreeze } from './seller-challenge-ledger.mjs';
import { SellerTransportError, sellerStoreInternals } from './seller-transport-auth.mjs';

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
const isBuyerClaim = (claim) => { try { return claimForAddress(addressForClaim(claim)) === claim; } catch { return false; } };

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
  const internals = Object.freeze({ db, transaction, registerSchema, assertLease, now: clock, readSession, signDelegatedRequest, reportRetirement, seal, open });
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
    if (!isCanonicalJobId(jobId) || !isBuyerClaim(buyer) || buyer === seller || !samePin || !Number.isSafeInteger(expiresAt)) requestInvalid();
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
