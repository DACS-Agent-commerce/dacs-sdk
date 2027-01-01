// Part 2: delivery acceptance by the seller's signed payment and delivery records
// (every condition checked, one refusal per missing/contradicting condition, duplicate hash
// across two purchases refused, finalDeliveryProblem unchanged, wallet stays held, first
// payment landing afterwards shows both hashes, and SIGKILL restart keeps the same answer).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalSellerSettlementId, contentHash, generateCanonicalJobId, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { deliverableAddress, deliveryEvidenceAddress } from '../src/dacs/purchase-protocol.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { createSqlitePurchaseStore } from '../src/index.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { finalDeliveryProblem } from '../src/dacs/seller-session-lifecycle.mjs';
import { alternateHashUsedElsewhere, alternatePaymentMessage, readAlternateDeliveryRecords, validateAlternateSellerAnswer } from '../src/dacs/alternate-payment.mjs';

const CHILD = fileURLToPath(new URL('./fixtures/alternate-delivery-child.mjs', import.meta.url));
const NOW = 1_760_000_000_000;
const NETWORK = 'testnet';
const CHAIN_ID = 'c'.repeat(64);
const ALT_HASH = sha256Hex('TEST-alt-payment');
const FIRST_HASH = sha256Hex('TEST-first-payment');
const OTHER_HASH = sha256Hex('TEST-other-purchase-payment');
const SELLER = 'did:demos:agent:' + '2'.repeat(64);
const BUYER = 'did:demos:agent:' + '1'.repeat(64);
const BUYER_WALLET = '0x' + '1'.repeat(64);
const SELLER_PAYEE = '0x' + '2'.repeat(64);
const RAIL = 'demos-native:DEM';
const PHASE = 2;
const DELIVERABLE_HASH = sha256Hex('TEST-deliverable');
const EVIDENCE_HASH = sha256Hex('TEST-delivery-evidence');

