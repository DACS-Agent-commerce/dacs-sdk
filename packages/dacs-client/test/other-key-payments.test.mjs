// Another key can sign for the buyer's account, and the node may count that key's transaction numbers apart from the
// wallet's own. Such a payment neither uses the wallet's number nor ends another purchase that holds it. The purchase
// service, protocol, stores, wallet journal and source are the real ones; the node, the seller and the clock are stand-ins.
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const [H1, H2] = ['a1', 'b2'].map((byte) => byte.repeat(32)), OTHER_KEY = `0x${'d4'.repeat(32)}`;
const STALE_NONCE = 1, USED_NONCE = 2;

// A purchase with `like`'s terms at another price, and the payment coordinates its handoff saved.
function reserve(w, like, key) {
  const source = w.operation(like), amountOs = '1500000000', terms = structuredClone(source.terms), network = 'testnet';
  terms.price = { amount: '1.5', amountOs };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'payment_handoff', terms, termsHash: 'f'.repeat(64), state: source.state, expiresAt: source.expiresAt });
  const tuple = { from: w.wallet.address, to: w.seller.address, amountOs };
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network, from: tuple.from, nonceFence: STALE_NONCE, expectedNonce: USED_NONCE, target: tuple.to, amountOs,
    payload: buildNativeTransferPayload({ ...tuple, nonce: USED_NONCE, timestamp: NOW, encoding: 'os-string' }) });
  return { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}

// The world with the next purchase approved and the earlier one handed off at the same nonce, by default cancelled by its buyer.
async function openWorld(t, { cancelled = true } = {}) {
  const w = await retainedLaneWorld(t, standIns), next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: STALE_NONCE });
  const earlier = reserve(w, next, 'TEST-earlier');
  if (cancelled) assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: earlier.operationId })).cancelled, true);
  return { w, next, earlier };
}

const statusOf = (w, purchase) => w.operation(purchase).status;
const saved = (w, purchase) => w.coordinates.get(purchase.operationId);
const read = (w, purchase, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: purchase.operationId, ...(txHash ? { txHash } : {}) });
const usesOf = (w, purchase) => w.db.prepare('SELECT from_address, network, nonce, tx_hash FROM wallet_nonce_consumptions WHERE operation_id = ?').all(purchase.operationId).map((row) => ({ ...row }));

// The node holds `hash` as `purchase`'s confirmed transfer, signed by the other key, with members replaced.
function lands(w, purchase, hash, { signer = OTHER_KEY, observation = {}, body = {}, content = {} } = {}) {
  const coords = saved(w, purchase);
  const amountOs = observation.amountOs ?? coords.amountOs;
  const transaction = { hash, status: 'confirmed', blockNumber: 7,
    content: { ...transferContent({ ...coords, amountOs }), from: signer, ...content }, ...body };
  const seen = { status: 'included', txHash: hash, payer: coords.from, payee: coords.target, amountOs, blockNumber: 7, ...observation };
  if (seen.status === 'included') Object.assign(seen, { execution: 'executed', nonce: transaction.content.nonce });
  // A failure report alone supplies no authenticated transaction.
  w.node.answer(hash, { observation: seen.status === 'failed' ? seen : withTransaction(seen, transaction), body: transaction });
}

async function acknowledge(w, next, earlier) {
  await w.service.acknowledgePaidOrders({ operationId: next.operationId, token: next.token, operationIds: [earlier.operationId] }, ordersForReview(w, next.operationId));
}
const MISMATCH = { observation: { amountOs: '7' } };
const NOT_A_PAYMENT = { observation: { status: 'invalid', reason: 'TEST not a native transfer' } };

test('a late transfer signed by the other key needs review but leaves the number free', async (t) => {
  const { w, next, earlier } = await openWorld(t);
  lands(w, earlier, H1, MISMATCH);
  w.chain.getAddressNonce = async () => {
    assert.equal((await read(w, earlier, H1)).verification.outcome, 'mismatch_unproven');
    return STALE_NONCE;
  };
  const request = { operationId: next.operationId, token: next.token };
  await assert.rejects(w.service.prepareHandoff(request), { code: 'open_paid_order' });
  await acknowledge(w, next, earlier);
  w.chain.getAddressNonce = async () => STALE_NONCE;
  const handoff = await w.service.prepareHandoff(request);
  assert.deepEqual([handoff.payload.content.nonce, statusOf(w, next), statusOf(w, earlier)], [USED_NONCE, 'payment_handoff', 'cancelled']);
});

