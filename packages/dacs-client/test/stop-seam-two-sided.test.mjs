// The client's stop seam: where a host stop or a re-hold is recorded as the purchase's suspension, and what clears it.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { storedWorld, PATHS, bodyFor, errorCode } from './helpers/stored-request-fixture.mjs';
import { setPurchaseAdmission, T0, FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
import { spawnJournalChild } from './helpers/journal-child-process.mjs';
import { controlledClock, settleUntil } from './helpers/effect-boundary-fixture.mjs';
import { passiveNativeWorld, HASH as NATIVE_HASH, PAYER } from './helpers/passive-native-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
beforeEach(t => t.mock.method(Date, 'now', () => T0));
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createProtocolPurchases, createPurchaseService: createAdmittedPurchaseService } = await import('../src/index.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { StaleProtocolCheck, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { createHostStop, bindHostStop, isHostStopRefusal } = await import('../src/host-stop.mjs');
const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { SellerUnavailableError } = await import('../src/dacs/seller-http.mjs');
const { createSellerHttpsConnector } = await import('../src/dacs/seller-https-connector.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../src/public-admission.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const P = PATHS.proposals;
const suspension = s => s.p.get().state.protocol.sellerSuspension;
const events = (s, type) => s.p.ops.history(s.p.op.id).filter(event => event.type === type);
const hostStopRefusal = code => error => error.code === code && error.message === `host stop refused: ${code}`;
const queueWork = s => s.patch({ signatures: { agreement: 'TEST-queued-contribution' } });

// The purchase service over the public protocol factory, both built with `stopped`; seller lookups (discovery reads, the first
// seller contact) are counted. `ops` is the service's own operation store.
function stoppedService(s, stopped, ops = s.p.ops) {
  const counters = { get sellerLookups() { return s.p.discovery.reads.length; } };
  const protocol = createProtocolPurchases({ db: s.p.db, ops: s.p.ops, coordinates: { unresolvedForSender: () => [] }, dacsProtocol: s.p.config, admission: s.w.admission,
    store: createSqlitePurchaseStore(), now: () => s.w.state.time, buyerAccess: { assertWallet() {} }, stopped,
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...s.p.factory });
  s.p.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(s.p.op.id);
  const service = createPurchaseService({ db: s.p.db, ops, coordinates: { get: () => null }, protocol, chain: { broadcastTransaction() { throw new Error('TEST-unexpected-broadcast'); } },
    config: {}, store: createSqlitePurchaseStore(), now: () => s.w.state.time, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, stopped });
  const request = { accountId: s.p.op.accountId, operationId: s.p.op.id, token: s.p.ops.handoffTokenFor(s.p.op.id) };
  return { service, request, counters };
}

// A plugin's KILL check: a synchronous lstat of a stop file, counting its calls.
function killFile(t) {
  const directory = mkdtempSync(join(tmpdir(), 'stop-seam-kill-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const kill = { path: join(directory, 'KILL'), calls: 0 };
  kill.stopped = () => {
    kill.calls++;
    try { lstatSync(kill.path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  kill.create = () => writeFileSync(kill.path, '');
  return kill;
}

// The public composition admitted through a real binding, with the hold lifted.
async function admittedComposition(t, stopped) {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
  return compositionWorld(t, { stopped });
}

// A composition admitted through a real binding, with one seeded agreement_pending protocol purchase and nothing queued.
async function composedPurchase(t, stopped, key) {
  const { ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
  const w = await admittedComposition(t, stopped);
  const p = w.seed({ status: 'agreement_pending', key, protocolTerms: { profile: OFFLINE_AGREEMENT_PROFILE }, state: { protocol: { stage: 'agreement-signing' } } });
  w.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(p.operation.id);
  const portal = { operationId: p.operation.id, token: p.token };
  return { w, portal, account: { accountId: ACCOUNT_ID, ...portal },
    row: () => w.ops.get(ACCOUNT_ID, p.operation.id), events: type => w.ops.history(p.operation.id).filter(event => event.type === type) };
}

// The real seller connector over a stand-in TLS request: the handshake completes with no network, `onHandshake` runs
// just before the connector's transmit step (the signed request's last checks), and each body it writes is kept.
function handshakeConnector(onHandshake = () => {}) {
  const written = [];
  const request = () => {
    const req = new EventEmitter(), socket = new EventEmitter();
    req.destroy = () => {}; socket.destroy = () => {};
    req.end = body => { written.push(body); req.emit('error', new Error('TEST-no-answer')); };
    queueMicrotask(() => { req.emit('socket', socket); onHandshake(); socket.emit('secureConnect'); });
    return req;
  };
  return { written, connector: createSellerHttpsConnector({ resolveHost: async () => ['8.8.8.8'], request }) };
}
const effectStates = async s => (await s.w.requests.records()).map(record => record.state);
const storedText = s => Buffer.from(s.record(P).bodyB64, 'base64url').toString();

// A restart with the stop or hold lifted: a retry of the stored request and verifyDeal sign and send nothing, and the
// purchase keeps the suspension `held`. Returns the service and a wire authentication over the reopened journal.
async function staysSuspendedAfterRestart(s, held) {
  s.restart(); s.w.requests.reopen();
  const signs = s.w.state.signs.length, fetches = s.fetches.length;
  const authentication = s.w.signedPeerAuthentication({ ...s.w.options, effectBoundary: s.w.requests.boundary });
  await assert.rejects(s.client({ authentication }).propose(bodyFor(P)), errorCode('invalid_state'));
  const { service, request, counters } = stoppedService(s, () => false);
  await service.verifyDeal(request);
  assert.deepEqual(suspension(s), held); assert.equal(counters.sellerLookups, 0);
  assert.equal(s.w.state.signs.length, signs); assert.equal(s.fetches.length, fetches);
  assert.equal(events(s, 'seller_resumed').length, 0);
  return { service, request, authentication };
}

// Readback while stopped: portalOperation and verifyDeal save nothing but the stop's own suspension.
const HASH = '1'.repeat(64);
const STOPPED_READBACK = { outcome: 'readback_only', reason: 'writes_stopped' };
const NATIVE_TERMS = { profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };
// Seller lookups, chain broadcasts, and the native source's signatures, fetches and journal writes.
const compositionEffects = w => [w.counters.sellerLookups, w.chain.broadcasts, w.native.calls.length, w.native.writes.length];
// A purchase row without the members a suspension write changes.
const withoutSuspension = row => {
  const protocol = { ...row.state.protocol };
  for (const member of ['sellerSuspension', 'revision', 'progressGeneration']) delete protocol[member];
  return { ...row, state: { ...row.state, protocol } };
};

// A service whose protocol refuses the buyer's wallet as closed (not missing) and answers its two source reads as given,
// over a purchase with a reported hash. Both share one stop check, which counts its calls and answers stopped.
async function closedBuyerReader(t, { protocolTerms, issued = null, observation = null }) {
  const { ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');
  const w = await admittedComposition(t);
  const stop = { calls: 0 }, stopped = () => { stop.calls++; return true; }, sourceReads = [];
  const closed = new OperationError('buyer_access_closed', 'TEST buyer access closed');
  const protocol = bindHostStop({ available: true, assertBuyerAccess() { throw closed; },
    async readIssuedPayment() { sourceReads.push('readIssuedPayment'); return issued; },
    async observeReportedPayment() { sourceReads.push('observeReportedPayment'); return observation; } }, stopped);
  const service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol, config: {}, store: w.store,
    now: () => NOW, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, stopped });
  const { operation } = w.seed({ status: 'broadcast_reported', key: 'TEST-closed-buyer', protocolTerms, reportedTxHash: HASH });
  return { w, stop, closed, sourceReads, transitions: t.mock.method(w.ops, 'transition'), before: w.rows(),
    verify: () => service.verifyDeal({ accountId: ACCOUNT_ID, operationId: operation.id }) };
}

// The read-only passiveOnly composition of both purchase factories.
const { compositionWorld, ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');
const { deliverableAddress, deliveryEvidenceAddress, listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const PURCHASE_FACTORIES = { createProtocolPurchases, createPurchaseService: createAdmittedPurchaseService };
const ILL_FORMED = { accountId: '', operationId: '', token: '' };
const typeErrorOf = message => error => error instanceof TypeError && error.message === message;

// Every member of the real objects the two purchase factories return, by kind. A member the table does not name fails.
const MEMBER_TABLE = {
  protocol: {
    passive: ['assertBuyerAccess', 'assertSellerReceiptReservation', 'observeReportedPayment', 'readClaimedCreate', 'readIssued', 'readIssuedPayment', 'readRetainedNativePaymentLane', 'supportsMode'],
    active: ['agreementDelegation', 'cancelNativePayment', 'checkDelivery', 'countersign', 'countersignRequest', 'holdChainReadback', 'identityRequest',
      'nativeIntentsSupersededBy', 'nativePaymentClaimed', 'nativePaymentFailed', 'nativePaymentRefused', 'nativePaymentSuperseded', 'nativePaymentTermsCancelled',
      'planFlightsRunning', 'planRequest', 'planRunning', 'prepareTerms', 'readIssuedPaymentForHandoff', 'readNativePaymentLane', 'recheck', 'recheckCommitment', 'retireUnsentAgreementPlan', 'retryRejectedAgreement', 'runningPlan', 'sessionBeginAccept',
      'sessionBeginRequest', 'sessionContextAccept', 'sessionIdentityAccept', 'signRequest', 'submitAgreement', 'withNativePaymentLane', 'freeEndedPlans'],
    value: ['actionsAdmitted', 'agreementContextCapabilityAvailable', 'agreementContextConfigured', 'available', 'chainReadback', 'nativePaymentReadbackAvailable'],
  },
  service: {
    passive: ['nativePaymentLaneRead', 'planRunning', 'portalEvidence', 'portalOperation', 'status', 'verifyDeal', 'verifyDealPassive', 'readApprovalPrompt', 'readSavedDelivery'],
    active: ['acknowledgePaidOrders', 'agreementBeginAccept', 'agreementBeginRequest', 'agreementContextAccept', 'agreementDelegation', 'agreementIdentity', 'agreementIdentityAccept', 'agreementPlan', 'agreementSubmit', 'approve', 'cancel', 'completionCountersign', 'completionRequest', 'issueApprovalChallenge',
      'nativePaymentLane', 'prepare', 'prepareHandoff', 'protocolRecheck', 'reportWalletResult', 'retireUnsentAgreementPlan', 'settleRetainedAgreement', 'settleRetainedPayment', 'closeBeforePayment', 'sendApprovedStep', 'vetStep', 'issueContinueChallenge', 'continuePurchase'],
    value: ['actionsAdmitted'],
  },
};
// Each member's kind as the admission wrapper built it: every function it wraps is named admittedAction.
const memberKinds = object => Object.fromEntries(Object.entries(object).map(([name, value]) =>
  [name, typeof value !== 'function' ? 'value' : value.name === 'admittedAction' ? 'active' : 'passive']));
const tableKinds = (kind, kinds = ['passive', 'active', 'value']) => Object.fromEntries(kinds.flatMap(member => MEMBER_TABLE[kind][member].map(name => [name, member])));

// Stand-in options that count every property read: each read is one construction step.
function countingOptions() {
  const count = { reads: 0 };
  const standIn = () => new Proxy({}, { get() { count.reads++; return () => {}; } });
  return { count, options: { db: standIn(), store: standIn(), ops: standIn(), coordinates: standIn(), journal: standIn(), custody: standIn() } };
}

// Counts every SQLite statement read and write, on any connection, from here to the end of the test.
function statementCounts(t) {
  const reads = ['get', 'all', 'iterate'].map(name => t.mock.method(StatementSync.prototype, name)), writes = t.mock.method(StatementSync.prototype, 'run');
  return () => ({ reads: reads.reduce((sum, read) => sum + read.mock.callCount(), 0), writes: writes.mock.callCount() });
}

// A seeded agreement_pending protocol purchase with nothing queued and a portal lifetime.
function pendingPurchase(w, key) {
  const purchase = w.seed({ status: 'agreement_pending', key, protocolTerms: { profile: OFFLINE_AGREEMENT_PROFILE, jobId: '01HZY3K8V9Q2W4E6R7T8Y9X0AB' },
    state: { protocol: { stage: 'agreement-signing' } } });
  w.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(purchase.operation.id);
  return purchase;
}

// The seventeen passive members, each called on one purchase.
const passiveCalls = (w, { operation, token }) => ({
  status: () => w.service.status(ACCOUNT_ID, operation.id, token),
  portalOperation: () => w.service.portalOperation(operation.id, token),
  portalEvidence: () => w.service.portalEvidence(operation.id, token),
  verifyDeal: () => w.service.verifyDeal({ accountId: ACCOUNT_ID, operationId: operation.id, token }),
  planRunning: () => w.service.planRunning(operation),
  nativePaymentLaneRead: () => w.service.nativePaymentLaneRead({ operationId: operation.id, token, key: 'TEST-lane' }),
  verifyDealPassive: () => w.service.verifyDealPassive({ accountId: ACCOUNT_ID, operationId: operation.id, stage: 'payment' }),
  readApprovalPrompt: () => w.service.readApprovalPrompt(ACCOUNT_ID, operation.id),
  readSavedDelivery: () => w.service.readSavedDelivery(ACCOUNT_ID, operation.id, token),
  readRetainedNativePaymentLane: () => w.protocol.readRetainedNativePaymentLane(operation, 'TEST-lane'),
  assertBuyerAccess: () => w.protocol.assertBuyerAccess(operation.terms.buyer.wallet, operation),
  supportsMode: () => w.protocol.supportsMode('TEST-mode'),
  readClaimedCreate: () => w.protocol.readClaimedCreate(operation),
  readIssued: () => w.protocol.readIssued(operation),
  readIssuedPayment: () => w.protocol.readIssuedPayment(operation, HASH),
  observeReportedPayment: () => w.protocol.observeReportedPayment(HASH),
  assertSellerReceiptReservation: () => w.protocol.assertSellerReceiptReservation(operation),
});
// A source reader may answer with its own error; none is refused by the hold or the stop.
async function runsEachPassive(calls) {
  for (const [name, call] of Object.entries(calls)) {
    try { await call(); } catch (error) { assert.ok(!isHostStopRefusal(error) && error?.code !== 'profile_not_admitted', `${name} refused: ${error?.code}`); }
  }
}
// Seller lookups, chain broadcasts, the native source's journal writes and wallet challenges.
const passiveEffects = w => [w.counters.sellerLookups, w.chain.broadcasts, w.native.writes.length, w.counters.challengesIssued];

// A two-sided check whose ports all refuse: a composition that can only read never uses them.
function unusedCheck() {
  const unused = () => { throw new Error('TEST-unused-check-port'); };
  return createTwoSidedVet({ accountId: ACCOUNT_ID, ownList: { read: unused }, registry: unused, credentials: { read: unused }, requirementFor: unused, write: unused,
    signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused }, clock: unused,
    currentProfile: { base: 'TEST-base', revision: 'TEST-revision', modules: ['TEST-module'] } });
}

// A passiveOnly composition admitted through a real binding, with the hold lifted.
async function admittedPassiveComposition(t, options = {}) {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  return compositionWorld(t, { passiveOnly: true, ...options });
}

// The node calls the source transport admits as read-only.
const READ_ONLY_NODE_CALLS = new Set(['getBlockByNumber', 'getTxByHash', 'getTransactionStatus', 'getAddressNonce', 'getAddressInfo', 'searchStoragePrograms',
  'getNetworkInfo', 'getNetworkParameters']);

// A durable journal on a temporary file that lists each lock call by method and key; `fence()` reads meta.fence from the file.
function lockListingJournal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'stop-seam-passive-')), path = join(directory, 'journal.sqlite');
  const durable = openDurableWalletJournal({ path, mode: 'create' }), locks = [];
  t.after(() => { durable.close(); rmSync(directory, { recursive: true, force: true }); });
  const listed = method => (key, ...rest) => { locks.push(`${method} ${key}`); return durable[method](key, ...rest); };
  const journal = { ...durable, withWalletLock: listed('withWalletLock'), withOwnedOrAcquiredLane: listed('withOwnedOrAcquiredLane'), appendUnderLock: listed('appendUnderLock') };
  const fence = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return Number(db.prepare("SELECT value FROM meta WHERE key = 'fence'").get().value); } finally { db.close(); }
  };
  return { durable, journal, locks, fence };
}

// Seller CREATE pointers for the chain readers: signed by the Listing seller's key, at each artifact's own address.
const SELLER_CLAIM = 'did:demos:agent:' + 'a'.repeat(64);
const sellerPointer = (logicalAddress, artifactKind) => ({ hash: 'b'.repeat(64), signature: { type: 'ed25519', data: '00' },
  content: { from: '0x' + 'a'.repeat(64), to: 'stor-' + 'c'.repeat(40), data: ['storageProgram', { metadata: { logicalAddress, artifactKind } }] } });
function chainReads(chainReadback, jobId) {
  const listing = { listingId: 'TEST', listingVersion: 1, seller: { identity: { presentedBy: SELLER_CLAIM } } };
  const party = (role, primaryClaim) => ({ role, primaryClaim, bundleHash: 'd'.repeat(64), vetRecordRef: {} });
  const agreement = { jobId, listingRef: {}, parties: [party('seller', SELLER_CLAIM), party('buyer', 'did:demos:agent:' + 'e'.repeat(64))] };
  const delivery = { jobId, agreementHash: 'd'.repeat(64), listing: listingPin(listing), payloadHash: 'e'.repeat(64) };
  return {
    readCommitment: () => chainReadback.readCommitment({ agreement, listing, seller: SELLER_CLAIM, fresh: true,
      signedProjection: sellerPointer(finalityCommitmentAddress(jobId), 'FinalityCommitmentRecord') }),
    readDeliverable: () => chainReadback.readDeliverable({ jobId, agreementHash: delivery.agreementHash, listing, seller: SELLER_CLAIM, deliveryBinding: delivery,
      receiptContentHash: delivery.payloadHash, signedProjection: sellerPointer(deliverableAddress(jobId), 'Deliverable') }),
    readDeliveryEvidence: () => chainReadback.readDeliveryEvidence({ agreement, listing, seller: SELLER_CLAIM,
      signedProjection: sellerPointer(deliveryEvidenceAddress(jobId), 'SettlementEvidence') }),
  };
}




test('an unfinished payment keeps the wallet held through cancellation, expiry and a new preparation', async t => {
  const { ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');
  const w = await admittedComposition(t, () => false);
  // Only a two-sided order needs the proof: an ordinary one ends freely, as in phase 0.
  const { operation, token } = w.seed({ key: 'TEST-payment-held', status: 'agreement_pending',
    protocolTerms: { profile: OFFLINE_AGREEMENT_PROFILE, jobId: '01HZY3K8V9Q2W4E6R7T8Y9X0AB', partyCheck: 'two-sided' },
    state: { protocol: { stage: 'identity', paymentRequest: 'no payment request yet' } } });
  const operationId = operation.id, accountId = ACCOUNT_ID;
  w.native.records.set('devnet/native-transfer/example', { stage: 'observed' });
  await assert.rejects(w.service.cancel({ accountId, operationId }), { code: 'unresolved_payment' });
  w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(NOW - 1).toISOString(), operationId);
  assert.equal(w.service.status(accountId, operationId).operation.status, 'agreement_pending');
  // The held order keeps its place, so nothing new starts, and its page still opens and shows it.
  await assert.rejects(w.prepare('TEST-next'), { code: 'unpaid_purchase_account_limit' });
  assert.equal((await w.service.portalOperation(operationId, token)).status, 'agreement_pending');
  assert.equal(w.ops.get(accountId, operationId).status, 'agreement_pending');
  w.native.records.clear();
  assert.equal((await w.service.portalOperation(operationId, token)).status, 'expired');
  assert.equal(w.ops.history(operationId).filter(e => e.type === 'expired').length, 1);
});

test('a passiveOnly purchase composition keeps all seventeen passive members callable while held, stopped and with a failing binding; every active name is absent and calling it throws TypeError before any read or write; without admission both factories still throw admission_required with zero SQLite, journal and custody opens', async t => {
  const stop = { calls: 0 };
  const w = await compositionWorld(t, { passiveOnly: true, twoSidedVet: unusedCheck(), stopped: () => { stop.calls++; return true; } });
  t.after(() => setPurchaseAdmission('held'));
  w.authority.state.failure = new Error('TEST-binding-refused');
  const bindingReads = w.authority.state.calls, purchase = pendingPurchase(w, 'TEST-passive-only');
  const objects = { protocol: w.protocol, service: w.service };
  for (const [kind, object] of Object.entries(objects)) assert.deepEqual(memberKinds(object), tableKinds(kind, ['passive', 'value']), kind);
  const transitions = t.mock.method(w.ops, 'transition'), before = w.rows();
  for (const hold of ['held', 'testnet-tp1']) {
    setPurchaseAdmission(hold);
    await runsEachPassive(passiveCalls(w, purchase));
    for (const [kind, object] of Object.entries(objects)) {
      for (const name of MEMBER_TABLE[kind].active) {
        assert.equal(Object.hasOwn(object, name), false, `${kind}.${name}`);
        assert.throws(() => object[name](ILL_FORMED), TypeError, `${kind}.${name}`);
      }
    }
  }
  assert.equal(stop.calls, 0); assert.equal(w.authority.state.calls, bindingReads);
  assert.equal(transitions.mock.callCount(), 0); assert.equal(w.rows(), before);
  assert.deepEqual(passiveEffects(w), [0, 0, 0, 0]);
  const { count, options } = countingOptions();
  for (const [name, factory] of Object.entries(PURCHASE_FACTORIES)) {
    assert.throws(() => factory({ ...options, passiveOnly: true }), typeErrorOf('admission_required'), name);
    assert.throws(() => factory({ ...options, passiveOnly: true, admission: { binding: {} } }), typeErrorOf('admission_required'), name);
  }
  assert.equal(count.reads, 0);
});
