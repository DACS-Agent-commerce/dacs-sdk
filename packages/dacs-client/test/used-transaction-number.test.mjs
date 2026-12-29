// A wallet transaction number (nonce) that a confirmed transaction of this wallet used is not handed to its next payment. Two native
// Agreement purchases of one wallet meet at nonce 2: an earlier one whose payment holds it, and the next one, approved,
// whose handoff works from a node answer given before that payment landed. The purchase service, protocol, stores, wallet
// journal and source are the real ones; the node, the seller, the listing and the clock are stand-ins, and the earlier
// purchase's record is written directly.
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { createPurchaseService, PURCHASE_TERMINAL_STATUSES } = await import('../src/purchases.mjs');
const { createSqlitePurchaseStore, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const [H1, H2, H3] = ['a1', 'b2', 'c3'].map((byte) => byte.repeat(32));
const ALTERNATE_KEY = `0x${'d4'.repeat(32)}`, OTHER_CHAIN = 'e5'.repeat(32);
const STALE_NONCE = 1, USED_NONCE = 2;
const refused = (code) => (error) => error?.code === code;

// A purchase with `like`'s terms at another price, and the payment coordinates its handoff saved.
function reserve(w, like, key, { status = 'payment_handoff', nonce = USED_NONCE, network = 'testnet', chainIdentity } = {}) {
  const source = w.operation(like), amountOs = '1500000000', terms = structuredClone(source.terms);
  Object.assign(terms, { network, price: { amount: '1.5', amountOs }, domain: { ...terms.domain, network, ...(chainIdentity ? { chainIdentity } : {}) } });
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status, terms, termsHash: 'f'.repeat(64), state: source.state, expiresAt: source.expiresAt });
  const tuple = { from: w.wallet.address, to: w.seller.address, amountOs };
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network, from: tuple.from, nonceFence: nonce - 1, expectedNonce: nonce, target: tuple.to, amountOs,
    payload: buildNativeTransferPayload({ ...tuple, nonce, timestamp: NOW, encoding: 'os-string' }) });
  return { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}

// The world with the next purchase approved and the earlier one handed off at nonce 2, by default cancelled by its buyer.
// `slotProof` runs the service with the setting for a network that counts one nonce per account.
async function openWorld(t, { cancelled = true, slotProof = false } = {}) {
  const w = await retainedLaneWorld(t, standIns);
  const next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: STALE_NONCE });
  if (slotProof) {
    const { protocol } = w.compose({ withStop: false }), { terms } = w.operation(next);
    const verifier = { verify: async () => ({ transactable: true, payee: terms.seller.payee, price: terms.price, contentHash: terms.listing.contentHash, checks: [], evidence: { chainMode: 'public-chain-read' } }) };
    w.service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol, verifier, store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, now: () => NOW,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, config: { demAmountEncoding: 'os-string', nonceSlotProof: 'account' } });
  }
  const earlier = reserve(w, next, 'TEST-earlier');
  if (cancelled) {
    assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: earlier.operationId })).cancelled, true);
    await w.service.acknowledgePaidOrders({ operationId: next.operationId, token: next.token, operationIds: [earlier.operationId] }, ordersForReview(w, next.operationId));
  }
  return { w, next, earlier };
}

const statusOf = (w, purchase) => w.operation(purchase).status;
const saved = (w, purchase) => w.coordinates.get(purchase.operationId);
const snapshot = (w, purchase) => ({ operation: w.operation(purchase), coordinates: saved(w, purchase), history: w.history(purchase) });
const read = (w, purchase, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: purchase.operationId, ...(txHash ? { txHash } : {}) });
const usesOf = (w, purchase) => w.db.prepare('SELECT from_address, network, nonce, tx_hash FROM wallet_nonce_consumptions WHERE operation_id = ?').all(purchase.operationId).map((row) => ({ ...row }));
const walletUse = (w, hash) => [{ from_address: w.wallet.address, network: 'testnet', nonce: USED_NONCE, tx_hash: hash }];

// The node holds `hash` as `purchase`'s confirmed transfer, signed by the wallet, with members replaced.
function lands(w, purchase, hash, { observation = {}, body = {}, content = {} } = {}) {
  const coords = saved(w, purchase);
  const amountOs = observation.amountOs ?? coords.amountOs;
  const transfer = { ...transferContent({ ...coords, amountOs }), ...content };
  const confirmed = { hash, status: 'confirmed', blockNumber: 7, content: transfer };
  const seen = { status: 'included', txHash: hash, payer: transfer.from_ed25519_address, payee: coords.target, amountOs,
    blockNumber: 7, execution: 'executed', nonce: transfer.nonce, ...observation };
  // The last read can disagree with the transaction the observer authenticated.
  w.node.answer(hash, { observation: withTransaction(seen, seen.status === 'failed' ? null : confirmed), body: { ...confirmed, ...body } });
}
const MISMATCH = { observation: { amountOs: '7' } };
const NOT_A_PAYMENT = { observation: { status: 'invalid', reason: 'TEST not a native transfer' } };
const TRANSIENT = { 'the chain is unavailable': { observation: { status: 'unavailable' } }, 'the transaction body is pending': { body: { status: 'pending' } }, 'the transaction body failed': { body: { status: 'failed' } } };