const BRANCHES = { 'a settlement': [{ cancelled: false }, {}, 'verified'], 'a mismatch': [{ cancelled: false }, MISMATCH, 'mismatch_unproven'],
  'a mismatch on a cancelled purchase': [{}, MISMATCH, 'mismatch_unproven'], 'a transfer that already settled another purchase': [{ owned: true }, {}, 'mismatch_unproven'] };
for (const [branch, [{ owned, ...options }, answer, outcome]] of Object.entries(BRANCHES)) {
  test(`${branch}, signed by the other key, records no used number, also when it is read again`, async (t) => {
    const { w, next, earlier } = await openWorld(t, options);
    lands(w, earlier, H1, answer);
    if (owned) assert.equal((await read(w, reserve(w, next, 'TEST-owner'), H1)).verification.outcome, 'verified');
    for (let reads = 1; reads <= 2; reads++) {
      const { verification } = await read(w, earlier, H1);
      assert.deepEqual([verification.outcome, usesOf(w, earlier)], [outcome, []], `read ${reads}`);
    }
  });
}

for (const [label, change] of Object.entries({ 'the chain is unavailable': { observation: { status: 'unavailable' } }, 'the transaction body is pending': { body: { status: 'pending' } },
  'the transaction body failed': { body: { status: 'failed' } } })) {
  test(`a number the other key used stays recorded with its signer, and not as the wallet's, when ${label} on the next read`, async (t) => {
    const { w, earlier } = await openWorld(t);
    lands(w, earlier, H1, NOT_A_PAYMENT);
    assert.equal((await read(w, earlier, H1)).verification.slotConsumed, true);
    lands(w, earlier, H1, change);
    await read(w, earlier);
    const { observation, reportedTxHash } = saved(w, earlier);
    assert.deepEqual([reportedTxHash, observation.slotConsumed, observation.signedByAlternateKey, usesOf(w, earlier)], [H1, true, true, []]);
  });
}

test('a payment the other key signed for one purchase leaves the next purchase open, and that one is still paid by its own payment', async (t) => {
  const { w, next, earlier: open } = await openWorld(t, { cancelled: false }), paid = reserve(w, next, 'TEST-paid');
  lands(w, paid, H1);
  assert.equal((await read(w, paid, H1)).operation.status, 'settled_verified');
  const { operation, verification } = await read(w, open, H1);
  assert.deepEqual([operation.status, verification.outcome, verification.supersededBy, saved(w, open).verifiedAt], ['payment_uncertain', 'mismatch_unproven', undefined, null]);
  await assert.rejects(w.service.prepareHandoff({ operationId: next.operationId, token: next.token }), (error) => error?.code === 'unresolved_payment');
  lands(w, open, H2, { signer: w.wallet.address });
  const settled = await read(w, open, H2);
  assert.deepEqual([settled.operation.status, settled.verification.outcome, saved(w, open).reportedTxHash], ['settled_verified', 'verified', H2]);
});

for (const [route, change, outcome, kept] of [
  ['the observer says it failed: the hash is kept', { observation: { status: 'failed', reason: 'TEST-failed' } }, 'failed_unconfirmed', H1],
  ['it has another nonce: the hash is dropped', { content: { nonce: 9 } }, 'pointer_rejected', null],
]) {
  test(`a cancelled purchase whose hash the other key signed is read again and ${route}`, async (t) => {
    const { w, next, earlier } = await openWorld(t);
    lands(w, earlier, H1, NOT_A_PAYMENT);
    assert.equal((await read(w, earlier, H1)).verification.outcome, 'invalid_observation');
    lands(w, earlier, H1, change);
    const { operation, verification } = await read(w, earlier);
    assert.deepEqual([verification.outcome, operation.status, saved(w, earlier).reportedTxHash, saved(w, earlier).verifiedAt, usesOf(w, earlier)], [outcome, 'cancelled', kept, null, []]);
    await acknowledge(w, next, earlier);
    w.chain.getAddressNonce = async () => STALE_NONCE;
    assert.equal((await w.service.prepareHandoff({ operationId: next.operationId, token: next.token })).payload.content.nonce, USED_NONCE);
  });
}
