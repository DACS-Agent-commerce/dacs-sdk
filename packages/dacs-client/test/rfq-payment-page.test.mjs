// The payment of a negotiated price with the wallet of the web page, over the world of helpers/rfq-payment-world.mjs.
// The page and its window are stand-ins here. They use the calls of a fixed price: the request, the one guard, the wallet, the report.
import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { checking, end, generatedAt, halt, knownBuild, paymentLaneHeld, sent, settledAt, wallet, world } from './helpers/rfq-payment-world.mjs';

const { paymentPossibleUntil } = await import('../src/dacs/protocol-purchases.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
import { PAGE, lane, cancel, CANCELLED, report, handed, pageWallet } from './helpers/rfq-page-wallet.mjs';

const afterEnd = end - generatedAt + 60_000;

test('The page wallet pays a talked price once, and only the exact handed transaction settles it', async t => {
  const f = await world(t), { w, proof, request } = await handed(f), saved = w.saved(), coords = w.coords();
  // The handoff was saved before the page got the request, with the number and the window of the payment.
  assert.deepEqual([w.read().status, saved.stage, saved.signBefore - saved.handedOffAt <= 120_000 && saved.signBefore - saved.handedOffAt > 100_000, coords.handoffs], ['payment_handoff', 'handed', true, 1]);
  const { agreement } = w.read().state.protocol, { content } = request.payload;
  assert.deepEqual([content.from, content.to, content.amount, content.nonce], [wallet, agreement.terms.payee, agreement.terms.price.amountOs, coords.expectedNonce]);
  assert.deepEqual([request.payload, request.expectedNonce, request.paymentFeeCeilingOs], [coords.payload, coords.expectedNonce, saved.quote.feeOs]);
  assert.ok(request.payLeftMs > 100_000 && request.payLeftMs <= 120_000);
  assert.deepEqual(sent(f), [0, 0, 0]);

  const answer = await pageWallet(f, w, request);
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual(sent(f), [1, 1, 1]);
  assert.equal(f.s.asked.length, 1);
  const { hash } = f.node.broadcasts[0];
  assert.equal(answer.data.hash, hash);
  const reported = await report(f, w, { txHash: hash });
  assert.equal(reported.operation.status, 'settled_verified', JSON.stringify(reported.verification));
  for (const action of ['recover', 'pay', 'offer', 'recover']) assert.deepEqual(await w.step(action, proof), settledAt(hash));
  const { stage, holdOs, chargeOs, target } = w.saved();
  assert.deepEqual([stage, holdOs, chargeOs], ['settled', '0', String(BigInt(target.amountOs) + BigInt(target.feeOs))]);
  await assert.rejects(lane(f, w), { code: 'native_payment_lane_held' });
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('The person signs the exact amount, seller, payee and item of the talked price before the handoff', async t => {
  const f = await world(t), w = await f.open(PAGE), offer = await w.step('offer'), { terms } = w.read();
  for (const text of [`${terms.price.amount} DEM`, terms.price.amountOs, terms.seller.claim, terms.seller.payee, `${terms.listing.listingId}@v${terms.listing.version}`, offer.value.totalOs]) {
    assert.ok(offer.approval.message.includes(text), text);
  }
  // The person closes this window: nothing is handed out, and the same price can be offered again.
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
  const proof = await w.approved();
  assert.deepEqual(await w.step('pay', { ...proof, signature: Buffer.alloc(64, 1).toString('base64url') }), { ok: false, code: 'denied' });
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
  assert.equal((await w.step('pay', proof)).value.stage, 'handed');
});

test('A closed wallet window that nobody cancels asks nothing again and frees the number at the end of its time', async t => {
  for (const guarded of [false, true]) {
    const f = await world(t), { w, proof, request } = await handed(f), nonce = w.coords().expectedNonce;
    if (guarded) await lane(f, w);
    else {
      f.s.preview = false;
      await assert.rejects(pageWallet(f, w, request), { code: 'paid_send_declined' });
    }
    const closed = await report(f, w, { walletError: 'closed', walletErrorCode: 'user_rejected' });
    assert.deepEqual([closed.operation.status, closed.verification?.outcome], ['payment_handoff', 'no_transaction_reported']);
    const shown = w.service.status(f.accountId, f.operationId);
    assert.match(JSON.stringify(shown), /does not ask your wallet again/);
    for (const action of ['pay', 'offer', 'recover']) assert.deepEqual(await w.step(action, proof), checking);
    assert.notEqual(w.saved().holdOs, '0');
    f.s.ahead = afterEnd;
    assert.deepEqual(await w.step('recover'), { ok: false, code: 'late' });
    assert.deepEqual([w.read().status, w.saved().holdOs], ['expired', '0']);
    assert.equal(w.events('negotiated_payment_unsigned').length, 1);
    assert.equal(paymentLaneHeld(w.source, wallet, nonce), false);
    assert.deepEqual(sent(f), [0, 0, 0]);
  }
});

// The closed window: before the guard, after it, and without any report of the page.
test('A closed wallet window can be cancelled with the call and the proof of a fixed price', async t => {
  for (const guarded of [false, true]) {
    const f = await world(t), { w, proof, request } = await handed(f), nonce = w.coords().expectedNonce;
    if (guarded) await lane(f, w);
    else await report(f, w, { walletError: 'closed', walletErrorCode: 'user_rejected' });
    assert.equal(paymentLaneHeld(w.source, wallet, nonce), true);
    // A stop before the payment record is saved loses nothing: the next readback saves it.
    if (guarded) halt(w, 'settled');
    const result = await cancel(f, w);
    assert.deepEqual([result.cancelled, result.operation.status], [true, 'cancelled'], result.message);
    if (guarded) assert.notEqual(w.saved().holdOs, '0');
    const again = guarded ? await w.restart(PAGE) : w;
    assert.deepEqual(await again.step('recover'), CANCELLED);
    for (const action of ['pay', 'offer']) assert.equal((await again.step(action, proof)).ok, false);
    const { stage, holdOs, chargeOs } = again.saved();
    assert.deepEqual([stage, holdOs, chargeOs, again.coords().reportedTxHash], ['settled', '0', '0', null]);
    assert.equal(paymentLaneHeld(again.source, wallet, nonce), false);
    assert.equal(again.events('cancelled').length, 1);
    // The window of another tab can no longer sign, and the guard is not given.
    await assert.rejects(lane(f, again), { code: 'native_payment_lane_held' });
    const late = await pageWallet(f, again, request, { guard: false }).catch(error => ({ success: false, error }));
    assert.equal(late.success, false);
    f.s.ahead = afterEnd;
    assert.deepEqual(await again.step('recover'), CANCELLED);
    assert.deepEqual(sent(f), [0, 0, 0]);
  }
});

test('A payment with the terms of a cancelled one is refused before the handoff, because the wallet would never sign it', async t => {
  const f = await world(t), w = await f.open(PAGE), { terms } = w.read();
  const payload = buildNativeTransferPayload({ from: wallet, to: terms.seller.payee, amountOs: terms.price.amountOs, nonce: f.node.nonce + 1, timestamp: f.now(), encoding: 'os-string' });
  assert.equal((await w.source.cancelNativeTransfer({ address: wallet, operationId: 'earlier', payload, unissued: async () => true })).cancelled, true);
  assert.deepEqual(await w.step('offer'), { ok: false, code: 'busy' });
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
});

test('A cancel while the wallet window is still open keeps that window from signing', async t => {
  const f = await world(t), { w, request } = await handed(f);
  let result;
  const answer = await pageWallet(f, w, request, { afterGuard: async () => { result = await cancel(f, w); } }).catch(error => ({ success: false, error }));
  assert.deepEqual([result.cancelled, answer.success], [true, false], result.message);
  assert.deepEqual(sent(f), [0, 0, 0]);
});

test('Every doubt keeps a closed window held, and without the doubt it still ends at the end of its time', async t => {
  const doubts = {
    'the number is used': f => { f.node.nonce += 1; },
    'the number cannot be read': f => { f.s.intercept = (_, call) => call?.message === 'getAddressNonce' && Response.json({ result: 500, response: null, require_reply: false, extra: null }); },
    'the page named a transaction': (f, w) => report(f, w, { txHash: 'ab'.repeat(32) }),
    'the wallet record cannot be read': (f, w) => { const { journal } = w.source, { entries } = journal; journal.entries = async () => { throw new Error('TEST unreadable'); }; return () => { journal.entries = entries; }; },
  };
  for (const [name, doubt] of Object.entries(doubts)) {
    const f = await world(t), { w } = await handed(f), nonce = f.node.nonce;
    const undo = await doubt(f, w);
    const result = await cancel(f, w);
    assert.deepEqual([result.cancelled, w.read().status, w.saved().stage], [false, 'payment_handoff', 'handed'], name);
    assert.notEqual(w.saved().holdOs, '0', name);
    assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), true, name);
    if (typeof undo === 'function') undo();
    Object.assign(f.node, { nonce });
    f.s.intercept = undefined;
    // A number that was read as used and a named transaction stay a doubt, whatever is answered later.
    const lasting = ['the number is used', 'the page named a transaction'].includes(name);
    assert.equal(w.read().status, 'payment_handoff', name);
    f.s.ahead = afterEnd;
    assert.deepEqual(await w.step('recover'), lasting ? checking : { ok: false, code: 'late' }, name);
    if (lasting) assert.equal((await cancel(f, w)).cancelled, false, name);
    assert.deepEqual(sent(f), [0, 0, 0], name);
  }
});

test('A payment that the page signed and never sent is not cancelled as a closed window, only by the proof for its own hash', async t => {
  const f = await world(t), { w: first, request } = await handed(f);
  f.s.onAuthority = ({ phase }) => { if (phase === 'confirmTx') throw new Error('TEST stop after the signature'); };
  await pageWallet(f, first, request).catch(() => {});
  assert.deepEqual(sent(f), [1, 0, 0]);
  await report(f, first, { walletError: 'closed', walletErrorCode: 'user_rejected' });
  assert.equal((await cancel(f, first)).cancelled, false);
  assert.equal(first.read().status, 'payment_handoff');
  const w = await first.restart(PAGE);
  f.s.ahead = afterEnd;
  f.node.version = 'unknown';
  assert.equal((await cancel(f, w)).cancelled, false, 'unknown build');
  knownBuild(f);
  f.node.head = 5_000;
  // The first cancel after the window saves the closing block, a later one has the proof.
  for (let i = 0; i < 3 && w.read().status !== 'cancelled'; i += 1) await cancel(f, w);
  const hash = w.coords().reportedTxHash;
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.deepEqual((await w.step('recover')).value, { stage: 'cancelled', txHash: hash });
  assert.deepEqual([w.saved().stage, w.saved().holdOs, w.saved().chargeOs], ['settled', '0', '0']);
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), false);
  assert.deepEqual(sent(f), [1, 0, 0]);
});

