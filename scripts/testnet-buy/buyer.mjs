// The testnet buy driver's buyer: the durable state and its handoff secret, the owner's seller enrollment file, the
// selection binder that pins the one chain-verified Listing and its seller, the readers the keystore session asks, the
// bounded read and check of the seller's signed discovery document, and the live-testnet composition over the client's
// package entries. `composeTestnetBuyer` builds the active purchase; `createInRunPassiveReadback` reuses that live
// composition's passive-only service; `openBuyerReadback` opens the retained purchase through a new passive-only service.
// Only a buy reads the enrollment file. Readback uses the retained state on the selected network.
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, existsSync, lstatSync } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, parseDemosAgentClaimReference, sha256Hex } from '@kynesyslabs/dacs';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { activeRig, assertRigWrite, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, TESTNET_PROFILE_TP1, TP1_WIRE_PROFILE_KEYS, isPublicEndpoint, isTp1WireProfile, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS, PURCHASE_STATE_SCHEMA, composePurchaseChecks, createAgeSettingStore, transferClaimsKey,
  createCoordinateStore, createDelegatedPurchaseApprovalReader, createDemDeliveryContextRouteCaller, createDevnetNativeCommitmentCapability,
  createDirectoryClient, createListingVerifier, createLocalPurchaseAccount, createNativeDemDeliveryCapability, createNativePaymentEvidenceConsumer,
  createProtocolPurchases, createPurchaseChallenges, createPurchaseOperations, createPurchaseService, createSourceDemoSellerTransport, createSqlitePurchaseStore }
  from '@kynesyslabs/dacs-client';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createAuthenticatedReceiptReader } from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import { TP1_DELIVERY_SOURCE_OPTIONS } from '@kynesyslabs/dacs-client/wallet/devnet-delivery-transport';
import { assertBuyerStoreReady, openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY, createNodeTransportOwner, openKeystoreWalletSession } from '@kynesyslabs/dacs-client/node-wallet';
import { checkSqlitePurchaseDatabase, stampSqlitePurchaseDatabase } from '../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs';
import { usesNativeAgreementPayment } from '../../packages/dacs-client/src/dacs/native-agreement-payment-consumer.mjs';
import { paymentToClose } from '../../packages/dacs-client/src/devnet-demo/issued-readback.mjs';
import { createPaidApprovedWalletFactory } from './approval.mjs';
import { assertWalletJournalAllowsEmptyStore, classifyPurchaseStoreEmptiness } from './empty-store.mjs';
import { PAID_PURCHASE_STATUSES, resumableHostSuspensionId } from './resume.mjs';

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
function openDatabase(stateDir, mode, begin, fresh = false) {
  let db;
  const file = join(stateDir, DATABASE_FILE);
  try {
    db = new DatabaseSync(fresh ? ':memory:' : mode === 'buy' && begin ? pathToFileURL(file).href + '?mode=rw' : file, { readOnly: mode === 'readback' });
    db.exec('PRAGMA synchronous = EXTRA');
    if (mode === 'buy') {
      begin?.(db);
      // A database left by another network is refused here, before its tables are touched.
      stampSqlitePurchaseDatabase(db);
      checkSqlitePurchaseDatabase(db);
      db.exec(PURCHASE_STATE_SCHEMA);
    }
    return db;
  } catch (cause) {
    db?.close();
    if (cause.code === 'previous_purchase_open') throw cause;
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
 * directory and returns `{ db, store, ops, policy, handoffSecret, close }`, plus `emptyPurchase: true` on `resume` when
 * the purchase database has no tables, only a schema prefix before `operations`, or zero purchase rows and the directory's
 * wallet journal holds no signed, issued or sent transaction and can be read without modification. `validatedPolicy` is the
 * tuple the CLI's one openPurchasePolicy call returned; this never opens the policy file. `now` returns epoch milliseconds.
 * On `buy` it creates the handoff secret (32 random bytes as hex, exclusive, mode 0600, file and directory synced), then the
 * database and its schema, stamped with the active rig profile when there is one. On `resume` it decides emptiness before
 * preparing operation statements, refuses `wallet_journal_not_empty` or `wallet_journal_unreadable` when the wallet journal
 * blocks treating a store as empty, applies PURCHASE_STATE_SCHEMA (`IF NOT EXISTS`) for every empty case, and otherwise
 * requires the secret to authenticate the sole retained purchase. On `readback` it reads the existing secret without
 * following links, opens the database read-only and requires the secret to authenticate the sole retained purchase. Throws
 * Error `handoff_secret_invalid`, `state_dir_invalid`, `retained_purchase_not_singular`, `wallet_journal_not_empty`,
 * `wallet_journal_unreadable`, the client's `purchase_store_profile_mismatch` for another network's database (on `buy` as
 * the cause of `state_dir_invalid`), the profile's own refusal when its scope may not write, or the file system's error
 * when the `buy` secret cannot be created.
 */
export async function openBuyerState({ stateDir, mode, validatedPolicy, fsOps = nodeFs, now, twoSided = false }) {
  if (mode !== 'buy' && mode !== 'resume' && mode !== 'readback') throw refusal('state_dir_invalid', 'the state mode must be buy, resume or readback');
  if (mode === 'buy' || mode === 'resume') assertRigWrite();
  // Only a two-sided run asks the start check. An ordinary run opens its state as before.
  let recheck;
  if (mode === 'buy' && twoSided) {
    try { recheck = await checkBuyerDirectory(stateDir); }
    catch (cause) {
      if (cause.code !== 'purchase_store_profile_mismatch') throw cause;
      // A direct buy leaves its exclusive handoff secret on a network refusal, as on database open.
      if (!existsSync(join(stateDir, SECRET_FILE))) await createHandoffSecret(fsOps, stateDir);
      throw refusal('state_dir_invalid', 'the purchase database could not be opened', { cause });
    }
  }
  let handoffSecret = mode !== 'buy' ? await readHandoffSecret(fsOps, stateDir) : recheck ? null : await createHandoffSecret(fsOps, stateDir);
  const file = join(stateDir, DATABASE_FILE), fresh = Boolean(mode === 'buy' && recheck && !existsSync(file));
  let db = openDatabase(stateDir, mode, recheck?.(), fresh);
  try {
    if (recheck) { handoffSecret = await createHandoffSecret(fsOps, stateDir); db.exec('COMMIT'); }
    if (fresh) { db.prepare('VACUUM INTO ?').run(file); const next = openDatabase(stateDir, mode); db.close(); db = next; }
    if (mode === 'resume') {
      const emptiness = classifyPurchaseStoreEmptiness(db);
      if (emptiness !== 'non-empty') {
        await assertWalletJournalAllowsEmptyStore(stateDir, fsOps);
        stampSqlitePurchaseDatabase(db);
        checkSqlitePurchaseDatabase(db);
        db.exec(PURCHASE_STATE_SCHEMA);
      } else {
        checkSqlitePurchaseDatabase(db);
      }
      const store = createSqlitePurchaseStore();
      const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: validatedPolicy.handoffTtlMs, now });
      if (emptiness !== 'non-empty') {
        return { db, store, ops, policy: validatedPolicy, handoffSecret, emptyPurchase: true, close: () => { if (db.isOpen) db.close(); } };
      }
      const { operationId, token } = soleRetainedPurchase({ db, ops });
      if (ops.getByHandoff(operationId, token)?.id !== operationId) throw refusal('handoff_secret_invalid', 'the handoff secret does not authenticate the retained purchase');
      return { db, store, ops, policy: validatedPolicy, handoffSecret, close: () => { if (db.isOpen) db.close(); } };
    }
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: validatedPolicy.handoffTtlMs, now });
    if (mode === 'readback') {
      checkSqlitePurchaseDatabase(db);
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
  if (!isTp1WireProfile(TP1_WIRE_PROFILE_KEYS.includes('modules') ? { ...profile, modules } : profile)) throw refuse('profile must be a TP-1 wire profile');
  const rig = activeRig();
  if (rig && (profile.chainIdentity !== rig.record.chainIdentity || profile.pinVersion !== rig.record.pinVersion)) throw refuse('profile must name the selected network');
  if (canonicalize(modules) !== canonicalize(TESTNET_PROFILE_TP1.tuple)) throw refuse('modules must be the TP-1 module tuple');
  if (typeof evidence !== 'string' || evidence === '') throw refuse('evidence must be a nonempty string');
  if (typeof revoked !== 'boolean') throw refuse('revoked must be true or false');
  return Object.freeze({ claim, profile: Object.freeze({ ...profile }), modules: Object.freeze({ ...modules }), evidence, revoked });
}

