// The testnet buy driver's buyer helpers: the selection binder, the keystore readers and the seller enrollment file, the
// durable buyer state and its handoff secret, the bounded discovery read and its verification, and the passive readback
// mapping. Every source is injected: a temporary state directory, a manual monotonic clock, a stub fetch and stub or
// real passive purchase services built through the client's package entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { DACS_STANDARD_PIN, contentHash } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import * as wire from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE, PAID_WRITE_FEE_CEILING_OS, TWO_SIDED_PURCHASE_SCHEMA, canonicalize, createAuthorityReader, createCoordinateStore, createDevnetNativeCommitmentCapability,
  createNativePaymentEvidenceConsumer, createProtocolPurchases, createPurchaseService, createSourceDemoSellerTransport } from '@kynesyslabs/dacs-client';
import { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY } from '@kynesyslabs/dacs-client/node-wallet';
import { TP1_DELIVERY_SOURCE_OPTIONS, createDevnetDeliveryTransport } from '@kynesyslabs/dacs-client/wallet/devnet-delivery-transport';
import { createAuthenticatedReceiptReader } from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import { createRunLatch, openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { composeTestnetBuyer, createKeystoreReaders, createSelectionBinder, deliverySourceOptions, openBuyerReadback, openBuyerState,
  readDiscoveryBytes, readSellerEnrollment, sellerCommandsResolver, soleRetainedPurchase, verifyDiscovery } from '../../scripts/testnet-buy/buyer.mjs';
import { createTerminalApproval } from '../../scripts/testnet-buy/approval.mjs';
import { READBACK_DEADLINE_MS, READBACK_PASSIVE_METHODS, readbackPurchase } from '../../scripts/testnet-buy/steps.mjs';
import { BUYER, SELLER, SESSION, bindWireProfile } from './fixtures.mjs';
import { protocolSupport } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { buildNativeTransferPayload, payloadHash } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { journalOf } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { createTwoSidedVet } from '../../packages/dacs-client/src/dacs/two-sided-vet.mjs';
import { timeForPayment } from '../../packages/dacs-client/test/helpers/payment-time.mjs';
import { fixtureListing } from '../../packages/dacs-client/test/fixtures/listings.mjs';
import { LOCAL } from '../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs';
import { api, scriptedNode, T0 } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { queuedOwner } from '../../packages/dacs-client/test/helpers/queued-owner.mjs';
import { finalizedWorld } from '../../packages/dacs-client/test/helpers/finalized-node-world.mjs';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { BLOCK_ONE, BLOCK_TWO, CHAIN as NODE2_CHAIN, ENDPOINT as NODE2_ENDPOINT, actualZero } from '../../packages/dacs-client/test/helpers/devnet-operator-node2-blockone-layout-stub.mjs';

const EPOCH = Date.UTC(2026, 10, 1, 12);
const ORIGIN = 'https://seller.example.com';
const SELECTION = Object.freeze({ listingId: 'TEST-listing', version: 3, seller: SELLER.claim });
const LISTING_HASH = 'c'.repeat(64);
const PIN = Object.freeze({ listingId: SELECTION.listingId, version: SELECTION.version, contentHash: LISTING_HASH });
const POLICY_CONFIG = Object.freeze({ use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 });
const ACCOUNT_ID = `local:${BUYER.address}`;
const PAYMENT_HASH = 'ab'.repeat(32);
const record = wire.TP1_APPROVED_IDENTITY_RECORD;
const PROFILE = Object.freeze({ id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion });
const DOMAIN = Object.freeze({ network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: record.chainIdentity });
const DIAGNOSTIC = Object.freeze({ outcome: 'readback_only', authority: 'unqualified_host' });
const TUPLE = Object.freeze({ accountId: 'TEST-account', operationId: 'pur_TESTTESTTESTTEST', token: 'TEST'.repeat(6) });

const verifiedListing = (patch = {}, publicEndpoint = ORIGIN) => ({ transactable: true, listingId: SELECTION.listingId, version: SELECTION.version, seller: SELECTION.seller,
  contentHash: LISTING_HASH, listing: { seller: { publicEndpoint } }, ...patch });
const withCode = (code) => ({ code });
const refusedBecause = (causeCode) => (error) => { assert.equal(error?.code, 'unavailable'); assert.equal(error?.cause?.code, causeCode); return true; };
const enrollmentEntry = (claim, patch = {}) => ({ claim, profile: { ...PROFILE }, modules: { ...wire.TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-owner-approved-record', revoked: false, ...patch });

// A monotonic clock the test moves by hand; a timer fires when `advance` passes its time.
function manualClock(start = 5_000) {
  let now = start, nextId = 1;
  const timers = new Map(), delays = [];
  return {
    now: () => now,
    setTimer(fire, ms) { delays.push(ms); timers.set(nextId, { at: now + ms, fire }); return nextId++; },
    clearTimer(id) { timers.delete(id); },
    jump(ms) { now += ms; },
    advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fire(); } },
    delays, pending: () => timers.size,
  };
}

async function stateRoot(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'testnet-buy-buyer-'));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// node:fs/promises with every open and sync recorded.
function recordingFs() {
  const opens = [], syncs = [];
  return {
    opens, syncs,
    async open(path, flags, mode) {
      opens.push({ path, flags, mode });
      const handle = await fs.open(path, flags, mode);
      return { stat: () => handle.stat(), read: (...args) => handle.read(...args), writeFile: (...args) => handle.writeFile(...args), close: () => handle.close(),
        async sync() { syncs.push(path); await handle.sync(); } };
    },
  };
}

// The CLI's order: validate the config, open the policy once, then open the buyer state with the returned tuple.
async function openState(t, stateDir, mode, { fsOps = recordingFs(), now = () => EPOCH } = {}) {
  const validatedPolicy = await openPurchasePolicy({ stateDir, mode, policy: validatePurchasePolicy({ ...POLICY_CONFIG }) });
  const state = await openBuyerState({ stateDir, mode, validatedPolicy, fsOps, now });
  t.after(() => state.close());
  return state;
}

// One retained purchase as the purchase service saves it: its local account and an operation with protocol terms.
function retainPurchase(state, { key = 'TEST-key', jobId = null, status = 'settled_verified' } = {}) {
  state.db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(ACCOUNT_ID, 'local-wallet', BUYER.address, new Date(EPOCH).toISOString());
  const terms = { domain: DOMAIN, buyer: { accountId: ACCOUNT_ID, wallet: BUYER.address }, seller: { claim: SELLER.claim, payee: SELLER.address }, price: { amountOs: '2500000000' },
    ...(jobId ? { protocol: { jobId } } : {}) };
  return state.ops.createIdempotent({ accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: key, request: { key }, status, terms, termsHash: 'TEST-terms-hash',
    expiresAt: new Date(EPOCH + 3_600_000).toISOString(), jobId });
}

// A passive service stand-in that answers `verification` and records each read with its arguments.
function injectedService({ verification, verifyError, statusError, verify } = {}) {
  const reads = [];
  const service = {
    async verifyDeal(request) {
      reads.push(['verify-deal', request]);
      if (verify) return verify(request);
      if (verifyError) throw verifyError;
      return { operation: { status: 'settled_verified' }, verification };
    },
    status(...args) {
      reads.push(['status', args]);
      if (statusError) throw statusError;
      return { operation: { status: 'settled_verified' } };
    },
  };
  return { service, reads };
}

const verificationRow = async (verification, clock = manualClock()) => (await readbackPurchase({ service: injectedService({ verification }).service, ...TUPLE, clock }))[0];
const included = (patch = {}) => ({ status: 'included', txHash: PAYMENT_HASH, payer: BUYER.address, payee: SELLER.address, amountOs: '2500000000', blockNumber: 7, ...patch });

// The chain a real passive service reads: the pinned identity and one injected transfer observation.
function passiveChain(observation) {
  const chain = { network: 'testnet', pinnedIdentity: record.chainIdentity, reads: [],
    networkIdentity: async () => ({ identity: record.chainIdentity, mode: 'public-chain-read' }),
    async observePassiveTransfer(hash) { chain.reads.push(hash); return observation; },
    getTransactionFees: async () => 1n };
  return chain;
}

async function purchaseService(state, chain, options = {}) {
  const binding = await bindWireProfile();
  return createPurchaseService({ db: state.db, ops: state.ops, coordinates: createCoordinateStore({ db: state.db, now: () => EPOCH }), store: state.store, chain,
    admission: { binding, currentLocal: () => ({ ...LOCAL }) }, now: () => EPOCH, purposes: { APPROVE_PURCHASE: POLICY_CONFIG.purpose }, accounts: { listWallets: () => [] },
    challenges: {}, config: { demAmountEncoding: 'os-string', publicOrigin: POLICY_CONFIG.origin }, ...options });
}

const ownFunctionMembers = (object) => Object.keys(object).filter((name) => typeof object[name] === 'function').sort();

// A retained, reported payment in a fresh buy state and the real passive-only service over it. The service compares the
// handoff link's expiry with the real clock, so the state's epoch clock is the real one here.
async function passiveWorld(t, observation = included()) {
  const state = await openState(t, await stateRoot(t), 'buy', { now: Date.now });
  const { operation, handoffToken } = retainPurchase(state);
  const coordinates = createCoordinateStore({ db: state.db, now: () => EPOCH });
  coordinates.save({ operationId: operation.id, kind: 'payment', network: 'testnet', from: BUYER.address, nonceFence: 0, expectedNonce: 1, target: SELLER.address,
    amountOs: '2500000000', payload: { kind: 'TEST-transfer' } });
  coordinates.reportHash(operation.id, PAYMENT_HASH);
  const chain = passiveChain(observation);
  const service = await purchaseService(state, chain, { passiveOnly: true });
  return { state, chain, service, tuple: { accountId: ACCOUNT_ID, operationId: operation.id, token: handoffToken } };
}

async function writeEnrollment(dir, document, mode = 0o600) {
  const file = join(dir, 'seller-enrollment.json');
  await fs.writeFile(file, typeof document === 'string' ? document : JSON.stringify(document), { mode });
  await fs.chmod(file, mode);
  return file;
}

async function signedDiscovery({ signer = SELLER, seller = signer.claim, listings = [PIN], publicEndpoint = ORIGIN } = {}) {
  const binding = await bindWireProfile();
  const bytes = await wire.signDiscoveryDocument({ format: wire.DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller, publicEndpoint,
    transport: [wire.DACS_SELLER_HTTP_V1], listings, capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt: EPOCH, expiresAt: EPOCH + 600_000 },
  { claim: signer.claim, sign: signer.signBytes }, binding, { ...LOCAL });
  return { binding, bytes };
}

// The Listing window the wire asks of the verified Listing, as the client's eligibility reader answers it.
const readListingEligibility = ({ seller, publicEndpoint, listingPin }) => ({ seller, publicEndpoint, listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: wire.TP1_COMMIT_PHASE, rail: 'pay-dem',
  delivery: wire.TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false,
  notBefore: EPOCH - 86_400_000, expiresAt: EPOCH + 86_400_000 });

const jsonBytes = (value) => new Uint8Array(Buffer.from(JSON.stringify(value)));

test('the binder refuses a non-transactable verified result or a selector seller, id or version mismatch before binding', () => {
  const refused = [
    verifiedListing({ transactable: false, listing: undefined }),
    verifiedListing({ transactable: 'true' }),
    verifiedListing({ seller: SESSION.claim }),
    verifiedListing({ listingId: 'TEST-other-listing' }),
    verifiedListing({ version: SELECTION.version + 1 }),
    verifiedListing({ contentHash: 'not-a-hash' }),
  ];
  for (const verified of refused) {
    const binder = createSelectionBinder({ selection: SELECTION });
    assert.throws(() => binder.registerVerifiedSeller(verified, { publicOrigin: ORIGIN }), withCode('selection_mismatch'));
    assert.throws(() => binder.bindVerifiedSelection(verified, {}), withCode('selection_unbound'));
    assert.equal(binder.boundSelection(), null);
    assert.throws(() => binder.sellerEndpoint(SELLER.claim), withCode('selection_unbound'));
  }
});

test('an included matching payment observation with readback-only, unqualified-host fields maps to verified with a payment-only code even when the saved row has another status; any other outcome or authority maps to unknown', async () => {
  const { service } = injectedService({ verify: () => ({ operation: { status: 'expired' }, verification: { ...DIAGNOSTIC, observation: included(), termsMatch: true } }) });
  const rows = await readbackPurchase({ service, ...TUPLE, clock: manualClock() });
  assert.deepEqual(rows[0], { read: 'verify-deal', result: 'verified', code: 'payment_only' });
  for (const fields of [{ outcome: 'verified', authority: 'unqualified_host' }, { outcome: 'readback_only', authority: 'chain' }, { outcome: 'readback_only' }, {}]) {
    assert.deepEqual(await verificationRow({ ...fields, observation: included(), termsMatch: true }), { read: 'verify-deal', result: 'unknown' }, JSON.stringify(fields));
  }
});

test('an included terms mismatch or a failed or invalid payment observation maps to refused', async () => {
  assert.deepEqual(await verificationRow({ ...DIAGNOSTIC, observation: included(), termsMatch: false }), { read: 'verify-deal', result: 'refused' });
  for (const status of ['failed', 'invalid']) {
    assert.deepEqual(await verificationRow({ ...DIAGNOSTIC, observation: { status, code: 'TEST_source_refused' }, termsMatch: null }),
      { read: 'verify-deal', result: 'refused', code: 'TEST_source_refused' }, status);
    assert.deepEqual(await verificationRow({ ...DIAGNOSTIC, observation: { status }, termsMatch: true }), { read: 'verify-deal', result: 'refused' }, `${status} before terms`);
  }
});

test('a pending, missing, unavailable or malformed payment observation, or an included one whose source disposition failed, maps to unknown; a saved settled status never upgrades it', async () => {
  // Each observation with the terms match the source answered; a true match never decides a status that is not included.
  const answers = [[null, null], [{ status: 'pending' }, true], [{ status: 'not-found' }, true], [{ status: 'unavailable', code: 'chain_read_timeout' }, true],
    [{ status: 'malformed' }, true], [included({ sourceDisposition: 'failed' }), true], [included(), null]];
  for (const [observation, termsMatch] of answers) {
    const row = await verificationRow({ ...DIAGNOSTIC, observation, termsMatch });
    assert.equal(row.result, 'unknown', JSON.stringify(observation));
  }
  assert.deepEqual(await verificationRow({ ...DIAGNOSTIC, observation: { status: 'unavailable', code: 'chain_read_timeout' }, termsMatch: null }),
    { read: 'verify-deal', result: 'unknown', code: 'chain_read_timeout' });
});

test('a successful stored status read reports stored-status-only and never upgrades a payment observation', async () => {
  const { service, reads } = injectedService({ verification: { ...DIAGNOSTIC, observation: { status: 'pending' }, termsMatch: null } });
  const rows = await readbackPurchase({ service, ...TUPLE, clock: manualClock() });
  assert.deepEqual(rows, [{ read: 'verify-deal', result: 'unknown' }, { read: 'status', result: 'unknown', code: 'stored_status_only' }]);
  assert.deepEqual(reads.map(([read]) => read), ['verify-deal', 'status']);
});

test('an authentication refusal maps to refused, while a source error maps to unknown without claiming payment success', async () => {
  const notFound = Object.assign(new Error('purchase not found for this account'), { code: 'not_found' });
  const { service } = injectedService({ verifyError: notFound, statusError: notFound });
  assert.deepEqual(await readbackPurchase({ service, ...TUPLE, clock: manualClock() }),
    [{ read: 'verify-deal', result: 'refused', code: 'not_found' }, { read: 'status', result: 'refused', code: 'not_found' }]);
  const sourceError = Object.assign(new Error('the node did not answer'), { code: 'network_identity_unverified', cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  const failing = injectedService({ verifyError: sourceError, statusError: new Error('no code') });
  assert.deepEqual(await readbackPurchase({ service: failing.service, ...TUPLE, clock: manualClock() }),
    [{ read: 'verify-deal', result: 'unknown', code: 'network_identity_unverified', causeCode: 'ECONNRESET' }, { read: 'status', result: 'unknown' }]);
});

test('a readback deadline, a shorter token window or an abort maps to incomplete with the readback deadline cause, and the injected monotonic clock is used for both deadline comparisons', async () => {
  const incomplete = (read) => ({ read, result: 'incomplete', causeCode: 'readback_deadline' });
  const unanswered = injectedService({ verify: () => new Promise(() => {}) });
  const clock = manualClock();
  const pending = readbackPurchase({ service: unanswered.service, ...TUPLE, clock });
  assert.deepEqual(clock.delays, [READBACK_DEADLINE_MS]);
  clock.advance(READBACK_DEADLINE_MS);
  assert.deepEqual(await pending, [incomplete('verify-deal'), incomplete('status')]);
  assert.deepEqual(unanswered.reads.map(([read]) => read), ['verify-deal'], 'status is not read after the deadline');
  assert.equal(unanswered.reads[0][1].signal.aborted, true);
  assert.equal(clock.pending(), 0);

  const stoppedOnAbort = injectedService({ verify: ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('TEST read stopped'), { code: 'TEST_read_stopped' })));
  }) });
  const abortClock = manualClock();
  const stopping = readbackPurchase({ service: stoppedOnAbort.service, ...TUPLE, clock: abortClock });
  abortClock.advance(READBACK_DEADLINE_MS);
  assert.deepEqual((await stopping)[0], incomplete('verify-deal'), 'a read that rejects on the deadline abort was not answered in time');

  const windowClock = manualClock(), shorter = injectedService({ verify: () => new Promise(() => {}) });
  const windowed = readbackPurchase({ service: shorter.service, ...TUPLE, clock: windowClock, tokenWindowEnd: windowClock.now() + 60_000 });
  assert.deepEqual(windowClock.delays, [60_000]);
  windowClock.advance(60_000);
  assert.deepEqual(await windowed, [incomplete('verify-deal'), incomplete('status')]);

  const closedClock = manualClock(), closed = injectedService();
  assert.deepEqual(await readbackPurchase({ service: closed.service, ...TUPLE, clock: closedClock, tokenWindowEnd: closedClock.now() }), [incomplete('verify-deal'), incomplete('status')]);
  assert.equal(closed.reads.length, 0, 'no read at or after the token window end');

  const aborting = injectedService({ verify: () => Promise.reject(new DOMException('aborted', 'AbortError')) });
  assert.deepEqual((await readbackPurchase({ service: aborting.service, ...TUPLE, clock: manualClock() }))[0], incomplete('verify-deal'));

  const jumpingClock = manualClock();
  const late = injectedService({ verify: () => { jumpingClock.jump(READBACK_DEADLINE_MS); return { operation: {}, verification: { ...DIAGNOSTIC, observation: null, termsMatch: null } }; } });
  assert.deepEqual(await readbackPurchase({ service: late.service, ...TUPLE, clock: jumpingClock }), [{ read: 'verify-deal', result: 'unknown' }, incomplete('status')]);
  assert.deepEqual(late.reads.map(([read]) => read), ['verify-deal']);
});

