import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { issuedTransfer, intentFor, laneFor } = await import('./helpers/unpaid-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');
const { purchaseCommitment, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { twoSidedOrder } = await import('../src/host/purchase-ops.mjs');
const DAY = 86_400_000, BLOCK = 7, FENCE = 1;

// A two-sided order with its payment handed to the wallet, saved as the service saves it.
async function handOut(w) {
  const purchase = await w.seedCommitted('TEST-account-look', { status: 'approved', createNonce: FENCE, twoSided: true });
  const { operationId } = purchase, terms = structuredClone(w.operation(purchase).terms);
  terms.protocol.wireProfile = { ...terms.protocol.wireProfile, modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1' };
  const termsHash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), termsHash, operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(termsHash, operationId);
  const operation = w.operation(purchase), { protocol } = operation.state, { network, seller: { payee: target }, price: { amountOs } } = terms;
  const from = w.wallet.address, coords = { nonceFence: FENCE, expectedNonce: FENCE + 1 };
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: coords.expectedNonce, timestamp: NOW, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId, kind: 'dem-transfer', network, from, ...coords, target, amountOs, payload });
  const handed = { ...protocol, paymentRequest: HANDED_TO_WALLET }, receipt = protocol.agreement.anchorReceipt;
  w.ops.transition(operationId, 'approved', 'payment_handoff', { state: { protocol: handed }, data: { ...coords, payloadHash,
    recheck: 'public-chain-read', commitment: purchaseCommitment(operation), sellerCommitmentWitness: sellerCommitmentWitness(protocol.commitment) } });
  w.ops.transition(operationId, 'payment_handoff', 'payment_handoff', { state: { protocol: { ...handed, nativePaymentLaneIssued: true } },
    event: 'protocol_native_wallet_guard_issued', data: { createHash: receipt.transactionRef.value, createNonce: Number(receipt.nonce) } });
  return purchase;
}

// The wallet's own journal keeps the sent payment, and the node reports it in a block.
async function sent(w, purchase) {
  const tx = w.signedTransfer(purchase, { reference_block: BLOCK - 1 }), coords = w.coordinates.get(purchase.operationId);
  const row = issuedTransfer('broadcast-accepted', { ...tx, status: '', blockNumber: null }, await w.native.source.observeBinding());
  await w.durable.put(laneFor(row), row);
  await w.durable.put(intentFor(row), row);
  const body = { ...tx, status: 'confirmed', blockNumber: BLOCK, content: { ...transferContent(coords), ...tx.content } };
  w.node.set(purchase, tx);
  w.node.answer(tx.hash, { body, observation: withTransaction({ status: 'included', txHash: tx.hash, payer: coords.from, payee: coords.target,
    amountOs: coords.amountOs, blockNumber: BLOCK, execution: 'executed', nonce: coords.expectedNonce, sourceDisposition: 'included', includedAt: NOW }, body) });
  return tx.hash;
}

// The buyer's program starts again after the purchase link has ended.
async function afterRestart(t, paid = true, saveMore = () => {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), purchase = await handOut(w);
  assert.equal(twoSidedOrder(w.operation(purchase)), true);
  const hash = paid ? await sent(w, purchase) : null, { operationId, token } = purchase;
  saveMore(w, operationId, hash);
  await w.restart();
  w.clock += 8 * DAY;
  const sellerCalls = t.mock.fn(async operation => operation);
  const service = w.serviceWith({ ...w.protocol, recheck: sellerCalls }, { withStop: false, purchaseChecks: { finalResultFrom: 'not-active' } });
  const settled = () => w.history(purchase).filter(event => event.type === 'settled_verified').length;
  return { w, purchase, hash, service, sellerCalls, settled, owner: { accountId: w.accountId, operationId }, link: { operationId, token } };
}

// The ended link still reads its own open payment (portal-capability.test.mjs), but it can't ask for a live step.
async function onlyTheOwner({ w, service, owner, link }) {
  const before = w.rows();
  for (const request of [{ ...owner, accountId: 'TEST-other' }, { ...owner, operationId: 'TEST-missing' },
    { ...owner, token: undefined }, { ...owner, token: 'TEST-wrong' }, { ...link, resume: true }]) {
    await assert.rejects(service.protocolRecheck(request), { code: 'not_found' });
  }
  assert.equal(w.rows(), before);
}

test('after a restart and the end of the link only the owner finds the payment, and two looks settle it once', async t => {
  const order = await afterRestart(t), { w, service, owner, hash, settled } = order;
  await onlyTheOwner(order);
  const answers = await Promise.all([service.protocolRecheck(owner), service.protocolRecheck(owner)]);
  assert.deepEqual(answers.map(answer => answer.operation.status), ['settled_verified', 'settled_verified']);
  assert.equal(w.coordinates.get(owner.operationId).reportedTxHash, hash);
  assert.equal(settled(), 1);
  await onlyTheOwner(order);
  assert.equal((await service.protocolRecheck(owner)).operation.status, 'settled_verified');
  assert.equal(settled(), 1);
  assert.equal(order.sellerCalls.mock.callCount(), 0);
  assert.equal(w.sends(), 0);
});

