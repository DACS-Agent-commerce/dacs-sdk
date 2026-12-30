import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementRequest, api, T0 } from './helpers/tp1-node-fixture.mjs';
import { OWNER_AUTHORITY, OWNER_ENDPOINT } from './helpers/queued-owner.mjs';
import { causeChain, spiedWorld } from './helpers/node-wallet-signing-spy.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
import { bindPaymentProof } from '../src/wallet/payment-proof.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { PURCHASE_STATUS_HELP } from '../src/purchases.mjs';

const feeCeilingOs = '50000000000';
const later = T0 + 180000;
const iso = ms => new Date(ms).toISOString();

function saveHandoff(journal, purchase, request) {
  const payload = structuredClone(request.params[0]), { nonce } = payload.content;
  purchase.id = 'TEST-payment';
  const coords = { operationId: purchase.id, expectedNonce: nonce, nonceFence: nonce - 1, payload, payloadHash: payloadHash(payload) };
  bindPaymentProof(journal, { history: () => [{ type: 'payment_handoff' }] }, { get: id => id === purchase.id ? coords : null });
}

async function setup(t, create = false, saved = true) {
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
    // The synthetic retained payment lane uses the same deadline as the approval.
    transaction.content.data[1].data.terms.deadline = later;
    await w.journal.put(laneKey, { lane, stage: 'broadcast-accepted', signatureDomain: BARE_HASH_DOMAIN, hash, nonce: 1, signedTransaction: { ...transaction, hash } });
    protocol.agreement = { terms: { deadline: later }, artifact: transaction.content.data[1].data, anchorReceipt: { transactionRef: { value: hash } } };
    protocol.nativePaymentLaneIssued = true;
    w.node.nonce = transaction.content.nonce;
  }
  purchase = { status: create ? 'agreement_pending' : 'payment_handoff', expiresAt: iso(later),
    terms: { buyer: { wallet: address }, approvalExpiresAt: iso(later), protocol: { jobId, sellerTransport: { delegation: true } } }, state: { protocol } };
  read = id => id === jobId ? purchase : null;
  const request = create ? agreement : transfer(payee);
  if (!create && saved) saveHandoff(w.journal, purchase, request);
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

test('a purchase missing its saved handoff holds the payment at the key', async t => {
  const { w, counts, wallet, request } = await setup(t, false, false);
  const paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.error?.code, 'approval_unreadable');
  assert.equal(counts.inSign, before);
  assert.equal(w.node.broadcasts.length, 0);
});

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

test('payment checks the time left in the retained Agreement when the purchase lasts longer', t =>
  checkRetained(t, record => { record.signedTransaction.content.data[1].data.terms.deadline = T0 + 60_000; }, 'payment_time_too_short'));

test('payment checks the signed Agreement deadline saved with the purchase', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.artifact.terms.deadline = T0; }, 'payment_window_elapsed'));

test('payment checks the end of the seller session begin scope', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.scope.expiresAt = T0; }, 'session_key_expired'));

test('payment checks the expiry of the seller session approval snapshot', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.approvalSnapshot.expiresAt = T0; }, 'session_key_expired'));

for (const [label, leftMs, expectedCode] of [
  ['121 seconds left', 121_000, null],
  ['120 seconds left', 120_000, null],
  ['119 seconds left', 119_000, 'payment_time_too_short'],
]) {
  test(`payment signing with ${label}`, async t => {
    const { w, counts, wallet, request, purchase, protocol } = await setup(t, false);
    const end = T0 + leftMs;
    purchase.expiresAt = iso(end);
    purchase.terms.approvalExpiresAt = iso(end);
    protocol.sessionBegin.scope.expiresAt = end;
    protocol.sessionBegin.approvalSnapshot = { originalDeadline: end, currentDeadline: end, expiresAt: end };
    protocol.sessionDelegation.payload.expiresAt = end;
    protocol.sessionCommandCapability.expiresAt = end;
    protocol.agreement.terms.deadline = end;
    protocol.agreement.artifact.terms.deadline = end;
    const paidApproval = await authorize(wallet, request), before = counts.inSign, nonce = w.node.nonce;
    const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
    if (expectedCode === null) {
      assert.equal(answer.error?.code, undefined);
      assert.equal(counts.inSign, before + 1);
      assert.equal(w.node.broadcasts.length, 1);
    } else {
      assert.equal(answer.error?.code, expectedCode);
      assert.match(answer.error.message, /Less than 2 minutes remain.*outcome is open.*check the original purchase.*do not pay again/i);
      assert.doesNotMatch(answer.error.message, /nothing was (signed|sent|paid)/i);
      assert.equal(counts.inSign, before);
      assert.equal(w.node.nonce, nonce);
      assert.deepEqual(w.effects(), []);
    }
  });
}