// Runs the next purchase's handoff, whose nonce read answers what the node knew before `during` ran.
// With a `during` the handoff must be waiting at that read; without one it may refuse before it.
async function handOffNext(w, next, during) {
  let reached, release;
  const reading = new Promise((resolve) => { reached = resolve; }), released = new Promise((resolve) => { release = resolve; });
  w.chain.getAddressNonce = async () => { reached(); await released; return STALE_NONCE; };
  const handoff = w.service.prepareHandoff({ operationId: next.operationId, token: next.token });
  const state = await Promise.race([reading.then(() => 'held'), handoff.then(() => 'ended', () => 'ended')]);
  if (during) assert.equal(state, 'held', 'the handoff waits at its nonce read');
  try { await during?.(); } finally { release(); }
  return handoff;
}
async function assertHandoffRefused(w, next, during, code = 'nonce_readback_unavailable') {
  await assert.rejects(handOffNext(w, next, during), refused(code));
  assert.equal(statusOf(w, next), 'approved');
  assert.equal(saved(w, next), null, 'no payment coordinates are saved');
  assert.equal(w.sends(), 0);
}
async function assertHandoffIssued(w, next, during) {
  const handoff = await handOffNext(w, next, during);
  assert.equal(handoff.payload.content.nonce, USED_NONCE);
  assert.equal(statusOf(w, next), 'payment_handoff');
}

test('a handoff that read the number before a cancelled purchase settled with it is refused, and a new read gives the next number', async (t) => {
  const { w, next, earlier } = await openWorld(t);
  lands(w, earlier, H1);
  const settled = new Promise((resolve) => { w.ops.onTransition(({ id, status }) => { if (id === earlier.operationId && status === 'settled_verified') resolve(); }); });
  let verifying;
  await assertHandoffRefused(w, next, async () => { verifying = read(w, earlier, H1); await Promise.race([settled, verifying]); });
  assert.equal((await verifying).verification.outcome, 'verified');
  w.chain.getAddressNonce = async () => USED_NONCE;
  await w.service.acknowledgePaidOrders({ operationId: next.operationId, token: next.token, operationIds: [earlier.operationId] }, ordersForReview(w, next.operationId));
  const retried = await w.service.prepareHandoff({ operationId: next.operationId, token: next.token });
  assert.equal(retried.payload.content.nonce, USED_NONCE + 1);
});

test('a different transfer signed by the wallet on a cancelled purchase during a handoff: the handoff is refused', async (t) => {
  const { w, next, earlier } = await openWorld(t);
  lands(w, earlier, H1, MISMATCH);
  await assertHandoffRefused(w, next, async () => { assert.equal((await read(w, earlier, H1)).verification.outcome, 'mismatch_unproven'); });
  assert.equal(statusOf(w, earlier), 'cancelled');
});

test('a payment mismatch signed by the wallet before a handoff from an old nonce answer: the handoff is refused', async (t) => {
  const { w, next, earlier } = await openWorld(t, { cancelled: false, slotProof: true });
  lands(w, earlier, H1, MISMATCH);
  assert.equal((await read(w, earlier, H1)).operation.status, 'payment_uncertain');
  await assertHandoffRefused(w, next, undefined, 'unresolved_payment');
});

for (const [label, answer] of Object.entries(TRANSIENT)) {
  for (const slotProof of [true, false]) {
    test(`a payment_uncertain whose hash is read again while ${label} still refuses the next handoff${slotProof ? ', also where the network counts one nonce per account' : ''}`, async (t) => {
      const { w, next, earlier } = await openWorld(t, { cancelled: false, slotProof });
      lands(w, earlier, H1, MISMATCH);
      assert.equal((await read(w, earlier, H1)).operation.status, 'payment_uncertain');
      lands(w, earlier, H1, answer);
      await read(w, earlier, H1);
      assert.deepEqual(usesOf(w, earlier), walletUse(w, H1));
      await assertHandoffRefused(w, next, undefined, 'unresolved_payment');
    });
  }

  test(`a number used by the wallet stays recorded as used when ${label} on the next read`, async (t) => {
    const { w, earlier } = await openWorld(t);
    lands(w, earlier, H1, NOT_A_PAYMENT);
    assert.equal((await read(w, earlier, H1)).verification.slotConsumed, true);
    lands(w, earlier, H1, answer);
    await read(w, earlier);
    const { observation, reportedTxHash } = saved(w, earlier);
    assert.equal(reportedTxHash, H1);
    assert.equal(observation.slotConsumed, true);
    assert.equal(observation.signedByAlternateKey, undefined);
    assert.deepEqual(usesOf(w, earlier), walletUse(w, H1));
  });
}

