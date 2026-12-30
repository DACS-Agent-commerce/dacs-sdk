// A wrong or unfinished payment never counts as paid. Each purchase goes through the real approval, handoff and one-time
// wallet guard, and is read back by the shipped chain reader. Only the node, the seller endpoint and the listing and
// commitment readbacks are stand-ins (helpers/retained-native-lane-world.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { signedTransfer, walletPaymentContent } from './helpers/signed-transfer.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world.mjs');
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

test('a second hash that already settled another purchase leaves this purchase unpaid', async t => {
  const { w, p } = await handedOff(t);
  const service = accountService(w), buyer = w.operation(p);
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: 'TEST-first',
    request: {}, status: 'payment_handoff', terms: buyer.terms, termsHash: buyer.termsHash, state: buyer.state, expiresAt: buyer.expiresAt });
  const first = { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
  w.coordinates.save({ ...saved(w, p), operationId: first.operationId });
  const payment = w.signedTransfer(p);
  const B = nodeHolds(w, first, payment);
  assert.equal((await verify(w, first, B, service)).verification.outcome, 'verified');
  const owner = saved(w, first);
  const A = nodeHolds(w, p, transfer(w, p, { to: OTHER }));
  assert.notEqual(A, B);
  assert.equal((await verify(w, p, A, service)).verification.outcome, 'mismatch_unproven');
  assert.equal(saved(w, p).reportedTxHash, null);
  nodeHolds(w, p, payment);
  const { verification } = await verify(w, p, B, service);
  assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', ['transaction already settled another purchase']]);
  assert.equal(saved(w, p).reportedTxHash, null);
  await assertUnpaid(w, p, 'payment_uncertain');
  assert.equal(w.operation(first).status, 'settled_verified');
  assert.deepEqual(saved(w, first), owner);
  assert.equal(w.coordinates.verifiedOwnerOf(B), first.operationId);
});

for (const [name, change, mismatch] of WRONG_TRANSFERS) {
  test(`a transfer ${name} is not the payment, and neither is a second one reported in its place`, async (t) => {
    const { w, p } = await handedOff(t);
    for (const timestamp of [NOW, NOW + 1]) {
      const hash = nodeHolds(w, p, transfer(w, p, { ...change, timestamp }));
      const { verification } = await verify(w, p, hash);
      assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', [mismatch]]);
      await assertUnpaid(w, p, 'payment_uncertain');
    }
  });

  test(`where the network counts one transaction number per account, a transfer ${name} keeps the purchase open, and its own payment then settles`, async (t) => {
    const { w, p } = await handedOff(t);
    const service = accountService(w);
    const A = nodeHolds(w, p, transfer(w, p, change));
    assert.equal((await verify(w, p, A, service)).verification.outcome, 'mismatch_unproven');
    assert.equal(saved(w, p).reportedTxHash, null);
    await assertUnpaid(w, p, 'payment_uncertain');
    const B = nodeHolds(w, p, w.signedTransfer(p));
    const { operation, verification } = await verify(w, p, B, service);
    assert.deepEqual([operation.status, verification.outcome, saved(w, p).reportedTxHash, w.sends()], ['settled_verified', 'verified', B, 0]);
  });
}

