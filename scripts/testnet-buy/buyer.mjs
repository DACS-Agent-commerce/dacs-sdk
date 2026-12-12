// The testnet buy driver's buyer helpers: the durable buyer state and its handoff secret, the owner's seller enrollment
// file, the selection binder that pins the one chain-verified Listing and its seller, the readers the keystore session
// asks, and the bounded read and check of the seller's signed discovery document. They read and write only the run's
// state directory and the enrollment file, and make one network read: the discovery document.
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, parseDemosAgentClaimReference } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, TESTNET_PROFILE_TP1, isPublicEndpoint, isTp1WireProfile, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { PURCHASE_STATE_SCHEMA, createPurchaseOperations, createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';

const SECRET_FILE = 'handoff-secret';
const DATABASE_FILE = 'purchases.sqlite';
const SECRET_BYTES = 32;
const SECRET_TEXT_LENGTH = SECRET_BYTES * 2;
const SECRET_TEXT = /^[0-9a-f]{64}$/;
const ENROLLMENT_MAX_BYTES = 65_536;
const ENROLLMENT_KEYS = ['claim', 'profile', 'modules', 'evidence', 'revoked'];
const DISCOVERY_DEADLINE_MS = 10_000;
const LOCAL_WALLET_ISSUER = 'local-wallet';
const HASH = /^[0-9a-f]{64}$/;

const refusal = (code, message, options) => Object.assign(new Error(message, options), { code });
const hasExactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

async function withHandle(opening, work) {
  const handle = await opening;
  try { return await work(handle); } finally { await handle.close(); }
}

// The bytes of a small regular file only its owner can read or write. No link is followed, and a FIFO or device
// cannot block the open. Throws the caller's refusal, keeping the file system's error as the cause.
async function readOwnerOnlyFile(fsOps, path, maxBytes, refuse) {
  const opening = fsOps.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((cause) => { throw refuse('could not be opened as a file without following links', { cause }); });
  return withHandle(opening, async (file) => {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw refuse('is not a regular file readable by its owner only');
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw refuse(`is over ${maxBytes} bytes`);
    return buffer.subarray(0, bytesRead);
  });
}

async function createHandoffSecret(fsOps, stateDir) {
  const secret = randomBytes(SECRET_BYTES).toString('hex');
  await withHandle(fsOps.open(join(stateDir, SECRET_FILE), 'wx', 0o600), async (file) => { await file.writeFile(secret, 'utf8'); await file.sync(); });
  await withHandle(fsOps.open(stateDir, 'r'), (dir) => dir.sync());
  return secret;
}

async function readHandoffSecret(fsOps, stateDir) {
  const refuse = (why, options) => refusal('handoff_secret_invalid', `the handoff secret ${why}`, options);
  const secret = (await readOwnerOnlyFile(fsOps, join(stateDir, SECRET_FILE), SECRET_TEXT_LENGTH, refuse)).toString('utf8');
  if (!SECRET_TEXT.test(secret)) throw refuse('is not 64 lowercase hex characters');
  return secret;
}

// The client's purchase store admits a rollback-journal database only with synchronous EXTRA, a per-connection setting.
function openDatabase(stateDir, mode) {
  let db;
  try {
    db = new DatabaseSync(join(stateDir, DATABASE_FILE), { readOnly: mode === 'readback' });
    db.exec('PRAGMA synchronous = EXTRA');
    if (mode === 'buy') db.exec(PURCHASE_STATE_SCHEMA);
    return db;
  } catch (cause) {
    db?.close();
    throw refusal('state_dir_invalid', 'the purchase database could not be opened', { cause });
  }
}

/**
 * soleRetainedPurchase({ db, ops }) reads the one retained purchase and returns `{ accountId, operationId, token }`, the
 * token derived from the persisted secret with `ops.handoffTokenFor`. Reads only. Throws Error
 * `retained_purchase_not_singular` when there is not exactly one purchase row.
 */
export function soleRetainedPurchase({ db, ops }) {
  const rows = db.prepare("SELECT id, account_id FROM operations WHERE kind = 'purchase' LIMIT 2").all();
  if (rows.length !== 1) throw refusal('retained_purchase_not_singular', 'the state directory does not hold exactly one purchase');
  const [{ id, account_id: accountId }] = rows;
  return { accountId, operationId: id, token: ops.handoffTokenFor(id) };
}

/**
 * openBuyerState({ stateDir, mode, validatedPolicy, fsOps, now }) opens the purchase state in the run's 0700 state
 * directory and returns `{ db, store, ops, policy, handoffSecret, close }`. `validatedPolicy` is the tuple the CLI's one
 * openPurchasePolicy call returned; this never opens the policy file. `now` returns epoch milliseconds. On `buy` it creates
 * the handoff secret (32 random bytes as hex, exclusive, mode 0600, file and directory synced), then the database and
 * its schema. On `readback` it reads the existing secret without following links, opens the database read-only and
 * requires the secret to authenticate the sole retained purchase. Throws Error `handoff_secret_invalid`,
 * `state_dir_invalid` or `retained_purchase_not_singular`, or the file system's error when the `buy` secret cannot be created.
 */
export async function openBuyerState({ stateDir, mode, validatedPolicy, fsOps = nodeFs, now }) {
  if (mode !== 'buy' && mode !== 'readback') throw refusal('state_dir_invalid', 'the state mode must be buy or readback');
  const handoffSecret = mode === 'buy' ? await createHandoffSecret(fsOps, stateDir) : await readHandoffSecret(fsOps, stateDir);
  const db = openDatabase(stateDir, mode);
  try {
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: validatedPolicy.handoffTtlMs, now });
    if (mode === 'readback') {
      const { operationId, token } = soleRetainedPurchase({ db, ops });
      if (ops.getByHandoff(operationId, token)?.id !== operationId) throw refusal('handoff_secret_invalid', 'the handoff secret does not authenticate the retained purchase');
    }
    return { db, store, ops, policy: validatedPolicy, handoffSecret, close: () => { if (db.isOpen) db.close(); } };
  } catch (error) {
    db.close();
    throw error;
  }
}

