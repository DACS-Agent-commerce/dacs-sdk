import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const PAYMENT = 'a1'.repeat(32), PUBLICATION = 'b2'.repeat(32), OTHER_KEY = `0x${'c3'.repeat(32)}`;
const PUBLICATION_STATES = ['publication_handoff', 'broadcast_reported', 'publication_uncertain'];
const snapshot = (w, id) => ({ operation: w.ops.get(w.accountId, id), coordinates: w.coordinates.get(id), history: w.ops.history(id) });
const included = ({ from, target, amountOs }) => ({ status: 'included', txHash: PAYMENT, payer: from, payee: target, amountOs, blockNumber: 7 });

async function paymentAndNext(t, status) {
  const w = await retainedLaneWorld(t, standIns);
  const next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: 1 });
  const { terms: current, expiresAt } = w.operation(next);
  const { buyer, seller, listing, price, network, rail, domain } = current;
  const terms = { buyer, seller, listing, price, network, rail, domain };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: 'TEST-earlier',
    request: {}, status, terms, termsHash: 'f'.repeat(64), expiresAt });
  const from = terms.buyer.wallet, target = terms.seller.payee, amountOs = terms.price.amountOs;
  const coords = w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: terms.network, from,
    nonceFence: 1, expectedNonce: 2, target, amountOs, payload: buildNativeTransferPayload({ from, to: target, amountOs, nonce: 2, timestamp: NOW, encoding: 'os-string' }) });
  const verified = status === 'settled_verified';
  const observation = included(coords);
  if (!verified) observation.amountOs = '7';
  assert.ok(w.coordinates.reportHash(operation.id, PAYMENT));
  assert.ok(w.coordinates.recordObservation(operation.id, { txHash: PAYMENT, txNonce: 2, txStatus: 'confirmed', slotConsumed: true, observation }, verified));
  return { w, next, id: operation.id };
}

test('settled and mismatched purchases without a recorded wallet nonce allow the next handoff at that number', async (t) => {
  for (const status of ['settled_verified', 'payment_mismatch']) {
    const { w, next, id } = await paymentAndNext(t, status);
    const before = snapshot(w, id);
    assert.equal(Boolean(before.coordinates.verifiedAt), status === 'settled_verified');
    assert.deepEqual(w.coordinates.walletConsumedSenderNonce(w.wallet.address, 'testnet', 2), []);
    await assert.rejects(w.service.prepareHandoff(next), error => {
      assert.equal(error.code, 'open_paid_order');
      assert.deepEqual(error.details.openPaidOrders.map(order => [order.operationId, order.payment]),
        [[id, status === 'settled_verified' ? 'paid' : 'mismatch']]);
      return true;
    });
    assert.equal(w.coordinates.get(next.operationId), null);
    await w.service.acknowledgePaidOrders({ operationId: next.operationId, token: next.token, operationIds: [id] });
    const handoff = await w.service.prepareHandoff(next);
    assert.equal(handoff.payload.content.nonce, 2, status);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(w.coordinates.get(next.operationId).expectedNonce, 2);
    assert.equal(w.history(next).filter(event => event.type === 'payment_handoff').length, 1);
    assert.deepEqual(snapshot(w, id), before);
    assert.equal(w.sends(), 0);
  }

  const { w, next, id: operationId } = await paymentAndNext(t, 'settled_verified');
  w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: 2, txHash: PAYMENT, operationId });
  await assert.rejects(w.service.prepareHandoff(next), error => error.code === 'nonce_readback_unavailable' && error.details.operationId === operationId);
  assert.equal(w.operation(next).status, 'approved');
  assert.equal(w.coordinates.get(next.operationId), null);
  assert.equal(w.sends(), 0);
});

async function cancelledPurchase(t) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const w = await compositionWorld(t, { shippedAdapters: true });
  const { operation } = w.seed({ key: 'TEST-cancelled', status: 'cancelled', handoff: true });
  return { w, purchase: operation };
}

// Only the older writer creates listing publications. The service reads and transitions them through the shipped store.
function publication(w, purchase, status, { key = status, domain = purchase.terms.domain, direct = false, nonce } = {}) {
  const writer = createOperationStore({ db: w.db, handoffSecret: 'TEST-'.repeat(8), now: () => NOW });
  const { operation } = writer.createIdempotent({ accountId: w.accountId, kind: 'listing_publication', idempotencyKey: key,
    request: { key }, status: direct ? status : 'publication_handoff', terms: {}, termsHash: 'f'.repeat(64),
    state: domain ? { publicationDomain: domain } : {}, expiresAt: purchase.expiresAt });
  const { network, from, expectedNonce: reserved } = w.coordinates.get(purchase.id);
  const expectedNonce = nonce ?? reserved;
  w.coordinates.save({ operationId: operation.id, kind: 'storage-create', network, from, nonceFence: expectedNonce - 1, expectedNonce,
    target: `stor-${'0'.repeat(40)}`, payload: {} });
  if (status === 'broadcast_reported') assert.ok(w.coordinates.reportHash(operation.id, PUBLICATION));
  if (!direct && status !== 'publication_handoff') w.ops.transition(operation.id, 'publication_handoff', status);
  assert.equal(w.ops.get(w.accountId, operation.id).status, status);
  return operation.id;
}