function makeFixture(t, { dbPath = ':memory:', existing = false } = {}) {
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  if (!existing) db.exec(PURCHASE_STATE_SCHEMA);
  t.after(() => db.close());
  const store = createSqlitePurchaseStore();
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now: () => NOW });
  const coordinates = createCoordinateStore({ db, now: () => NOW });
  const accountId = 'TEST-acct';
  if (!existing) {
    db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'TEST-iss', 'TEST-sub', new Date(NOW).toISOString());
  }
  const jobId = generateCanonicalJobId();
  const evidenceAddress = paymentEvidenceAddress(jobId, RAIL, PHASE);
  const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash: ALT_HASH });
  const agreement = { jobId, terms: { deadline: NOW + 3_600_000 } };
  const listing = { listingId: 'TEST-listing', listingVersion: 1 };
  const terms = {
    buyer: { accountId, wallet: BUYER_WALLET },
    seller: { claim: SELLER, payee: SELLER_PAYEE },
    price: { amount: '2.5', amountOs: '2500000000' },
    network: NETWORK,
    rail: RAIL,
    listing: { listingId: 'TEST-listing', version: 1, contentHash: contentHash(listing) },
    domain: { network: NETWORK, rail: RAIL, mode: 'public-chain-read', chainIdentity: CHAIN_ID },
    protocol: { jobId },
  };
  const baseState = {
    alternatePayment: { txHash: ALT_HASH, blockNumber: 9, signerDiffers: true, observedAt: new Date(NOW).toISOString(), eligible: true },
    protocol: {
      stage: 'seller-committed',
      agreement: { artifact: agreement, hash: contentHash(agreement) },
      listing,
      commitment: { committedAt: NOW - 10_000 },
      chainReadback: {},
    },
  };
  const createPurchase = (key, { status = 'payment_uncertain', state = baseState, opJobId = jobId, opTerms = terms } = {}) => {
    const { operation } = ops.createIdempotent({
      accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status,
      terms: opTerms, termsHash: contentHash(opTerms), state, expiresAt: new Date(NOW + 3_600_000).toISOString(), jobId: opJobId,
    });
    return operation;
  };
  const validAnswer = (over = {}) => ({
    status: 'payment-evidenced',
    jobId,
    settlementId,
    evidenceAddress,
    signedProjection: { hash: sha256Hex('TEST-pay-ev-create'), content: { from: SELLER_PAYEE } },
    delivery: { status: 'delivered', logicalAddress: deliverableAddress(jobId), contentHash: DELIVERABLE_HASH, evidenceHash: EVIDENCE_HASH, fulfilmentId: 'TEST-fulfil-1' },
    ...over,
  });
  const validRead = (over = {}) => ({
    disposition: 'present',
    artifact: { jobId, paymentTxRefs: [{ kind: 'demos', txHash: ALT_HASH, blockNumber: 9 }] },
    ref: { anchor: { kind: 'storage-program', locator: evidenceAddress }, contentHash: sha256Hex('TEST-pay-ev') },
    receipt: { writer: SELLER, logicalAddress: evidenceAddress, blockRef: { height: '9', timestamp: NOW } },
    ...over,
  });
  const validDelivered = (over = {}) => ({
    disposition: 'present',
    delivery: {
      status: 'delivered',
      fulfilmentId: 'TEST-fulfil-1',
      deliverableRef: { anchor: { kind: 'storage-program', locator: deliverableAddress(jobId) }, contentHash: DELIVERABLE_HASH },
      anchorReceipt: { writer: SELLER, contentHash: DELIVERABLE_HASH },
      evidenceRef: { anchor: { kind: 'storage-program', locator: deliveryEvidenceAddress(jobId) }, contentHash: EVIDENCE_HASH },
      evidenceReceipt: { writer: SELLER, contentHash: EVIDENCE_HASH },
      evidenceHash: EVIDENCE_HASH,
      payloadHash: DELIVERABLE_HASH,
      deliveredAt: NOW,
      substrate: 'source-native-one-node-delivery',
      report: { jobId, settlementId, body: 'TEST-goods' },
      ...over,
    },
  });
  const makeDeps = (operation, overrides = {}) => {
    const calls = { submit: 0, readEvidence: 0, readDelivery: 0, verifyAgreement: 0 };
    const deps = {
      db,
      ops,
      transaction: store.transaction,
      operation,
      alternate: operation.state.alternatePayment,
      sourceCapability: { pins: { network: NETWORK, chainIdentity: CHAIN_ID } },
      nativeEvidence: {
        readEvidence: async () => { calls.readEvidence++; return validRead(); },
      },
      nativeDemDelivery: { source: 'TEST-delivery' },
      chainReadback: { source: 'TEST-chain-readback' },
      anchors: {},
      sellerFor: () => ({
        submitPayment: async () => { calls.submit++; return validAnswer(); },
      }),
      buyerClaim: () => BUYER,
      verifyAgreement: async () => { calls.verifyAgreement++; },
      agreementTerms: () => ({ rail: RAIL, paymentPhaseIndex: PHASE }),
      paymentEvidenceAddress,
      nativeEvidenceSource: 'TEST-native-evidence',
      readDemDeliveryReady: async () => { calls.readDelivery++; return validDelivered(); },
      signedCreateFor: () => undefined,
      plainJson: (v) => JSON.parse(JSON.stringify(v)),
      ...overrides,
    };
    return { deps, calls };
  };
  return { db, store, ops, coordinates, accountId, jobId, evidenceAddress, settlementId, terms, baseState, createPurchase, validAnswer, validRead, validDelivered, makeDeps };
}

test('delivery is accepted when every condition holds, keeps payment_uncertain, keeps finalDeliveryProblem unchanged, and shows required message', async (t) => {
  const f = makeFixture(t);
  const op = f.createPurchase('TEST-accept');
  const { deps, calls } = f.makeDeps(op);

  const next = await readAlternateDeliveryRecords(deps);
  assert.deepEqual(calls, { submit: 1, readEvidence: 1, readDelivery: 1, verifyAgreement: 1 });
  assert.equal(next.status, 'payment_uncertain');
  assert.equal(next.state.alternatePayment.txHash, ALT_HASH);
  assert.equal(next.state.alternatePayment.delivery.status, 'delivered');
  assert.deepEqual(next.state.alternatePayment.delivery.report, { jobId: f.jobId, settlementId: f.settlementId, body: 'TEST-goods' });
  assert.equal(finalDeliveryProblem(next), 'delivery is not final');

  const msg = alternatePaymentMessage(next);
  assert.match(msg, new RegExp(`delivered, paid by transaction ${ALT_HASH}, which was not the payment approved here`));
  assert.match(msg, /signed by another key/);
  assert.match(msg, /wallet stays held/);
  assert.match(msg, /nothing new is paid or signed/i);

  // Calling again does not re-ask the seller or save twice.
  const again = await readAlternateDeliveryRecords({ ...deps, operation: next, alternate: next.state.alternatePayment });
  assert.equal(calls.submit, 1);
  assert.equal(again.updatedAt, next.updatedAt);

  // First (approved) payment landing afterwards keeps the delivered alternate record and shows both hashes.
  const settled = f.ops.transition(next.id, next.status, 'settled_verified', {
    state: { protocol: { ...next.state.protocol, transfer: { txHash: FIRST_HASH, blockNumber: 12 } } },
    data: { txHash: FIRST_HASH, blockNumber: 12 },
  });
  const bothMsg = alternatePaymentMessage(settled, FIRST_HASH);
  assert.match(bothMsg, /Both payments landed/);
  assert.match(bothMsg, new RegExp(FIRST_HASH));
  assert.match(bothMsg, new RegExp(ALT_HASH));
  assert.equal(settled.state.alternatePayment.delivery.status, 'delivered');
});