test('a service with one extra own active function member passed to readbackPurchase refuses before any read', async () => {
  const { service, reads } = injectedService();
  for (const extra of ['prepare', 'reportWalletResult', 'TEST-unlisted']) {
    await assert.rejects(readbackPurchase({ service: { ...service, [extra]: async () => {} }, ...TUPLE, clock: manualClock() }), withCode('readback_service_active'), extra);
  }
  assert.equal(reads.length, 0);
});

test('a real passive-only purchase service built through the client entry is accepted by readbackPurchase and reaches its injected chain reader', async (t) => {
  const { service, chain, tuple } = await passiveWorld(t);
  const answer = await service.verifyDeal({ ...tuple });
  assert.equal(answer.verification.outcome, 'readback_only');
  assert.equal(answer.verification.authority, 'unqualified_host');
  assert.equal(answer.verification.termsMatch, true);
  chain.reads.length = 0;
  const rows = await readbackPurchase({ service, ...tuple, clock: manualClock() });
  assert.deepEqual(rows, [{ read: 'verify-deal', result: 'verified', code: 'payment_only' }, { read: 'status', result: 'unknown', code: 'stored_status_only' }]);
  assert.deepEqual(chain.reads, [PAYMENT_HASH]);
});

test('the readback method list equals the union of real ordinary and two-sided passive-only services, includes nativePaymentLaneRead and holds none of the active-only members', async (t) => {
  const state = await openState(t, await stateRoot(t), 'buy');
  const twoSidedState = await openState(t, await stateRoot(t), 'buy');
  twoSidedState.db.exec('ALTER TABLE operations ADD COLUMN vet_operation_id TEXT');
  twoSidedState.db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  const chain = passiveChain(null);
  const binding = await bindWireProfile();
  const unused = () => { throw new Error('unexpected passive call'); };
  const twoSidedVet = createTwoSidedVet({
    accountId: `local:${BUYER.address}`, ownList: { read: unused }, registry: unused, credentials: { read: unused },
    requirementFor: unused, write: unused, signatures: { verify: unused, resolvePublicKey: unused },
    replies: unused, records: { fetch: unused }, clock: () => ({ now: EPOCH, uncertainty: 0 }),
    currentProfile: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS },
  });
  const twoSidedProtocol = createProtocolPurchases({
    db: twoSidedState.db, ops: twoSidedState.ops, coordinates: createCoordinateStore({ db: twoSidedState.db, now: () => EPOCH }),
    store: twoSidedState.store, chain, admission: { binding, currentLocal: () => ({ ...LOCAL }) },
    passiveOnly: true, dacsProtocol: { twoSidedVet }, now: () => EPOCH,
  });
  const passive = await purchaseService(state, chain, { passiveOnly: true });
  const twoSidedPassive = await purchaseService(twoSidedState, chain, { passiveOnly: true, protocol: twoSidedProtocol });
  const active = await purchaseService(state, chain, { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
  const ordinaryMembers = ownFunctionMembers(passive);
  const twoSidedMembers = ownFunctionMembers(twoSidedPassive);
  const union = [...new Set([...ordinaryMembers, ...twoSidedMembers])].sort();
  assert.ok(Object.isFrozen(READBACK_PASSIVE_METHODS));
  assert.deepEqual([...READBACK_PASSIVE_METHODS].sort(), union);
  assert.ok(READBACK_PASSIVE_METHODS.includes('nativePaymentLaneRead'));
  assert.ok(twoSidedMembers.includes('readApprovalPrompt') && twoSidedMembers.includes('readSavedDelivery'));
  assert.ok(!ordinaryMembers.includes('readApprovalPrompt') && !ordinaryMembers.includes('readSavedDelivery'));
  const ordinaryActiveOnly = ownFunctionMembers(active).filter((name) => !ordinaryMembers.includes(name));
  const twoSidedActiveOnly = ownFunctionMembers(active).filter((name) => !twoSidedMembers.includes(name));
  assert.ok(ordinaryActiveOnly.includes('prepare') && ordinaryActiveOnly.includes('reportWalletResult'));
  assert.ok(twoSidedActiveOnly.includes('prepare') && twoSidedActiveOnly.includes('reportWalletResult'));
  assert.deepEqual(ordinaryMembers.filter((name) => ordinaryActiveOnly.includes(name)), []);
  assert.deepEqual(twoSidedMembers.filter((name) => twoSidedActiveOnly.includes(name)), []);
  assert.deepEqual(READBACK_PASSIVE_METHODS.filter((name) => ownFunctionMembers(active).filter((m) => !union.includes(m)).includes(name)), []);
});

test('regression coverage: a wrong token, account or operation refuses before a passive read, and the original tuple reaches the injected reader', async (t) => {
  const { service, chain, tuple } = await passiveWorld(t);
  const wrong = [{ ...tuple, token: 'WRONG'.repeat(5) }, { ...tuple, accountId: 'local:TEST-other' }, { ...tuple, operationId: 'pur_TESTOTHEROPERATN' }];
  for (const changed of wrong) {
    const rows = await readbackPurchase({ service, ...changed, clock: manualClock() });
    assert.deepEqual(rows, [{ read: 'verify-deal', result: 'refused', code: 'not_found' }, { read: 'status', result: 'refused', code: 'not_found' }]);
  }
  assert.equal(chain.reads.length, 0);
  assert.equal((await readbackPurchase({ service, ...tuple, clock: manualClock() }))[0].result, 'verified', 'the retained tuple itself reads');
  assert.deepEqual(chain.reads, [PAYMENT_HASH]);
  const { service: injected, reads } = injectedService({ verification: { ...DIAGNOSTIC, observation: null, termsMatch: null } });
  await readbackPurchase({ service: injected, ...TUPLE, clock: manualClock() });
  assert.deepEqual({ ...reads[0][1], signal: undefined }, { ...TUPLE, signal: undefined });
  assert.deepEqual(reads[1][1], [TUPLE.accountId, TUPLE.operationId, TUPLE.token]);
});

test('regression coverage: the validated purchase policy opens buy and matching readback state, and the readback database opens read-only without schema changes or account creation; a buy stopped before its first purchase or its database refuses readback', async (t) => {
  const stateDir = await stateRoot(t), buyFs = recordingFs();
  const buy = await openState(t, stateDir, 'buy', { fsOps: buyFs });
  assert.deepEqual(buy.policy, POLICY_CONFIG);
  assert.ok(Object.isFrozen(buy.policy));
  retainPurchase(buy);
  buy.close();
  const readbackFs = recordingFs();
  const readback = await openState(t, stateDir, 'readback', { fsOps: readbackFs });
  assert.deepEqual(readback.policy, POLICY_CONFIG);
  for (const opened of [...buyFs.opens, ...readbackFs.opens]) assert.notEqual(opened.path, join(stateDir, 'purchase-policy.json'), 'the buyer state never opens the policy again');
  const schema = readback.db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n;
  const accounts = readback.db.prepare('SELECT count(*) AS n FROM accounts').get().n;
  assert.throws(() => readback.db.exec('CREATE TABLE TEST_extra (a)'), /readonly/);
  assert.throws(() => readback.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('TEST', 'TEST', 'TEST', 'TEST'), /readonly/);
  assert.equal(readback.db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n, schema);
  assert.equal(readback.db.prepare('SELECT count(*) AS n FROM accounts').get().n, accounts);
  assert.equal(accounts, 1);

  // A buy that stopped before saving a purchase, or before creating its database, leaves nothing to read back.
  const emptyDir = await stateRoot(t);
  (await openState(t, emptyDir, 'buy')).close();
  await assert.rejects(openState(t, emptyDir, 'readback'), withCode('retained_purchase_not_singular'));
  await fs.rm(join(emptyDir, 'purchases.sqlite'));
  await assert.rejects(openState(t, emptyDir, 'readback'), withCode('state_dir_invalid'));
  await assert.rejects(fs.stat(join(emptyDir, 'purchases.sqlite')), /ENOENT/, 'readback never creates the database');
});

test('the seller endpoint refuses before verified registration and for a different seller; the proof callback refuses before proof binding; binding returns the same frozen selection and a second bind refuses', async () => {
  const binder = createSelectionBinder({ selection: SELECTION });
  assert.throws(() => binder.sellerEndpoint(SELLER.claim), withCode('selection_unbound'));
  assert.throws(() => binder.endpointProofFor(SELLER.claim), withCode('selection_unbound'));
  binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  assert.throws(() => binder.sellerEndpoint(SESSION.claim), withCode('selection_unbound'));
  assert.throws(() => binder.endpointProofFor(SELLER.claim), withCode('selection_unbound'));
  const { binding, bytes } = await signedDiscovery();
  const endpointProof = await verifyDiscovery({ bytes, verified: verifiedListing(), binding, local: { ...LOCAL }, now: EPOCH, readListingEligibility });
  const bound = binder.bindVerifiedSelection(verifiedListing(), endpointProof);
  assert.ok(Object.isFrozen(bound));
  assert.equal(binder.boundSelection(), bound);
  assert.deepEqual({ ...bound, endpointProof: undefined }, { ...SELECTION, contentHash: LISTING_HASH, publicEndpoint: ORIGIN, listingPin: PIN, endpointProof: undefined });
  assert.equal(binder.endpointProofFor(SELLER.claim), endpointProof);
  assert.throws(() => binder.endpointProofFor(SESSION.claim), withCode('selection_unbound'));
  assert.throws(() => binder.bindVerifiedSelection(verifiedListing(), endpointProof), withCode('selection_already_bound'));
  assert.equal(binder.boundSelection(), bound);
});

test('registering a chain-verified selector match with the seller process public origin makes sellerEndpoint return that Listing public endpoint with no bind call; a replaced origin or no registration refuses', () => {
  const binder = createSelectionBinder({ selection: SELECTION });
  const verifiedEndpoint = binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  assert.deepEqual(verifiedEndpoint, { seller: SELLER.claim, publicEndpoint: ORIGIN, listingPin: PIN });
  assert.equal(binder.sellerEndpoint(SELLER.claim), ORIGIN);
  assert.equal(binder.boundSelection(), null);
  assert.throws(() => binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN }), withCode('selection_already_registered'));
  for (const publicOrigin of ['https://other-seller.example.com', 'http://seller.example.com', `${ORIGIN}/path`]) {
    const replaced = createSelectionBinder({ selection: SELECTION });
    assert.throws(() => replaced.registerVerifiedSeller(verifiedListing({}, ORIGIN), { publicOrigin }), withCode('selection_mismatch'), publicOrigin);
    assert.throws(() => replaced.sellerEndpoint(SELLER.claim), withCode('selection_unbound'));
  }
  const unpublished = createSelectionBinder({ selection: SELECTION });
  assert.throws(() => unpublished.registerVerifiedSeller(verifiedListing({}, 'http://seller.example.com'), { publicOrigin: 'http://seller.example.com' }), withCode('selection_mismatch'));
});

