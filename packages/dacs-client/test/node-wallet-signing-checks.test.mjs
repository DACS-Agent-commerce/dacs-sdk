import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementRequest, T0 } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { PURCHASE_STATUS_HELP } from '../src/purchases.mjs';

const feeCeilingOs = '50000000000';
const later = T0 + 60000;
const iso = ms => new Date(ms).toISOString();

async function setup(t, create = false) {
  let stopped = false, purchase, read = () => null;
  const purchases = { findByJobId: id => read(id) };
  const w = await keystoreWorld(t, keystoreDir(t).file(), { purchases, stopped: () => stopped });
  const counts = await buildCountingSigns(t, w);
  const wallet = w.session.wallet, agreement = await agreementRequest(w, { complete: true });
  const { jobId, transaction, network } = agreement.params[0];
  const address = wallet.getPublicAccount().address, hash = 'a'.repeat(64);
  const payee = transaction.content.data[1].data.terms.payoutBindings[0].payeeAddress;
  const transfer = to => ({ method: 'sendTransaction', params: [buildNativeTransferPayload({
    from: address, to, amountOs: '1000000000', nonce: w.node.nonce + 1, timestamp: T0, encoding: 'os-string',
  })] });
  const protocol = {
    sessionBegin: { scope: { expiresAt: later }, approvalSnapshot: { originalDeadline: later, currentDeadline: later, expiresAt: later } },
    sessionDelegation: { payload: { expiresAt: later } }, sessionCommandCapability: { expiresAt: later },
  };
  const lane = walletLane({ network, chainIdentity: transaction.content.chainIdentity, address });
  const laneKey = walletLaneKey(lane);
  if (!create) {
    await w.journal.put(laneKey, { lane, stage: 'broadcast-accepted', hash, nonce: 1, signedTransaction: { ...transaction, hash } });
    protocol.agreement = { terms: { deadline: later }, artifact: transaction.content.data[1].data, anchorReceipt: { transactionRef: { value: hash } } };
    protocol.nativePaymentLaneIssued = true;
    w.node.nonce = transaction.content.nonce;
  }
  purchase = { status: create ? 'agreement_pending' : 'payment_handoff', expiresAt: iso(later),
    terms: { buyer: { wallet: address }, approvalExpiresAt: iso(later), protocol: { jobId, sellerTransport: { delegation: true } } }, state: { protocol } };
  read = id => id === jobId ? purchase : null;
  const request = create ? agreement : transfer(payee);
  return { w, counts, wallet, request, purchase, protocol, transfer, payee, laneKey,
    answerWith: row => { purchase = row; }, forget: () => { purchase = null; }, stop: () => { stopped = true; } };
}

async function authorize(wallet, request) {
  const preview = await wallet.preparePaidWrite(request, { feeCeilingOs });
  return wallet.authorizePaidWrite(preview.prepared, preview.content);
}

async function exercise(t, create, change, code) {
  const context = await setup(t, create), { w, counts, wallet, request } = context;
  const paidApproval = await authorize(wallet, request);
  let checks = 0;
  const before = counts.inSign, nonce = w.node.nonce;
  const check = ({ phase }) => {
    if (phase !== 'sign' || ++checks !== (create ? 2 : 1)) return;
    change({ ...context, clock: w.clock });
  };
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }), feeCeilingOs, [check]);
  assert.equal(checks, create ? 2 : 1);
  assert.equal(answer.error?.code, code);
  assert.equal(counts.inSign, before);
  assert.equal(w.node.nonce, nonce);
  assert.deepEqual(w.effects(), []);
}

for (const create of [false, true]) {
  const write = create ? 'Agreement after the key journal write' : 'payment';
  test(write + ' checks the session stop at the key', t =>
    exercise(t, create, ({ stop }) => stop(), 'writes_stopped'));
  test(write + ' checks the current payment deadline at the key', t =>
    exercise(t, create, ({ purchase }) => { purchase.expiresAt = iso(T0); }, 'payment_window_elapsed'));
  const signedIn = create ? 'agreement_pending' : 'payment_handoff';
  for (const status of Object.keys(PURCHASE_STATUS_HELP).filter(name => name !== signedIn)) {
    test(`${write} is not signed for a purchase that became ${status}`, t =>
      exercise(t, create, ({ purchase }) => { purchase.status = status; }, 'approval_scope_changed'));
  }
  for (const status of [undefined, null, 'TEST-unknown']) {
    test(`${write} is not signed for a purchase with the status ${status}`, t =>
      exercise(t, create, ({ purchase }) => { purchase.status = status; }, 'approval_unreadable'));
  }
  test(`${create ? 'Agreement' : write} is not signed for a purchase cancelled after its permit`, async t => {
    const { w, wallet, counts, request, purchase } = await setup(t, create);
    const paidApproval = await authorize(wallet, request), before = counts.inSign;
    purchase.status = 'cancelled';
    const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
    assert.equal(answer.error?.code, 'approval_scope_changed');
    assert.equal(counts.inSign, before);
    assert.deepEqual(w.effects(), []);
  });
  test(`${create ? 'Agreement' : write} is signed once for a purchase in ${signedIn}`, async t => {
    const { w, wallet, counts, request } = await setup(t, create);
    const paidApproval = await authorize(wallet, request), before = counts.inSign;
    const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
    assert.equal(answer.error?.code, undefined);
    assert.equal(counts.inSign, before + 1);
    assert.equal(w.node.broadcasts.length, 1);
  });
  test(write + ' checks the seller delegation at the key', t =>
    exercise(t, create, ({ protocol, clock }) => { protocol.sessionDelegation.payload.expiresAt = T0 + 1; clock.advance(1); }, 'session_key_expired'));
}

