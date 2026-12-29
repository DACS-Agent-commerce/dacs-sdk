// A purchase needs the Agreement mode. prepare refuses a request without it before anything is read or saved; a stored purchase
// prepared without it is never approved or paid; and a payment already handed to a wallet is only read back. Every test
// runs the public purchase service over the shipped stores on one database file, which some tests close and reopen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { OFFLINE_AGREEMENT_MODE, createPurchaseChallenges, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { approvalBinding } = await import('../src/purchases.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const TERMS_HASH = 'd'.repeat(64), PAYMENT_HASH = 'b'.repeat(64), KEY = 'TEST-stored';
const NONCE_FENCE = 6, NONCE_MOVED = 9;
const PRICE = { amount: '2.5', amountOs: '2500000000' };
const HANDED_OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
const ALREADY_ISSUED = { payload: null, refused: 'native_payment_already_issued' };
const refused = (code) => (error) => error?.code === code;
const openWorld = (t) => retainedLaneWorld(t, standIns, { fileBacked: true });

const listingRequest = (w) => ({ listingId: 'TEST-listing', version: 1, seller: w.seller.claim });
const prepareRequest = (w, extra) => ({ accountId: w.accountId, ...listingRequest(w), walletAddress: w.wallet.address, idempotencyKey: 'TEST-new', ...extra });

// Saves the row of a purchase prepared without the Agreement mode, and for a handed-out status its payment coordinates.
async function storedPurchase(w, status, { key = KEY, expiresAt = new Date(NOW + 1_800_000).toISOString(), protocol } = {}) {
  const { contentHash } = await w.verifier.verify({});
  const terms = { buyer: { accountId: w.accountId, wallet: w.wallet.address }, seller: { claim: w.seller.claim, payee: w.seller.address }, price: PRICE, network: 'testnet', rail: 'demos-native:DEM',
    listing: { listingId: 'TEST-listing', version: 1, contentHash }, domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY }, ...(protocol ? { protocol } : {}) };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: key, request: { ...listingRequest(w), wallet: w.wallet.address }, status, terms, termsHash: TERMS_HASH, expiresAt });
  if (HANDED_OUT.includes(status)) {
    const tuple = { from: w.wallet.address, to: w.seller.address, amountOs: PRICE.amountOs };
    w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: tuple.from, nonceFence: NONCE_FENCE, expectedNonce: NONCE_FENCE + 1, target: tuple.to, amountOs: tuple.amountOs,
      payload: buildNativeTransferPayload({ ...tuple, nonce: NONCE_FENCE + 1, timestamp: NOW, encoding: 'os-string' }) });
  }
  w.chainNonce = NONCE_FENCE;
  return { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}

// The buyer's genuine signature over the stored purchase's approval challenge.
async function signedApproval(w, purchase) {
  const challenges = createPurchaseChallenges({ db: w.db, store: createSqlitePurchaseStore(), origin: 'https://portal.example.invalid', purpose: 'approve-purchase', ttlMs: 300_000, now: () => NOW });
  const { challengeId, message } = await challenges.issue({ purpose: 'approve-purchase', address: w.wallet.address, accountId: w.accountId, binding: approvalBinding(w.operation(purchase)) });
  return { challengeId, signature: w.wallet.signHex(message) };
}

// Counts every statement run on a database, every chain read and every Listing read until the test ends.
function countCalls(t, w) {
  const mocks = ['get', 'all', 'run', 'iterate'].map((name) => t.mock.method(StatementSync.prototype, name));
  mocks.push(t.mock.method(DatabaseSync.prototype, 'exec'), t.mock.method(w.verifier, 'verify'));
  for (const name of Object.keys(w.chain)) if (typeof w.chain[name] === 'function') mocks.push(t.mock.method(w.chain, name));
  return () => mocks.reduce((total, { mock }) => total + mock.callCount(), 0);
}

// Closes the database file and builds new stores and a new service over it when `reopened`.
const reopen = (w, reopened) => (reopened ? w.restart() : w);
const nextPurchase = (w) => w.service.prepare(prepareRequest(w, { idempotencyKey: 'TEST-next', protocol: OFFLINE_AGREEMENT_MODE }));
const outcomeOf = ({ payload, refused: code }) => ({ payload, refused: code });

test('prepare without the Agreement mode refuses agreement_required and runs no database statement, chain read or Listing read', async (t) => {
  const w = await openWorld(t), before = w.rows(), calls = countCalls(t, w);
  await assert.rejects(w.service.prepare(prepareRequest(w)), refused('agreement_required'));
  assert.equal(calls(), 0);
  assert.equal(w.rows(), before, 'no purchase, event or challenge is saved');
});