async function settle(w, purchase, signer = w.wallet.address) {
  const coords = w.coordinates.get(purchase.id);
  w.chain.observeTransfer = async () => included(coords);
  w.chain.getTransaction = async () => ({ hash: PAYMENT, status: 'confirmed', blockNumber: 7, content: { ...transferContent(coords), from: signer } });
  const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: purchase.id, txHash: PAYMENT });
  assert.equal(verification.outcome, 'verified');
  assert.equal(operation.status, 'settled_verified');
  assert.equal(w.ops.get(w.accountId, purchase.id).status, 'settled_verified');
  assert.equal(w.ops.history(purchase.id).filter(event => event.type === 'settled_verified').length, 1);
  assert.ok(w.coordinates.get(purchase.id).verifiedAt);
  assert.equal(w.chain.broadcasts, 0);
}

function assertMismatch(w, id, purchase, before) {
  const { operation, coordinates, history } = snapshot(w, id);
  assert.equal(operation.status, 'publication_mismatch', before.operation.status);
  assert.deepEqual(history.slice(0, -1), before.history);
  assert.equal(history.at(-1).type, 'publication_mismatch');
  assert.deepEqual(history.at(-1).data, { supersededBy: purchase.id, txHash: PAYMENT });
  assert.equal(coordinates.observation.supersededBy, purchase.id);
  assert.equal(coordinates.observation.txHash, PAYMENT);
  assert.equal(coordinates.reportedTxHash, before.coordinates.reportedTxHash);
  assert.equal(coordinates.verifiedAt, null);
}

test('late settlement ends handoff, broadcast and uncertain publications at the same wallet nonce and domain', async (t) => {
  const { w, purchase } = await cancelledPurchase(t);
  const ids = PUBLICATION_STATES.map(status => publication(w, purchase, status));
  const before = ids.map(id => snapshot(w, id));
  const other = publication(w, purchase, 'publication_handoff', { key: 'TEST-other-slot', nonce: before[0].coordinates.expectedNonce + 1 });
  const untouched = snapshot(w, other);
  await settle(w, purchase);
  assert.deepEqual(snapshot(w, other), untouched);
  ids.forEach((id, index) => assertMismatch(w, id, purchase, before[index]));
});

test('late settlement preserves publications with a different chain, a different mode or no domain', async (t) => {
  const { w, purchase } = await cancelledPurchase(t);
  const { domain } = purchase.terms;
  const domains = [{ ...domain, chainIdentity: 'd4'.repeat(32) }, { ...domain, mode: 'simulated-fixture' }, null];
  const ids = domains.map((other, index) => publication(w, purchase, 'publication_handoff', { key: `TEST-other-${index}`, domain: other }));
  const before = ids.map(id => snapshot(w, id));
  const matching = publication(w, purchase, 'publication_handoff'), same = snapshot(w, matching);
  await settle(w, purchase);
  assert.deepEqual(ids.map(id => snapshot(w, id)), before);
  assertMismatch(w, matching, purchase, same);
});

test('late settlement signed by another key leaves purchase and publication reservations open for the wallet', async (t) => {
  const { w, purchase } = await cancelledPurchase(t);
  const { operation } = w.seed({ key: 'TEST-replacement', status: 'payment_handoff', handoff: true });
  const ids = [operation.id, publication(w, purchase, 'publication_handoff')];
  const before = ids.map(id => snapshot(w, id));
  await settle(w, purchase, OTHER_KEY);
  const { observation, network, from, expectedNonce } = w.coordinates.get(purchase.id);
  assert.equal(observation.signedByAlternateKey, true);
  assert.deepEqual(w.coordinates.walletConsumedSenderNonce(from, network, expectedNonce), []);
  assert.deepEqual(ids.map(id => snapshot(w, id)), before);
  await assert.rejects(w.prepare('TEST-next'), error => error.code === 'unresolved_payment' && ids.includes(error.details.operationId));
});

async function prepareFresh(w, key) {
  const { created, operation } = await w.prepare(key);
  assert.equal(created, true);
  assert.equal(operation.status, 'agreement_pending');
  assert.equal(w.coordinates.get(operation.id), null);
  assert.equal(w.chain.broadcasts, 0);
  return operation.id;
}

test('a directly stored publication permits a fresh purchase after settlement and also while uncertain', async (t) => {
  for (const status of PUBLICATION_STATES) {
    const { w, purchase } = await cancelledPurchase(t);
    const id = publication(w, purchase, status, { direct: true }), before = snapshot(w, id);
    if (status === 'publication_uncertain') {
      // The account allows one unpaid purchase at a time.
      const operationId = await prepareFresh(w, 'TEST-before');
      assert.equal((await w.service.cancel({ accountId: w.accountId, operationId })).cancelled, true);
    } else {
      await assert.rejects(w.prepare('TEST-before'), error => error.code === 'unresolved_payment'
        && error.details.operationId === id && error.details.status === status);
    }
    assert.deepEqual(snapshot(w, id), before);
    await settle(w, purchase);
    assertMismatch(w, id, purchase, before);
    await prepareFresh(w, 'TEST-after');
  }
});