test('a valid enrolled seller claim with nonempty string evidence reaches the client authority reader; an over-bound, duplicate-claim, unsafe or bad-shape enrollment file refuses, while absent or revoked claims return an empty entries array', async (t) => {
  const dir = await stateRoot(t);
  const document = { entries: [enrollmentEntry(SELLER.claim), enrollmentEntry(SESSION.claim, { revoked: true })] };
  const enrollment = await readSellerEnrollment({ file: await writeEnrollment(dir, document) });
  assert.deepEqual(enrollment.entriesFor(SELLER.claim), [enrollmentEntry(SELLER.claim)]);
  assert.deepEqual(enrollment.entriesFor(SESSION.claim), []);
  assert.deepEqual(enrollment.entriesFor(BUYER.claim), []);

  const binder = createSelectionBinder({ selection: SELECTION });
  binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  const readers = createKeystoreReaders({ selection: binder, purchaseDb: (await openState(t, await stateRoot(t), 'buy')).db, sellerEnrollment: enrollment });
  const node = scriptedNode(), owner = queuedOwner({ fetchImpl: node.fetch });
  t.after(() => owner.close());
  const authority = api.createNodeAuthorityCapability({ owner, claim: () => BUYER.claim });
  const reader = createAuthorityReader({ authority, identityRecord: record, claim: authority.claim, ...readers });
  const scope = (claim) => ({ local: { ...owner.currentLocal() }, sessionId: wire.DACS_SELLER_DISCOVERY_FORMAT, participants: [claim] });
  assert.deepEqual((await reader(scope(SELLER.claim))).participants, [{ claim: SELLER.claim, profile: PROFILE, modules: wire.TESTNET_PROFILE_TP1.tuple }]);
  assert.deepEqual((await reader(scope(SESSION.claim))).participants, [], 'an unregistered, revoked seller is not vouched for');

  const badEntries = [
    { ...enrollmentEntry(SELLER.claim), extra: true }, enrollmentEntry(SELLER.claim, { evidence: '' }), enrollmentEntry(SELLER.claim, { evidence: 7 }),
    enrollmentEntry(SELLER.claim, { revoked: 'no' }), enrollmentEntry(SELLER.claim.replace('did:', 'DID:')), enrollmentEntry('did:demos:agent:TEST'),
    enrollmentEntry(SELLER.claim, { modules: { ...wire.TESTNET_PROFILE_TP1.tuple, extra: 'TEST' } }), enrollmentEntry(SELLER.claim, { profile: { ...PROFILE, base: 'TEST' } }),
  ];
  const refusedDocuments = [
    ...badEntries.map((entry) => ({ entries: [entry] })),
    { entries: [enrollmentEntry(SELLER.claim), enrollmentEntry(SELLER.claim, { revoked: true })] },
    { entries: [], extra: [] }, { entries: {} }, [], 'not json', `{"entries":[]}${' '.repeat(65_536)}`,
  ];
  for (const refused of refusedDocuments) {
    const file = await writeEnrollment(await stateRoot(t), refused);
    await assert.rejects(readSellerEnrollment({ file }), withCode('seller_enrollment_invalid'), JSON.stringify(refused).slice(0, 80));
  }
  const permissive = await writeEnrollment(await stateRoot(t), document, 0o644);
  await assert.rejects(readSellerEnrollment({ file: permissive }), withCode('seller_enrollment_invalid'));
  const linkDir = await stateRoot(t), link = join(linkDir, 'linked.json');
  await fs.symlink(await writeEnrollment(linkDir, document), link);
  await assert.rejects(readSellerEnrollment({ file: link }), withCode('seller_enrollment_invalid'));
  await assert.rejects(readSellerEnrollment({ file: join(linkDir, 'absent.json') }), withCode('seller_enrollment_invalid'));
});

