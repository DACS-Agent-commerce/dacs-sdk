const A = 'a1'.repeat(32), B = 'b2'.repeat(32), C = 'c3'.repeat(32);
// A wrong or unfinished payment never counts as paid. Each purchase goes through the real approval, handoff and one-time
// wallet guard, and is read back by the shipped chain reader. Only the node, the seller endpoint and the listing and
// commitment readbacks are stand-ins (helpers/retained-native-lane-world-two-sided.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { signedTransfer, walletPaymentContent } from './helpers/signed-transfer.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { createSqlitePurchaseStore, createLocalPurchaseAccount } = await import('../src/index.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');

const UNKNOWN = 'b2'.repeat(32), OTHER = `0x${'d4'.repeat(32)}`;
const code = (expected) => (error) => error?.code === expected;
const verify = (w, p, txHash, service = w.service) => service.verifyDeal({ accountId: p.accountId ?? w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
const saved = (w, p) => w.coordinates.get(p.operationId);
const consumedHashes = (w) => w.db.prepare('SELECT tx_hash FROM wallet_nonce_consumptions').all().map((row) => row.tx_hash);

// When sent, the journal and the node share the wallet's signed payment.
async function handedOff(t, { sent } = {}) {
  const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-payment');
  if (!sent) return { w, p };
  const payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  return { w, p, payment };
}

// The node holds the purchase's payment as executed, with `change` made to it in every answer from read number
// `from` on. The chain reader reads it first, the service itself second.
function nodeHolds(w, p, signed, change = () => {}, from = 1) {
  w.node.set(p, signed);
  const transaction = w.native.transaction;
  let reads = 0;
  const get = () => { const answer = structuredClone(transaction); if (++reads >= from) change(answer); return answer; };
  const set = (value) => Object.defineProperty(w.native, 'transaction', { configurable: true, enumerable: true, writable: true, value });
  Object.defineProperty(w.native, 'transaction', { configurable: true, enumerable: true, get, set });
  return signed.hash;
}

const prepareNext = (w) => w.service.prepare({ accountId: w.accountId, listingId: 'TEST-listing', version: 1, seller: w.seller.claim, idempotencyKey: 'TEST-next', protocol: 'dacs-sr2-wallet-agreement' });

// The purchase is not paid: nothing is verified, the buyer is shown no payment, nothing was sent for it, and this purchase
// keeps the wallet from starting another.
async function assertUnpaid(w, p, status) {
  assert.equal(w.operation(p).status, status);
  assert.equal(saved(w, p).verifiedAt, null);
  assert.equal(Object.hasOwn(w.protocolStatus(p), 'payment'), false);
  assert.equal(w.sends(), 0);
  await assert.rejects(prepareNext(w), (error) => error.code === 'unresolved_payment' && error.details.operationId === p.operationId);
}

function assertPaid(w, p, { operation, verification }, hash, source) {
  assert.equal(verification.outcome, 'verified');
  assert.equal(operation.status, 'settled_verified');
  assert.ok(saved(w, p).verifiedAt);
  assert.deepEqual(w.protocolStatus(p).payment, w.receiptsFor(p, hash, source).payment);
  assert.deepEqual(consumedHashes(w), [hash]);
  assert.equal(w.sends(), 0);
}

function transfer(w, p, change, signer = w.wallet) {
  const prepared = { ...saved(w, p).payload.content, from: signer.address, ...change };
  prepared.data = ['native', { nativeOperation: 'send', args: [prepared.to, prepared.amount] }];
  return signedTransfer(walletPaymentContent(prepared), signer);
}

const WRONG_TRANSFERS = [
  ['to another payee', { to: OTHER }, 'payee is not the listing seller'],
  ['of another amount', { amount: '1' }, 'amount differs from the approved price'],
];

function accountService(w) {
  return createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol: w.compose({ withStop: false }).protocol,
    store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, config: { nonceSlotProof: 'account' }, now: () => NOW });
}