for (const [name, answer, outcome, status] of [
  ['the node does not know', (w, p) => { w.node.set(p, { hash: UNKNOWN, mode: 'not-found' }); return UNKNOWN; }, 'awaiting_inclusion', 'broadcast_reported'],
  ['is another wallet\'s transfer of the same amount to the same seller', (w, p) => nodeHolds(w, p, transfer(w, p, {}, createEphemeralWallet())), 'pointer_rejected', 'payment_uncertain'],
]) {
  test(`a made-up hash that ${name} pays nothing, and the real payment then settles`, async (t) => {
    const { w, p, payment } = await handedOff(t, { sent: true });
    const B = answer(w, p);
    assert.equal((await verify(w, p, B)).verification.outcome, outcome);
    await assertUnpaid(w, p, status);
    assert.deepEqual(consumedHashes(w), []);
    const A = nodeHolds(w, p, payment);
    assertPaid(w, p, await verify(w, p, A), A, 'verify_deal');
  });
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

test('another account that reports the buyer\'s hash first gains nothing and cannot stop the buyer\'s payment from settling', async (t) => {
  const { w, p, payment } = await handedOff(t, { sent: true }), other = otherAccount(w, p);
  const otherUnpaid = () => {
    assert.notEqual(w.ops.get(other.accountId, other.operationId).status, 'settled_verified');
    assert.equal(saved(w, other).verifiedAt, null);
  };
  const A = payment.hash;
  w.node.set(p, { ...payment, mode: 'pending' });
  assert.equal((await verify(w, other, A)).verification.outcome, 'awaiting_inclusion');
  assert.equal(saved(w, other).reportedTxHash, A);
  assert.equal((await verify(w, p, A)).verification.outcome, 'awaiting_inclusion');
  assert.equal(saved(w, p).reportedTxHash, A);
  nodeHolds(w, p, payment);
  assert.equal((await verify(w, other)).verification.outcome, 'pointer_rejected');
  otherUnpaid();
  assertPaid(w, p, await verify(w, p), A, 'verify_deal');
  assert.equal((await verify(w, other, A)).verification.outcome, 'pointer_rejected');
  otherUnpaid();
  await assert.rejects(verify(w, { ...other, operationId: p.operationId }, UNKNOWN), code('not_found'));
  assert.equal(w.operation(p).status, 'settled_verified');
});

test('a wrong hash can be corrected until the chain shows that it took the payment\'s transaction number, and not after that', async (t) => {
  const { w, p } = await handedOff(t);
  const A = nodeHolds(w, p, w.signedTransfer(p));
  w.native.statusAnswer = null;
  assert.equal((await verify(w, p, A)).verification.outcome, 'chain_unavailable');
  // B is the buyer wallet's own confirmed transaction at the payment's number, but it is no transfer.
  const B = nodeHolds(w, p, w.signedTransfer(p, { type: 'storageProgram' }));
  assert.equal((await verify(w, p, B)).verification.outcome, 'invalid_observation');
  assert.deepEqual(w.history(p).filter((event) => event.type === 'reported_hash_replaced').map((event) => event.data), [{ txHash: B, source: 'verify_deal' }]);
  const another = w.signedTransfer(p, { timestamp: NOW + 1 });
  for (const reread of ['as before', 'unavailable']) {
    if (reread === 'unavailable') { w.native.statusAnswer = null; await verify(w, p); }
    const C = nodeHolds(w, p, another);
    await assert.rejects(verify(w, p, C), code('hash_conflict'), reread);
    assert.equal(saved(w, p).reportedTxHash, B, reread);
    await assertUnpaid(w, p, 'payment_uncertain');
  }
});

// A node that names no readable hash in any answer has said nothing. When only its last answer lacks the hash, the payment is unconfirmed.
for (const [name, change, inEveryAnswer, inItsLastAnswer] of [
  ['the status "included"', (tx) => { tx.status = 'included'; }, 'transaction_unconfirmed', 'transaction_unconfirmed'],
  ['the status "finalized"', (tx) => { tx.status = 'finalized'; }, 'transaction_unconfirmed', 'transaction_unconfirmed'],
  ['no hash', (tx) => { delete tx.hash; }, 'chain_unavailable', 'transaction_unconfirmed'],
  ['an invalid hash', (tx) => { tx.hash = 'TEST-not-a-hash'; }, 'chain_unavailable', 'transaction_unconfirmed'],
  ['a null block number', (tx) => { tx.blockNumber = null; }, null, 'invalid_observation'],
]) {
  for (const [from, answer, outcome] of [[1, 'every', inEveryAnswer], [2, 'its last', inItsLastAnswer]]) {
    if (!outcome) continue;
    test(`a payment the node returns with ${name} in ${answer} answer is not paid and leaves its transaction number unused`, async (t) => {
      const { w, p } = await handedOff(t);
      const A = nodeHolds(w, p, w.signedTransfer(p), change, from);
      const { verification } = await verify(w, p, A);
      assert.deepEqual([verification.outcome, verification.slotConsumed], [outcome, false]);
      assert.equal(saved(w, p).observation.slotConsumed, false);
      assert.deepEqual(consumedHashes(w), []);
      await assertUnpaid(w, p, 'broadcast_reported');
    });
  }
}

for (const [name, answer] of [
  ['is unavailable', (w) => { w.native.statusAnswer = null; }],
  ...[['is pending again', 'pending'], ['finds nothing', 'not-found'], ['says it failed', 'failed']].map(([name, mode]) => [name, (w, p, payment) => w.node.set(p, { ...payment, mode })]),
]) {
  test(`a settled purchase stays paid when a later read ${name}, and refuses another hash`, async (t) => {
    const { w, p, payment } = await handedOff(t, { sent: true });
    const A = nodeHolds(w, p, payment);
    assertPaid(w, p, await verify(w, p, A), A, 'verify_deal');
    const rows = w.rows();
    answer(w, p, payment);
    assertPaid(w, p, await verify(w, p), A, 'verify_deal');
    assertPaid(w, p, await verify(w, p, A), A, 'verify_deal');
    const B = nodeHolds(w, p, w.signedTransfer(p, { timestamp: NOW + 1 }));
    await assert.rejects(verify(w, p, B), code('hash_conflict'));
    assert.equal(w.rows(), rows);
  });
}

// The body's status as [the chain reader, the service] gets it, and how often each reads the body in one verify. The chain reader
// compares the observed body with the signed one. A failed status whose body is confirmed is unavailable
// to it, and the service then reads no body.
for (const [name, state, bodies, bodyReads, outcome, status] of [
  ['its status and its body', 'failed', ['failed', 'failed'], [1, 1], 'execution_failed', 'payment_uncertain'],
  ['only its body', 'included', ['failed', 'failed'], [1, 1], 'execution_failed', 'payment_uncertain'],
  ['only its status', 'failed', ['confirmed', 'confirmed'], [1, 0], 'chain_unavailable', 'broadcast_reported'],
  ['its status and the chain reader\'s body, but not the service\'s,', 'failed', ['failed', 'confirmed'], [1, 1], 'failed_unconfirmed', 'payment_uncertain'],
]) {
  test(`a payment that failed by ${name} is never paid, however often it is read, and the wallet's next purchase is refused`, async (t) => {
    const { w, p, payment } = await handedOff(t, { sent: true });
    const { getTransaction } = w.chain;
    let asking = 0, reads;
    // Only the service asks through the chain's getTransaction.
    w.chain.getTransaction = async (...args) => { asking = 1; try { return await getTransaction(...args); } finally { asking = 0; } };
    const A = nodeHolds(w, p, payment, (tx) => { reads[asking]++; tx.status = bodies[asking]; });
    w.native.statusAnswer = { state, blockNumber: 7 };
    for (let read = 0; read < 2; read++) {
      reads = [0, 0];
      const { verification } = await verify(w, p, A);
      assert.deepEqual([verification.outcome, verification.slotConsumed], [outcome, false]);
      assert.deepEqual(reads, bodyReads);
      assert.equal(saved(w, p).reportedTxHash, A);
      assert.equal(saved(w, p).observation.slotConsumed, false);
      assert.deepEqual(consumedHashes(w), []);
      await assertUnpaid(w, p, status);
    }
  });
}