function enrollmentEntry(entry, refuse) {
  if (!hasExactKeys(entry, ENROLLMENT_KEYS)) throw refuse(`entries must have exactly the fields ${ENROLLMENT_KEYS.join(', ')}`);
  const { claim, profile, modules, evidence, revoked } = entry;
  if (parseDemosAgentClaimReference(claim)?.canonicalIdentity !== claim) throw refuse('claim must be a canonical did:demos:agent claim');
  if (!isTp1WireProfile(profile)) throw refuse('profile must be a TP-1 wire profile');
  if (canonicalize(modules) !== canonicalize(TESTNET_PROFILE_TP1.tuple)) throw refuse('modules must be the TP-1 module tuple');
  if (typeof evidence !== 'string' || evidence === '') throw refuse('evidence must be a nonempty string');
  if (typeof revoked !== 'boolean') throw refuse('revoked must be true or false');
  return Object.freeze({ claim, profile: Object.freeze({ ...profile }), modules: Object.freeze({ ...modules }), evidence, revoked });
}

/**
 * readSellerEnrollment({ file, fsOps }) reads the owner-approved seller enrollment file: one owner-only regular file of at
 * most 65,536 bytes holding `{ entries: [{ claim, profile, modules, evidence, revoked }] }`, at most one entry per claim.
 * Resolves `{ entriesFor(claim) }`, which returns the claim's entry in a list, or `[]` for an unenrolled or revoked claim.
 * Rejects Error `seller_enrollment_invalid` for an absent, linked, permissive, oversized, malformed or duplicate file.
 */
export async function readSellerEnrollment({ file, fsOps = nodeFs }) {
  const refuse = (why, options) => refusal('seller_enrollment_invalid', `the seller enrollment file ${why}`, options);
  const bytes = await readOwnerOnlyFile(fsOps, file, ENROLLMENT_MAX_BYTES, refuse);
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); } catch (cause) { throw refuse('is not JSON', { cause }); }
  if (!hasExactKeys(document, ['entries']) || !Array.isArray(document.entries)) throw refuse('must be an object with one entries list');
  const byClaim = new Map();
  for (const entry of document.entries.map((supplied) => enrollmentEntry(supplied, refuse))) {
    if (byClaim.has(entry.claim)) throw refuse('names a claim twice');
    byClaim.set(entry.claim, entry);
  }
  return Object.freeze({ entriesFor: (claim) => { const entry = byClaim.get(claim); return entry && !entry.revoked ? [entry] : []; } });
}