test('another hash reported after a used number is not recorded as having used it, and can itself be corrected', async (t) => {
  const { w, next, earlier } = await openWorld(t), owner = reserve(w, next, 'TEST-owner');
  lands(w, owner, H1);
  assert.equal((await read(w, owner, H1)).operation.status, 'settled_verified');
  assert.equal((await read(w, earlier, H1)).verification.outcome, 'mismatch_unproven');
  assert.equal(saved(w, earlier).observation.slotConsumed, true);
  lands(w, earlier, H2, { observation: { status: 'pending' } });
  await read(w, earlier, H2);
  assert.equal(saved(w, earlier).observation.txHash, H2);
  assert.equal(saved(w, earlier).observation.slotConsumed, false);
  lands(w, earlier, H3, { observation: { status: 'pending' } });
  await read(w, earlier, H3);
  assert.equal(saved(w, earlier).reportedTxHash, H3);
});

// The cancelled purchase's hash used the number, and a later read of it found nothing.
async function usedThenUnread(t) {
  const world = await openWorld(t), { w, earlier } = world;
  lands(w, earlier, H1, NOT_A_PAYMENT);
  await read(w, earlier, H1);
  lands(w, earlier, H1, TRANSIENT['the chain is unavailable']);
  await read(w, earlier);
  lands(w, earlier, H2);
  return world;
}
const assertCorrectionRefused = async (w, earlier) => {
  await assert.rejects(read(w, earlier, H2), refused('hash_conflict'));
  assert.equal(saved(w, earlier).reportedTxHash, H1);
  assert.equal(saved(w, earlier).verifiedAt, null);
};

test('the hash that used a number is not replaced by another hash after a read that found nothing', async (t) => {
  const { w, earlier } = await usedThenUnread(t);
  await assertCorrectionRefused(w, earlier);
  assert.equal(statusOf(w, earlier), 'cancelled');
});

test('a refused hash replacement during a handoff leaves the number used: the handoff is refused too', async (t) => {
  const { w, next, earlier } = await usedThenUnread(t);
  await assertHandoffRefused(w, next, () => assertCorrectionRefused(w, earlier));
});

for (const [label, outcome, answer] of [['reports the transfer failed', 'failed_unconfirmed', { observation: { status: 'failed' } }], ['shows another payer', 'pointer_rejected', { content: { from_ed25519_address: ALTERNATE_KEY } }]]) {
  test(`a later read that ${label} keeps the hash that used the number, and the next handoff is refused`, async (t) => {
    const { w, next, earlier } = await openWorld(t);
    lands(w, earlier, H1, NOT_A_PAYMENT);
    await read(w, earlier, H1);
    lands(w, earlier, H1, answer);
    assert.equal((await read(w, earlier)).verification.outcome, outcome);
    assert.equal(saved(w, earlier).reportedTxHash, H1);
    assert.equal(saved(w, earlier).observation.slotConsumed, true);
    await assertHandoffRefused(w, next);
  });
}

const BRANCHES = { 'a settlement': [{ cancelled: false }, {}, 'verified'], 'a mismatch': [{ cancelled: false }, MISMATCH, 'mismatch_unproven'],
  'a mismatch on a cancelled purchase': [{}, MISMATCH, 'mismatch_unproven'], 'a transfer that already settled another purchase': [{ owned: true }, {}, 'mismatch_unproven'] };
for (const [branch, [{ owned, ...options }, answer, outcome]] of Object.entries(BRANCHES)) {
  test(`${branch}, signed by the wallet, records the used number once, also when it is read again`, async (t) => {
    const { w, next, earlier } = await openWorld(t, options);
    lands(w, earlier, H1, answer);
    if (owned) assert.equal((await read(w, reserve(w, next, 'TEST-owner'), H1)).verification.outcome, 'verified');
    for (let reads = 1; reads <= 2; reads++) {
      assert.equal((await read(w, earlier, H1)).verification.outcome, outcome);
      assert.deepEqual(usesOf(w, earlier), walletUse(w, H1), `read ${reads}`);
    }
  });
}

