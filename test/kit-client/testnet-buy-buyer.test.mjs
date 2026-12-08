// The testnet buy driver's buyer helpers: the selection binder, the keystore readers and the seller enrollment file, the
// durable buyer state and its handoff secret, the bounded discovery read and its verification, and the passive readback
// mapping. Every source is injected: a temporary state directory, a manual monotonic clock, a stub fetch and stub or
// real passive purchase services built through the client's package entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as wire from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS, createAuthorityReader, createCoordinateStore, createPurchaseService } from '@kynesyslabs/dacs-client';
import { openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { createKeystoreReaders, createSelectionBinder, openBuyerState, readDiscoveryBytes, readSellerEnrollment, soleRetainedPurchase, verifyDiscovery }
  from '../../scripts/testnet-buy/buyer.mjs';
import { READBACK_DEADLINE_MS, READBACK_PASSIVE_METHODS, readbackPurchase } from '../../scripts/testnet-buy/steps.mjs';
import { BUYER, SELLER, SESSION, bindWireProfile } from './fixtures.mjs';
import { LOCAL } from '../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs';
import { api, scriptedNode } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { queuedOwner } from '../../packages/dacs-client/test/helpers/queued-owner.mjs';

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

test('the readback method list equals the own function members of a real passive-only service built through the client entry, includes nativePaymentLaneRead and holds none of the active-only members', async (t) => {
  const state = await openState(t, await stateRoot(t), 'buy');
  const passive = await purchaseService(state, passiveChain(null), { passiveOnly: true });
  const active = await purchaseService(state, passiveChain(null), { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
  assert.ok(Object.isFrozen(READBACK_PASSIVE_METHODS));
  assert.deepEqual([...READBACK_PASSIVE_METHODS].sort(), ownFunctionMembers(passive));
  assert.ok(READBACK_PASSIVE_METHODS.includes('nativePaymentLaneRead'));
  const activeOnly = ownFunctionMembers(active).filter((name) => !ownFunctionMembers(passive).includes(name));
  assert.ok(activeOnly.includes('prepare') && activeOnly.includes('reportWalletResult'));
  assert.deepEqual(READBACK_PASSIVE_METHODS.filter((name) => activeOnly.includes(name)), []);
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