// The seller, public endpoint and Listing pin of a transactable verified Listing that matches the selector, or null.
function verifiedEndpointOf(selection, verified) {
  if (verified?.transactable !== true || verified.listingId !== selection.listingId || verified.version !== selection.version
    || verified.seller !== selection.seller || typeof verified.contentHash !== 'string' || !HASH.test(verified.contentHash)) return null;
  const publicEndpoint = verified.listing?.seller?.publicEndpoint;
  if (!isPublicEndpoint(publicEndpoint)) return null;
  return { seller: verified.seller, publicEndpoint, listingPin: { listingId: verified.listingId, version: verified.version, contentHash: verified.contentHash } };
}

/**
 * createSelectionBinder({ selection: { listingId, version, seller } }) holds the run's one Listing selection.
 * `registerVerifiedSeller(verified, { publicOrigin })` takes a transactable verified Listing matching the selector whose
 * public endpoint is the seller process's `publicOrigin`, once, and returns the frozen `{ seller, publicEndpoint,
 * listingPin }` with the pin's hash from the verified chain bytes. `sellerEndpoint(claim)` then returns that endpoint for
 * the registered seller. `bindVerifiedSelection(verified, endpointProof)` binds, once, the same Listing with a discovery
 * proof for its seller, endpoint and pin and returns the frozen selection that `boundSelection()` returns (null before);
 * `endpointProofFor(claim)` returns that proof for the bound seller. Throws Error `selection_mismatch`,
 * `selection_already_registered`, `selection_unbound` (before registration or binding, or for another seller) and
 * `selection_already_bound`.
 */
export function createSelectionBinder({ selection }) {
  const { listingId, version, seller } = selection;
  let registered = null, bound = null;
  const unbound = (what) => refusal('selection_unbound', `no ${what} is held for this seller`);
  const mismatch = (why) => refusal('selection_mismatch', why);
  const proofNames = (proof, endpoint) => proof?.payload?.seller === endpoint.seller && proof.payload.publicEndpoint === endpoint.publicEndpoint
    && Array.isArray(proof.payload.listings) && proof.payload.listings.some((pin) => canonicalize(pin) === canonicalize(endpoint.listingPin));
  return Object.freeze({
    registerVerifiedSeller(verified, { publicOrigin }) {
      if (registered) throw refusal('selection_already_registered', 'a verified seller is already registered');
      const endpoint = verifiedEndpointOf({ listingId, version, seller }, verified);
      if (!endpoint) throw mismatch('the verified Listing is not the transactable Listing the selector names');
      if (endpoint.publicEndpoint !== publicOrigin) throw mismatch('the Listing endpoint is not the seller process public origin');
      registered = Object.freeze({ ...endpoint, listingPin: Object.freeze(endpoint.listingPin) });
      return registered;
    },
    bindVerifiedSelection(verified, endpointProof) {
      if (bound) throw refusal('selection_already_bound', 'the selection is already bound');
      if (!registered) throw unbound('registered seller');
      const endpoint = verifiedEndpointOf({ listingId, version, seller }, verified);
      if (!endpoint || canonicalize(endpoint) !== canonicalize(registered)) throw mismatch('the verified Listing is not the registered one');
      if (!proofNames(endpointProof, registered)) throw mismatch('the discovery proof does not name the registered seller, endpoint and Listing pin');
      bound = Object.freeze({ listingId, version, seller, contentHash: registered.listingPin.contentHash, publicEndpoint: registered.publicEndpoint,
        listingPin: registered.listingPin, endpointProof });
      return bound;
    },
    boundSelection: () => bound,
    sellerEndpoint(claim) {
      if (!registered || claim !== registered.seller) throw unbound('registered seller');
      return registered.publicEndpoint;
    },
    endpointProofFor(claim) {
      if (!bound || claim !== bound.seller) throw unbound('bound discovery proof');
      return bound.endpointProof;
    },
  });
}

/**
 * createKeystoreReaders({ selection, purchaseDb, sellerEnrollment }) returns the local evidence the client's authority
 * reader takes, `{ listings, purchases, accounts, participantImplementations }`: `listings.isRegistered(seller)` is true only
 * for the seller registered with the binder `selection`; `purchases.findByJobId(jobId)` is the retained purchase row with
 * its terms and state parsed, or null; `accounts.listWallets(accountId)` is `[{ address }]` only for a saved local-wallet
 * account with that id and `[]` otherwise; `participantImplementations` is `sellerEnrollment`. Nothing here writes.
 */
