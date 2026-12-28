// The payment receipts a verified native protocol purchase shows in its public status, read from the stored operation,
// coordinates and event history, over rows the product's own writers leave: a native purchase taken through the real
// approval, handoff and one-time wallet guard, the rows the native transport keeps when the wallet sends, and the portal's
// reports. Only the node, the seller endpoint and the listing and commitment readbacks are stand-ins
// (retained-native-lane-world.mjs). No seller port, host or completed buyer world is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world.mjs');
const { paymentReceipts } = await import('../../packages/dacs-client/src/dacs/purchase-completion.mjs');
const { nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');

const A = 'a1'.repeat(32), B = 'b2'.repeat(32), LATER = { timestamp: NOW + 1 };
const code = (expected) => (error) => error?.code === expected;
const ofType = (w, p, type) => w.history(p).filter((event) => event.type === type);
const reports = (w, p) => ofType(w, p, 'broadcast_reported').map((event) => event.data);
const receipts = (w, p) => { const { payment, paymentRecovery } = w.protocolStatus(p); return { payment, paymentRecovery }; };
const noReceipt = (w, p) => {
  const view = w.protocolStatus(p);
  assert.equal(Object.hasOwn(view, 'payment'), false);
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false);
};
const verifyDeal = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
const laneRefusal = (w, p) => w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key });

async function issued(t, key, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  return { w, p: await w.issue(key) };
}

// A purchase whose wallet sent A, reported by the portal while pending, then executed and rechecked to verified.
async function verifiedPurchase(t, key) {
  const { w, p } = await issued(t, key);
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'pending' });
  await w.reportPortal(p, A);
  w.node.set(p, payment);
  const { verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'verified');
  return { w, p, hash: A };
}

test('a portal transition naming another hash yields neither receipt and a later attach of the same hash keeps the first source', async (t) => {
  const { w, p } = await issued(t, 'TEST-other-hash'), { hash: A } = w.signedTransfer(p), { hash: B, content } = w.signedTransfer(p, LATER);
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: B, content, mode: 'pending' });
  await w.reportPortal(p, B);
  assert.equal(w.operation(p).status, 'broadcast_reported');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, B);
  assert.deepEqual(reports(w, p), [{ txHash: B, source: 'portal' }]);
  assert.deepEqual((await w.durable.entries()).filter(([key]) => key.startsWith('devnet/native-transfer/')).map(([key]) => key), [`devnet/native-transfer/${A}`]);
  noReceipt(w, p);
  w.node.set(p, { hash: B, content, mode: 'executed' });
  assert.equal((await verifyDeal(w, p, B)).verification.outcome, 'verified');
  assert.deepEqual(reports(w, p), [{ txHash: B, source: 'portal' }]);
  assert.deepEqual(ofType(w, p, 'reported_hash_replaced'), []);
  assert.deepEqual(receipts(w, p), w.receiptsFor(p, B, 'portal'));
});

test('a payment attached by the journal recovery shows both receipts with the journal source after a clean restart', async (t) => {
  const { w, p } = await issued(t, 'TEST-restart-recovery', { fileBacked: true });
  const payment = w.signedTransfer(p), { hash: A } = payment;
  w.node.set(p, payment);
  const sent = await w.sendRecorded(p, { ...payment, stage: 'broadcast-accepted' });
  const approvals = w.table('approvals'), challenges = w.table('challenges');
  await w.restart();
  assert.equal(w.operation(p).status, 'payment_handoff');
  await assert.rejects(laneRefusal(w, p), code('native_payment_already_issued'));
  assert.equal(ofType(w, p, 'protocol_native_wallet_guard_issued').length, 1);
  const { operation } = await w.recheck(p);
  assert.equal(operation.status, 'settled_verified');
  assert.deepEqual(reports(w, p), [{ txHash: A, source: 'retained-native-journal' }]);
  assert.deepEqual(receipts(w, p), w.receiptsFor(p, A, 'retained-native-journal'));
  assert.equal(w.sends(), 0);
  const journal = new Map(await w.durable.entries());
  for (const key of [`devnet/native-transfer/${A}`, nativeWalletLaneKey(w.native.source.pins, w.wallet.address)]) {
    assert.deepEqual([journal.get(key).hash, journal.get(key).nonce, journal.get(key).signedTransaction], [A, sent.nonce, sent.signedTransaction], key);
  }
  assert.equal(w.table('approvals'), approvals);
  assert.equal(w.table('challenges'), challenges);
  await assert.rejects(laneRefusal(w, p), code('native_payment_lane_held'));
  assert.equal(ofType(w, p, 'protocol_native_wallet_guard_issued').length, 1);
});