test('buy state writes the handoff expiry exactly handoffTtlMs after the injected epoch now and creates a 64-character lowercase secret with exclusive create, mode 0600 and file and directory sync; readback refuses an absent, changed or permissive secret without regenerating it', async (t) => {
  const stateDir = await stateRoot(t), fsOps = recordingFs(), secretPath = join(stateDir, 'handoff-secret');
  const buy = await openState(t, stateDir, 'buy', { fsOps, now: () => EPOCH });
  const secret = await fs.readFile(secretPath, 'utf8');
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(buy.handoffSecret, secret);
  assert.equal((await fs.stat(secretPath)).mode & 0o777, 0o600);
  assert.deepEqual(fsOps.opens.find((opened) => opened.path === secretPath), { path: secretPath, flags: 'wx', mode: 0o600 });
  assert.deepEqual(fsOps.syncs, [secretPath, stateDir]);
  const { operation } = retainPurchase(buy);
  assert.equal(buy.db.prepare('SELECT handoff_expires_at FROM operations WHERE id = ?').get(operation.id).handoff_expires_at, new Date(EPOCH + POLICY_CONFIG.handoffTtlMs).toISOString());
  buy.close();
  await assert.rejects(openState(t, stateDir, 'buy'), /EEXIST/, 'a second buy never reuses the state directory');

  const readback = await openState(t, stateDir, 'readback');
  assert.equal(readback.handoffSecret, secret);
  readback.close();
  const refusesReadback = async (why) => {
    await assert.rejects(openState(t, stateDir, 'readback'), withCode('handoff_secret_invalid'), why);
  };
  await fs.chmod(secretPath, 0o640);
  await refusesReadback('a permissive secret');
  await fs.chmod(secretPath, 0o600);
  await fs.writeFile(secretPath, secret.toUpperCase());
  await refusesReadback('a secret that is not lowercase hex');
  const changed = 'd'.repeat(64);
  await fs.writeFile(secretPath, changed);
  await refusesReadback('a well-formed changed secret');
  assert.equal(await fs.readFile(secretPath, 'utf8'), changed, 'the secret is never regenerated');
  await fs.rm(secretPath);
  await fs.symlink(join(stateDir, 'purchase-policy.json'), secretPath);
  await refusesReadback('a linked secret');
  await fs.rm(secretPath);
  await refusesReadback('an absent secret');
  await assert.rejects(fs.stat(secretPath), /ENOENT/);
});

test('bounded discovery bytes return exact in-limit bytes and reject oversized, redirecting or slow responses without forwarding credentials', async () => {
  const limit = wire.DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, calls = [];
  const answering = (response) => async (url, init) => { calls.push({ url, init }); return response(); };
  const exact = new Uint8Array(limit).fill(0x20);
  const read = await readDiscoveryBytes({ publicOrigin: ORIGIN, fetchImpl: answering(() => new Response(exact)), clock: manualClock() });
  assert.ok(read instanceof Uint8Array);
  assert.deepEqual(read, exact);
  assert.equal(calls[0].url, `${ORIGIN}${wire.DACS_SELLER_DISCOVERY_PATH}`);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(calls[0].init).sort(), ['credentials', 'method', 'redirect', 'signal']);

  let pulled = 0;
  const endless = () => new Response(new ReadableStream({ pull(controller) { pulled += 4096; controller.enqueue(new Uint8Array(4096)); } }));
  const refusals = [
    answering(() => new Response(new Uint8Array(limit + 1))),
    answering(endless),
    answering(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } })),
    answering(() => Object.defineProperty(new Response('{}'), 'redirected', { value: true })),
    answering(() => new Response('{}', { status: 404 })),
    async () => { throw new TypeError('fetch failed: redirect mode is set to error'); },
  ];
  for (const fetchImpl of refusals) {
    await assert.rejects(readDiscoveryBytes({ publicOrigin: ORIGIN, fetchImpl, clock: manualClock() }), withCode('discovery_read_invalid'));
  }
  assert.ok(pulled <= limit + 2 * 4096, 'reading stops at the limit');
  for (const publicOrigin of ['http://seller.example.com', `${ORIGIN}/path`, 'https://user:pass@seller.example.com']) {
    const before = calls.length;
    await assert.rejects(readDiscoveryBytes({ publicOrigin, fetchImpl: answering(() => new Response('{}')), clock: manualClock() }), withCode('discovery_read_invalid'));
    assert.equal(calls.length, before, `${publicOrigin} is refused before any request`);
  }

  for (const slow of [() => new Promise(() => {}), () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }))]) {
    const clock = manualClock();
    let signal;
    const reading = readDiscoveryBytes({ publicOrigin: ORIGIN, fetchImpl: async (url, init) => { signal = init.signal; return slow(); }, clock });
    await new Promise(setImmediate);
    assert.deepEqual(clock.delays, [10_000]);
    clock.advance(10_000);
    await assert.rejects(reading, withCode('discovery_read_invalid'));
    assert.equal(signal.aborted, true);
  }
});

test('discovery verification with the real TP-1 wire binding, local state and injected readers returns the frozen proof for a valid signed document and propagates each wire refusal', async () => {
  const { binding, bytes } = await signedDiscovery();
  const verify = (documentBytes, verified = verifiedListing()) => verifyDiscovery({ bytes: documentBytes, verified, binding, local: { ...LOCAL }, now: EPOCH, readListingEligibility });
  const proof = await verify(bytes);
  assert.ok(Object.isFrozen(proof));
  assert.equal(proof.payload.seller, SELLER.claim);
  assert.deepEqual(proof.payload.listings, [PIN]);
  const document = JSON.parse(Buffer.from(bytes).toString('utf8'));
  await assert.rejects(verify(jsonBytes({ payload: document.payload })), withCode('discovery_invalid'));
  await assert.rejects(verify(jsonBytes({ payload: { ...document.payload, ready: 'yes' }, signature: document.signature })), withCode('discovery_invalid'));
  const otherSigned = JSON.parse(Buffer.from((await signedDiscovery({ signer: SESSION, seller: SESSION.claim })).bytes).toString('utf8'));
  await assert.rejects(verify(jsonBytes({ payload: document.payload, signature: otherSigned.signature })), withCode('discovery_signature_invalid'));
  await assert.rejects(verify((await signedDiscovery({ signer: SESSION })).bytes), withCode('discovery_signer_wrong'));
  await assert.rejects(verify(bytes, verifiedListing({ contentHash: 'e'.repeat(64) })), withCode('discovery_listing_missing'));
});

test('the sole-retained helper refuses zero and two purchase rows, and derives the one-row token through handoffTokenFor', async (t) => {
  const state = await openState(t, await stateRoot(t), 'buy');
  assert.throws(() => soleRetainedPurchase({ db: state.db, ops: state.ops }), withCode('retained_purchase_not_singular'));
  const { operation, handoffToken } = retainPurchase(state);
  const sole = soleRetainedPurchase({ db: state.db, ops: state.ops });
  assert.deepEqual(sole, { accountId: ACCOUNT_ID, operationId: operation.id, token: state.ops.handoffTokenFor(operation.id) });
  assert.equal(sole.token, handoffToken);
  assert.equal(state.ops.getByHandoff(sole.operationId, sole.token).id, operation.id);
  retainPurchase(state, { key: 'TEST-second-key' });
  assert.throws(() => soleRetainedPurchase({ db: state.db, ops: state.ops }), withCode('retained_purchase_not_singular'));
});

test('the keystore readers are built before any registration, then accept only the chain-verified seller registered before discovery and before proof binding; they find a retained job, read wallets without writing and forward the enrolled claim', async (t) => {
  const state = await openState(t, await stateRoot(t), 'buy');
  const enrollment = await readSellerEnrollment({ file: await writeEnrollment(await stateRoot(t), { entries: [enrollmentEntry(SELLER.claim)] }) });
  const binder = createSelectionBinder({ selection: SELECTION });
  const readers = createKeystoreReaders({ selection: binder, purchaseDb: state.db, sellerEnrollment: enrollment });
  assert.deepEqual(Object.keys(readers).sort(), ['accounts', 'listings', 'participantImplementations', 'purchases']);
  assert.equal(readers.listings.isRegistered(SELLER.claim), false, 'nothing is registered before Listing verification');
  binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  assert.equal(binder.boundSelection(), null);
  assert.equal(readers.listings.isRegistered(SELLER.claim), true);
  assert.equal(readers.listings.isRegistered(SESSION.claim), false);

  const jobId = 'TEST-job-retained';
  const { operation } = retainPurchase(state, { jobId });
  state.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(`local:${SESSION.address}`, 'TEST-other-issuer', SESSION.address, 'TEST');
  const changes = () => state.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const found = readers.purchases.findByJobId(jobId);
  assert.equal(found.id, operation.id);
  assert.equal(found.expiresAt, operation.expiresAt);
  assert.deepEqual(found.terms.protocol, { jobId });
  assert.equal(found.terms.buyer.wallet, BUYER.address);
  assert.equal(readers.purchases.findByJobId('TEST-job-unknown'), null);
  assert.deepEqual(readers.accounts.listWallets(ACCOUNT_ID), [{ address: BUYER.address }]);
  assert.deepEqual(readers.accounts.listWallets(`local:${SESSION.address}`), [], 'another issuer is not a local wallet account');
  assert.deepEqual(readers.accounts.listWallets('local:TEST-absent'), []);
  assert.equal(changes(), before, 'the readers write nothing');
  assert.equal(readers.participantImplementations, enrollment);
  assert.deepEqual(readers.participantImplementations.entriesFor(SELLER.claim), [enrollmentEntry(SELLER.claim)]);
});

// The live buyer composition. The keystore and the scripted TP-1 node are the client fixtures; the run clock is manual,
// the epoch clock is the fixture's T0, and the terminal approval answers each prompt with the exact hash it was shown.
const OWNER_ENDPOINT = 'https://rpc.example.invalid/';
const OWNER_AUTHORITY = 'vector-authority';
const DIRECTORY_ORIGIN = 'https://directory.example.com';
const PAYEE = '0x' + '2'.repeat(64);
const PRICE_OS = '2500000000';
const SEED_OPERATION_ID = 'pur_' + 'A'.repeat(16);
// The portal capability compares a purchase's handoff expiry with the real wall clock, so readback state is seeded on
// an epoch just after the test starts; the injected epoch clock then moves only by known offsets from it.
const READBACK_NOW = Date.now();

function answeringTerminal() {
  const input = new PassThrough(), prompts = [];
  const terminal = { input, prompts, answer: (hash) => `APPROVE ${hash}` };
  terminal.output = {
    write(chunk) {
      const text = String(chunk), hash = /SHA-256 ([0-9a-f]{64})\n/.exec(text)?.[1];
      if (hash) { prompts.push(text); const line = terminal.answer(hash); if (line === null) input.end(); else input.write(`${line}\n`); }
      return true;
    },
  };
  return terminal;
}

// One policy file opened the way the CLI opens it, then the composed buyer over the fixture keystore and scripted node.
async function composedBuyer(t, { stateDir, overrides = {}, now = () => T0, clock = manualClock(10_000), node = scriptedNode(), keystorePath = null } = {}) {
  const dir = stateDir ?? await stateRoot(t);
  const keystore = keystorePath ?? keystoreDir(t).file();
  const buyerAddress = await addressOfFixture(t);
  const policy = validatePurchasePolicy({ ...POLICY_CONFIG });
  await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
  const enrollmentFile = await writeEnrollment(await stateRoot(t), { entries: [] });
  const latch = createRunLatch(), terminal = answeringTerminal();
  const approval = createTerminalApproval({ input: terminal.input, output: terminal.output, latch });
  const buyer = await composeTestnetBuyer({ stateDir: dir, mode: 'buy', rpcUrl: OWNER_ENDPOINT, transportAuthority: OWNER_AUTHORITY,
    keystorePath: keystore, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, paymentInclusionMarginMs: 180_000, latch, approval, clock, now,
    fetchImpl: node.fetch, directoryOrigin: DIRECTORY_ORIGIN, purchasePolicy: policy, sellerEnrollmentFile: enrollmentFile,
    selection: SELECTION, ...overrides });
  t.after(() => buyer.close());
  return { buyer, node, latch, terminal, clock, dir, keystore, buyerAddress, policy, enrollmentFile };
}