/**
 * readSellerEnrollment({ file, fsOps }) reads the owner-approved seller enrollment file: one owner-only regular file of at
 * most 65,536 bytes holding `{ entries: [{ claim, profile, modules, evidence, revoked }] }`, at most one entry per claim.
 * Resolves `{ entriesFor(claim) }`, which returns the claim's entry in a list, or `[]` for an unenrolled or revoked claim.
 * Rejects Error `seller_enrollment_invalid` for an absent, linked, permissive, oversized, malformed or duplicate file, and under a
 * rig profile for an entry of any other chain or pin. Without one, an entry whose pin names a rig profile counts as unenrolled.
 */
export async function readSellerEnrollment({ file, fsOps = nodeFs }) {
  const refuse = (why, options) => refusal('seller_enrollment_invalid', `the seller enrollment file ${why}`, options);
  const rig = activeRig(), bytes = await readOwnerOnlyFile(fsOps, file, ENROLLMENT_MAX_BYTES, refuse);
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); } catch (cause) { throw refuse('is not JSON', { cause }); }
  if (!hasExactKeys(document, ['entries']) || !Array.isArray(document.entries)) throw refuse('must be an object with one entries list');
  const byClaim = new Map();
  for (const entry of document.entries.map((supplied) => enrollmentEntry(supplied, refuse))) {
    if (byClaim.has(entry.claim)) throw refuse('names a claim twice');
    byClaim.set(entry.claim, entry);
  }
  const enrolled = new Map([...byClaim].filter(([, entry]) => !entry.revoked && (rig || !entry.profile.pinVersion.startsWith('rig/'))));
  return Object.freeze({ entriesFor: (claim) => (enrolled.has(claim) ? [enrolled.get(claim)] : []) });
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
  let registered = null, bound = null, paid = null;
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
    // A retained Listing is evidence for this order's delegated commands only. It cannot register a new purchase or discovery.
    retainPaidSeller(operation, { publicOrigin }) {
      const { id, status, terms, termsHash } = operation, listing = operation.state?.protocol?.listing;
      if (registered || paid || !id || !PAID_PURCHASE_STATUSES.has(status) || !isPublicEndpoint(publicOrigin)
        || listing?.seller?.publicEndpoint !== publicOrigin || terms.protocol?.sellerAgent !== new URL(publicOrigin).origin
        || terms.seller?.claim !== seller || listing.seller.identity?.presentedBy !== seller
        || terms.listing?.listingId !== listingId || listing.listingId !== listingId
        || terms.listing.version !== version || listing.listingVersion !== version
        || contentHash(terms) !== termsHash || contentHash(listing) !== terms.listing.contentHash) {
        throw mismatch('the retained purchase does not identify this seller and Listing');
      }
      paid = { id, termsHash, publicOrigin };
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
    sellerEndpoint(claim, operation) {
      if (paid && claim === seller && operation?.id === paid.id && operation.termsHash === paid.termsHash
        && PAID_PURCHASE_STATUSES.has(operation.status) && contentHash(operation.terms) === paid.termsHash) return paid.publicOrigin;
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
  const byJob = purchaseDb.prepare("SELECT id, account_id, status, terms, state, expires_at FROM operations WHERE kind = 'purchase' AND job_id = ?");
  const account = purchaseDb.prepare('SELECT auth_issuer, auth_subject FROM accounts WHERE id = ?');
  const isRegistered = (seller) => {
    try { selection.sellerEndpoint(seller); return true; } catch { return false; }
  };
  return Object.freeze({
    listings: Object.freeze({ isRegistered }),
    purchases: Object.freeze({
      findByJobId(jobId) {
        const row = byJob.get(jobId);
        return row ? { id: row.id, accountId: row.account_id, status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state), expiresAt: row.expires_at } : null;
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
 * `/.well-known/dacs-seller.json` at `publicOrigin`, a public HTTPS origin or, under a rig profile, one of its seller origins.
 * The request sends no credentials and follows no redirect; at most DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes are read, within
 * 10 seconds on the injected monotonic `clock` `{ now, setTimer, clearTimer }`. Resolves the exact bytes. Rejects Error
 * `discovery_read_invalid`, with the failure as its cause, for any other origin, answer status, redirect, oversized body, fetch
 * failure or the deadline.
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

// The two independent windows of a live buy: the 14-minute token-bearing purchase window and the
// 840-second seller delegation it renews. Both are fixed here; no option, file or environment changes them.
const TOKEN_WINDOW_MS = 840_000;
const DELEGATION_WINDOW_MS = 840_000;
// The composer reads the held chain's fee answer within five seconds of the injected monotonic clock.
const FEE_READ_DEADLINE_MS = 5_000;
// The testnet buyer mandate cap ruled for this driver; mainnet values stay the owner's decision.
const BUYER_MANDATE_CAP_OS = '200000000000';
const SOURCE_OPTION_KEYS = ['fallback', 'blockZeroErrorEnvelope', 'blockOneLayout', 'reviewedBlockTwoHash'];
const EPOCH_MESSAGE = 'the epoch clock must give a positive whole number of milliseconds';
const WINDOW_MESSAGE = 'the retained purchase has no valid prepare time to bound its token window';
const JOURNAL_FILE = 'wallet-journal.sqlite';
export async function checkBuyerDirectory(dir) {
  const file = join(dir, DATABASE_FILE);
  // Diagnose a foreign store before the start check can report an unfinished purchase.
  // Leave recovery of side files to the start check. Never stamp or open a writer here.
  let db;
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()
      && !['-journal', '-wal', '-shm'].some(suffix => existsSync(file + suffix))) {
      db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
      const table = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
      // Only a private profile can conflict with an unstamped store, and only after a purchase.
      if (table('dacs_purchase_network') || (activeRig() && table('operations') && db.prepare('SELECT 1 FROM operations LIMIT 1').get())) {
        db.exec('PRAGMA synchronous = EXTRA');
        checkSqlitePurchaseDatabase(db);
      }
    }
  } catch (error) {
    if (error.code === 'purchase_store_profile_mismatch') throw error;
    // All other store problems still go through normal startup admission.
  } finally { db?.close(); }
  return assertBuyerStoreReady(file, join(dir, JOURNAL_FILE));
}

const isEpoch = (value) => Number.isSafeInteger(value) && value >= 1;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCanonicalIso = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const freezeAnswer = (value) => { if (value !== null && typeof value === 'object') Object.values(value).forEach(freezeAnswer); return Object.freeze(value); };

function parseSavedIso(value) {
  const ms = Date.parse(value);
  return typeof value === 'string' && Number.isSafeInteger(ms) && new Date(ms).toISOString() === value ? ms : null;
}

// Checks synchronously before a payment signature that no end of the purchase's saved approval has been reached. The payment was handed out
// by then, so the seven minutes that the client asks for before a handoff no longer count. The seller session's own key can end earlier;
// that holds no payment back, because a payment made in time is reported late.
function createPaymentWindowCheck({ db, now }) {
  const select = db.prepare(`SELECT o.terms, o.state, o.expires_at FROM write_coordinates w
    JOIN operations o ON o.id = w.operation_id
    WHERE w.kind = 'dem-transfer' AND w.payload_hash = ? AND o.kind = 'purchase' LIMIT 2`);
  const unreadable = (message, cause) => refusal('approval_unreadable', message, cause === undefined ? undefined : { cause });
  return function assertPaymentWindowOpen(payload) {
    let rows, terms, state;
    try { rows = select.all(sha256Hex(canonicalize(payload))); } catch (cause) { throw unreadable('the purchase for this payment could not be read; nothing was signed', cause); }
    if (rows.length !== 1) throw unreadable('the purchase for this payment could not be read; nothing was signed');
    try { terms = JSON.parse(rows[0].terms); state = JSON.parse(rows[0].state); } catch (cause) { throw unreadable('the saved purchase state is malformed; nothing was signed', cause); }
    if (!isPlainObject(terms) || !isPlainObject(state)) throw unreadable('the saved purchase state is malformed; nothing was signed');
    const currentDeadline = parseSavedIso(rows[0].expires_at), originalDeadline = parseSavedIso(terms.approvalExpiresAt);
    if (currentDeadline === null || originalDeadline === null) throw unreadable('the saved payment time is missing or malformed; nothing was signed');
    const protocol = isPlainObject(state.protocol) ? state.protocol : null;
    if (state.protocol !== undefined && protocol === null) throw unreadable('the saved protocol state is malformed; nothing was signed');
    const paymentLimits = [currentDeadline, originalDeadline];
    const snapshot = protocol?.sessionBegin?.approvalSnapshot;
    if (snapshot !== undefined) {
      if (!isPlainObject(snapshot) || ![snapshot.originalDeadline, snapshot.currentDeadline, snapshot.expiresAt].every(isEpoch)) {
        throw unreadable('the saved approval snapshot time is malformed; nothing was signed');
      }
      paymentLimits.push(snapshot.originalDeadline, snapshot.currentDeadline);
    }
    if (protocol?.agreement !== undefined) {
      const termsDeadline = protocol.agreement?.terms?.deadline, artifactDeadline = protocol.agreement?.artifact?.terms?.deadline;
      if (!isPlainObject(protocol.agreement) || !isEpoch(termsDeadline) || !isEpoch(artifactDeadline)) {
        throw unreadable('the saved Agreement deadline is missing or malformed; nothing was signed');
      }
      paymentLimits.push(termsDeadline, artifactDeadline);
    }
    const delegated = Boolean(terms.protocol?.sellerTransport?.delegation)
      || protocol?.sessionBegin !== undefined || protocol?.sessionDelegation !== undefined || protocol?.sessionCommandCapability !== undefined;
    let sessionLimit = null;
    if (delegated) {
      const limits = [protocol?.sessionBegin?.scope?.expiresAt, protocol?.sessionDelegation?.payload?.expiresAt];
      if (snapshot !== undefined) limits.push(snapshot.expiresAt);
      if (![...limits, protocol?.sessionCommandCapability?.expiresAt].every(isEpoch)) throw unreadable('the saved seller session time is missing or malformed; nothing was signed');
      sessionLimit = Math.min(...limits);
    }
    const time = typeof now === 'function' ? now() : NaN;
    if (!isEpoch(time)) throw unreadable('the clock time is unavailable; nothing was signed');
    if (time >= Math.min(...paymentLimits)) throw refusal('payment_window_elapsed', 'the purchase payment time is over; nothing was signed');
    if (sessionLimit !== null && time >= sessionLimit) throw refusal('session_key_expired', 'the seller session is over; nothing was signed');
  };
}

/**
 * deliverySourceOptions(options) copies the four approved Node2 source settings out of a frozen plain object:
 * `fallback`, `blockZeroErrorEnvelope`, `blockOneLayout` and `reviewedBlockTwoHash`. Returns a new frozen object with
 * those four members and no others, their values copied unchanged. Throws TypeError `buyer_source_options_invalid` for an
 * argument that is not a frozen plain object, lacks one of the four members or has any other member. It reads nothing.
 */
export function deliverySourceOptions(options) {
  const plain = isPlainObject(options) && Object.isFrozen(options) && [Object.prototype, null].includes(Object.getPrototypeOf(options));
  const keys = plain ? Object.keys(options) : [];
  if (!plain || keys.length !== SOURCE_OPTION_KEYS.length || !SOURCE_OPTION_KEYS.every((key) => Object.hasOwn(options, key))) {
    throw Object.assign(new TypeError('the delivery source options are not the four approved Node2 settings'), { code: 'buyer_source_options_invalid' });
  }
  return Object.freeze({ fallback: options.fallback, blockZeroErrorEnvelope: options.blockZeroErrorEnvelope,
    blockOneLayout: options.blockOneLayout, reviewedBlockTwoHash: options.reviewedBlockTwoHash });
}

// The source settings of the selected network: a rig profile brings its own block two hash and genesis note, all else is the same.
function networkSourceOptions() {
  const rig = activeRig();
  if (!rig) return TP1_DELIVERY_SOURCE_OPTIONS;
  return Object.freeze({ ...TP1_DELIVERY_SOURCE_OPTIONS, reviewedBlockTwoHash: rig.blockTwoHash,
    fallback: Object.freeze({ ...TP1_DELIVERY_SOURCE_OPTIONS.fallback, documentation: rig.record.provenance.documentation }) });
}

/**
 * sellerCommandsResolver(binder) returns the seller transport's `delegatedCommandsFor` resolver: for an operation whose
 * `terms.seller.claim` the binder registered, `{ endpoint }` is that Listing's public HTTPS endpoint; the binder's own
 * refusal propagates unchanged for any other seller, so no endpoint is returned and nothing is signed or sent.
 */
export function sellerCommandsResolver(binder) {
  return (operation) => ({ endpoint: binder.sellerEndpoint(operation?.terms?.seller?.claim, operation) });
}

// These actions are available only on a retained purchase in the buyer's own account.
export function paidRecovery({ service, protocol, accountId, operationId, db, ops, coordinates, sourceCapability }) {
  return {
    async cancelUnissuedPayment() {
      const operation = ops.get(accountId, operationId), coords = coordinates.get(operationId);
      if (!usesNativeAgreementPayment(operation) || contentHash(operation.terms) !== operation.termsHash
        || !['payment_handoff', 'payment_uncertain'].includes(operation.status)
        || coords?.kind !== 'dem-transfer' || coords.verifiedAt || coords.reportedTxHash) return null;
      // Check the exact approved handoff before asking the client to prove non-issue again under the wallet lock.
      paymentToClose({ sourceCapability, operation, coordinates: coords, original: coords, events: ops.history(operationId),
        approval: db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(operationId) });
      try {
        if ((await protocol.readIssuedPaymentForHandoff(operation)).status !== 'none') return null;
      } catch (error) {
        // Only the client's own cancellation can prove that a called key never ran. Every other doubt stays held.
        if (error?.code !== 'payment_recovery_uncertain' || error.details?.keyCalled !== true) throw error;
      }
      // The final check can find a payment. Let the driver verify the full reply and continue that purchase.
      return service.cancel({ accountId, operationId });
    },
    async resumePaidHostStop(resumeSuspensionId) {
      // The local account authenticates the retained payment. The protocol checks admission, buyer access and the exact id again.
      const checked = await service.settleRetainedPayment({ accountId, operationId });
      const { operation, verification } = checked;
      if (verification?.outcome !== 'verified' || operation?.status !== 'settled_verified'
        || operation.id !== operationId || operation.accountId !== accountId
        || !resumeSuspensionId || resumableHostSuspensionId(operation) !== resumeSuspensionId) {
        throw refusal('purchase_suspended', 'the saved paid host stop could not be verified');
      }
      return { verification, operation: await protocol.recheck(operation, coordinates.get(operation.id), { resumeSuspensionId }) };
    },
  };
}

// The fee answer of the held chain, read once within FEE_READ_DEADLINE_MS of the monotonic clock and frozen.
// `getTransactionFees` takes no signal, so the read cannot be aborted: a late answer is discarded and its rejection absorbed.
function readFeeAnswer({ chain, clock }) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = clock.setTimer(() => reject(Object.assign(new Error('the fee read did not arrive in time'), { code: 'buyer_fee_read_unavailable' })), FEE_READ_DEADLINE_MS);
  });
  const read = Promise.resolve().then(() => chain.getTransactionFees());
  read.catch(() => {});
  return Promise.race([read, deadline]).then(freezeAnswer).catch((error) => {
    throw error?.code === 'buyer_fee_read_unavailable' ? error
      : Object.assign(new Error('the fee read failed', { cause: error }), { code: 'buyer_fee_read_unavailable' });
  }).finally(() => clock.clearTimer(timer));
}

// The one passive construction both `openPassiveService()` and `openBuyerReadback` use: a passive-only protocol and
// service over the caller's held source, the existing state and buyer access, with no dacsProtocol and no receipt options.
function buildPassiveService({ held, db, ops, coordinates, store, buyerAccess, admission, stopped, now, purposes, config, purchaseChecks }) {
  const chain = held.chainReader();
  const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  const protocol = createProtocolPurchases({ db, ops, coordinates, store, buyerAccess, admission, stopped, chain, feeCeilingOs, now, passiveOnly: true });
  return createPurchaseService({ db, ops, coordinates, store, admission, stopped, chain, now, purposes, config, protocol, passiveOnly: true,
    ...(purchaseChecks && { purchaseChecks, networkName: 'testnet' }) });
}

/**
 * composeTestnetBuyer(options) builds the live-testnet buyer from the client's package entries: the durable state, the
 * selection binder and keystore readers, the real keystore session, the Listing verifier, the one delivery source, the
 * active protocol and service, and the paid wallet the caller transfers with. Returns `{ service, protocol, verifier,
 * wallet, binding, accountId, walletAddress, registerVerifiedSeller, soleRetainedPurchase, readTransactionFees,
 * openPassiveService, close }`. `clock` is the monotonic run timer; `now` is the separate positive epoch clock;
 * `paymentInclusionMarginMs` is the network's measured payment inclusion margin (1 through 419999). With `twoSided`, the values
 * of `privateBuyerRelease`, both sides check each other before the Agreement and the buyer also has `ownList`. Refuses
 * Error `invalid_clock` when `now` is not a positive safe integer, or `payment_margin_unmeasured` when
 * `paymentInclusionMarginMs` is outside 1 through 419999, or missing for a two-sided purchase, before anything opens. Construction makes no purchase
 * effect; a failure closes what it opened in reverse order and rethrows the error unchanged.
 */
export async function composeTestnetBuyer(options) {
  const { stateDir, mode = 'buy', rpcUrl, transportAuthority, keystorePath, passphrase, buyerAddress, feeCeilingOs,
    latch, approval, clock, now, fetchImpl = globalThis.fetch, fsOps = nodeFs, directoryOrigin, purchasePolicy,
    sellerEnrollmentFile, selection, paymentInclusionMarginMs, twoSided = null } = options;
  if (typeof now !== 'function' || !isEpoch(now())) throw refusal('invalid_clock', EPOCH_MESSAGE);
  if ((twoSided || paymentInclusionMarginMs !== undefined) && (!Number.isSafeInteger(paymentInclusionMarginMs) || paymentInclusionMarginMs <= 0 || paymentInclusionMarginMs >= 420_000)) {
    throw refusal('payment_margin_unmeasured', 'this network needs a measured payment inclusion margin (1 through 419999); pass paymentInclusionMarginMs to composeTestnetBuyer');
  }
  const closers = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    let first;
    for (const closer of closers.reverse()) { try { await closer(); } catch (error) { first ??= error; } }
    if (first) throw first;
  };
  try {
    if (mode === 'readback' && twoSided) await checkBuyerDirectory(stateDir);
    const isResume = mode === 'resume';
    const state = await openBuyerState({ stateDir, mode, validatedPolicy: purchasePolicy, fsOps, now, twoSided: Boolean(twoSided) });
    closers.push(() => state.close());
    const { db, store, ops } = state;
    const twoSidedPart = twoSided && await import('./two-sided.mjs');
    if (mode !== 'readback') twoSidedPart?.prepareTwoSidedStore(db); // a readback opens the database read-only
    const isEmptyResume = isResume && state.emptyPurchase === true;
    const isNewPurchase = mode === 'buy' || isEmptyResume;
    const retained = isResume && !isEmptyResume ? soleRetainedPurchase({ db, ops }) : null;
    const coordinates = createCoordinateStore({ db, now });
    const binder = createSelectionBinder({ selection });
    const sellerEnrollment = await readSellerEnrollment({ file: sellerEnrollmentFile, fsOps });
    const readers = createKeystoreReaders({ selection: binder, purchaseDb: db, sellerEnrollment });
    const challenges = isNewPurchase || isResume ? createPurchaseChallenges({ db, store, origin: purchasePolicy.origin, purpose: purchasePolicy.purpose, ttlMs: purchasePolicy.challengeTtlMs, now }) : null;
    const localAccounts = isNewPurchase ? createLocalPurchaseAccount({ db, store, wallet: buyerAddress, now }) : null;
    const listingChain = createDemosPublicChainReader({ rpcUrl, network: 'testnet', pinnedIdentity: networkIdentityRecord().chainIdentity, fetchImpl });
    const owner = createNodeTransportOwner({ endpoint: rpcUrl, transportAuthority, fetchImpl });
    closers.push(() => owner.close());
    const journalPath = join(stateDir, JOURNAL_FILE);
    const journalExists = await (fsOps.lstat ?? nodeFs.lstat)(journalPath).then(() => true, (error) => {
      if (error?.code === 'ENOENT') return false;
      throw refusal('state_dir_invalid', 'the wallet journal path could not be inspected', { cause: error });
    });
    const journal = openDurableWalletJournal({ path: journalPath, mode: isNewPurchase && !journalExists ? 'create' : 'open' });
    closers.push(() => journal.close());
    const composition = await openKeystoreWalletSession({ keystorePath, passphrase, expectedAddress: buyerAddress, owner, journal,
      deliverySource: { ...deliverySourceOptions(networkSourceOptions()),
        settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
        deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } },
      identityRecord: networkIdentityRecord(), listings: readers.listings, purchases: readers.purchases,
      participantImplementations: readers.participantImplementations, approve: approval.approve, stopped: latch.stopped, feeCeilingOs, clock: { now } });
    closers.push(() => composition.close());
    const { binding, transport: sourceCapability, deliveryAuthority: token } = composition;
    const walletAddress = composition.wallet.getPublicAccount().address;
    const accountId = localAccounts?.accountId ?? retained?.accountId ?? `local:${walletAddress}`;
    if (isResume && !isEmptyResume && accountId !== `local:${walletAddress}`) {
      throw refusal('buyer_access_mismatch', 'the purchase wallet is not the buyer account');
    }
    const admission = { binding, currentLocal: owner.currentLocal };
    const directory = createDirectoryClient({ origin: directoryOrigin, fetchImpl });
    const verifier = createListingVerifier({ admission, directory, chain: listingChain, now });
    const receipts = createAuthenticatedReceiptReader({ rpcUrl, fetchImpl, now, sourceCapability });
    const readDelivery = async (input) => {
      if (typeof input?.logicalAddress !== 'string' || typeof input?.deliveryBinding !== 'object') return { status: 'rejected', reason: 'the delivery read scope differs' };
      const answer = await receipts.read(input.logicalAddress, { expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: input.deliveryBinding });
      return answer?.status === 'present' ? { status: 'present', artifact: answer.artifact, receipt: answer.receipt } : { status: answer?.status ?? 'indeterminate', reason: answer?.reason };
    };
    const nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority: token, binding });
    const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability, fetchImpl, now });
    const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: token, binding,
      submit: async () => ({ status: 'rejected', reason: 'the buyer publishes no seller delivery' }), reconcile: readDelivery, read: readDelivery,
      verifyReceipt: (input) => receipts.verifyReceipt(input) });
    const demDeliveryContext = createDemDeliveryContextRouteCaller({ authority: token, binding });
    const retainedRow = db.prepare("SELECT id FROM operations WHERE kind = 'purchase' AND id = ?");
    const sessionPolicyFor = (operation) => {
      const preparedAt = Date.parse(operation?.terms?.preparedAt ?? '');
      const issuedAt = now(), expiresAt = issuedAt + DELEGATION_WINDOW_MS;
      if (!retainedRow.get(operation?.id) || !isCanonicalIso(operation?.terms?.preparedAt) || !isEpoch(issuedAt) || !Number.isSafeInteger(expiresAt)
        || expiresAt <= issuedAt || expiresAt - preparedAt > DACS_SELLER_HTTP_LIMITS.maxDelegationLifetimeMs) {
        throw refusal('seller_session_window_invalid', 'the seller delegation window is not valid for this retained purchase');
      }
      return { expiresAt };
    };
    // Only a rig profile's purchase brings the reader of the buyer's saved approval; without one the client refuses it before signing.
    const approvedCommandsFor = (operation) => ({ ...sellerCommandsResolver(binder)(operation),
      approval: createDelegatedPurchaseApprovalReader({ db, accountId, purchaseId: operation.id, binding }) });
    const sellerTransport = createSourceDemoSellerTransport({ authority: token, binding, sessionPolicyFor, endpointProofFor: binder.endpointProofFor,
      effectBoundary: composition.effectBoundary, delegatedCommandsFor: sellerCommandsResolver(binder), ...((activeRig() || twoSided) && { delegatedCommandsFor: approvedCommandsFor }) });
    const buyerAccess = Object.freeze({ assertWallet(wallet) {
      if (wallet !== walletAddress || (localAccounts && localAccounts.accountId !== `local:${wallet}`)) {
        throw refusal('buyer_access_mismatch', 'the purchase wallet is not the buyer account');
      }
    } });
    const paymentScope = new AsyncLocalStorage();
    const assertPaymentWindowOpen = createPaymentWindowCheck({ db, now });
    const paymentSession = Object.freeze({ ...composition, effectPass(passOptions) {
      const payload = paymentScope.getStore();
      if (!payload || !Array.isArray(passOptions?.synchronousChecks)) return composition.effectPass(passOptions);
      const check = ({ phase }) => { if (phase === 'sign') assertPaymentWindowOpen(payload); };
      return composition.effectPass({ ...passOptions, synchronousChecks: [...passOptions.synchronousChecks, check] });
    } });
    const paidFactory = createPaidApprovedWalletFactory({ approval, session: paymentSession, owner, binding, ceilingOs: feeCeilingOs, now });
    const receiptFeeCeilings = Object.freeze({ payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs });
    const purposes = { APPROVE_PURCHASE: purchasePolicy.purpose };
    const config = { demAmountEncoding: 'os-string', publicOrigin: purchasePolicy.origin };
    const walletAgreement = { rpcUrl, network: networkIdentityRecord().network, sourceCapability, journal, walletFactory: paidFactory };
    // The two-sided payment check is bound to one reader, so its protocol and service share it.
    const sharedChain = twoSided ? sourceCapability.chainReader() : null;
    const joined = twoSidedPart && await twoSidedPart.joinTwoSidedBuyer({ release: twoSided, approval, session: composition, owner, binding, listingChain,
      chainOptions: { rpcUrl, network: 'testnet', pinnedIdentity: networkIdentityRecord().chainIdentity, fetchImpl },
      db, store, ops, journal, now, accountId, directory: stateDir, paymentChain: sharedChain, walletAgreement,
      delegatedCommandsFor: approvedCommandsFor, protocolFor: () => protocol });
    if (joined) closers.push(() => joined.stop());
    const protocol = createProtocolPurchases({ db, ops, coordinates, store, admission, stopped: latch.stopped, fetchImpl, now, feeCeilingOs,
      receiptFeeCeilings, buyerMandateCapOs: BUYER_MANDATE_CAP_OS, chain: sharedChain ?? sourceCapability.chainReader(), listingVerifier: verifier,
      service: { kind: 'fixed-text' }, buyerAccess,
      dacsProtocol: { ...(joined && { twoSidedVet: joined.twoSidedVet }), walletAgreement,
        nativeSellerCommitment, nativeAgreementPayment: sourceCapability, nativePaymentEvidence, sellerTransport, demDeliveryContext, nativeDemDelivery } });
    // A resumed purchase's account was checked against the wallet above; its late payment readback is addressed by that account.
    const accounts = localAccounts ?? createLocalPurchaseAccount({ db, store, wallet: buyerAddress, now });
    joined?.start();
    // Use the same capability test as createPurchaseService. TP-1 keeps its existing inputs.
    const purchaseChecks = joined ? joined.purchaseChecks : typeof protocol.vetStep === 'function' ? composePurchaseChecks({
      db, store, ops, journal, now, accountId, chain: listingChain, networkName: 'testnet',
      claimsKey: address => transferClaimsKey(sourceCapability.pins, address), currentProfile: binding.profile,
      credentialAges: createAgeSettingStore({ db, accountId }).read,
    }).purchaseChecks : null;
    const service = createPurchaseService({ db, ops, coordinates, store, accounts, challenges, config, purposes, verifier,
      chain: sharedChain ?? sourceCapability.chainReader(), protocol, admission, stopped: latch.stopped, feeCeilingOs, paymentInclusionMarginMs, now,
      ...(purchaseChecks && { purchaseChecks, networkName: 'testnet' }) });
    const innerWallet = paidFactory();
    const wallet = Object.freeze({ ...innerWallet, request(call, callOptions) {
      if (call?.method === 'sendTransaction' && call?.params?.[0]?.content?.type === 'native') {
        return paymentScope.run(call.params[0], () => innerWallet.request(call, callOptions));
      }
      return innerWallet.request(call, callOptions);
    } });
    return Object.freeze({
      service, protocol, verifier, wallet, binding, accountId, walletAddress, ...(joined && { ownList: joined.ownList }),
      registerVerifiedSeller: binder.registerVerifiedSeller, retainPaidSeller: binder.retainPaidSeller,
      ...(retained && paidRecovery({ service, protocol, accountId, operationId: retained.operationId, db, ops, coordinates, sourceCapability })),
      soleRetainedPurchase: () => soleRetainedPurchase({ db, ops }),
      soleRetainedOperation: () => {
        const found = soleRetainedPurchase({ db, ops });
        return { ...found, operation: ops.get(found.accountId, found.operationId) };
      },
      readTransactionFees: () => {
        if (closed) return Promise.reject(refusal('buyer_fee_read_unavailable', 'the buyer composition is closed'));
        return readFeeAnswer({ chain: sourceCapability.chainReader(), clock });
      },
      openPassiveService: () => {
        if (closed) throw refusal('buyer_passive_closed', 'the buyer composition is closed');
        return buildPassiveService({ held: sourceCapability, db, ops, coordinates, store, buyerAccess, admission, stopped: () => closed, now, purposes, config, purchaseChecks });
      },
      close,
    });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

