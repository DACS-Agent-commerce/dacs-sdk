import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { privateModule } from './helpers/private-module.mjs';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { buyer, seller, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { sellerPayment } from '../src/dacs/seller-payment-continuation.mjs';

import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { rebuildListingDraft } from '../src/dacs/listing.mjs';
import { createSellerTransportStore } from '../src/dacs/seller-transport-auth.mjs';

const agent = new URL('../src/dacs/seller-agent.mjs', import.meta.url);
// The product's own refusal of a talk's session, which commit() asks first.
const rangeRefusal = source => source.slice(source.indexOf('  const assertNotRange = '), source.indexOf('  // ---- DACS-3: proposal -> seller contribution ----'));

test('a closed job continuation checks the actual payment transaction before entering its route', async () => {
  const { createReservationAccounting } = await privateModule(new URL('../src/dacs/seller-reservation-accounting.mjs', import.meta.url), [],
    source => source.replace('  const accounting = {', '  const accounting = { chargeWithin,'));
  const route = DACS_SELLER_HTTP_PATHS.payments, paymentTx = 'b'.repeat(64), profile = {};
  const payload = { jobId: JOB, path: route, profile }, reached = new Error('continued');
  const ledger = {
    closedPaymentWithin: () => false, retiredReplayWithin: () => false, retiredPaymentWithin: () => false,
    requestKeptWithin: () => true, jobConflictWithin: () => false, jobClosedWithin: () => true,
    continuesWithin: (request, tx) => request === payload && tx === paymentTx,
    purchaseWithin: () => ({ profile: '{}' }), unknownJobWithin: () => { throw reached; },
  };
  const limits = { maxJobs: 10, maxNoncesPerBuyerPerWindow: 10, maxRecords: 10, maxContextRecords: 10 };
  const accounting = createReservationAccounting({ store: { ledger }, now: () => 100, limits });
  sellerPayment.prepare(payload, { store: { reservationAccounting: accounting } });
  const charge = tx => accounting.chargeWithin({ payload, route, paymentTx: tx, keepProfile: profile, checked: {} }, 'key', 'request');
  assert.throws(() => charge('c'.repeat(64)), { code: 'context_job_closed' });
  assert.throws(() => charge(paymentTx), error => error === reached);
});

test('the previous buyer place is released only with positive proof excluding its signed Agreement', async t => {
  const { check } = await privateModule(agent, [], source => `
    import { SellerAgentError } from './seller-agent.mjs';
    export function check(durable, nativeArtifactAnchor) {
      const sessions = new Map(), restore = () => {}, persist = session => durable.saveSession(session);
      const twoSidedOrder = () => true, runVetStep = work => work();
      const commit = async () => { throw new SellerAgentError('agreement_not_anchored', 'absent'); };
      ${source.slice(source.indexOf('async function checkSignaturePlace('), source.indexOf('async function commit('))}
      return checkSignaturePlace;
    }
  `);
  const { store } = await durableFixture(t);
  t.after(() => store.close());
  const signed = { hash: 'a'.repeat(64), content: { reference_block: 100 } };
  await store.withJob(JOB, () => store.saveSession({ jobId: JOB, buyerBundle: { presentedBy: buyer.claim },
    twoSidedProfile: true, signatureCommitmentAttempt: true, agreementSignedProjection: signed }));
  let proof;
  const read = check(store, { agreementExclusion: async projection => {
    assert.deepEqual(projection, signed);
    return proof;
  } });
  const next = JOB.slice(0, -1) + 'B';
  const rejected = [
    null,
    { kind: 'number-used', hash: signed.hash, blockNumber: 104 },
    { kind: 'number-used', hash: 'b'.repeat(64), blockNumber: 104 },
    { kind: 'room-10', hash: signed.hash, blockNumber: 115, blockHash: 'c'.repeat(64), checkedThroughBlock: 115 },
    { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 115 },
    { kind: 'room-10', hash: 'b'.repeat(64), blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 116 },
  ];
  for (proof of rejected) {
    await assert.rejects(read(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
    assert.equal(store.pendingSignatureCommitment(buyer.claim), JOB);
  }
  proof = { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 116 };
  await read(buyer.claim, next);
  assert.equal(store.pendingSignatureCommitment(buyer.claim), null);
  assert.deepEqual(store.loadSession(JOB).signatureCommitmentClosed, proof);
});

// Stop at the authorization call. No commitment signing or publication is available to this fixture.
test('a two-sided retained commitment checks the requested action before proceeding', async () => {
  const { run } = await privateModule(agent, [], source => `
    import { hasCommitmentWork } from './seller-start.mjs';
    export function run(session, options, allowWork) {
      const sessionFor = () => session, assertBuyer = () => {}, assertRailPin = () => {}, nativeProfile = false;
      ${source.slice(source.indexOf('  const unpaid = payment =>'), source.indexOf('  function enablePurchase('))}
      const twoSidedOrder = () => true, nativeArtifactAnchor = {}, persist = () => { throw Error('unexpected save'); };
      const fixedPriceAgreementLogicalAddress = () => 'address', savedAgreementOf = () => null;
      const readBuyerAgreement = async () => ({ agreement: {} }), contentHash = () => session.agreementHash;
      const readFacts = async jobId => ({ saved: true, jobSaved: true, payment: { started: { jobId }, proof: null } });
      const api = { retainsCommitmentWork: () => true };
      ${rangeRefusal(source)}
      ${source.slice(source.indexOf('  async function commit('), source.indexOf('  async function anchorOnce('))}
      return commit({ jobId: session.jobId }, options);
    }
  `);
  const session = { jobId: JOB, buyerBundle: { presentedBy: buyer.claim }, agreementHash: 'hash', commitmentPublishAsked: true };
  for (const [options, action] of [[{ readbackOnly: true, adopt: true }, 'read-back'], [{}, 'send-saved-bytes-again']]) {
    const stop = new Error('refused');
    await assert.rejects(run(session, options, async (row, act) => {
      assert.equal(row, session);
      assert.equal(act, action);
      throw stop;
    }), error => error === stop);
  }
});

test('an omitted wire operation reader uses the no-view branch', async () => {
  const { createSellerTransportStore } = await privateModule(new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url), [],
    source => source.replace("  if (typeof path !== 'string' || !isAbsolute(path)", "  return wireOperationView === NO_VIEW;\n  if (typeof path !== 'string' || !isAbsolute(path)"));
  assert.equal(createSellerTransportStore({}), true);
  assert.equal(createSellerTransportStore({ wireOperationView: () => null }), false);
});

test('listing reconstruction copies only the checked array and checked count', () => {
  let reads = 0, lengths = 0;
  const tags = new Proxy(['test', 'extra'], { get(target, key) {
    return key === 'length' ? ++lengths : target[key];
  } });
  const draft = rebuildListingDraft({
    identityBundle: fixtureIdentityBundle(seller, NOW), displayName: 'TEST seller', publicEndpoint: 'https://seller.example.invalid',
    listingId: 'TEST-tags', listingVersion: 1, title: 'TEST title', description: 'TEST description', category: 'test.a',
    get tags() { return ++reads === 1 ? tags : ['different']; }, priceDem: '1', notBefore: NOW,
  });
  assert.deepEqual(draft.offering.tags, ['test']);
  assert.deepEqual([reads, lengths], [1, 1]);
});

test('explicit null order readers are refused before opening the store', () => {
  for (const name of ['retainsCommitmentWork', 'holdsPayment', 'retainsOrder']) {
    assert.throws(() => createSellerTransportStore({ path: '/unused/store', [name]: null }), /readers of the order's records/);
  }
});

test('early readback of an existing commitment still awaits the connection check', async () => {
  const { run } = await privateModule(agent, [], source => `
    import { SellerAgentError } from './seller-agent.mjs';
    export function run(session, signatureCommitmentReady) {
      const sessionFor = () => session, assertBuyer = () => {}, assertRailPin = () => {}, nativeProfile = false;
      const commitOnSignature = true, signatureBuyer = null, twoSidedOrder = () => false, savedAsOrdinary = () => true, nativeArtifactAnchor = {};
      const fixedPriceAgreementLogicalAddress = () => 'address', fixtureRef = () => ({}), contentHash = () => session.agreementHash;
      const BARE_HASH_DOMAIN = {}, readSignatureNetworkInfo = null, contributionVerifier = {}, persist = () => { throw Error('unexpected save'); };
      const verifySignatureAgreement = async agreement => agreement, verifyAgreementCreateAuthorization = () => {};
      ${rangeRefusal(source)}
      ${source.slice(source.indexOf('  async function commit('), source.indexOf('  async function anchorOnce('))}
      return commit({ jobId: session.jobId }, { signatureAgreement: {} });
    }
  `);
  let calls = 0;
  await assert.rejects(run({ jobId: JOB, buyerBundle: { presentedBy: buyer.claim }, agreementHash: 'hash', commitment: {} },
    async () => { calls++; throw Error('offline'); }), { code: 'signature_connection_unavailable' });
  assert.equal(calls, 1);
});

test('the paid answer keeps Phase 0 fields and finality for ordinary and two-sided orders', async () => {
  const { answer } = await privateModule(agent, [], source => `
    const network = { assertWrite() {} }, assertSettlementCredit = () => {}, retainedNativeEvidenceProjection = () => null;
    ${source.slice(source.indexOf('  function nativeEvidenceResponse('), source.indexOf('  // Reduce a retained native-evidence checkpoint'))}
    export const answer = work => nativeEvidenceResponse(work, { status: 'pending' });
  `);
  const work = { intake: { jobId: JOB }, nativeReceipt: {}, anchorAttempt: 'issued-once', anchorAttempts: 1 };
  const ordinary = answer(work), twoSided = answer({ ...work, deliveryFirst: true });
  assert.deepEqual([Object.hasOwn(ordinary, 'anchorAttempt'), ordinary.anchorAttempts, ordinary.finality], [false, 1, 'one-node-included-view-not-independent']);
  assert.deepEqual([Object.hasOwn(twoSided, 'anchorAttempt'), twoSided.anchorAttempts, twoSided.finality], [false, 1, 'one-node-included-view-not-independent']);
});

test('a late transfer that no list keeps is refused as in Phase 0 for an ordinary order and stays undecided for a two-sided one', async () => {
  const { late } = await privateModule(agent, [], source => `
    import { SellerAgentError, LatePaymentRefusal } from './seller-agent.mjs';
    export function late(twoSided, saved) {
      const durable = {}, nativeProfile = true, hashOnly = 'TEST hash only', now = () => 0, paymentTxHash = hash => hash;
      const retainedPaymentCreate = async () => null, sessionFor = () => ({}), twoSidedOrder = () => twoSided;
      const withPaymentResume = (_, work) => work(), continuingPayment = (_, work) => work();
      const submitPayment = async (_, { late }) => { late.refused = 'late_payment_after_end'; return { status: 'rejected' }; };
      const updatePaymentsToCheck = (_, work) => work('TEST directory'), recordPaymentToCheck = async () => saved;
      ${source.slice(source.indexOf('  async function latePayment('), source.indexOf("  // An entry of the ordinary payment route or"))}
      return latePayment({ jobId: '${JOB}', txHash: 'TEST', includedBefore: 1, claimable: () => true });
    }
  `);
  for (const [twoSided, saved, code, status] of [[false, false, 'late_payment_after_end', 408], [true, false, 'seller_payment_record_failed', 503],
    [false, true, 'late_payment_after_end', 408], [true, true, 'late_payment_after_end', 408]]) {
    await assert.rejects(late(twoSided, saved), { code, status });
  }
});

test('a read-only retry sends the withheld commitment CREATE of an ordinary order, as in Phase 0, and only reads for a two-sided one', async () => {
  const { run } = await privateModule(agent, [], source => `
    import { hasCommitmentWork } from './seller-start.mjs';
    export async function run(twoSided, resumed) {
      const session = { jobId: '${JOB}', buyerBundle: { presentedBy: 'buyer' }, agreementHash: 'hash', commitmentPublishAsked: true,
        signatureCommitmentAttempt: true, commitCreatedAt: 1 };
      const sessionFor = () => session, assertBuyer = () => {}, assertRailPin = () => {}, nativeProfile = false, persist = () => {}, now = () => 1;
      ${source.slice(source.indexOf('  const unpaid = payment =>'), source.indexOf('  function enablePurchase('))}
      const twoSidedOrder = () => twoSided, nativeArtifactAnchor = {}, signatureCommitmentReady = null, deliverableProducer = null, hostChecks = null;
      const fixedPriceAgreementLogicalAddress = () => 'address', finalityCommitmentAddress = () => 'commitment', savedAgreementOf = () => null;
      const readBuyerAgreement = async () => ({ agreement: { terms: {} } }), contentHash = () => session.agreementHash, allowWork = async () => {};
      const readFacts = async jobId => ({ saved: true, jobSaved: true, payment: { started: { jobId }, proof: null } });
      const api = { retainsCommitmentWork: () => true }, isOrchestratorVetMode = () => false, COMMITMENT_PATHS = [], durable = null;
      const checkDeliverableBeforeResume = async () => {}, commitmentCreatePass = () => ({}), scheduleCommittedDeliverableDiagnostic = () => {};
      const stop = new Error('TEST the readback'), resumeWithheldCreate = async () => { resumed.push(1); throw stop; };
      const commitFixedPriceAgreement = async () => { throw stop; }, listing = {}, pin = {}, commitmentSession = () => { throw stop; };
      ${rangeRefusal(source)}
      ${source.slice(source.indexOf('  async function commit('), source.indexOf('  async function anchorOnce('))}
      return commit({ jobId: session.jobId }, { readbackOnly: true });
    }
  `);
  for (const [twoSided, sends] of [[false, 1], [true, 0]]) {
    const resumed = [];
    await assert.rejects(run(twoSided, resumed));
    assert.equal(resumed.length, sends);
  }
});