export function createKeystoreReaders({ selection, purchaseDb, sellerEnrollment }) {
  const byJob = purchaseDb.prepare("SELECT id, account_id, status, terms, state FROM operations WHERE kind = 'purchase' AND job_id = ?");
  const account = purchaseDb.prepare('SELECT auth_issuer, auth_subject FROM accounts WHERE id = ?');
  const isRegistered = (seller) => {
    try { selection.sellerEndpoint(seller); return true; } catch { return false; }
  };
  return Object.freeze({
    listings: Object.freeze({ isRegistered }),
    purchases: Object.freeze({
      findByJobId(jobId) {
        const row = byJob.get(jobId);
        return row ? { id: row.id, accountId: row.account_id, status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state) } : null;
      },
    }),
    accounts: Object.freeze({
      listWallets(accountId) {
        const row = account.get(accountId);
        return row?.auth_issuer === LOCAL_WALLET_ISSUER && accountId === `local:${row.auth_subject}` ? [{ address: row.auth_subject }] : [];
      },
    }),
    participantImplementations: sellerEnrollment,
  });
}

async function readBounded(body, maxBytes, refuse) {
  const reader = body.getReader(), chunks = [];
  let size = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) throw refuse(`is over ${maxBytes} bytes`);
      chunks.push(next.value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * readDiscoveryBytes({ publicOrigin, fetchImpl, clock }) reads the seller's signed discovery document from
 * `/.well-known/dacs-seller.json` at `publicOrigin`, a public HTTPS origin. The request sends no credentials and follows no
 * redirect; at most DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes are read, within 10 seconds on the injected monotonic
 * `clock` `{ now, setTimer, clearTimer }`. Resolves the exact bytes. Rejects Error `discovery_read_invalid`, with the
 * failure as its cause, for any other origin, answer status, redirect, oversized body, fetch failure or the deadline.
 */
export async function readDiscoveryBytes({ publicOrigin, fetchImpl, clock }) {
  const refuse = (why, options) => refusal('discovery_read_invalid', `the discovery document ${why}`, options);
  if (!isPublicEndpoint(publicOrigin)) throw refuse('origin is not a public HTTPS origin');
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = clock.setTimer(() => { const late = refuse('did not arrive in time'); controller.abort(late); reject(late); }, DISCOVERY_DEADLINE_MS);
  });
  const read = async () => {
    const response = await fetchImpl(new URL(DACS_SELLER_DISCOVERY_PATH, publicOrigin).href, { method: 'GET', redirect: 'error', credentials: 'omit', signal: controller.signal });
    if (response.status !== 200 || response.redirected || !response.body) throw refuse(`answer is not a direct 200 (status ${response.status})`);
    return readBounded(response.body, DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, refuse);
  };
  try {
    return await Promise.race([read(), deadline]);
  } catch (error) {
    throw error?.code === 'discovery_read_invalid' ? error : refuse('could not be read', { cause: error });
  } finally {
    clock.clearTimer(timer);
    controller.abort();
  }
}

/**
 * verifyDiscovery({ bytes, verified, binding, local, now, readListingEligibility, readCommitmentReceipt }) checks the
 * discovery bytes against the verified Listing's seller, public endpoint and pin (its hash from the verified chain bytes)
 * with the wire's verifyEndpointProof, under the TP-1 `binding` and `local` connection at epoch `now`, with the injected
 * readers (`readCommitmentReceipt` is optional). Resolves the frozen endpoint proof; rejects with the wire's own refusal.
 */
export function verifyDiscovery({ bytes, verified, binding, local, now, readListingEligibility, readCommitmentReceipt }) {
  const listing = { seller: verified.seller, publicEndpoint: verified.listing?.seller?.publicEndpoint,
    listingPin: { listingId: verified.listingId, version: verified.version, contentHash: verified.contentHash } };
  return verifyEndpointProof(bytes, { listing, binding, local, now, readListingEligibility, ...(readCommitmentReceipt ? { readCommitmentReceipt } : {}) });
}