test('A payment of the page that failed on the chain ends by the proof for its own hash and counts its fee', async t => {
  const f = await world(t), { w, request } = await handed(f);
  knownBuild(f, {
    getTransactionStatus: ({ hash }) => f.node.applied.has(hash) && { state: 'failed', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 },
    getTxByHash: ({ hash }) => f.node.applied.has(hash) && { ...nodeTransactionAnswer(f.node.applied.get(hash), { blockNumber: 1 }), status: 'failed' },
  });
  await pageWallet(f, w, request).catch(() => {});
  const { hash } = f.node.broadcasts[0];
  await report(f, w, { txHash: hash });
  await w.step('recover');
  assert.equal(w.read().status, 'payment_uncertain');
  const result = await cancel(f, w);
  assert.equal(result.cancelled, true, result.message);
  assert.deepEqual((await w.step('recover')).value, { stage: 'cancelled', txHash: hash });
  assert.deepEqual([w.saved().holdOs, w.saved().chargeOs], ['0', w.saved().target.feeOs]);
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), false);
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('An answer that names another transaction is not taken, and the real payment still settles', async t => {
  const f = await world(t), { w } = await handed(f), other = 'ab'.repeat(32);
  const wrong = await report(f, w, { txHash: other });
  assert.deepEqual([wrong.operation.status, wrong.verification.outcome], ['payment_handoff', 'not_matched_yet']);
  assert.equal(w.coords().reportedTxHash, null);
  // A named transaction keeps the payment open, also after its time.
  const time = f.s.ahead;
  f.s.ahead = afterEnd;
  assert.deepEqual(await w.step('recover'), checking);
  assert.equal(w.read().status, 'payment_handoff');
  assert.deepEqual(sent(f), [0, 0, 0]);
  f.s.ahead = time;

  const g = await world(t), second = await handed(g);
  await pageWallet(g, second.w, second.request);
  const { hash } = g.node.broadcasts[0];
  assert.equal((await report(g, second.w, { txHash: other })).verification.outcome, 'not_matched_yet');
  assert.equal(second.w.coords().reportedTxHash, null);
  assert.deepEqual(await second.w.step('recover', second.proof), settledAt(hash));
  assert.deepEqual(sent(g), [1, 1, 1]);
});

