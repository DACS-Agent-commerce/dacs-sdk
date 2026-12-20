import { networkIdentityRecord, activeRig, assertRigWrite, networkStamp } from '@kynesyslabs/dacs/rig';
// The testnet buy driver's buyer: the durable state and its handoff secret, the owner's seller enrollment file, the
// selection binder that pins the one chain-verified Listing and its seller, the readers the keystore session asks, the
// bounded read and check of the seller's signed discovery document, and the live-testnet composition over the client's
// package entries. `composeTestnetBuyer` builds the active purchase; `createInRunPassiveReadback` reuses that live
// composition's passive-only service; `openBuyerReadback` opens the retained purchase through a new passive-only service. The helpers read and write only the run's state directory and the enrollment file;
// the composition makes the network reads its SDK constructors make.
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, parseDemosAgentClaimReference, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, TESTNET_PROFILE_TP1, isPublicEndpoint, isTp1WireProfile, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS, PURCHASE_STATE_SCHEMA, createCoordinateStore, createDemDeliveryContextRouteCaller, createDevnetNativeCommitmentCapability,
  createDirectoryClient, createListingVerifier, createLocalPurchaseAccount, createNativeDemDeliveryCapability, createNativePaymentEvidenceConsumer, isOfflineWalletAgreement,
  createProtocolPurchases, createPurchaseChallenges, createPurchaseOperations, createPurchaseService, createSourceDemoSellerTransport, createSqlitePurchaseStore }
  from '@kynesyslabs/dacs-client';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createAuthenticatedReceiptReader } from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import { TP1_DELIVERY_SOURCE_OPTIONS } from '@kynesyslabs/dacs-client/wallet/devnet-delivery-transport';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY, createNodeTransportOwner, openKeystoreWalletSession } from '@kynesyslabs/dacs-client/node-wallet';
import { resumeStep, TOKEN_WINDOW_MS } from './steps.mjs';
import { createPaidApprovedWalletFactory, inPaidPass } from './approval.mjs';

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
    if (mode === 'buy') {
      if (networkStamp()) {
        db.exec('CREATE TABLE rig_network_profile (stamp TEXT NOT NULL)');
        db.prepare('INSERT INTO rig_network_profile VALUES (?)').run(networkStamp());
      }
      db.exec(PURCHASE_STATE_SCHEMA);
    }
    const stamped = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='rig_network_profile'").get();
    const expected = networkStamp();
    if (stamped ? !expected || db.prepare('SELECT stamp FROM rig_network_profile').get()?.stamp !== expected : expected) {
      throw refusal('state_dir_invalid', 'purchase database network profile mismatch');
    }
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
 * its schema. On `resume` it authenticates existing state for active use. On `readback` it reads the existing secret without following links, opens the database read-only and
 * requires the secret to authenticate the sole retained purchase. Throws Error `handoff_secret_invalid`,
 * `state_dir_invalid` or `retained_purchase_not_singular`, or the file system's error when the `buy` secret cannot be created.
 */