test('payment signing refuses when the seller delegation has 119 seconds left', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionDelegation.payload.expiresAt = T0 + 119_000; }, 'payment_time_too_short'));

test('payment signing allows an ended seller command key while approval and delegation have 120 seconds left', async t => {
  const { w, counts, wallet, request, purchase, protocol } = await setup(t, false);
  const end = T0 + 120_000;
  purchase.expiresAt = iso(end);
  purchase.terms.approvalExpiresAt = iso(end);
  protocol.sessionBegin.scope.expiresAt = end;
  protocol.sessionBegin.approvalSnapshot = { originalDeadline: end, currentDeadline: end, expiresAt: end };
  protocol.sessionDelegation.payload.expiresAt = end;
  protocol.sessionCommandCapability.expiresAt = T0 - 1;
  protocol.agreement.terms.deadline = end;
  protocol.agreement.artifact.terms.deadline = end;
  const paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.error?.code, undefined);
  assert.equal(counts.inSign, before + 1);
  assert.equal(w.node.broadcasts.length, 1);
});

test('Agreement signing is unaffected when 119 seconds remain', async t => {
  const { w, counts, wallet, request, purchase, protocol } = await setup(t, true);
  const end = T0 + 119_000;
  purchase.expiresAt = iso(end);
  purchase.terms.approvalExpiresAt = iso(end);
  protocol.sessionBegin.scope.expiresAt = end;
  protocol.sessionBegin.approvalSnapshot = { originalDeadline: end, currentDeadline: end, expiresAt: end };
  protocol.sessionDelegation.payload.expiresAt = end;
  protocol.sessionCommandCapability.expiresAt = end;
  const paidApproval = await authorize(wallet, request), before = counts.inSign;
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }));
  assert.equal(answer.error?.code, undefined);
  assert.equal(counts.inSign, before + 1);
});

for (const [label, delay, expected, withPass, stop] of [
  ['at approval expiry', 180_000, 'payment_window_elapsed', false],
  ['with the payment time reserved', 60_000, null, false],
  ['with no purchase record', 0, 'approval_unreadable', false],
  ['inside an effect pass with time reserved', 0, null, true],
  ['when the host stops during the journal read', 0, 'writes_stopped', false, () => true],
  ['when the stop check fails after the journal read', 0, 'stop_check_failed', true, () => { throw new Error('stop unavailable'); }],
  ['when the stop answer is not a boolean', 0, 'stop_check_invalid', false, () => 'no'],
  ['inside an effect pass with too little time left', 1_000, 'payment_time_too_short', true],
]) {
  test(`a composed buyer checks payment after reopen and the prompt ${label}`, async t => {
    const initial = await finalizedWorld(t);
    await initial.build();
    const address = initial.session.wallet.getPublicAccount().address;
    const { network, transportBinding } = initial.session.wallet.getWriteProfile();
    const { chainIdentity } = transportBinding;
    const to = '0x' + '2'.repeat(64), hash = 'a'.repeat(64), jobId = '01M5YKPJG0248H248H248H248H';
    const deadline = T0 + (withPass ? 120_000 : 180_000);
    const terms = { deadline, payoutBindings: [{ payeeAddress: to }] };
    const lane = walletLane({ network, chainIdentity, address });
    const data = [null, { metadata: { artifactKind: 'Agreement' }, data: { jobId, terms } }];
    await initial.journal.put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', signatureDomain: BARE_HASH_DOMAIN, hash, nonce: 1,
      signedTransaction: { hash, content: { data } } });
    initial.node.nonce = 1;
    await initial.close();

    const purchase = { status: 'payment_handoff', expiresAt: iso(deadline),
      terms: { buyer: { wallet: address }, approvalExpiresAt: iso(deadline), protocol: { jobId } },
      state: { protocol: { nativePaymentLaneIssued: true, agreement: { terms, artifact: { terms }, anchorReceipt: { transactionRef: { value: hash } } } } } };
    const owner = api.createNodeTransportOwner({ endpoint: OWNER_ENDPOINT, transportAuthority: OWNER_AUTHORITY, fetchImpl: initial.node.fetch });
    t.after(() => owner.close());
    let prompts = 0, read = false;
    const state = { onStop() { if (read) state.stopped = stop(); } };
    const journalWrap = journal => ({ ...journal, async get(key) {
      const row = await journal.get(key);
      if (key === walletLaneKey(lane)) read = true;
      return row;
    } });
    const input = {
      owner,
      purchases: { findByJobId: id => id === jobId && expected !== 'approval_unreadable' ? purchase : null },
      approve: async () => { prompts++; w.clock.advance(delay); return true; },
    };
    const w = await finalizedWorld(t, { input, node: initial.node, path: initial.path, ...(stop && { state, journalWrap }) });
    const counts = await buildCountingSigns(t, w);
    const request = { method: 'sendTransaction', params: [buildNativeTransferPayload({
      from: address, to, amountOs: '1000000000', nonce: 2, timestamp: T0, encoding: 'os-string',
    })] };
    saveHandoff(w.journal, purchase, request);
    const send = () => w.send(request);
    const answer = withPass ? await inPlainPass({ ...w, passOwner: owner }, send) : await send();
    assert.equal(prompts, 1);
    assert.equal(answer.error?.code ?? null, expected);
    if (expected === 'payment_time_too_short') {
      assert.match(answer.error.message, /Less than 2 minutes remain before the earliest applicable deadline for this payment/);
    }
    assert.equal(counts.inSign, expected ? 0 : 1);
    assert.equal(w.node.broadcasts.length, expected ? 0 : 1);
    if (expected) {
      assert.equal(w.node.nonce, 1);
      assert.deepEqual(w.effects(), []);
    }
  });
}