test('prepare without the Agreement mode refuses agreement_required before it looks up the buyer wallet', async (t) => {
  const w = await openWorld(t), unknownWallet = { walletAddress: w.seller.address };
  await assert.rejects(w.service.prepare(prepareRequest(w, unknownWallet)), refused('agreement_required'));
  await assert.rejects(w.service.prepare(prepareRequest(w, { ...unknownWallet, protocol: OFFLINE_AGREEMENT_MODE })), refused('wallet_not_linked'));
});

test('prepare without the Agreement mode under the idempotency key of a purchase stored without it refuses agreement_required and reads nothing', async (t) => {
  const w = await openWorld(t);
  await storedPurchase(w, 'awaiting_approval');
  const before = w.rows(), calls = countCalls(t, w);
  await assert.rejects(w.service.prepare(prepareRequest(w, { idempotencyKey: KEY })), refused('agreement_required'));
  assert.equal(calls(), 0);
  assert.equal(w.rows(), before);
});

test('prepare with an empty mode never returns the purchase stored without one under the same idempotency key', async (t) => {
  const w = await openWorld(t);
  await storedPurchase(w, 'awaiting_approval');
  for (const protocol of [null, '']) await assert.rejects(w.service.prepare(prepareRequest(w, { idempotencyKey: KEY, protocol })), refused('idempotency_conflict'), String(protocol));
});

test('prepare with an unknown mode refuses invalid_protocol and saves nothing', async (t) => {
  const w = await openWorld(t), before = w.rows();
  for (const protocol of ['TEST-other-mode', null, '']) await assert.rejects(w.service.prepare(prepareRequest(w, { protocol })), refused('invalid_protocol'), String(protocol));
  assert.equal(w.rows(), before);
});

test('prepare without the Agreement mode refuses with the purchase hold and the host stop first', async (t) => {
  const w = await openWorld(t);
  w.stop = true;
  await assert.rejects(w.service.prepare(prepareRequest(w)), refused('writes_stopped'));
  setPurchaseAdmission('held');
  await assert.rejects(w.service.prepare(prepareRequest(w)), refused('profile_not_admitted'));
});

const UNPAID_ACTIONS = [
  ['awaiting_approval', 'issueApprovalChallenge', async (w, purchase) => ({ ...purchase, address: w.wallet.address })],
  ['awaiting_approval', 'approve', async (w, purchase) => ({ ...purchase, ...await signedApproval(w, purchase) })],
  ['awaiting_approval', 'prepareHandoff', async (_w, purchase) => purchase],
  ['approved', 'issueApprovalChallenge', async (w, purchase) => ({ ...purchase, address: w.wallet.address })],
  ['approved', 'approve', async (w, purchase) => ({ ...purchase, ...await signedApproval(w, purchase) })],
  ['approved', 'prepareHandoff', async (_w, purchase) => purchase],
];
for (const reopened of [false, true]) {
  const after = reopened ? ' after the database is reopened' : '';
  for (const [status, action, requestFor] of UNPAID_ACTIONS) {
    test(`${action} refuses a stored ${status} purchase without the Agreement mode with agreement_required, reading no chain and changing no row${after}`, async (t) => {
      const w = await openWorld(t), purchase = await storedPurchase(w, status);
      await reopen(w, reopened);
      const request = await requestFor(w, purchase), before = w.rows();
      const chainReads = Object.keys(w.chain).filter((name) => typeof w.chain[name] === 'function').map((name) => t.mock.method(w.chain, name));
      await assert.rejects(w.service[action](request), refused('agreement_required'));
      assert.equal(chainReads.reduce((total, { mock }) => total + mock.callCount(), 0), 0);
      assert.equal(w.rows(), before, 'purchase, events, coordinates, approvals and challenges are unchanged');
    });
  }

  const chainStates = [['the wallet nonce is unchanged', () => {}], ['the wallet nonce has moved', (w) => { w.chainNonce = NONCE_MOVED; }],
    ['the network fee is over the ceiling', (w) => { w.chain.getTransactionFees = async () => 10n ** 20n; }]];
  for (const [label, arrange] of chainStates) {
    test(`prepareHandoff never returns the payload of a stored payment handoff without the Agreement mode when ${label}${after}`, async (t) => {
      const w = await openWorld(t), purchase = await storedPurchase(w, 'payment_handoff');
      await reopen(w, reopened);
      arrange(w);
      const stored = w.operation(purchase), saved = w.table('write_coordinates');
      for (let call = 1; call <= 3; call++) {
        const answer = await w.service.prepareHandoff(purchase);
        assert.deepEqual(outcomeOf(answer), ALREADY_ISSUED, `call ${call}`);
        assert.equal(answer.operation.status, 'payment_handoff', `call ${call}`);
      }
      assert.deepEqual(w.operation(purchase), stored);
      assert.equal(w.table('write_coordinates'), saved);
    });
  }
}