test('a saved payment pointer without a source transition is completed from the journal and yields both receipts once', async (t) => {
  const { w, p } = await issued(t, 'TEST-saved-pointer');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  assert.equal(w.coordinates.reportHash(p.operationId, A), true);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.deepEqual(reports(w, p), []);
  const first = await w.recheck(p);
  assert.equal(first.verification.outcome, 'verified');
  assert.equal(w.operation(p).status, 'settled_verified');
  assert.deepEqual(reports(w, p), [{ txHash: A, source: 'retained-native-journal' }]);
  assert.deepEqual(receipts(w, p), w.receiptsFor(p, A, 'retained-native-journal'));
  const history = w.history(p), shown = receipts(w, p);
  await w.recheck(p);
  assert.deepEqual(w.history(p), history);
  assert.deepEqual(receipts(w, p), shown);
  assert.equal(w.sends(), 0);
  // A saved pointer the journal does not hold, and a journal that cannot be read, complete nothing.
  for (const [name, seed] of [['journal holds another hash', (other) => other.w.sendRecorded(other.p, { hash: B })], ['journal unreadable', (other) => other.w.failEntries()]]) {
    const other = await issued(t, `TEST-saved-pointer-${name}`);
    await seed(other);
    other.w.coordinates.reportHash(other.p.operationId, A);
    const error = await other.w.recheck(other.p).then(() => null, (refusal) => refusal);
    assert.equal(error?.code, 'payment_recovery_uncertain', name);
    if (name === 'journal unreadable') assert.equal(error.cause?.message, 'TEST-entries-failed');
    assert.deepEqual(reports(other.w, other.p), [], name);
    assert.equal(other.w.operation(other.p).status, 'payment_handoff', name);
    assert.equal(other.w.coordinates.get(other.p.operationId).reportedTxHash, A, name);
  }
});

test('a payment verified through verify_deal shows its payment receipt and no recovery receipt', async (t) => {
  const { w, p } = await issued(t, 'TEST-verify-deal');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  assert.equal((await verifyDeal(w, p, A)).verification.outcome, 'verified');
  assert.deepEqual(reports(w, p), [{ txHash: A, source: 'verify_deal' }]);
  const view = w.protocolStatus(p);
  assert.deepEqual(view.payment, w.receiptsFor(p, A, 'verify_deal').payment);
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false);
});

test('a native protocol purchase never reaches the nonce slot path and never shows a payment receipt with that source', async (t) => {
  const claimed = await issued(t, 'TEST-cancel-claimed');
  await claimed.w.claimRow(claimed.p);
  const { from, payload } = claimed.w.coordinates.get(claimed.p.operationId);
  assert.equal(await claimed.w.native.source.nativeTransferClaimed(from, payload), 'signature-lease');
  const failed = await issued(t, 'TEST-cancel-wallet-error');
  await failed.w.reportWalletError(failed.p);
  assert.equal(failed.w.operation(failed.p).status, 'payment_handoff');
  // Next to it, wallets whose confirmation or broadcast was started, and one a relay sends for.
  const confirming = await issued(t, 'TEST-cancel-confirming'), sending = await issued(t, 'TEST-cancel-sending'), relayed = await issued(t, 'TEST-cancel-relayed', { ownRpc: false });
  await confirming.w.recordPasses({ hash: A, content: transferContent(confirming.w.coordinates.get(confirming.p.operationId)) }, [['p1', 'signed'], ['p1', 'confirm-started']]);
  confirming.w.node.set(confirming.p, { hash: A, mode: 'not-found' });
  await sending.w.sendRecorded(sending.p, { hash: A, stage: 'broadcast-started' });
  for (const { w, p } of [confirming, sending, relayed]) assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
  for (const { w, p } of [claimed, failed, confirming, sending, relayed]) {
    let slotReads = 0;
    const read = w.chain.findTransferAtNonce;
    w.chain.findTransferAtNonce = (...args) => { slotReads++; return read(...args); };
    const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(result.cancelled, p === failed.p);
    assert.equal(w.operation(p).status, p === failed.p ? 'cancelled' : 'payment_uncertain');
    assert.equal(slotReads, 0);
    assert.deepEqual(w.history(p).filter((event) => event.data?.source === 'nonce-slot-readback'), []);
    noReceipt(w, p);
  }
});