/**
 * createInRunPassiveReadback(buyer) returns `{ service }`, the buyer's one passive-only purchase service for the run's
 * in-process readback. Call it before `prepare` and while the buyer is open: it asks `buyer.openPassiveService()` once
 * on the same live composition, so no second keystore, purchase database or wallet journal is opened and the phrase is
 * never read again. Throws Error `buyer_passive_closed` after `buyer.close()`.
 */
export function createInRunPassiveReadback(buyer) {
  return Object.freeze({ service: buyer.openPassiveService() });
}

/**
 * openBuyerReadback(options) opens the retained purchase for a readback after a crash or an interrupted run, without any
 * purchase effect. It reads the sole retained operation, refuses Error `buyer_readback_window_invalid` for an invalid epoch
 * `now()` or a missing, malformed, non-canonical or future `terms.preparedAt`, derives `tokenWindowEnd` on the new process's
 * monotonic `clock` (equal to `clock.now()` once the 14-minute window has ended), opens the keystore session and builds the
 * passive-only service over the session's own held transport. Returns `{ service, accountId, operationId, token,
 * tokenWindowEnd, close }`; `service` exposes only `status` and `verifyDeal`, whose post-read epoch recheck rejects an
 * `AbortError` after the window. With `twoSided` the saved purchase and wallet journal pass the start check before either is opened.
 * `close()` is idempotent and closes in reverse opening order.
 */