test('the Agreement needs an active seller command key at signing', t =>
  exercise(t, true, ({ protocol }) => { protocol.sessionCommandCapability.expiresAt = T0; }, 'session_key_expired'));

test('payment needs a readable approval time at signing', t =>
  exercise(t, false, ({ purchase }) => { purchase.expiresAt = 'invalid'; }, 'approval_unreadable'));

test('payment needs the retained Agreement of its purchase', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.anchorReceipt.transactionRef.value = 'b'.repeat(64); }, 'approval_scope_changed'));

test('the Agreement needs the same purchase after the key journal write', t =>
  exercise(t, true, ({ forget }) => forget(), 'approval_unreadable'));

test('payment checks the deadline saved with the seller session', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.approvalSnapshot.currentDeadline = T0; }, 'payment_window_elapsed'));

test('payment checks the deadline in the Agreement', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.terms.deadline = T0; }, 'payment_window_elapsed'));

const other = '0x' + '2'.repeat(64);

async function paidPurchase(t, stage = 'observed') {
  const context = await setup(t), { w, wallet, purchase, request } = context;
  const { address } = wallet.getPublicAccount(), { network, chainIdentity } = wallet.getWriteProfile().transportBinding;
  const hash = 'b'.repeat(64), nonce = request.params[0].content.nonce;
  await w.journal.put(nativeWalletLaneKey({ network, chainIdentity }, address), { stage, nonce, hash, signedTransaction: { ...request.params[0], hash } });
  w.node.nonce = nonce;
  purchase.status = 'settled_verified';
  purchase.expiresAt = iso(T0);
  return context;
}

test('a fresh transfer to another address after a settled purchase signs once', async t => {
  const { w, wallet, counts, transfer, payee } = await paidPurchase(t);
  assert.notEqual(other, payee);
  const request = transfer(other), paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.success, true, answer.error?.code);
  assert.equal(counts.inSign, before + 1);
  assert.deepEqual(w.node.broadcasts.map(tx => tx.content.to), [other]);
});

test('a fresh transfer to the settled payee is refused', async t => {
  const { w, wallet, counts, transfer, payee, purchase } = await paidPurchase(t);
  purchase.expiresAt = iso(later);
  const request = transfer(payee), paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.error?.code, 'approval_scope_changed');
  assert.equal(counts.inSign, before);
  assert.deepEqual(w.effects(), []);
});

test('a second transfer to the payee needs native readback before preview', async t => {
  const { w, wallet, counts, transfer, payee } = await paidPurchase(t, 'broadcast-accepted');
  const before = counts.inSign;
  await assert.rejects(wallet.preparePaidWrite(transfer(payee), { feeCeilingOs }), { code: 'outcome_unknown' });
  assert.equal(counts.inSign, before);
  assert.deepEqual(w.effects(), []);
});

test('a purchase permit covers only the approved payee', async t => {
  const { w, wallet, counts, request, transfer } = await setup(t);
  const paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(transfer(other), { paidApproval }));
  assert.equal(answer.error?.code, 'paid_approval_mismatch');
  assert.equal(counts.inSign, before);
  assert.deepEqual(w.effects(), []);
});

async function checkRetained(t, change, code) {
  const { w, counts, wallet, request, laneKey } = await setup(t);
  const record = await w.journal.get(laneKey);
  change(record);
  await w.journal.put(laneKey, record);
  const paidApproval = await authorize(wallet, request), before = counts.inSign, nonce = w.node.nonce;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.error?.code, code);
  assert.equal(counts.inSign, before);
  assert.equal(w.node.nonce, nonce);
  assert.deepEqual(w.effects(), []);
}

test('payment needs an accepted CREATE lane', t =>
  checkRetained(t, record => { record.stage = 'broadcast-started'; }, 'approval_unreadable'));

test('payment needs an artifact kind on the retained lane', t =>
  checkRetained(t, record => { delete record.signedTransaction.content.data[1].metadata.artifactKind; }, 'approval_unreadable'));

test('payment refuses a promise even when it carries the purchase fields', t =>
  exercise(t, false, ({ purchase, answerWith }) => answerWith(Object.assign(Promise.resolve(purchase), purchase)), 'approval_unreadable'));

test('payment checks the job of the returned purchase', t =>
  exercise(t, false, ({ purchase }) => { purchase.terms.protocol.jobId = 'another-job'; }, 'approval_scope_changed'));

test('payment checks the buyer of the returned purchase', t =>
  exercise(t, false, ({ purchase }) => { purchase.terms.buyer.wallet = other; }, 'approval_scope_changed'));

test('payment checks the approval expiry in the purchase terms', t =>
  exercise(t, false, ({ purchase }) => { purchase.terms.approvalExpiresAt = iso(T0); }, 'payment_window_elapsed'));

test('payment checks the signed deadline in the retained CREATE', t =>
  checkRetained(t, record => { record.signedTransaction.content.data[1].data.terms.deadline = T0; }, 'payment_window_elapsed'));

test('payment checks the signed Agreement deadline saved with the purchase', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.artifact.terms.deadline = T0; }, 'payment_window_elapsed'));

test('payment checks the end of the seller session begin scope', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.scope.expiresAt = T0; }, 'session_key_expired'));

test('payment checks the expiry of the seller session approval snapshot', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.approvalSnapshot.expiresAt = T0; }, 'session_key_expired'));