function openReadbackFor(world, { keystore = world.keystore, clock = manualClock(1_000), now = () => READBACK_NOW } = {}) {
  return openBuyerReadback({ stateDir: world.dir, validatedPolicy: world.policy, keystorePath: keystore, passphrase: PASSPHRASE,
    buyerAddress: world.buyerAddress, rpcUrl: OWNER_ENDPOINT, transportAuthority: OWNER_AUTHORITY,
    fetchImpl: world.node.fetch, clock, now });
}

function savedTerms(world, preparedAt, payee = SELLER.address) {
  const protocol = { jobId: '01' + 'A'.repeat(24), wireProfile: { ...PROFILE } };
  return { network: DOMAIN.network, protocol, domain: { ...DOMAIN }, buyer: { accountId: world.buyer.accountId, wallet: world.buyerAddress },
    seller: { claim: SELLER.claim, payee }, price: { amountOs: PRICE_OS }, preparedAt };
}

// One prepared-only purchase row in the state directory the composed buyer wrote, authenticated by its persisted secret.
async function seedPreparedPurchase(world, { preparedAt = new Date(READBACK_NOW).toISOString() } = {}) {
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'));
  db.exec('PRAGMA synchronous = EXTRA');
  const secret = await fs.readFile(join(world.dir, 'handoff-secret'), 'utf8');
  const token = createHmac('sha256', secret).update(`dacs-handoff:${SEED_OPERATION_ID}`).digest('base64url');
  const tokenHash = createHash('sha256').update(`dacs-handoff-hash:${token}`).digest('hex');
  const accountId = `local:${world.buyerAddress}`, at = new Date(READBACK_NOW).toISOString();
  const terms = savedTerms(world, preparedAt), { jobId } = terms.protocol;
  db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)')
    .run(accountId, 'local-wallet', world.buyerAddress, at);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state,
      handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, 'purchase', 'TEST-seed-key', 'TEST-request-hash', 'agreement_pending', NULL, ?, ?, '{"protocol":{"stage":"identity"}}', ?, ?, ?, ?, ?, ?)`)
    .run(SEED_OPERATION_ID, accountId, JSON.stringify(terms), contentHash(terms), tokenHash, new Date(READBACK_NOW + 3_600_000).toISOString(), at, at, new Date(READBACK_NOW + 900_000).toISOString(), jobId);
  db.close();
  return { accountId, operationId: SEED_OPERATION_ID, token };
}

async function setPreparedAt(world, value) {
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'));
  const row = db.prepare('SELECT terms FROM operations WHERE id = ?').get(SEED_OPERATION_ID);
  const terms = JSON.parse(row.terms);
  if (value === undefined) delete terms.preparedAt; else terms.preparedAt = value;
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), SEED_OPERATION_ID);
  db.close();
}

// The exact Node2 block layout the transport's binder validates: ten content members and the node's nine block members.
const node2Content = (previousHash) => ({ ordered_transactions: [], encrypted_transactions_hashes: [], per_address_transactions: [], web2data: {},
  previousHash, timestamp: 1, peerlist: [], l2ps_partecipating_nodes: [], l2ps_banned_nodes: [], native_tables_hashes: [] });
const node2Block = ({ number, id, hash, previousHash }) => ({ result: 200, extra: '',
  response: { id, number, status: 'confirmed', hash, content: node2Content(previousHash), proposer: null, next_proposer: null, validation_data: null, attrs: null },
  require_reply: false });

// A Node2 answer source that keeps numeric block zero and the string "0" genesis read distinct (an object key would
// conflate them). It records each requested height and refuses every message or height it was not given.
function node2Source({ zero = actualZero(), genesis = { result: 200, response: { number: 0, hash: NODE2_CHAIN }, require_reply: false, extra: '' },
  one = node2Block({ number: 1, id: 2, hash: BLOCK_ONE, previousHash: NODE2_CHAIN }),
  two = node2Block({ number: 2, id: 3, hash: BLOCK_TWO, previousHash: BLOCK_ONE }) } = {}) {
  const heights = [];
  const fetchImpl = async (_input, init = {}) => {
    const call = JSON.parse(init.body).params[0], height = call.data?.blockNumber;
    heights.push(height);
    if (call.message !== 'getBlockByNumber') throw new Error(`TEST-unexpected-node-read:${call.message}`);
    const answer = typeof height === 'number' ? (height === 0 ? zero : height === 1 ? one : height === 2 ? two : undefined)
      : (height === '0' ? genesis : undefined);
    if (answer === undefined) throw new Error(`TEST-unexpected-block:${String(height)}`);
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  return { heights, fetchImpl };
}

const executeCalls = (node) => node.calls.filter((row) => row.body?.method === 'execute').length;
const signedOrSent = (node) => ({ executes: executeCalls(node), broadcasts: node.broadcasts.length, confirms: node.confirms.length });

// A real delivery source over a real keystore session, for the source-option and receipt-reader tests.
async function deliverySourceWorld(t) {
  const w = await finalizedWorld(t), session = await w.build();
  const { binding } = session, { endpoint, transportAuthority } = w.owner.local;
  const source = createDevnetDeliveryTransport({ admission: { binding, currentLocal: w.owner.currentLocal },
    expected: { network: wire.TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: binding.profile.chainIdentity, pinVersion: binding.profile.pinVersion,
      endpoint, transportAuthority }, transportOwner: w.owner, journal: w.journal, boundary: session.effectBoundary,
    fetchImpl: w.node.fetch, settlementPublication: { artifactKind: 'SettlementEvidence', authority: 'TEST-settlement', phase: 'pay-dem',
      phaseIndex: 2, policy: DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
    deliveryPublication: { artifactKind: 'Deliverable', authority: 'TEST-delivery', phase: 'deliver-storage-program',
      phaseIndex: 3, policy: DEVNET_DELIVERY_POLICY }, authorityBinding: binding });
  t.after(() => source.close());
  return { w, session, binding, source };
}

test('a node on another chain refuses the composed buyer before any signature or execute call', async (t) => {
  const node = scriptedNode(), dir = await stateRoot(t);
  node.intercept = (row) => (row.body?.params?.[0]?.message === 'getBlockByNumber' && row.body.params[0].data.blockNumber === 0
    ? new Response(JSON.stringify({ result: 200, response: { number: 0, status: 'confirmed', hash: 'f'.repeat(64), content: {} }, require_reply: false, extra: null }),
      { headers: { 'content-type': 'application/json' } }) : null);
  await assert.rejects(composedBuyer(t, { stateDir: dir, node }), (error) => typeof error?.code === 'string', 'the binding refuses');
  assert.deepEqual(signedOrSent(node), { executes: 0, broadcasts: 0, confirms: 0 });
});

test('the real seller transport, commitment, payment-evidence and delivery constructors refuse a missing required capability or boundary before any effect', async () => {
  const { binding } = await bindWireProfile();
  const policy = () => ({ expiresAt: T0 + 60_000 }), proof = () => ({});
  const base = { authority: 'TEST-LABEL-abcdefgh', binding, sessionPolicyFor: policy, endpointProofFor: proof };
  assert.throws(() => createSourceDemoSellerTransport(base), TypeError);
  assert.throws(() => createSourceDemoSellerTransport({ ...base, effectBoundary: {} }), TypeError);
  assert.throws(() => createSourceDemoSellerTransport({ ...base, sessionPolicyFor: undefined, effectBoundary: { signerFor() {} } }), TypeError);
  assert.throws(() => createSourceDemoSellerTransport({ ...base, endpointProofFor: undefined, effectBoundary: { signerFor() {} } }), TypeError);
  assert.throws(() => createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-abcdefgh', binding, anchor: {} }), TypeError);
  assert.throws(() => createNativePaymentEvidenceConsumer({ rpcUrl: OWNER_ENDPOINT, sourceCapability: {} }), TypeError);
  assert.throws(() => createDevnetDeliveryTransport({}), TypeError);
});

test('a composed prepare with every Directory and chain read refused fails closed with no signature, execute call or purchase row', async (t) => {
  const world = await composedBuyer(t), before = signedOrSent(world.node);
  world.node.intercept = () => { throw new TypeError('TEST-network-refused'); };
  await assert.rejects(world.buyer.service.prepare({ accountId: world.buyer.accountId, listingId: SELECTION.listingId, version: SELECTION.version,
    seller: SELECTION.seller, idempotencyKey: 'TEST-refused-listing', walletAddress: world.buyer.walletAddress, protocol: OFFLINE_AGREEMENT_MODE }));
  assert.deepEqual(signedOrSent(world.node), before);
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n, 0);
  db.close();
});

test('the composer builds the selection before the keystore, registers only the selected seller and refuses a missing or changed selector or seller origin before prepare', async (t) => {
  const world = await composedBuyer(t);
  const endpoint = world.buyer.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  assert.deepEqual(endpoint, { seller: SELLER.claim, publicEndpoint: ORIGIN, listingPin: PIN });
  assert.throws(() => world.buyer.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN }), withCode('selection_already_registered'));
  const otherOrigin = await composedBuyer(t);
  assert.throws(() => otherOrigin.buyer.registerVerifiedSeller(verifiedListing({}, ORIGIN), { publicOrigin: 'https://other-seller.example.com' }), withCode('selection_mismatch'));
  await assert.rejects(composedBuyer(t, { overrides: { selection: undefined }, keystorePath: '/nonexistent/TEST-keystore.json' }), TypeError,
    'the selector is read before the keystore is opened');
  const wrongSeller = await composedBuyer(t, { overrides: { selection: { ...SELECTION, seller: SESSION.claim } } });
  assert.throws(() => wrongSeller.buyer.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN }), withCode('selection_mismatch'));
  const noOrigin = await composedBuyer(t);
  assert.throws(() => noOrigin.buyer.registerVerifiedSeller(verifiedListing()), TypeError);
  assert.deepEqual(signedOrSent(world.node), { executes: 0, broadcasts: 0, confirms: 0 });
});

test('a fractional run clock stays out of the epoch stamps while a fractional epoch clock refuses with invalid_clock before any state opens', async (t) => {
  const runClock = { now: () => 5_000.5, setTimer: () => 1, clearTimer: () => {}, pending: () => 0 };
  const world = await composedBuyer(t, { clock: runClock });
  const answer = await world.buyer.readTransactionFees();
  assert.equal(typeof answer, 'bigint');
  assert.ok(answer > 0n);
  assert.ok(world.node.calls.some((row) => row.body?.params?.[0]?.message === 'getNetworkParameters'));
  for (const [name, now] of [['fractional', () => 5_000.5], ['zero', () => 0], ['negative', () => -1]]) {
    const dir = await stateRoot(t);
    await assert.rejects(composedBuyer(t, { stateDir: dir, overrides: { now } }), withCode('invalid_clock'), name);
    await assert.rejects(fs.stat(join(dir, 'handoff-secret')), /ENOENT/, `${name}: no secret`);
    await assert.rejects(fs.stat(join(dir, 'purchases.sqlite')), /ENOENT/, `${name}: no database`);
    await assert.rejects(fs.stat(join(dir, 'wallet-journal.sqlite')), /ENOENT/, `${name}: no journal`);
  }
});

test('an out-of-range paymentInclusionMarginMs refuses with payment_margin_unmeasured before any state opens', async (t) => {
  for (const [name, paymentInclusionMarginMs] of [['zero', 0], ['upper bound', 420_000], ['fractional', 180_000.5], ['string', '180000']]) {
    const dir = await stateRoot(t);
    await assert.rejects(composedBuyer(t, { stateDir: dir, overrides: { paymentInclusionMarginMs } }),
      (error) => error?.code === 'payment_margin_unmeasured' && /measured.*composeTestnetBuyer/i.test(error.message), name);
    await assert.rejects(fs.stat(join(dir, 'handoff-secret')), /ENOENT/, `${name}: no secret`);
    await assert.rejects(fs.stat(join(dir, 'purchases.sqlite')), /ENOENT/, `${name}: no database`);
    await assert.rejects(fs.stat(join(dir, 'wallet-journal.sqlite')), /ENOENT/, `${name}: no journal`);
  }
});

test('the buyer holds no seller session key and resolves the seller only through the registered delegated endpoint', async () => {
  const source = await fs.readFile(new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('createSellerSessionKeys'), false);
  assert.equal(source.includes('sessionSignerFor'), false);
  assert.match(source, /delegatedCommandsFor:\s*sellerCommandsResolver\(binder\)/);
  const binder = createSelectionBinder({ selection: SELECTION });
  binder.registerVerifiedSeller(verifiedListing(), { publicOrigin: ORIGIN });
  const resolve = sellerCommandsResolver(binder);
  assert.deepEqual(resolve({ terms: { seller: { claim: SELLER.claim } } }), { endpoint: ORIGIN });
  assert.throws(() => resolve({ terms: { seller: { claim: SESSION.claim } } }), withCode('selection_unbound'));
  assert.throws(() => resolve({ terms: {} }), withCode('selection_unbound'));
});

test('the delivery source option parser accepts only the frozen four-field object and the real source refuses a non-Node2 block-zero answer, a malformed one or a missing field', async (t) => {
  const parsed = deliverySourceOptions(TP1_DELIVERY_SOURCE_OPTIONS);
  assert.ok(Object.isFrozen(parsed));
  assert.deepEqual(Object.keys(parsed).sort(), ['blockOneLayout', 'blockZeroErrorEnvelope', 'fallback', 'reviewedBlockTwoHash']);
  assert.deepEqual(parsed, { fallback: TP1_DELIVERY_SOURCE_OPTIONS.fallback, blockZeroErrorEnvelope: TP1_DELIVERY_SOURCE_OPTIONS.blockZeroErrorEnvelope,
    blockOneLayout: TP1_DELIVERY_SOURCE_OPTIONS.blockOneLayout, reviewedBlockTwoHash: TP1_DELIVERY_SOURCE_OPTIONS.reviewedBlockTwoHash });
  const frozenCopy = { ...TP1_DELIVERY_SOURCE_OPTIONS };
  const changed = [{ ...TP1_DELIVERY_SOURCE_OPTIONS, extra: true }, { blockZeroErrorEnvelope: 'x', blockOneLayout: 'y', reviewedBlockTwoHash: 'z' }, null, [], 'x', 7];
  for (const refused of changed) {
    assert.throws(() => deliverySourceOptions(refused), withCode('buyer_source_options_invalid'), JSON.stringify(refused));
  }
  assert.throws(() => deliverySourceOptions(frozenCopy), withCode('buyer_source_options_invalid'), 'a mutable copy');

  const owner = api.createNodeTransportOwner({ endpoint: NODE2_ENDPOINT, transportAuthority: OWNER_AUTHORITY, fetchImpl: async () => { throw new Error('TEST-owner'); } });
  t.after(() => owner.close());
  const rows = new Map();
  const journal = { get: async (key) => rows.get(key) ?? null, put: async (key, value) => rows.set(key, structuredClone(value)), entries: async () => [...rows], withWalletLock: (_key, work) => work() };
  const boundary = Object.fromEntries(['holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map((name) => [name, async () => {}]));
  const delivery = (stub) => createDevnetDeliveryTransport({ admission: { binding: {}, currentLocal: owner.currentLocal },
    expected: { network: wire.TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: NODE2_CHAIN, pinVersion: wire.TP1_APPROVED_IDENTITY_RECORD.pinVersion,
      endpoint: NODE2_ENDPOINT, transportAuthority: OWNER_AUTHORITY }, transportOwner: owner, journal, boundary,
    fetchImpl: stub.fetchImpl, authorityBinding: {}, ...deliverySourceOptions(TP1_DELIVERY_SOURCE_OPTIONS),
    settlementPublication: { artifactKind: 'SettlementEvidence', authority: 'TEST-settlement', phase: 'pay-dem', phaseIndex: 2, policy: DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
    deliveryPublication: { artifactKind: 'Deliverable', authority: 'TEST-delivery', phase: 'deliver-storage-program', phaseIndex: 3, policy: DEVNET_DELIVERY_POLICY } });
  const reviewed = node2Source();
  const good = delivery(reviewed);
  t.after(() => good.close());
  await assert.rejects(good.observeBinding(), refusedBecause('identity_mismatch'));
  assert.deepEqual(reviewed.heights, [0, '0', 1, 2]);
  const malformed = delivery(node2Source({ zero: { result: 400, response: 'error' } }));
  t.after(() => malformed.close());
  await assert.rejects(malformed.observeBinding(), refusedBecause('malformed_observation'));
  for (const key of Object.keys(TP1_DELIVERY_SOURCE_OPTIONS)) {
    const omitted = Object.fromEntries(Object.entries(deliverySourceOptions(TP1_DELIVERY_SOURCE_OPTIONS)).filter(([name]) => name !== key));
    const stub = node2Source();
    assert.throws(() => createDevnetDeliveryTransport({ admission: { binding: {}, currentLocal: owner.currentLocal },
      expected: { network: wire.TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: NODE2_CHAIN, pinVersion: wire.TP1_APPROVED_IDENTITY_RECORD.pinVersion,
        endpoint: NODE2_ENDPOINT, transportAuthority: OWNER_AUTHORITY }, transportOwner: owner, journal, boundary, fetchImpl: stub.fetchImpl,
      authorityBinding: {}, ...omitted, settlementPublication: { artifactKind: 'SettlementEvidence', authority: 'TEST-settlement', phase: 'pay-dem', phaseIndex: 2, policy: DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
      deliveryPublication: { artifactKind: 'Deliverable', authority: 'TEST-delivery', phase: 'deliver-storage-program', phaseIndex: 3, policy: DEVNET_DELIVERY_POLICY } }), TypeError, key);
  }
});

test('the purchase policy reaches the buyer state without a second open and a changed retained policy refuses a readback', async (t) => {
  const fsOps = recordingFs(), world = await composedBuyer(t, { overrides: { fsOps } });
  const secret = join(world.dir, 'handoff-secret');
  assert.equal(fsOps.opens.filter((opened) => opened.path === secret).length, 1, 'the secret is created once');
  assert.equal(fsOps.opens.some((opened) => opened.path.endsWith('purchase-policy.json')), false, 'the composer never opens the policy file');
  const changed = { ...world.policy, origin: 'https://other-shop.example.com' };
  const policy = validatePurchasePolicy(changed);
  await fs.writeFile(join(world.dir, 'purchase-policy.json'), `${canonicalize(policy)}\n`, { mode: 0o600 });
  await assert.rejects(openPurchasePolicy({ stateDir: world.dir, mode: 'readback', policy: world.policy }), withCode('purchase_policy_invalid'));
});

test('with the run latch set every active method refuses writes_stopped and nothing is signed or sent', async (t) => {
  const world = await composedBuyer(t), before = signedOrSent(world.node), request = { accountId: world.buyer.accountId, listingId: SELECTION.listingId,
    version: SELECTION.version, seller: SELECTION.seller, idempotencyKey: 'TEST-stopped', walletAddress: world.buyer.walletAddress, protocol: OFFLINE_AGREEMENT_MODE };
  world.latch.stop('operator-interrupt');
  await assert.rejects(world.buyer.service.prepare(request), withCode('writes_stopped'));
  await assert.rejects(world.buyer.service.agreementBeginRequest({ operationId: 'pur_TESTTESTTESTTEST' }), withCode('writes_stopped'));
  await assert.rejects(world.buyer.protocol.sessionBeginRequest({ id: 'pur_TESTTESTTESTTEST' }, world.buyer.walletAddress), withCode('writes_stopped'));
  assert.deepEqual(signedOrSent(world.node), before);
});

test('the authenticated receipt reader reports unreadable seller evidence as indeterminate and the buyer composition builds without retained SR-2 records', async (t) => {
  const { w, source } = await deliverySourceWorld(t);
  const reader = createAuthenticatedReceiptReader({ rpcUrl: w.owner.local.endpoint, fetchImpl: async () => { throw new TypeError('TEST-refused'); },
    now: () => T0, sourceCapability: source });
  assert.equal(await reader.verifyReceipt({ logicalAddress: 'dacs4:deliverable:' + 'A'.repeat(20), artifact: { report: 'TEST' }, receipt: {} }), 'indeterminate');
  await assert.rejects(reader.read('dacs4:deliverable:' + 'A'.repeat(20), { expectedArtifactKind: 'Deliverable' }));
  const world = await composedBuyer(t);
  assert.equal(world.buyer.service !== null, true, 'a composed buyer builds with no retained SR-2 records');
});

test('a prepared-only restart computes the token window end from the retained prepare time, refuses an invalid stamp and stops reading once the window has ended', async (t) => {
  const world = await composedBuyer(t);
  await world.buyer.close();
  const seeded = await seedPreparedPurchase(world);
  const inside = manualClock(1_000);
  const opened = await openReadbackFor(world, { clock: inside, now: () => READBACK_NOW + 839_999 });
  t.after(() => opened.close());
  assert.equal(opened.tokenWindowEnd, 1_001);
  const endedClock = manualClock(2_000);
  const ended = await openReadbackFor(world, { clock: endedClock, now: () => READBACK_NOW + 840_000 });
  t.after(() => ended.close());
  assert.equal(ended.tokenWindowEnd, 2_000);
  assert.deepEqual(await readbackPurchase({ service: ended.service, accountId: seeded.accountId, operationId: seeded.operationId, token: seeded.token,
    clock: endedClock, tokenWindowEnd: ended.tokenWindowEnd }),
  [{ read: 'verify-deal', result: 'incomplete', causeCode: 'readback_deadline' }, { read: 'status', result: 'incomplete', causeCode: 'readback_deadline' }]);

  const refusals = [
    ['a missing prepare time', undefined, () => READBACK_NOW],
    ['a malformed prepare time', 'not-a-time', () => READBACK_NOW],
    ['a non-canonical prepare time', new Date(READBACK_NOW).toISOString().replace('Z', '+00:00'), () => READBACK_NOW],
    ['a future prepare time', new Date(READBACK_NOW + 1_000).toISOString(), () => READBACK_NOW],
    ['a fractional epoch clock', new Date(READBACK_NOW).toISOString(), () => READBACK_NOW + 0.5],
    ['a negative epoch clock', new Date(READBACK_NOW).toISOString(), () => -1],
  ];
  for (const [name, preparedAt, now] of refusals) {
    await setPreparedAt(world, preparedAt);
    await assert.rejects(openReadbackFor(world, { now }), withCode('buyer_readback_window_invalid'), name);
  }

  await setPreparedAt(world, new Date(READBACK_NOW).toISOString());
  const clock = manualClock(3_000);
  let epoch = READBACK_NOW;
  const rechecked = await openReadbackFor(world, { clock, now: () => epoch });
  t.after(() => rechecked.close());
  epoch = READBACK_NOW + 840_000;
  const late = await readbackPurchase({ service: rechecked.service, accountId: seeded.accountId, operationId: seeded.operationId, token: seeded.token, clock,
    tokenWindowEnd: rechecked.tokenWindowEnd });
  assert.equal(late[0].result, 'incomplete', 'the post-read epoch recheck discards a read completed after the window');
});

test('a prepared-only purchase reads back through the real passive service with buyer access and no reported payment hash', async (t) => {
  const world = await composedBuyer(t);
  await world.buyer.close();
  const seeded = await seedPreparedPurchase(world);
  const opened = await openReadbackFor(world);
  t.after(() => opened.close());
  assert.deepEqual(Object.keys(opened.service).sort(), ['status', 'verifyDeal']);
  const answer = await opened.service.verifyDeal({ accountId: seeded.accountId, operationId: seeded.operationId, token: seeded.token });
  assert.equal(answer.verification.outcome, 'readback_only');
  assert.equal(answer.verification.authority, 'unqualified_host');
  assert.equal(JSON.stringify(answer).includes('buyer_access_closed'), false);
});

function paidTransfer(world) {
  const payload = buildNativeTransferPayload({ from: world.buyer.walletAddress, to: PAYEE, amountOs: PRICE_OS,
    nonce: world.node.nonce + 1, timestamp: T0, encoding: 'os-string' });
  return { method: 'sendTransaction', params: [payload] };
}

test('the composed buyer paid wallet signs and sends one exactly agreed native transfer', async (t) => {
  const world = await composedBuyer(t);
  assert.equal((await world.buyer.wallet.request(paidTransfer(world))).error.code, 'paid_amount_mismatch');
  assert.equal((await world.buyer.wallet.request(paidTransfer(world), { agreedAmountOs: '1' })).error.code, 'paid_amount_mismatch');
  assert.equal(world.terminal.prompts.length, 0, 'a mismatched amount prompts for nothing');
  const before = signedOrSent(world.node);
  const request = paidTransfer(world), payload = request.params[0];
  await timeForPayment(journalOf(world.buyer.protocol), payload);
  const missing = await world.buyer.wallet.request(request, { agreedAmountOs: PRICE_OS });
  assert.equal(missing.success, false, JSON.stringify(missing));
  assert.equal(missing.error.code, 'approval_unreadable');
  assert.deepEqual(signedOrSent(world.node), before);
  const expiresAt = new Date(T0 + 3_600_000).toISOString(), at = new Date(T0).toISOString();
  const terms = { ...savedTerms(world, at, PAYEE), approvalExpiresAt: expiresAt };
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'));
  db.exec('PRAGMA synchronous = EXTRA');
  db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)')
    .run(world.buyer.accountId, 'local-wallet', world.buyer.walletAddress, at);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state,
      handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, 'purchase', 'TEST-pay-key', 'TEST-pay-req', 'payment_handoff', NULL, ?, ?, '{"protocol":{"stage":"seller-committed"}}', 'TEST-pay-tok', ?, ?, ?, ?, ?)`)
    .run(SEED_OPERATION_ID, world.buyer.accountId, JSON.stringify(terms), contentHash(terms), expiresAt, at, at, expiresAt, terms.protocol.jobId);
  db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
    VALUES (?, 'dem-transfer', 'testnet', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(SEED_OPERATION_ID, world.buyer.walletAddress, world.node.nonce, world.node.nonce + 1, PAYEE, PRICE_OS, JSON.stringify(payload), payloadHash(payload), at);
  db.close();
  const sent = await world.buyer.wallet.request(request, { agreedAmountOs: PRICE_OS });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(world.terminal.prompts.length, 2);
  assert.match(world.terminal.prompts[1], /APPROVE [0-9a-f]{64}/);
  assert.deepEqual(signedOrSent(world.node), { executes: before.executes + 2, broadcasts: before.broadcasts + 1, confirms: before.confirms + 1 });
  assert.equal(world.node.broadcasts.at(-1).content.amount, PRICE_OS);
  assert.equal(world.buyer.wallet.isLocked(), false);
});