export async function openBuyerReadback(options) {
  const { stateDir, validatedPolicy, keystorePath, passphrase, buyerAddress, rpcUrl, transportAuthority, sellerEnrollmentFile,
    fetchImpl = globalThis.fetch, clock, now, fsOps = nodeFs, twoSided = null } = options;
  const closers = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    let first;
    for (const closer of closers.reverse()) { try { await closer(); } catch (error) { first ??= error; } }
    if (first) throw first;
  };
  try {
    if (twoSided) await checkBuyerDirectory(stateDir);
    const state = await openBuyerState({ stateDir, mode: 'readback', validatedPolicy, fsOps, now, twoSided: Boolean(twoSided) });
    closers.push(() => state.close());
    const { accountId, operationId, token } = soleRetainedPurchase({ db: state.db, ops: state.ops });
    const preparedAt = state.ops.get(accountId, operationId)?.terms?.preparedAt;
    const epoch = now();
    if (!isEpoch(epoch) || !isCanonicalIso(preparedAt) || Date.parse(preparedAt) > epoch) throw refusal('buyer_readback_window_invalid', WINDOW_MESSAGE);
    const remainingMs = TOKEN_WINDOW_MS - (epoch - Date.parse(preparedAt));
    const tokenWindowEnd = remainingMs <= 0 ? clock.now() : clock.now() + remainingMs;
    const sellerEnrollment = sellerEnrollmentFile === undefined ? { entriesFor: () => [] } : await readSellerEnrollment({ file: sellerEnrollmentFile, fsOps });
    const owner = createNodeTransportOwner({ endpoint: rpcUrl, transportAuthority, fetchImpl });
    closers.push(() => owner.close());
    const journal = openDurableWalletJournal({ path: join(stateDir, JOURNAL_FILE), mode: 'open' });
    closers.push(() => journal.close());
    const composition = await openKeystoreWalletSession({ keystorePath, passphrase, expectedAddress: buyerAddress, owner, journal,
      identityRecord: networkIdentityRecord(), listings: Object.freeze({ isRegistered: () => false }),
      purchases: Object.freeze({ findByJobId: () => null }), participantImplementations: sellerEnrollment,
      approve: async () => false, stopped: () => closed, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, clock: { now } });
    closers.push(() => composition.close());
    const { binding } = composition;
    const admission = { binding, currentLocal: owner.currentLocal };
    const coordinates = createCoordinateStore({ db: state.db, now });
    const purposes = { APPROVE_PURCHASE: validatedPolicy.purpose };
    const config = { demAmountEncoding: 'os-string', publicOrigin: validatedPolicy.origin };
    const buyerAccess = Object.freeze({ assertWallet(wallet) {
      if (wallet !== buyerAddress) throw refusal('buyer_access_mismatch', 'the purchase wallet is not the buyer account');
    } });
    const passive = buildPassiveService({ held: composition.transport, db: state.db, ops: state.ops, coordinates, store: state.store,
      buyerAccess, admission, stopped: () => closed, now, purposes, config });
    const service = Object.freeze({
      status: (id, operation, handoffToken) => passive.status(id, operation, handoffToken),
      verifyDeal: async (request) => {
        const answer = await passive.verifyDeal(request);
        const after = now();
        if (!isEpoch(after) || after - Date.parse(preparedAt) >= TOKEN_WINDOW_MS) throw new DOMException('the 14-minute token window ended during the read', 'AbortError');
        return answer;
      },
    });
    return Object.freeze({ service, accountId, operationId, token, tokenWindowEnd, close });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