// A second account in the same state file, with its own wallet and a handed-off payment that differs only in the payer.
function otherAccount(w, p) {
  const wallet = createEphemeralWallet().address, buyer = w.operation(p);
  const { accountId } = createLocalPurchaseAccount({ db: w.db, store: createSqlitePurchaseStore(), wallet, now: () => NOW });
  const { operation } = w.ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'TEST-other-account', request: {}, status: 'payment_handoff',
    terms: { ...buyer.terms, buyer: { accountId, wallet } }, termsHash: 'e'.repeat(64), state: buyer.state, expiresAt: buyer.expiresAt });
  w.coordinates.save({ ...saved(w, p), operationId: operation.id, from: wallet });
  return { accountId, operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}



const payTo = (address) => (tx) => { tx.content.to = address; tx.content.data[1].args[0] = address; };


for (const [name, change, mismatch] of WRONG_TRANSFERS) {
  test(`a transfer ${name} is not the payment, and neither is a second one reported in its place`, async (t) => {
    const { w, p } = await handedOff(t);
    for (const hash of [A, B]) {
      if (hash === B) {
        await assert.rejects(verify(w, p, hash), code('hash_conflict'));
        await assertUnpaid(w, p, 'payment_uncertain');
        continue;
      }
      nodeHolds(w, p, hash, change);
      const { verification } = await verify(w, p, hash);
      assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', [mismatch]]);
      await assertUnpaid(w, p, 'payment_uncertain');
    }
  });

  test(`with the account setting, a transfer ${name} leaves the purchase held and no other hash can be swapped in`, async (t) => {
    const { w, p } = await handedOff(t);
    const signer = t.mock.method(w.wallet, 'signHex');
    const service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol: w.compose({ withStop: false }).protocol,
      store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, config: { nonceSlotProof: 'account' }, now: () => NOW });
    nodeHolds(w, p, A, change);
    const { verification } = await verify(w, p, A, service);
    assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', [mismatch]]);
    await assertUnpaid(w, p, 'payment_uncertain');
    assert.equal(signer.mock.callCount(), 0);
    nodeHolds(w, p, B);
    await assert.rejects(verify(w, p, B, service), code('hash_conflict'));
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.deepEqual([saved(w, p).reportedTxHash, saved(w, p).verifiedAt], [null, null]);
    assert.equal(w.sends(), 0);
    assert.equal(signer.mock.callCount(), 0);
  });
}

test('a second hash requires the saved signed transaction even after an unavailable read', async t => {
  const { w, p } = await handedOff(t);
  nodeHolds(w, p, A);
  w.native.statusAnswer = null;
  assert.equal((await verify(w, p, A)).verification.outcome, 'chain_unavailable');
  for (const hash of [B, C]) {
    nodeHolds(w, p, hash, (tx) => { tx.content.type = 'storageProgram'; });
    await assert.rejects(verify(w, p, hash), code('hash_conflict'));
    assert.equal(saved(w, p).reportedTxHash, A);
    await assertUnpaid(w, p, 'broadcast_reported');
  }
  assert.deepEqual(w.history(p).filter(event => event.type === 'reported_hash_replaced'), []);
});

test('only the saved signed payment settles a mismatched report across restarts', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.issue('TEST-payment');
  const { hash } = await w.sendRecorded(p);
  nodeHolds(w, p, A, payTo(OTHER));
  assert.equal((await verify(w, p, A)).verification.outcome, 'mismatch_unproven');
  await w.restart();
  await assert.rejects(verify(w, p, B), code('hash_conflict'));
  await assertUnpaid(w, p, 'payment_uncertain');
  nodeHolds(w, p, hash);
  assertPaid(w, p, await verify(w, p, hash), hash, 'verify_deal', [A, hash]);
  await w.restart();
  await assert.rejects(verify(w, p, C), code('hash_conflict'));
  assert.equal(saved(w, p).reportedTxHash, hash);
  assert.equal(w.sends(), 0);
});
