import { confirmedBody } from './helpers/transfer-answers.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPayDemSellerObserver } from '@kynesyslabs/dacs/seller';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// These cases run with purchase actions held, set through the test seam, whatever the shipped constant says.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');
const { createPublicPurchaseService } = await import('../src/purchases.mjs');
const { createDeliveryDeadlineWatch } = await import('../src/dacs/delivery-deadline-watch.mjs');
const { PURCHASE_STATE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createDemosChainReader, OS_INTEGER } = await import('../src/dacs/chain.mjs');
const { createPurchaseService, BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');

const { contentHash, generateCanonicalJobId } = await import('@kynesyslabs/dacs');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { binding: { profile: wireProfile } } = await bindFixture();
const CHAIN = wireProfile.chainIdentity;
const HASH = '1'.repeat(64), WALLET = '0x' + 'a'.repeat(64), PAYEE = '0x' + '7'.repeat(64);
const INCLUDED = { status: 'included', txHash: HASH, payer: WALLET, payee: PAYEE, amountOs: '2500000000', blockNumber: 10 };
// What a purchase keeps of it: also that the transfer ran, and the account number its body used.
const PROJECTED = { ...INCLUDED, execution: 'executed', nonce: 7 };
function world(t, observation, { native = false, handoff = false, payment = INCLUDED, config = {}, observer = 'TEST-host-reader', buyerRefusal = null, buyerAccess = null, signingAddress = payment.payer, publicApi = false, now = () => 1700000000000 } = {}) {
  const db = openDatabase(':memory:'), store = createSqlitePurchaseStore();
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now }), coordinates = createCoordinateStore({ db, now });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(now()).toISOString());
  let bodyReads = 0;
  let body;
  const chain = { network: 'testnet', rpcOrigin: 'https://rpc.invalid', pinnedIdentity: CHAIN, evidenceMode: native ? 'public-chain-read' : 'TEST-host', observer,
    networkIdentity: async () => ({ identity: CHAIN, mode: 'public-chain-read' }),
    observeTransfer: async () => {
      if (!observation || typeof observation !== 'object') return observation;
      const fields = Object.getOwnPropertyDescriptors(observation);
      if (fields.status?.value !== 'included') return observation;
      // Preserve accessor and extension descriptors without reading them.
      const seen = Object.defineProperties({ execution: 'executed', nonce: 7 }, fields);
      const values = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
      body = confirmedBody(values, 7, signingAddress);
      return withTransaction(seen, body);
    },
    getTransaction: async () => { bodyReads++; return body; } };
  if (publicApi) chain.observePassiveTransfer = (...args) => chain.observeTransfer(...args);
  const jobId = generateCanonicalJobId();
  const terms = { buyer: { wallet: payment.payer }, seller: { payee: PAYEE }, price: { amountOs: INCLUDED.amountOs, amount: '2.5' },
    network: 'testnet', rail: 'demos-native:DEM', listing: { listingId: 'TEST-listing', version: 1, contentHash: CHAIN },
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN },
    protocol: { jobId, wireProfile, ...(native ? { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
      nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' } : {}) } };
  const op = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: handoff ? 'payment_handoff' : 'broadcast_reported',
    jobId, terms, termsHash: contentHash(terms), state: { protocol: { stage: 'committed' } }, expiresAt: new Date(now() + 3600000).toISOString() }).operation;
  coordinates.save({ operationId: op.id, kind: 'native-dem-transfer', network: 'testnet', from: payment.payer, nonceFence: 6, expectedNonce: 7,
    target: PAYEE, amountOs: INCLUDED.amountOs, payload: {} });
  if (!handoff) coordinates.reportHash(op.id, payment.txHash);
  const protocol = native || buyerRefusal || buyerAccess ? createProtocolPurchases({ db, ops, coordinates, store,
    buyerAccess: buyerRefusal ? { assertWallet() { throw buyerRefusal; } } : buyerAccess }) : null;
  const purchases = (publicApi ? createPublicPurchaseService : createPurchaseService)({ db, ops, coordinates, config, chain, protocol, store, now, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
  return { db, chain, protocol, coordinates, op, ops, purchases, fixReader() { observation = { ...payment }; },
    bodyReads: () => bodyReads, snapshot: () => JSON.stringify(db.prepare('SELECT * FROM sqlite_master ORDER BY name').all().filter(r => r.type === 'table').map(r => [r.name, db.prepare(`SELECT * FROM "${r.name}" ORDER BY rowid`).all()])),
    consumed: () => db.prepare('SELECT count(*) n FROM wallet_nonce_consumptions').get().n,
    verify: () => purchases.verifyDeal({ accountId: op.accountId, operationId: op.id, token: ops.handoffTokenFor(op.id) }) };
}

function assertRetryable(w, result) {
  assert.equal(result.verification.outcome, 'invalid_observation');
  assert.equal(result.operation.status, 'broadcast_reported');
  assert.equal(w.coordinates.get(w.op.id).reportedTxHash, HASH);
  assert.ok(!w.coordinates.get(w.op.id).verifiedAt);
  assert.equal(w.consumed(), 0);
  assert.equal(w.bodyReads(), 0);
  assert.doesNotThrow(() => JSON.stringify(result));
}

const WRONG_AMOUNT = { ...INCLUDED, amountOs: '1' };
const blocksWallet = w => w.coordinates.unresolvedForSender(WALLET, '', BLOCKS_PURCHASE).some(pending => pending.operationId === w.op.id);

const PAYMENT_HASH = '2'.repeat(64);
const reportedAgain = w => w.purchases.verifyDeal({ accountId: w.op.accountId, operationId: w.op.id, txHash: HASH });

const rejectionCases = [
  ['null', null, 'chain reader failed'], ['undefined', undefined, 'chain reader failed'],
  ['string', 'TEST-reader-failed', 'TEST-reader-failed'],
  ['long Error', new Error('TEST-long-'.repeat(100)), 'TEST-long-'.repeat(100).slice(0, 240)],
  ['null prototype', Object.create(null), 'chain reader failed'],
  ['message getter', Object.defineProperty({}, 'message', { get() { assert.fail('message getter called'); } }), 'chain reader failed'],
  ['empty string', '', 'chain reader failed'], ['empty Error', new Error(''), 'chain reader failed'],
  ['blank string', ' \n\t', 'chain reader failed'], ['padded Error', new Error(' TEST-reader-down '), ' TEST-reader-down '],
  ['blank within the cap', ' '.repeat(240) + 'TEST-past-the-cap', 'chain reader failed'],
];

const DIAGNOSTIC_TIME = 1700000000000;
// Keep capability wall time aligned with valid provisioning, independently of
// the service clock that refusal tests change after creating the saved rows.
function diagnosticWorld(t, observation, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: DIAGNOSTIC_TIME });
  return world(t, observation, options);
}