test('the composed buyer reads the fee answer once within five seconds, refuses after close and discards a late completion', async (t) => {
  const world = await composedBuyer(t);
  const before = signedOrSent(world.node);
  const answer = await world.buyer.readTransactionFees();
  assert.equal(typeof answer, 'bigint');
  assert.ok(answer > 0n);

  let settle;
  const stalled = new Promise((resolve) => { settle = resolve; });
  world.node.intercept = (row) => (row.body?.params?.[0]?.message === 'getNetworkParameters' ? stalled : null);
  const pending = world.buyer.readTransactionFees();
  await new Promise(setImmediate);
  world.clock.advance(5_000);
  await assert.rejects(pending, withCode('buyer_fee_read_unavailable'));
  settle(new Response(JSON.stringify({ result: 200, response: { networkFee: 1, rpcFee: 0, additionalFee: 0 }, require_reply: false, extra: null }),
    { headers: { 'content-type': 'application/json' } }));
  await new Promise(setImmediate);
  assert.equal(world.clock.pending(), 0, 'the fee timer is cleared');

  let fail;
  const rejected = new Promise((_resolve, reject) => { fail = reject; });
  world.node.intercept = (row) => (row.body?.params?.[0]?.message === 'getNetworkParameters' ? rejected : null);
  const failing = world.buyer.readTransactionFees();
  await new Promise(setImmediate);
  world.clock.advance(5_000);
  await assert.rejects(failing, withCode('buyer_fee_read_unavailable'));
  fail(new Error('TEST-late-failure'));
  await new Promise(setImmediate);
  assert.equal(world.clock.pending(), 0);
  assert.deepEqual(signedOrSent(world.node), before, 'no fee read signs or sends');

  const calls = world.node.calls.length;
  await world.buyer.close();
  await assert.rejects(world.buyer.readTransactionFees(), withCode('buyer_fee_read_unavailable'));
  assert.equal(world.node.calls.length, calls, 'a closed buyer makes no chain call');
});