test('one refusal per missing or contradicting condition keeps held', async (t) => {
  const cases = [
    ['not eligible (wrong amount/payee)', (f, op) => ({ alternate: { ...op.state.alternatePayment, eligible: false } })],
    ['wrong network', () => ({ sourceCapability: { pins: { network: 'mainnet', chainIdentity: CHAIN_ID } } })],
    ['wrong chain identity', () => ({ sourceCapability: { pins: { network: NETWORK, chainIdentity: 'd'.repeat(64) } } })],
    ['no seller record (held)', () => ({ sellerFor: () => ({ submitPayment: async () => ({ status: 'held', reason: 'payment_evidence_pending' }) }) })],
    ['seller read throws', () => ({ sellerFor: () => ({ submitPayment: async () => { throw new Error('TEST-down'); } }) })],
    ['seller answer names another settlement hash', (f) => ({ sellerFor: () => ({ submitPayment: async () => f.validAnswer({ settlementId: canonicalSellerSettlementId({ kind: 'demos', txHash: OTHER_HASH }) }) }) })],
    ['seller answer names another job', (f) => ({ sellerFor: () => ({ submitPayment: async () => f.validAnswer({ jobId: generateCanonicalJobId() }) }) })],
    ['seller answer names another evidence address', (f) => ({ sellerFor: () => ({ submitPayment: async () => f.validAnswer({ evidenceAddress: 'dacs4:payment:other' }) }) })],
    ['seller answer has no delivery pointer', (f) => ({ sellerFor: () => ({ submitPayment: async () => f.validAnswer({ delivery: { status: 'pending' } }) }) })],
    ['agreement verify fails', () => ({ verifyAgreement: async () => { throw new Error('TEST-agreement-invalid'); } })],
    ['payment evidence not present', () => ({ nativeEvidence: { readEvidence: async () => ({ disposition: 'indeterminate', reason: 'TEST-missing' }) } })],
    ['payment evidence names another job', (f) => ({ nativeEvidence: { readEvidence: async () => f.validRead({ artifact: { jobId: generateCanonicalJobId() } }) } })],
    ['payment evidence at wrong locator', (f) => ({ nativeEvidence: { readEvidence: async () => f.validRead({ ref: { anchor: { kind: 'storage-program', locator: 'dacs4:wrong' }, contentHash: sha256Hex('TEST-x') } }) } })],
    ['deliverable read rejected', () => ({ readDemDeliveryReady: async () => ({ disposition: 'rejected', reason: 'TEST-bad-deliverable' }) })],
    ['delivery evidence still pending (delivery-ready with hold)', (f) => ({ readDemDeliveryReady: async () => f.validDelivered({ status: 'delivery-ready', evidenceHold: { status: 'pending' }, evidenceRef: undefined }) })],
    ['missing delivery evidenceRef', (f) => ({ readDemDeliveryReady: async () => f.validDelivered({ evidenceRef: undefined }) })],
  ];

  for (const [label, override] of cases) {
    const f = makeFixture(t);
    const op = f.createPurchase(`TEST-refuse-${label}`);
    const { deps } = f.makeDeps(op, override(f, op));
    const result = await readAlternateDeliveryRecords(deps);
    assert.equal(result.status, 'payment_uncertain', label);
    assert.equal(result.state.alternatePayment.delivery, undefined, label);
    assert.equal(alternatePaymentMessage(result).includes('delivered,'), false, label);
  }
});