test('The wallet of the page cannot sign a changed transaction with the guard of this payment', async t => {
  const f = await world(t), { w, request } = await handed(f), { from, to, nonce, timestamp } = request.payload.content;
  const payload = buildNativeTransferPayload({ from, to, nonce, timestamp, amountOs: '1300000000', encoding: 'os-string' });
  let answer;
  try { answer = await pageWallet(f, w, { ...request, payload }); } catch (error) { answer = { success: false, error }; }
  assert.deepEqual([answer.success, answer.error.code, sent(f)], [false, 'paid_approval_used', [0, 0, 0]], answer.error.message);
  assert.equal(w.events('protocol_native_wallet_guard_issued').length, 1);
});

test('A stop before the handoff hands nothing out, and a stop after it is only read back', async t => {
  const f = await world(t), w = await f.open(PAGE), proof = await w.approved();
  halt(w, 'handed');
  assert.deepEqual((await w.step('pay', proof)).value, { stage: 'checking', txHash: null });
  assert.deepEqual([w.read().status, w.coords()], ['approved', null]);
  const again = await w.restart(PAGE), paid = await again.step('pay', proof);
  assert.equal(paid.value.stage, 'handed');

  // A second program on the same connection cannot use up the guard.
  await assert.rejects(lane(f, { ...again, service: again.newProgram() }), { code: 'native_payment_lane_held' });
  assert.equal(again.events('protocol_native_wallet_guard_issued').length, 0);
  await lane(f, again);
  assert.equal(again.events('protocol_native_wallet_guard_issued').length, 1);
  // No later call gives out the request again, also after a restart.
  const third = await again.restart(PAGE);
  for (const action of ['pay', 'offer', 'recover']) assert.deepEqual(await third.step(action, proof), checking);
  assert.equal(third.events('payment_handoff').length, 1);

  // The program stops between the send and the report: the saved records of the wallet settle it.
  await assert.rejects(lane(f, third), { code: 'native_payment_already_issued' });
  await pageWallet(f, third, paid.value.request, { guard: false });
  const { hash } = f.node.broadcasts[0], last = await third.restart(PAGE);
  assert.deepEqual(await last.step('recover', proof), settledAt(hash));
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A host stop and the end of the time after the handoff keep the wallet from signing', async t => {
  for (const [change, code] of [[f => { f.s.stopped = true; }, 'writes_stopped'], [f => { f.s.ahead += 120_000; }, 'pay_time_over']]) {
    const f = await world(t), { w, request } = await handed(f);
    await assert.rejects(pageWallet(f, w, request, { beforeGuard: () => change(f) }), { code });
    f.s.stopped = false;
    assert.equal(w.events('protocol_native_wallet_guard_issued').length, 0);
    assert.equal(w.read().status, 'payment_handoff');
    assert.deepEqual(sent(f), [0, 0, 0]);
  }
  // The guard was given in time, but the person confirms too late.
  const f = await world(t), { w, request } = await handed(f);
  const answer = await pageWallet(f, w, request, { afterGuard: () => { f.s.ahead += 120_000; } }).catch(error => ({ success: false, error }));
  assert.equal(answer.success, false);
  assert.deepEqual(sent(f), [0, 0, 0]);
});