export async function openBuyerState({ stateDir, mode, validatedPolicy, fsOps = nodeFs, now }) {
  if (!['buy', 'resume', 'readback'].includes(mode)) throw refusal('state_dir_invalid', 'unknown buyer state mode');
  if (mode !== 'readback') assertRigWrite();
  if (mode === 'resume') {
    const file = await fsOps.lstat(join(stateDir, DATABASE_FILE)).catch(() => null);
    if (!file?.isFile()) throw refusal('state_dir_invalid', 'resume needs the existing purchase database');
  }
  const handoffSecret = mode === 'buy' ? await createHandoffSecret(fsOps, stateDir) : await readHandoffSecret(fsOps, stateDir);
  const db = openDatabase(stateDir, mode);
  try {
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: validatedPolicy.handoffTtlMs, now });
    if (mode !== 'buy') {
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
  const rig = activeRig();
  if (rig ? profile?.chainIdentity !== rig.chain.genesisHash || profile.pinVersion !== rig.record.pinVersion
    : profile?.pinVersion?.startsWith?.('rig/')) throw refuse('enrollment belongs to a different network profile');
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

// The seller delegation and driver token windows both run for 14 minutes.
// Resume uses only the remaining time on each.
const DELEGATION_WINDOW_MS = 840_000;
// The composer reads the held chain's fee answer within five seconds of the injected monotonic clock.
const FEE_READ_DEADLINE_MS = 5_000;
// The testnet buyer mandate cap ruled for this driver; mainnet values stay the owner's decision.
const BUYER_MANDATE_CAP_OS = '200000000000';
const SOURCE_OPTION_KEYS = ['fallback', 'blockZeroErrorEnvelope', 'blockOneLayout', 'reviewedBlockTwoHash'];
const EPOCH_MESSAGE = 'the epoch clock must give a positive whole number of milliseconds';
const WINDOW_MESSAGE = 'the retained purchase has no valid prepare time to bound its token window';
const JOURNAL_FILE = 'wallet-journal.sqlite';

const isEpoch = (value) => Number.isSafeInteger(value) && value >= 1;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCanonicalIso = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const freezeAnswer = (value) => { if (value !== null && typeof value === 'object') Object.values(value).forEach(freezeAnswer); return Object.freeze(value); };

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

// Read the purchase and its optional payment approval together on each check.
// The wallet and admission binding belong to this open buyer session.
function sellerApprovalReader(db, binding, wallet) {
  const buyer = `did:demos:agent:${wallet.replace(/^0x/i, '').toLowerCase()}`;
  const lookup = db.prepare(`SELECT o.status, o.state, o.terms, o.terms_hash, o.expires_at,
      a.signer_address, a.terms_hash AS approved_hash, a.approved_at
    FROM operations o LEFT JOIN approvals a ON a.operation_id = o.id
    WHERE o.id = ? AND o.kind = 'purchase' AND o.account_id = ?`);
  function read(id, begin) {
    const row = lookup.get(id, `local:${wallet}`);
    if (!row) return { current: false, code: 'approval_missing' };
    if (row.status === 'cancelled') return { current: false, code: 'approval_withdrawn' };
    const { protocol } = JSON.parse(row.state), terms = JSON.parse(row.terms);
    if (protocol.sellerSessionFinalAt !== undefined) return { current: false, code: 'approval_terminal' };
    const approved = row.approved_at !== null;
    if (terms.buyer.wallet !== wallet || (approved && (row.signer_address !== wallet || row.approved_hash !== row.terms_hash))) {
      return { current: false, code: 'approval_unreadable' };
    }
    if (begin) return { current: true };
    const { payload, signature } = protocol.sessionDelegation, signedDelegation = { payload, signature };
    return { current: true, purchaseId: id, buyer, binding, signedDelegation,
      rev: sha256Hex(canonicalize(signedDelegation)), originalDeadline: Date.parse(terms.approvalExpiresAt),
      currentDeadline: Date.parse(row.expires_at), approvedAt: approved ? Date.parse(row.approved_at) : null,
      approvedAmountOs: approved ? terms.price.amountOs : null, terminal: false, withdrawn: false };
  }
  return Object.freeze({ readBeginState: id => read(id, true), read: id => read(id, false) });
}

/** Resolve the registered seller and attach the buyer's synchronous approval reader when supplied. */
export function sellerCommandsResolver(binder, approval) {
  return operation => ({ endpoint: binder.sellerEndpoint(operation?.terms?.seller?.claim), ...(approval && { approval }) });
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
function retainedWindowEnd(preparedAt, now, clock) {
  const epoch = now();
  if (!isEpoch(epoch) || !isCanonicalIso(preparedAt) || Date.parse(preparedAt) > epoch) throw refusal('buyer_readback_window_invalid', WINDOW_MESSAGE);
  return clock.now() + Math.max(0, TOKEN_WINDOW_MS - (epoch - Date.parse(preparedAt)));
}

// Check the retained identity and stage before constructing anything that can
// act. The purchase service checks the capability, domain and revision again.
function resumePoint({ db, ops }, selection, wallet, clock, now) {
  const { operationId, accountId } = soleRetainedPurchase({ db, ops });
  const operation = ops.get(accountId, operationId), { terms, state } = operation;
  const p = state.protocol;
  const local = db.prepare('SELECT auth_issuer, auth_subject FROM accounts WHERE id = ?').get(accountId);
  if (local?.auth_issuer !== LOCAL_WALLET_ISSUER || local.auth_subject !== wallet || accountId !== `local:${wallet}`
    || terms.buyer.accountId !== accountId || terms.buyer.wallet !== wallet || terms.seller.claim !== selection.seller
    || terms.listing.listingId !== selection.listingId || terms.listing.version !== selection.version) {
    throw refusal('retained_purchase_mismatch', 'the retained purchase differs from the wallet or Listing');
  }
  const beforeIdentity = p?.stage === 'agreement-signing' && !p.agreementTransportIdentity && !p.walletAnchor;
  if (!isOfflineWalletAgreement(operation) || !resumeStep(operation) || p.sessionBegin?.scope?.jobId !== terms.protocol.jobId
    || (!beforeIdentity && p.agreementTransportIdentity?.jobId !== terms.protocol.jobId)) {
    throw refusal('agreement_resume_refused', 'resume needs a retained purchase with a signed Agreement');
  }
  const expiresAt = p.sessionDelegation?.payload?.expiresAt;
  const tokenWindowEnd = Math.min(retainedWindowEnd(terms.preparedAt, now, clock), clock.now() + (expiresAt - now()));
  if (!Number.isSafeInteger(expiresAt) || tokenWindowEnd <= clock.now()) {
    throw refusal('token_window_elapsed', 'the original purchase or delegation window ended');
  }
  return { operation, tokenWindowEnd };
}

function buildPassiveService({ held, db, ops, coordinates, store, buyerAccess, admission, stopped, now, purposes, config }) {
  const chain = held.chainReader();
  const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  const protocol = createProtocolPurchases({ db, ops, coordinates, store, buyerAccess, admission, stopped, chain, feeCeilingOs, now, passiveOnly: true });
  return createPurchaseService({ db, ops, coordinates, store, admission, stopped, chain, now, purposes, config, protocol, passiveOnly: true });
}

/**
 * composeTestnetBuyer(options) builds the live-testnet buyer from the client's package entries: the durable state, the
 * selection binder and keystore readers, the real keystore session, the Listing verifier, the one delivery source, the
 * active protocol and service, and the paid wallet the caller transfers with. Returns `{ service, protocol, verifier,
 * wallet, binding, accountId, walletAddress, registerVerifiedSeller, soleRetainedPurchase, readTransactionFees,
 * openPassiveService, close }`. Mode `resume` also returns `resume` holding the retained operation
 * and its original token window end. `clock` is the monotonic run timer; `now` is the separate positive epoch clock. Refuses
 * Error `invalid_clock` before anything opens when `now` is not a positive safe integer. Construction makes no purchase
 * effect; a failure closes what it opened in reverse order and rethrows the error unchanged.
 */
export async function composeTestnetBuyer(options) {
  const { stateDir, mode = 'buy', rpcUrl, transportAuthority, keystorePath, passphrase, buyerAddress, feeCeilingOs,
    latch, approval, clock, now, fetchImpl = globalThis.fetch, fsOps = nodeFs, directoryOrigin, purchasePolicy,
    sellerEnrollmentFile, selection } = options;
  if (typeof now !== 'function' || !isEpoch(now())) throw refusal('invalid_clock', EPOCH_MESSAGE);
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
    const state = await openBuyerState({ stateDir, mode, validatedPolicy: purchasePolicy, fsOps, now });
    closers.push(() => state.close());
    const { db, store, ops } = state;
    const resume = mode === 'resume' ? resumePoint(state, selection, buyerAddress, clock, now) : null;
    const coordinates = createCoordinateStore({ db, now });
    const binder = createSelectionBinder({ selection });
    const sellerEnrollment = await readSellerEnrollment({ file: sellerEnrollmentFile, fsOps });
    const readers = createKeystoreReaders({ selection: binder, purchaseDb: db, sellerEnrollment });
    const challenges = mode !== 'readback' ? createPurchaseChallenges({ db, store, origin: purchasePolicy.origin, purpose: purchasePolicy.purpose, ttlMs: purchasePolicy.challengeTtlMs, now }) : null;
    const localAccounts = mode !== 'readback' ? createLocalPurchaseAccount({ db, store, wallet: buyerAddress, now }) : null;
    const listingChain = createDemosPublicChainReader({ rpcUrl, network: 'testnet', pinnedIdentity: networkIdentityRecord().chainIdentity, fetchImpl });
    const owner = createNodeTransportOwner({ endpoint: rpcUrl, transportAuthority, fetchImpl });
    closers.push(() => owner.close());
    const journal = openDurableWalletJournal({ path: join(stateDir, JOURNAL_FILE), mode: mode === 'buy' ? 'create' : 'open' });
    closers.push(() => journal.close());
    const rig = activeRig();
    const sourceOptions = rig ? Object.freeze({ ...TP1_DELIVERY_SOURCE_OPTIONS,
      fallback: Object.freeze({ ...TP1_DELIVERY_SOURCE_OPTIONS.fallback, documentation: rig.record.provenance.documentation }),
      reviewedBlockTwoHash: rig.blockTwoHash }) : TP1_DELIVERY_SOURCE_OPTIONS;
    const composition = await openKeystoreWalletSession({ keystorePath, passphrase, expectedAddress: buyerAddress, owner, journal,
      deliverySource: { ...deliverySourceOptions(sourceOptions),
        settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
        deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } },
      identityRecord: networkIdentityRecord(), listings: readers.listings, purchases: readers.purchases,
      participantImplementations: readers.participantImplementations, approve: approval.approve, stopped: latch.stopped, feeCeilingOs, clock: { now } });
    closers.push(() => composition.close());
    const { binding, transport: sourceCapability, deliveryAuthority: token } = composition;
    const walletAddress = composition.wallet.getPublicAccount().address;
    const accountId = localAccounts?.accountId ?? `local:${walletAddress}`;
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
    const sellerTransport = createSourceDemoSellerTransport({ authority: token, binding, sessionPolicyFor, endpointProofFor: binder.endpointProofFor,
      effectBoundary: composition.effectBoundary, delegatedCommandsFor: sellerCommandsResolver(binder, sellerApprovalReader(db, binding, walletAddress)) });
    const buyerAccess = Object.freeze({ assertWallet(wallet) {
      if (wallet !== walletAddress || (localAccounts && localAccounts.accountId !== `local:${wallet}`)) {
        throw refusal('buyer_access_mismatch', 'the purchase wallet is not the buyer account');
      }
    } });
    const paid = { approval, session: composition, owner, binding, ceilingOs: feeCeilingOs, now };
    const paidFactory = createPaidApprovedWalletFactory(paid);
    const receiptFeeCeilings = Object.freeze({ payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs });
    const purposes = { APPROVE_PURCHASE: purchasePolicy.purpose };
    const config = { demAmountEncoding: 'os-string', publicOrigin: purchasePolicy.origin };
    const protocol = createProtocolPurchases({ db, ops, coordinates, store, admission, stopped: latch.stopped, fetchImpl, now, feeCeilingOs,
      receiptFeeCeilings, buyerMandateCapOs: BUYER_MANDATE_CAP_OS, chain: sourceCapability.chainReader(), listingVerifier: verifier,
      service: { kind: 'fixed-text' }, buyerAccess,
      dacsProtocol: { resumeAgreementFromState: !!resume, walletAgreement: { rpcUrl, network: networkIdentityRecord().network, sourceCapability, journal, walletFactory: paidFactory },
        nativeSellerCommitment, nativeAgreementPayment: sourceCapability, nativePaymentEvidence, sellerTransport, demDeliveryContext, nativeDemDelivery } });
    const service = createPurchaseService({ db, ops, coordinates, store, accounts: localAccounts, challenges, config, purposes, verifier,
      chain: sourceCapability.chainReader(), protocol, admission, stopped: latch.stopped, feeCeilingOs, now });
    // Only the explicit rig resume command may complete a pre-broadcast
    // confirmation. Rechecks and passive services never receive this entry.
    async function resumePayment({ operationId, token }) {
      const operation = resume.operation;
      const coords = coordinates.get(operationId);
      if (!coords || coords.reportedTxHash || coords.verifiedAt) return;
      const approvalFor = db.prepare('SELECT * FROM approvals WHERE operation_id = ?');
      const handoff = ops.history(operationId).findLast(event => event.type === 'payment_handoff');
      const snapshot = canonicalize({ operation, coords });
      const currentAuthorization = () => {
        const approved = approvalFor.get(operationId);
        if (closed || latch.stopped() || clock.now() >= resume.tokenWindowEnd || now() >= operation.state.protocol.sessionDelegation.payload.expiresAt
          || operationId !== operation.id || approved?.signer_address !== walletAddress || approved.terms_hash !== operation.termsHash
          || canonicalize({ operation: ops.getByHandoff(operationId, token), coords: coordinates.get(operationId) }) !== snapshot) {
          throw refusal('payment_recovery_uncertain', 'the original payment authorization is no longer current');
        }
        return true;
      };
      currentAuthorization();
      return inPaidPass(paid, () => composition.resumeRigPayment({ operation, coords, handoff, currentAuthorization }), [currentAuthorization]);
    }
    return Object.freeze({
      service, protocol, verifier, wallet: paidFactory(), binding, accountId, walletAddress,
      ...(resume ? { resume } : {}),
      ...(rig && resume?.operation.status === 'payment_handoff' ? { resumePayment } : {}),
      registerVerifiedSeller(verified, options) {
        if (resume && (verified.contentHash !== resume.operation.terms.listing.contentHash
          || options.publicOrigin !== resume.operation.terms.protocol.sellerAgent)) {
          throw refusal('retained_purchase_mismatch', 'the Listing or seller endpoint changed since preparation');
        }
        return binder.registerVerifiedSeller(verified, options);
      },
      soleRetainedPurchase: () => soleRetainedPurchase({ db, ops }),
      readTransactionFees: () => {
        if (closed) return Promise.reject(refusal('buyer_fee_read_unavailable', 'the buyer composition is closed'));
        return readFeeAnswer({ chain: sourceCapability.chainReader(), clock });
      },
      openPassiveService: () => {
        if (closed) throw refusal('buyer_passive_closed', 'the buyer composition is closed');
        return buildPassiveService({ held: sourceCapability, db, ops, coordinates, store, buyerAccess, admission, stopped: () => closed, now, purposes, config });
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
 * `AbortError` after the window. `close()` is idempotent and closes in reverse opening order.
 */
export async function openBuyerReadback(options) {
  const { stateDir, validatedPolicy, keystorePath, passphrase, buyerAddress, rpcUrl, transportAuthority, sellerEnrollmentFile,
    fetchImpl = globalThis.fetch, clock, now, fsOps = nodeFs } = options;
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
    const state = await openBuyerState({ stateDir, mode: 'readback', validatedPolicy, fsOps, now });
    closers.push(() => state.close());
    const { accountId, operationId, token } = soleRetainedPurchase({ db: state.db, ops: state.ops });
    const preparedAt = state.ops.get(accountId, operationId)?.terms?.preparedAt;
    const tokenWindowEnd = retainedWindowEnd(preparedAt, now, clock);
    const sellerEnrollment = await readSellerEnrollment({ file: sellerEnrollmentFile, fsOps });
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