test('the buyer passive service exposes only the passive readers and opens without a second keystore', async (t) => {
  const world = await composedBuyer(t), moved = `${world.keystore}.moved`;
  await fs.rename(world.keystore, moved);
  try {
    const passive = world.buyer.openPassiveService();
    const ordinary = ['nativePaymentLaneRead', 'planRunning', 'portalEvidence', 'portalOperation', 'status', 'verifyDeal', 'verifyDealPassive'];
    assert.deepEqual(ownFunctionMembers(passive), ordinary);
    assert.ok(ordinary.every((name) => typeof passive[name] === 'function'));
  } finally {
    await fs.rename(moved, world.keystore);
  }
});

test('the buyer passive service refuses after the composition is closed', async (t) => {
  const world = await composedBuyer(t);
  await world.buyer.close();
  assert.throws(() => world.buyer.openPassiveService(), withCode('buyer_passive_closed'));
});

test('the composed buyer binds the reviewed Node2 block two before its first fee read', async (t) => {
  const world = await composedBuyer(t), stub = node2Source();
  world.node.intercept = (row) => (row.body?.params?.[0]?.message === 'getBlockByNumber'
    ? stub.fetchImpl(row.url, { body: JSON.stringify(row.body) }) : null);
  await assert.rejects(world.buyer.readTransactionFees(), withCode('buyer_fee_read_unavailable'));
  assert.equal(stub.heights.filter((height) => height === 2).length, 1, 'block two is read once');
  assert.deepEqual(stub.heights.slice(0, 4), [0, '0', 1, 2]);
  assert.equal(world.node.calls.filter((row) => row.body?.params?.[0]?.message === 'getNetworkParameters').length, 0, 'the bind refuses before the fee read');
});

test('closing the composed buyer locks its wallet, stops every member and a later readback opens the retained state', async (t) => {
  const world = await composedBuyer(t);
  assert.equal(world.buyer.wallet.isLocked(), false);
  const calls = world.node.calls.length;
  await world.buyer.close();
  assert.equal(world.buyer.wallet.isLocked(), true);
  await assert.rejects(world.buyer.wallet.request({ method: 'sign', params: ['TEST-after-close'] }), (error) => error?.code === 'profile_not_admitted');
  await assert.rejects(world.buyer.readTransactionFees(), withCode('buyer_fee_read_unavailable'));
  assert.equal(world.node.calls.length, calls);
  assert.throws(() => world.buyer.openPassiveService(), withCode('buyer_passive_closed'));
  await world.buyer.close();
  await fs.rm(world.enrollmentFile);

  const seeded = await seedPreparedPurchase(world);
  const opened = await openReadbackFor(world);
  t.after(() => opened.close());
  const answer = await opened.service.verifyDeal({ accountId: seeded.accountId, operationId: seeded.operationId, token: seeded.token });
  assert.equal(answer.verification.outcome, 'readback_only');
  await opened.close();

  await setPreparedAt(world, new Date(READBACK_NOW + 5_000).toISOString());
  await assert.rejects(openReadbackFor(world, { now: () => READBACK_NOW }), withCode('buyer_readback_window_invalid'));
  const valid = await openReadbackFor(world, { now: () => READBACK_NOW + 6_000 });
  assert.ok(valid.tokenWindowEnd > 0);
  await valid.close();
});

test("the composed buyer's native terms pass the wallet network check for the TP-1 chain domain", async (t) => {
  const world = await composedBuyer(t);
  const listing = fixtureListing(SELLER, { now: T0, publicEndpoint: ORIGIN });
  assert.equal(protocolSupport(listing).supported, true, 'the fixture Listing is the supported fixed-price pipeline');
  const domain = { mode: 'public-chain-read', network: wire.TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: world.buyer.binding.profile.chainIdentity };
  const prepared = await world.buyer.protocol.prepareTerms({ verification: { listing }, domain });
  assert.equal(prepared.state.stage, 'identity');
  assert.ok(prepared.terms.sellerTransport, 'the terms declare the seller transport');
  assert.equal(prepared.terms.sellerAgent, ORIGIN);
});

test('composeTestnetBuyer creates the purchase store tables on an empty directory', async (t) => {
  const world = await composedBuyer(t);
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name);
    assert.ok(tables.includes('operations'));
    assert.ok(tables.includes('accounts'));
    assert.ok(tables.length >= 7, `expected purchase store tables, found ${tables.join(', ')}`);
  } finally {
    db.close();
  }
});