test('prepareHandoff answers a stored broadcast_reported or payment_uncertain payment without the Agreement mode with no payload and leaves its status', async (t) => {
  for (const status of ['broadcast_reported', 'payment_uncertain']) {
    const w = await openWorld(t), purchase = await storedPurchase(w, status);
    assert.deepEqual(outcomeOf(await w.service.prepareHandoff(purchase)), ALREADY_ISSUED, status);
    assert.equal(w.operation(purchase).status, status);
  }
});

// The node reports the handed-out payment as included under PAYMENT_HASH.
function paymentLands(w, purchase) {
  const coords = w.coordinates.get(purchase.operationId);
  const body = { hash: PAYMENT_HASH, status: 'confirmed', blockNumber: 7, content: transferContent(coords) };
  const observation = withTransaction({ status: 'included', execution: 'executed', nonce: coords.expectedNonce,
    txHash: PAYMENT_HASH, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7 }, body);
  w.node.answer(PAYMENT_HASH, { observation, body });
}
const REPORTS = [
  ['reportWalletResult', (w, purchase) => w.service.reportWalletResult({ ...purchase, txHash: PAYMENT_HASH })],
  ['verifyDeal', (w, purchase) => w.service.verifyDeal({ accountId: w.accountId, operationId: purchase.operationId, txHash: PAYMENT_HASH })],
];
for (const [name, report] of REPORTS) {
  test(`${name} with the hash of a handed-out payment without the Agreement mode settles that purchase once`, async (t) => {
    const w = await openWorld(t), purchase = await storedPurchase(w, 'payment_handoff');
    await w.service.prepareHandoff(purchase);
    paymentLands(w, purchase);
    assert.equal((await report(w, purchase)).operation.status, 'settled_verified');
    await report(w, purchase);
    assert.equal(w.history(purchase).filter(({ type }) => type === 'settled_verified').length, 1);
    assert.equal(JSON.parse(w.table('wallet_nonce_consumptions')).length, 1);
  });
}

test('a wallet error reported for a handed-out payment without the Agreement mode leaves it locked: no payload, and the wallet\'s next purchase is refused', async (t) => {
  const w = await openWorld(t), purchase = await storedPurchase(w, 'payment_handoff');
  await w.reportWalletError(purchase);
  assert.equal(w.operation(purchase).status, 'payment_handoff');
  assert.deepEqual(outcomeOf(await w.service.prepareHandoff(purchase)), ALREADY_ISSUED);
  await assert.rejects(nextPurchase(w), refused('unresolved_payment'));
});

test('a stored purchase without the Agreement mode that was never handed out is cancelled', async (t) => {
  for (const status of ['awaiting_approval', 'approved']) {
    const w = await openWorld(t), purchase = await storedPurchase(w, status);
    const result = await w.service.cancel({ accountId: w.accountId, operationId: purchase.operationId });
    assert.deepEqual([result.cancelled, w.operation(purchase).status], [true, 'cancelled'], status);
  }
});

test('a stored purchase without the Agreement mode expires once its approval window has passed', async (t) => {
  const w = await openWorld(t), purchase = await storedPurchase(w, 'awaiting_approval', { expiresAt: new Date(NOW).toISOString() });
  assert.equal(w.service.portalOperation(purchase.operationId, purchase.token).status, 'expired');
  assert.equal(w.operation(purchase).status, 'expired');
});

test('an Agreement purchase without a configured payment keeps the refusal agreement_payment_held for approval and handout', async (t) => {
  const w = await openWorld(t);
  const purchase = await storedPurchase(w, 'approved', { protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1' } });
  const before = w.rows();
  for (const [action, request] of [['issueApprovalChallenge', { address: w.wallet.address }], ['approve', { challengeId: 'TEST-challenge', signature: 'TEST-signature' }], ['prepareHandoff', {}]]) {
    await assert.rejects(w.service[action]({ ...purchase, ...request }), refused('agreement_payment_held'), action);
  }
  assert.equal(w.rows(), before);
});

test('a native Agreement purchase is approved and handed out once, and a second handout is refused, also after the database is reopened', async (t) => {
  const w = await openWorld(t), purchase = await w.handOff('TEST-native');
  const request = { operationId: purchase.operationId, token: purchase.token };
  assert.deepEqual(outcomeOf(await w.service.prepareHandoff(request)), ALREADY_ISSUED);
  await w.restart();
  assert.deepEqual(outcomeOf(await w.service.prepareHandoff(request)), ALREADY_ISSUED);
  assert.equal(w.history(purchase).filter(({ type }) => type === 'payment_handoff').length, 1);
});