test('one hash shared by two purchases is refused for both', async (t) => {
  const f = makeFixture(t);
  const p1 = f.createPurchase('TEST-share-1');
  const otherJob = generateCanonicalJobId();
  const otherTerms = { ...f.terms, protocol: { jobId: otherJob } };
  const p2 = f.createPurchase('TEST-share-2', { opJobId: otherJob, opTerms: otherTerms });

  assert.equal(alternateHashUsedElsewhere({ db: f.db, operationId: p1.id, txHash: ALT_HASH }), true);
  assert.equal(alternateHashUsedElsewhere({ db: f.db, operationId: p2.id, txHash: ALT_HASH }), true);

  const r1 = await readAlternateDeliveryRecords(f.makeDeps(p1).deps);
  const r2 = await readAlternateDeliveryRecords(f.makeDeps(p2).deps);
  assert.equal(r1.state.alternatePayment.delivery, undefined);
  assert.equal(r2.state.alternatePayment.delivery, undefined);
});

test('hash recorded in another purchase reported_tx_hash refuses delivery', async (t) => {
  const f = makeFixture(t);
  const p1 = f.createPurchase('TEST-other-coord-1');
  const otherJob = generateCanonicalJobId();
  const p2 = f.createPurchase('TEST-other-coord-2', {
    opJobId: otherJob,
    opTerms: { ...f.terms, protocol: { jobId: otherJob } },
    state: { protocol: { stage: 'seller-committed' } },
  });
  f.coordinates.save({ operationId: p2.id, kind: 'dem-transfer', network: NETWORK, from: BUYER_WALLET, nonceFence: 6, expectedNonce: 7, target: SELLER_PAYEE, amountOs: '2500000000', payload: { content: {} } });
  f.coordinates.reportHash(p2.id, ALT_HASH);

  const res = await readAlternateDeliveryRecords(f.makeDeps(p1).deps);
  assert.equal(res.state.alternatePayment.delivery, undefined);
});

test('validateAlternateSellerAnswer checks exact binding', () => {
  const jobId = generateCanonicalJobId();
  const evAddr = paymentEvidenceAddress(jobId, RAIL, PHASE);
  const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash: ALT_HASH });
  assert.equal(validateAlternateSellerAnswer({
    answer: { status: 'payment-evidenced', jobId, settlementId, evidenceAddress: evAddr, delivery: { status: 'delivered' } },
    jobId, txHash: ALT_HASH, evidenceAddress: evAddr,
  }), true);
  assert.equal(validateAlternateSellerAnswer({
    answer: { status: 'payment-evidenced', jobId, settlementId: canonicalSellerSettlementId({ kind: 'demos', txHash: FIRST_HASH }), evidenceAddress: evAddr, delivery: { status: 'delivered' } },
    jobId, txHash: ALT_HASH, evidenceAddress: evAddr,
  }), false);
});

test('delivered alternate record survives real SIGKILL child process and restart with same answer and nothing twice', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'alt-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'purchases.sqlite');
  const f = makeFixture(t, { dbPath });
  const op = f.createPurchase('TEST-kill-delivery');

  const child = spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({
    dbPath,
    accountId: f.accountId,
    operationId: op.id,
    jobId: f.jobId,
    txHash: ALT_HASH,
    evidenceAddress: f.evidenceAddress,
    settlementId: f.settlementId,
    deliverableHash: DELIVERABLE_HASH,
    evidenceHash: EVIDENCE_HASH,
    network: NETWORK,
    chainId: CHAIN_ID,
    seller: SELLER,
    buyer: BUYER,
    rail: RAIL,
    phase: PHASE,
    now: NOW,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);

  const reopened = f.ops.get(f.accountId, op.id);
  assert.equal(reopened.status, 'payment_uncertain');
  assert.equal(reopened.state.alternatePayment.delivery.status, 'delivered');
  assert.equal(reopened.state.alternatePayment.delivery.report.body, 'TEST-goods');
  assert.equal(finalDeliveryProblem(reopened), 'delivery is not final');
  assert.match(alternatePaymentMessage(reopened), new RegExp(`delivered, paid by transaction ${ALT_HASH}, which was not the payment approved here`));
  const events = f.ops.history(op.id).filter((e) => e.type === 'alternate_payment_delivered');
  assert.equal(events.length, 1);

  // Running again after restart does not call seller or append another event.
  const { deps, calls } = f.makeDeps(reopened);
  await readAlternateDeliveryRecords(deps);
  assert.equal(calls.submit, 0);
  assert.equal(f.ops.history(op.id).filter((e) => e.type === 'alternate_payment_delivered').length, 1);
});