const { buyer, signText, signedWrite, walletContent, emptyWalletChecks, NO_PAYMENT_REQUEST, HANDED_TO_WALLET } = await import('./helpers/unpaid-world.mjs');


test('a different amount keeps the wallet blocked with the account setting', async t => {
  const w = world(t, WRONG_AMOUNT, { config: { nonceSlotProof: 'account' } });
  Object.assign(w.chain, { signTransaction: t.mock.fn(), broadcastTransaction: t.mock.fn() });
  const result = await w.verify();
  assert.equal(result.verification.outcome, 'mismatch_unproven');
  assert.deepEqual(result.verification.mismatches, ['amount differs from the approved price']);
  assert.equal(result.operation.status, 'payment_uncertain');
  assert.equal(blocksWallet(w), true);
  assert.equal(w.coordinates.get(w.op.id).verifiedAt, null);
  assert.deepEqual([w.chain.signTransaction.mock.callCount(), w.chain.broadcastTransaction.mock.callCount()], [0, 0]);
});

test('closed buyer access keeps an elapsed purchase without coordinates open unless absence of handoff is proven', async t => {
  const refusal = Object.assign(new Error('TEST-closed'), { code: 'buyer_access_closed' });
  const w = diagnosticWorld(t, INCLUDED, { publicApi: true, buyerRefusal: refusal, approval: { status: 'awaiting_approval', expiresAt: 0 } });
  for (const [status, paymentRequest] of [['awaiting_approval', undefined], ['awaiting_approval', HANDED_TO_WALLET], ['payment_handoff', HANDED_TO_WALLET]]) {
    w.db.prepare('UPDATE operations SET status=?, state=? WHERE id=?').run(status, JSON.stringify({ protocol: { paymentRequest } }), w.op.id);
    const before = w.snapshot();
    await assert.rejects(w.verify(), error => error === refusal);
    assert.equal(w.snapshot(), before);
  }
});

for (const status of ['awaiting_approval', 'agreement_pending', 'approved', 'settled_verified']) {
  test(`public portal/status project the approval window for ${status}`, t => {
    const w = diagnosticWorld(t, INCLUDED, { publicApi: true });
    const expiresAt = new Date(['approved', 'settled_verified'].includes(status) ? 0 : Date.now() + 3600000).toISOString();
    w.db.prepare('UPDATE operations SET status=?, expires_at=? WHERE id=?').run(status, expiresAt, w.op.id);
    const before = w.ops.get(w.op.accountId, w.op.id);
    const expected = before;
    assert.deepEqual(w.purchases.portalOperation(w.op.id, w.ops.handoffTokenFor(w.op.id)), expected);
    assert.deepEqual(w.purchases.status(w.op.accountId, w.op.id, w.ops.handoffTokenFor(w.op.id)).operation, expected);
    assert.deepEqual(w.ops.get(w.op.accountId, w.op.id), before);
  });
}