test('with no sent payment the purchase stays open for its payment', async t => {
  const { w, purchase, service, owner } = await afterRestart(t, false), before = w.rows();
  const { verification } = await service.protocolRecheck(owner);
  assert.equal(verification.outcome, 'no_transaction_reported');
  assert.equal(w.rows(), before);
  assert.equal(w.operation(purchase).status, 'payment_handoff');
  assert.equal(w.sends(), 0);
});

const OTHER = 'b2'.repeat(32);
// The stage, the saved transfer, and how many separate events saved one after the settlement.
const transferOf = (w, purchase) => {
  const { stage, transfer } = w.operation(purchase).state.protocol;
  return [stage, transfer, w.history(purchase).filter(event => event.type === 'protocol_native_transfer_observed').length];
};
const pointer = (w, id, hash) => assert.equal(w.coordinates.reportHash(id, hash), true);
for (const [name, { paid = true, save, unreadable = false, settles = false }] of Object.entries({
  'a saved hash the portal reported': { settles: true, save(w, id, hash) {
    pointer(w, id, hash);
    w.ops.transition(id, 'payment_handoff', 'broadcast_reported', { data: { txHash: hash, source: 'portal' } });
  } },
  'a saved hash the journal holds too': { settles: true, save: pointer },
  'a saved hash other than the journal holds': { save: (w, id) => pointer(w, id, OTHER) },
  'a saved hash and no journal payment': { paid: false, save: (w, id) => pointer(w, id, OTHER) },
  'a saved hash and an unreadable journal': { unreadable: true, save: pointer },
  'no saved hash and an unreadable journal': { unreadable: true },
  'a journal payment the readback rejected before': { save: (w, id, hash) => w.ops.record(id, 'pointer_rejected', { txHash: hash }) },
})) {
  test(`after a restart ${name} ${settles ? 'settles once' : 'keeps the purchase open'}`, async t => {
    const { w, purchase, hash, service, owner, settled } = await afterRestart(t, paid, save), before = w.rows();
    if (unreadable) w.failEntries();
    if (settles) {
      for (let look = 0; look < 2; look++) assert.equal((await service.protocolRecheck(owner)).operation.status, 'settled_verified');
      assert.equal(w.coordinates.get(owner.operationId).reportedTxHash, hash);
      // The settlement and its transfer are one commit.
      assert.deepEqual(transferOf(w, purchase), ['payment-observed', { txHash: hash, blockNumber: BLOCK, includedAt: NOW }, 0]);
    } else {
      await assert.rejects(service.protocolRecheck(owner), { code: 'payment_recovery_uncertain' });
      assert.equal(w.rows(), before);
      assert.equal(w.operation(purchase).status, 'payment_handoff');
    }
    assert.equal(settled(), Number(settles));
    assert.equal(w.sends(), 0);
  });
}

test('the ended link saves the transfer in the settlement commit, and the owner\'s look adds nothing', async t => {
  const { w, purchase, hash, service, owner, link, settled } = await afterRestart(t);
  assert.equal((await service.protocolRecheck(link)).operation.status, 'settled_verified');
  const saved = w.rows();
  assert.deepEqual(transferOf(w, purchase), ['payment-observed', { txHash: hash, blockNumber: BLOCK, includedAt: NOW }, 0]);
  await service.protocolRecheck(owner);
  assert.equal(w.rows(), saved);
  assert.equal(settled(), 1);
  assert.equal(w.sends(), 0);
});

test('a payment that a report settled gets its transfer from the owner\'s look, once', async t => {
  const { w, purchase, hash, service, owner, settled } = await afterRestart(t);
  // A report saves the transfer in the step after the settlement; the program can stop between the two.
  assert.equal((await service.verifyDeal({ ...owner, token: purchase.token, txHash: hash, attachOnly: true })).operation.status, 'settled_verified');
  assert.deepEqual(transferOf(w, purchase), ['seller-committed', undefined, 0]);
  await service.protocolRecheck(owner);
  const saved = w.rows();
  assert.deepEqual(transferOf(w, purchase), ['payment-observed', { txHash: hash, blockNumber: BLOCK, includedAt: NOW }, 1]);
  assert.equal(w.service.status(w.accountId, purchase.operationId, purchase.token).protocol.payment.txHash, hash);
  await service.protocolRecheck(owner);
  assert.equal(w.rows(), saved);
  assert.equal(settled(), 1);
  assert.equal(w.sends(), 0);
});

test('an owner\'s look at an order with no handed-out payment reads no payment', async t => {
  const w = await retainedLaneWorld(t, standIns), purchase = await w.seedCommitted('TEST-unpaid', { twoSided: true });
  const before = w.rows(), reads = w.counters.entries;
  const { operation, verification } = await w.service.protocolRecheck({ accountId: w.accountId, operationId: purchase.operationId });
  assert.deepEqual([operation.status, verification], ['awaiting_approval', null]);
  assert.equal(w.rows(), before);
  assert.equal(w.counters.entries, reads);
});

test('a payment is not matched to a handout whose saved number is damaged', async t => {
  const { w, service, owner, settled } = await afterRestart(t);
  w.db.prepare('UPDATE write_coordinates SET nonce_fence = nonce_fence - 1 WHERE operation_id = ?').run(owner.operationId);
  const before = w.rows(), reads = w.counters.entries;
  assert.deepEqual((await service.protocolRecheck(owner)).verification, { outcome: 'not_matched_yet' });
  assert.equal(w.rows(), before);
  assert.equal(w.counters.entries, reads);
  assert.equal(settled(), 0);
});