test('A slow person still pays after 90 seconds, and near the last safe start the window is shorter or not opened', async t => {
  const f = await world(t), { w, request } = await handed(f);
  const answer = await pageWallet(f, w, request, { beforeGuard: () => { f.s.ahead += 90_000; } });
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual(sent(f), [1, 1, 1]);

  for (const [left, opened] of [[60_000, true], [20_000, false]]) {
    const g = await world(t), second = await g.open(PAGE), last = paymentPossibleUntil(second.read());
    g.s.ahead += last - g.now() - left;
    const paid = await second.step('pay', await second.approved());
    if (opened) assert.deepEqual([paid.value.stage, second.saved().signBefore], ['handed', last]);
    else assert.deepEqual([paid, second.read().status, second.coords()], [{ ok: false, code: 'late' }, 'approved', null]);
    assert.deepEqual(sent(g), [0, 0, 0]);
  }
});

test('A talk that ended meanwhile is not paid, before the handoff and before the guard', async t => {
  const f = await world(t), w = await f.open(PAGE), proof = await w.approved();
  f.s.talk = false;
  assert.deepEqual(await w.step('pay', proof), { ok: false, code: 'changed' });
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);

  const g = await world(t), deal = { open: true };
  const { w: second, request } = await handed(g, { ports: { ...PAGE.ports, readRfqCommitment: () => (deal.open ? g.commitment() : { ok: false, code: 'ended' }) } });
  await assert.rejects(pageWallet(g, second, request, { beforeGuard: () => { deal.open = false; } }), { code: 'native_payment_lane_held' });
  assert.equal(second.events('protocol_native_wallet_guard_issued').length, 0);
  assert.deepEqual(sent(g), [0, 0, 0]);
  g.s.ahead = afterEnd;
  assert.deepEqual(await second.step('recover'), { ok: false, code: 'late' });
});