for (const reader of [false, true]) {
  test(`a direct wallet checks a retained Agreement ${reader ? 'with' : 'without'} a purchase reader`, async t => {
    const jobId = '01M5YKPJG0248H248H248H248H', hash = 'a'.repeat(64), deadline = T0 + 120_000;
    let purchase;
    const purchases = { findByJobId: id => id === jobId ? purchase : null };
    const w = await spiedWorld(t, { createSession: api.createNodeWalletSession, sessionOptions: reader ? { purchases } : {} });
    const { network, transportBinding } = w.session.wallet.getWriteProfile();
    const { from, to } = w.request.params[0].content;
    const lane = walletLane({ network, chainIdentity: transportBinding.chainIdentity, address: from });
    const terms = { deadline, payoutBindings: [{ payeeAddress: to }] };
    const data = [null, { metadata: { artifactKind: 'Agreement' }, data: { jobId, terms } }];
    await w.journal().put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', signatureDomain: BARE_HASH_DOMAIN, hash, nonce: 1, signedTransaction: { hash, content: { data } } });
    w.node.nonce = 1;
    purchase = { status: 'payment_handoff', expiresAt: iso(deadline),
      terms: { buyer: { wallet: from }, approvalExpiresAt: iso(deadline), protocol: { jobId } },
      state: { protocol: { nativePaymentLaneIssued: true, agreement: { terms, artifact: { terms }, anchorReceipt: { transactionRef: { value: hash } } } } } };
    const request = { method: 'sendTransaction', params: [buildNativeTransferPayload({
      from, to, amountOs: '1000000000', nonce: 2, timestamp: T0, encoding: 'os-string',
    })] };
    if (reader) saveHandoff(w.journal(), purchase, request);
    const answer = await w.session.wallet.request(request);
    if (reader) assert.equal(answer.success, true);
    else {
      assert.equal(answer.error?.code, 'approval_unreadable');
      assert.ok(causeChain(w.session.internalCauseOf(answer)).some(error => error.message.includes('purchases.findByJobId')));
    }
    assert.equal(w.signsInsideSign, reader ? 1 : 0);
    assert.equal(w.node.broadcasts.length, reader ? 1 : 0);
  });
}

test('a direct wallet needs a readable Agreement lane before a native transfer', async t => {
  const cause = new Error('journal unavailable');
  let laneKey;
  const w = await spiedWorld(t, { journalWrap: journal => ({ ...journal, async get(key) {
    if (key === laneKey) throw cause;
    return journal.get(key);
  } }) });
  const { network, transportBinding } = w.session.wallet.getWriteProfile();
  laneKey = walletLaneKey(walletLane({ network, chainIdentity: transportBinding.chainIdentity, address: w.request.params[0].content.from }));
  const answer = await w.send();
  assert.equal(answer.error?.code, 'approval_unreadable');
  assert.ok(causeChain(w.session.internalCauseOf(answer)).includes(cause));
  assert.equal(w.signsInsideSign, 0);
  assert.deepEqual(w.node.broadcasts, []);
});