test('a verified payment without the saved transfer or without a source transition yields neither receipt', async (t) => {
  const { w, p, hash: A } = await verifiedPurchase(t, 'TEST-receipt-gates');
  const inputs = () => ({ operation: structuredClone(w.operation(p)), coordinates: structuredClone(w.coordinates.get(p.operationId)), history: structuredClone(w.history(p)) });
  assert.deepEqual({ ...paymentReceipts(inputs()) }, w.receiptsFor(p, A, 'portal'));
  const reportOf = (history) => history.find((event) => event.type === 'broadcast_reported');
  const changes = {
    'no saved transfer': (input) => { delete input.operation.state.protocol.transfer; },
    'no source transition': (input) => { input.history = input.history.filter((event) => event.type !== 'broadcast_reported'); },
    'a source outside the five': (input) => { reportOf(input.history).data.source = 'nonce-slot-readback'; },
    'a transition naming another hash': (input) => { reportOf(input.history).data.txHash = B; },
    'no verification time': (input) => { input.coordinates.verifiedAt = null; },
    'an observation of another hash': (input) => { input.coordinates.observation.txHash = B; },
    'an unverified status': (input) => { input.operation.status = 'broadcast_reported'; },
    'no saved pointer': (input) => { input.coordinates.reportedTxHash = null; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const input = inputs();
    change(input);
    assert.deepEqual(paymentReceipts(input), {}, name);
  }
});

test('a recheck whose readback finishes after the saved hash was replaced records nothing and shows no receipt', async (t) => {
  const { w, p } = await issued(t, 'TEST-replaced-during-read');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'pending' });
  await w.reportPortal(p, A);
  w.node.set(p, payment);
  const history = w.history(p);
  const hold = w.holdNodeRead();
  const recheck = w.recheck(p);
  await Promise.race([hold.reached, recheck.then(() => assert.fail('the recheck finished without reading the node'))]);
  assert.equal(w.coordinates.replaceUnobservedHash(p.operationId, B), true);
  hold.release();
  const { verification } = await recheck;
  assert.deepEqual([verification.outcome, verification.txHash, verification.retainedTxHash], ['stale_readback', A, B]);
  const coords = w.coordinates.get(p.operationId);
  assert.equal(coords.reportedTxHash, B);
  assert.equal(coords.observation, null);
  assert.deepEqual(w.history(p), history);
  assert.equal(w.operation(p).status, 'broadcast_reported');
  noReceipt(w, p);
  assert.equal(w.sends(), 0);
});

test('the public status shows both payment receipts from the stored history and drops them when the stored source transition is removed', async (t) => {
  const { w, p, hash: A } = await verifiedPurchase(t, 'TEST-stored-history');
  assert.deepEqual(receipts(w, p), w.receiptsFor(p, A, 'portal'));
  const view = w.protocolStatus(p);
  assert.ok(Object.isFrozen(view.payment));
  assert.ok(Object.isFrozen(view.paymentRecovery));
  w.db.prepare("DELETE FROM operation_events WHERE operation_id = ? AND type = 'broadcast_reported'").run(p.operationId);
  noReceipt(w, p);
  assert.deepEqual(w.service.status(w.accountId, p.operationId, p.token).history.filter((event) => event.type === 'broadcast_reported'), []);
});

test('a verified hash that replaced the saved pointer is rechecked without error and shows its payment receipt', async (t) => {
  const { w, p } = await issued(t, 'TEST-replaced-pointer'), { hash: A } = w.signedTransfer(p), { hash: B, content } = w.signedTransfer(p, LATER);
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: A, mode: 'pending' });
  await w.reportPortal(p, A);
  w.node.set(p, { hash: B, content, mode: 'pending' });
  await verifyDeal(w, p, B);
  assert.deepEqual(ofType(w, p, 'reported_hash_replaced').map((event) => event.data), [{ txHash: B, source: 'verify_deal' }]);
  assert.equal(w.operation(p).status, 'broadcast_reported');
  w.node.set(p, { hash: B, content, mode: 'executed' });
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
  const view = w.protocolStatus(p);
  assert.deepEqual(view.payment, w.receiptsFor(p, B, 'verify_deal').payment);
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false);
});

test('a stored source-readback payment source shows the payment receipt and no recovery receipt through the public status', async (t) => {
  const { w, p, hash: A } = await verifiedPurchase(t, 'TEST-source-readback');
  const control = receipts(w, p);
  assert.deepEqual(control, w.receiptsFor(p, A, 'portal'));
  w.db.prepare("UPDATE operation_events SET data = json_set(data, '$.source', 'source-readback') WHERE operation_id = ? AND type = 'broadcast_reported'").run(p.operationId);
  const view = w.protocolStatus(p);
  assert.deepEqual(view.payment, control.payment);
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false);
});