// The shipped store creates purchases only; the older service kept its listing publications in the same tables.
const publicationHandoff = (w, next) => {
  const older = createOperationStore({ db: w.db, handoffSecret: 'TEST-'.repeat(8) }), { terms, expiresAt } = w.operation(next);
  const { operation } = older.createIdempotent({ accountId: w.accountId, kind: 'listing_publication', idempotencyKey: 'TEST-publication', request: {}, status: 'publication_handoff', terms, termsHash: 'f'.repeat(64), expiresAt });
  w.coordinates.save({ operationId: operation.id, kind: 'storage-create', network: 'testnet', from: w.wallet.address, nonceFence: STALE_NONCE, expectedNonce: USED_NONCE, target: `stor-${'0'.repeat(40)}`, payload: {} });
};
test('a listing publication that takes the number during a payment handoff refuses that handoff and the next try', async (t) => {
  const { w, next } = await openWorld(t);
  await assertHandoffRefused(w, next, async () => publicationHandoff(w, next), 'unresolved_payment');
  await assertHandoffRefused(w, next, undefined, 'unresolved_payment');
});

// The purchase service whose source proves that `purchase`'s own signed payment, or every purchase's when none is named, can never run.
const provenService = (w, purchase) => w.serviceWith({ ...w.compose({ withStop: false }).protocol, nativeIntentsSupersededBy: async (operation) => (!purchase || operation.id === purchase.operationId ? [H2] : null) }, { withStop: false });
const failTransition = (w, status) => w.db.exec(`CREATE TEMP TRIGGER test_failure BEFORE UPDATE OF status ON operations WHEN NEW.status = '${status}' BEGIN SELECT RAISE(ABORT, 'TEST-storage-failure'); END`);
test('when saving the settlement fails, neither the settlement nor the other reservation changes, and a new read saves the settlement', async (t) => {
  const { w, next, earlier } = await openWorld(t);
  await assertHandoffIssued(w, next);
  lands(w, earlier, H1, { observation: { status: 'pending' } });
  await read(w, earlier, H1);
  lands(w, earlier, H1);
  const before = w.rows(), open = snapshot(w, next);
  failTransition(w, 'settled_verified');
  await assert.rejects(read(w, earlier), /TEST-storage-failure/);
  assert.equal(w.rows(), before, 'no observation, verification, used number, status or event is saved');
  w.db.exec('DROP TRIGGER test_failure');
  assert.equal((await read(w, earlier)).operation.status, 'settled_verified');
  assert.deepEqual(snapshot(w, next), open, 'the next purchase stays open: its own payment is not proven over');
  assert.deepEqual(usesOf(w, earlier), walletUse(w, H1));
});
test('when saving the end of the other reservation fails, the settlement is saved and the other reservation is unchanged, and a new read ends it', async (t) => {
  const { w, next, earlier } = await openWorld(t);
  await assertHandoffIssued(w, next);
  lands(w, earlier, H1);
  const open = snapshot(w, next);
  w.service = provenService(w, next);
  failTransition(w, 'superseded');
  const { operation, verification } = await read(w, earlier, H1);
  assert.deepEqual([operation.status, verification.nativeNonceResolved], ['settled_verified', false]);
  assert.deepEqual(snapshot(w, next), open);
  assert.deepEqual(usesOf(w, earlier), walletUse(w, H1));
  w.db.exec('DROP TRIGGER test_failure');
  assert.equal((await read(w, earlier)).verification.nativeNonceResolved, true);
  assert.equal(statusOf(w, next), 'superseded');
  assert.equal(saved(w, next).verifiedAt, null, 'the next purchase does not count as paid');
  assert.deepEqual(usesOf(w, earlier), walletUse(w, H1));
});

const DIFFERENCES = { 'at another number': [{ nonce: USED_NONCE + 1 }], 'on another network': [{ network: 'TEST-network' }], 'on another chain': [{ chainIdentity: OTHER_CHAIN }],
  'that already ended': [...PURCHASE_TERMINAL_STATUSES].map((status) => ({ status })) };
for (const [label, differences] of Object.entries(DIFFERENCES)) {
  test(`a late settlement leaves a reservation ${label} as it was and ends only the open one at its own number, once that one's own payment is proven over`, async (t) => {
    const { w, next, earlier } = await openWorld(t);
    const others = differences.map((difference, index) => reserve(w, next, `TEST-other-${index}`, difference)), same = reserve(w, next, 'TEST-same');
    const before = others.map((other) => snapshot(w, other));
    lands(w, earlier, H1);
    assert.equal((await read(w, earlier, H1)).operation.status, 'settled_verified');
    assert.equal(statusOf(w, same), 'payment_handoff');
    w.service = provenService(w);
    await read(w, earlier);
    assert.deepEqual(others.map((other) => snapshot(w, other)), before);
    assert.equal(statusOf(w, same), 'superseded');
  });
}