test('a state directory with a tableless or empty purchase database opens for a new purchase on resume while readback and duplicate rows still refuse', async (t) => {
  const tablelessDir = await stateRoot(t);
  const policy = validatePurchasePolicy({ ...POLICY_CONFIG });
  await openPurchasePolicy({ stateDir: tablelessDir, mode: 'buy', policy });
  await fs.writeFile(join(tablelessDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  const emptyFile = new DatabaseSync(join(tablelessDir, 'purchases.sqlite'));
  emptyFile.close();

  await assert.rejects(openBuyerState({ stateDir: tablelessDir, mode: 'readback', validatedPolicy: policy, now: () => EPOCH }), /no such table: operations/);

  const resumedEmpty = await openBuyerState({ stateDir: tablelessDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
  assert.equal(resumedEmpty.emptyPurchase, true);
  const tables = resumedEmpty.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name);
  assert.ok(tables.includes('operations'));
  resumedEmpty.close();

  const resumedNoRows = await openBuyerState({ stateDir: tablelessDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
  assert.equal(resumedNoRows.emptyPurchase, true);
  resumedNoRows.close();

  const enrollmentFile = await writeEnrollment(await stateRoot(t), { entries: [] });
  const buyer = await composeTestnetBuyer({ stateDir: tablelessDir, mode: 'resume', rpcUrl: OWNER_ENDPOINT, transportAuthority: OWNER_AUTHORITY,
    keystorePath: keystoreDir(t).file(), passphrase: PASSPHRASE, buyerAddress: await addressOfFixture(t),
    feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, paymentInclusionMarginMs: 180_000, latch: createRunLatch(), approval: { approve: async () => false },
    clock: manualClock(10_000), now: () => T0, fetchImpl: scriptedNode().fetch, directoryOrigin: DIRECTORY_ORIGIN,
    purchasePolicy: policy, sellerEnrollmentFile: enrollmentFile, selection: SELECTION });
  await buyer.close();

  const dupState = await openBuyerState({ stateDir: tablelessDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
  try {
    retainPurchase(dupState, { key: 'k1' });
    retainPurchase(dupState, { key: 'k2' });
  } finally {
    dupState.close();
  }
  await assert.rejects(openBuyerState({ stateDir: tablelessDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }), withCode('retained_purchase_not_singular'));
});

test('resume initializes purchase schema after zero or any partial subset of schema statements and refuses unknown, non-prefix or corrupt stores', async (t) => {
  const { PURCHASE_STATE_SCHEMA, TWO_SIDED_PURCHASE_SCHEMA } = await import('@kynesyslabs/dacs-client');
  const split = (sql) => sql.split(';').map((s) => s.trim()).filter(Boolean);
  assert.equal(split(PURCHASE_STATE_SCHEMA).length, 12);
  // The first twelve statements of a two-sided store are the ordinary ones, so each prefix of either kind is opened here.
  const statements = split(TWO_SIDED_PURCHASE_SCHEMA);
  assert.equal(statements.findIndex(sql => sql.includes('CREATE TABLE IF NOT EXISTS directed_vet_rows')), 12);
  assert.equal(statements.length, 22);
  const policy = validatePurchasePolicy({ ...POLICY_CONFIG });
  for (let count = 0; count <= statements.length; count += 1) {
    const dir = await stateRoot(t);
    await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
    await fs.writeFile(join(dir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
    const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
    for (let i = 0; i < count; i += 1) db.exec(`${statements[i]};`);
    db.close();
    const state = await openBuyerState({ stateDir: dir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
    try {
      assert.equal(state.emptyPurchase, true, `prefix ${count} opens as empty`);
      const tables = state.db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
      for (const required of ['accounts', 'challenges', 'operations', 'operation_events', 'approvals', 'write_coordinates', 'wallet_nonce_consumptions']) {
        assert.ok(tables.includes(required), `prefix ${count} created ${required}`);
      }
      const indexes = state.db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
      assert.equal(indexes.filter(name => !name.startsWith('identity_')).length, 5);
      if (count <= 12) {
        assert.equal(tables.length, 7, `prefix ${count} created only the ordinary tables`);
        assert.equal(indexes.length, 5, `prefix ${count} created only the ordinary indexes`);
      }
    } finally {
      state.close();
    }
  }

  // Unknown table is never treated as empty.
  const unknownDir = await stateRoot(t);
  await fs.writeFile(join(unknownDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  const unknownDb = new DatabaseSync(join(unknownDir, 'purchases.sqlite'));
  unknownDb.exec('CREATE TABLE foreign_table (id TEXT PRIMARY KEY);');
  unknownDb.close();
  await assert.rejects(openBuyerState({ stateDir: unknownDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }), /no such table: operations/);

  // Dependent table without operations is never treated as empty.
  const nonPrefixDir = await stateRoot(t);
  await fs.writeFile(join(nonPrefixDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  const nonPrefixDb = new DatabaseSync(join(nonPrefixDir, 'purchases.sqlite'));
  nonPrefixDb.exec('CREATE TABLE write_coordinates (operation_id TEXT PRIMARY KEY);');
  nonPrefixDb.close();
  await assert.rejects(openBuyerState({ stateDir: nonPrefixDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }), /no such table: operations/);

  // Corrupt store is never treated as empty.
  const corruptDir = await stateRoot(t);
  await fs.writeFile(join(corruptDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  await fs.writeFile(join(corruptDir, 'purchases.sqlite'), 'not a sqlite database');
  await assert.rejects(openBuyerState({ stateDir: corruptDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }));
});

test('an empty purchase store is refused without modifying the wallet journal when the journal holds a transaction or cannot be read', async (t) => {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { createHash } = await import('node:crypto');
  const policy = validatePurchasePolicy({ ...POLICY_CONFIG });
  const digest = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

  const cases = [
    ['native-transfer', [['devnet/native-transfer/' + 'aa'.repeat(32), { stage: 'broadcast-started', hash: 'aa'.repeat(32) }]], 'wallet_journal_not_empty'],
    ['native-wallet', [['devnet/native-wallet/["testnet","c","a"]', { stage: 'broadcast-accepted', hash: 'bb'.repeat(32) }]], 'wallet_journal_not_empty'],
    ['signer-reservation-signed', [['devnet/signer-reservation/["testnet","c","a"]', { active: { signed: { hash: 'cc'.repeat(32) } }, floor: 1 }]], 'wallet_journal_not_empty'],
    ['sr2-wallet', [['sr2/wallet/["testnet","c","a"]', { stage: 'request-taken', requestHash: 'dd'.repeat(32) }]], 'wallet_journal_not_empty'],
    ['eb-history', [['eb/lane/' + 'ee'.repeat(32) + '/p1/dispatch', { stage: 'dispatch' }]], 'wallet_journal_not_empty'],
    ['corrupt', 'CORRUPT', 'wallet_journal_unreadable'],
  ];

  for (const [name, entries, expectedCode] of cases) {
    const dir = await stateRoot(t);
    await fs.writeFile(join(dir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
    new DatabaseSync(join(dir, 'purchases.sqlite')).close();
    const journalPath = join(dir, 'wallet-journal.sqlite');
    if (entries === 'CORRUPT') {
      await fs.writeFile(journalPath, 'not a database');
    } else {
      const journal = openDurableWalletJournal({ path: journalPath, mode: 'create' });
      for (const [key, value] of entries) await journal.put(key, value);
      await journal.close();
    }
    const beforeHash = await digest(journalPath);
    const beforeFiles = (await fs.readdir(dir)).sort();
    await assert.rejects(
      openBuyerState({ stateDir: dir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }),
      (error) => error?.code === expectedCode && /check the wallet's payments/i.test(error.message) && !/readback/i.test(error.message) && /payment may already have been sent/i.test(error.message),
      name,
    );
    assert.equal(await digest(journalPath), beforeHash, `${name}: journal unchanged`);
    assert.deepEqual((await fs.readdir(dir)).sort(), beforeFiles, `${name}: no files created`);
    assert.equal((await fs.stat(join(dir, 'purchases.sqlite'))).size, 0, `${name}: empty db untouched`);
  }

  // Symlink journal is unreadable and refused without reading target.
  const linkDir = await stateRoot(t);
  await fs.writeFile(join(linkDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  new DatabaseSync(join(linkDir, 'purchases.sqlite')).close();
  await fs.symlink('/dev/null', join(linkDir, 'wallet-journal.sqlite'));
  await assert.rejects(
    openBuyerState({ stateDir: linkDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH }),
    (error) => error?.code === 'wallet_journal_unreadable' && /check the wallet's payments/i.test(error.message) && !/readback/i.test(error.message) && /payment may already have been sent/i.test(error.message),
  );

  // Empty journal (or clean signer-reservation with no active tx, closedBlocks or floor) still allows empty store.
  const cleanDir = await stateRoot(t);
  await fs.writeFile(join(cleanDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  new DatabaseSync(join(cleanDir, 'purchases.sqlite')).close();
  const cleanJournal = openDurableWalletJournal({ path: join(cleanDir, 'wallet-journal.sqlite'), mode: 'create' });
  await cleanJournal.put('devnet/signer-reservation/["testnet","c","a"]', { active: null, floor: 0, closedBlocks: {} });
  await cleanJournal.close();
  const cleanState = await openBuyerState({ stateDir: cleanDir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
  assert.equal(cleanState.emptyPurchase, true);
  cleanState.close();
});

test('a store with only chain blocks opens as new, and beside a wallet journal with a signed transaction it is refused', async (t) => {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const policy = validatePurchasePolicy({ ...POLICY_CONFIG });
  for (const signed of [false, true]) {
    const dir = await stateRoot(t), file = join(dir, 'purchases.sqlite');
    await fs.writeFile(join(dir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
    (await openBuyerState({ stateDir: dir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH })).close();
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE checked_blocks (genesis_hash TEXT PRIMARY KEY, height INTEGER NOT NULL, hash TEXT NOT NULL, checked_at INTEGER NOT NULL);
      INSERT INTO checked_blocks VALUES ('genesis', 1, 'hash', 1)`);
    db.close();
    const journal = openDurableWalletJournal({ path: join(dir, 'wallet-journal.sqlite'), mode: 'create' });
    if (signed) await journal.put('devnet/signer-reservation/["testnet","c","a"]', { active: { signed: { hash: 'cc'.repeat(32) } }, floor: 1 });
    await journal.close();
    const open = openBuyerState({ stateDir: dir, mode: 'resume', validatedPolicy: policy, now: () => EPOCH });
    if (signed) {
      await assert.rejects(open, (error) => error?.code === 'wallet_journal_not_empty' && /payment may already have been sent/i.test(error.message));
    } else {
      const state = await open;
      assert.equal(state.emptyPurchase, true);
      state.close();
    }
  }
});

test('the composed buyer refuses a transfer without handoff time before reading the approval', async (t) => {
  const world = await composedBuyer(t), before = signedOrSent(world.node), request = paidTransfer(world);
  const refused = async () => {
    const result = await world.buyer.wallet.request(request, { agreedAmountOs: PRICE_OS });
    assert.equal(result.success, false);
    assert.deepEqual(signedOrSent(world.node), before);
    return result.error.code;
  };
  // The payment clock belongs to two-sided orders. Without one the wallet answers as in Phase 0.
  assert.equal(await refused(), 'approval_unreadable');
  await seedPreparedPurchase(world);
  const db = new DatabaseSync(join(world.dir, 'purchases.sqlite'));
  try {
    const { terms: text } = db.prepare('SELECT terms FROM operations WHERE id = ?').get(SEED_OPERATION_ID), terms = JSON.parse(text);
    terms.protocol.partyCheck = 'two-sided';
    db.prepare("UPDATE operations SET status = 'payment_handoff', terms = ?, terms_hash = ? WHERE id = ?").run(JSON.stringify(terms), contentHash(terms), SEED_OPERATION_ID);
    createCoordinateStore({ db }).save({ operationId: SEED_OPERATION_ID, kind: 'dem-transfer', network: DOMAIN.network, from: world.buyer.walletAddress,
      nonceFence: world.node.nonce, expectedNonce: world.node.nonce + 1, target: PAYEE, amountOs: PRICE_OS, payload: request.params[0] });
  } finally { db.close(); }
  assert.equal(await refused(), 'pay_time_over');
});