test('A second tab gets neither the request nor the guard a second time', async t => {
  const f = await world(t), w = await f.open(PAGE), proof = await w.approved();
  const answers = await Promise.all([w.step('pay', proof), w.step('pay', proof)]);
  const requests = answers.filter(answer => answer.value?.request);
  assert.equal(requests.length, 1);
  assert.deepEqual(answers.find(answer => !answer.value?.request), { ok: false, code: 'busy' });
  assert.deepEqual(await w.step('pay', proof), checking);
  await assert.rejects(lane(f, w, 'another lane'), { code: 'native_payment_lane_held' });
  const guards = await Promise.allSettled([lane(f, w), lane(f, w)]);
  assert.deepEqual(guards.map(g => g.reason?.code ?? 'given').sort(), ['given', 'native_payment_already_issued']);
  assert.equal(w.events('protocol_native_wallet_guard_issued').length, 1);
  assert.deepEqual(sent(f), [0, 0, 0]);
});

test('Without the measured time of a payment the page gets no offer, so nothing is handed out in vain', async t => {
  const f = await world(t), w = await f.open({ ...PAGE, marginMs: null });
  assert.deepEqual(await w.step('offer'), { ok: false, code: 'runtime' });
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
});

test('The Node wallet keeps its own path: no request and no guard for a page', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.s.onAuthority = () => { throw new Error('TEST-no-authority'); };
  assert.deepEqual(await w.step('pay', proof), checking);
  await assert.rejects(lane(f, w), { code: 'native_payment_lane_held' });
  assert.ok(w.saved().signBefore - w.saved().handedOffAt <= 120_000, 'the same two minutes as the page');
  assert.deepEqual(sent(f), [0, 0, 0]);
});
