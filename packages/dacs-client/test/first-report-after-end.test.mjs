// A buyer who paid while everything was valid, and whose first report of that payment comes after the approval, the seller session or the
// seller's deployment record has ended: the public purchase service against a real seller host, on one clock. The payment ends in one
// delivery, and the buyer's wallet signs one approval and makes one payment. Without a payment of its own the order gets nothing.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { OperationError } from '../src/client-errors.mjs';

const { assertHeldText, COMMANDS, committedPurchase, effectsOf, MINUTE, outcomeOf, PAYMENTS, payloadOf, protocolOf, recheck, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');
const { assertReceiptHeld } = await import('./helpers/paid-receipt-steps.mjs');

const NOTHING = Object.freeze({ evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
const RESTARTS = { 'with no restart': () => {}, 'after a buyer restart': (b) => b.restart(), 'after a restart of both sides': async (b) => { b.restart(); await b.host.restart(); } };

/** A committed purchase that the buyer approved at minute 20; `walletSignatures()` counts what the buyer's wallet signed for it since the commitment. */
async function approved(t, options) {
  const w = await committedPurchase(t, options), { b, p } = w, before = b.signatures() + b.approvalSignatures();
  w.minute(20);
  await b.handOff(p);
  return { ...w, walletSignatures: () => b.signatures() + b.approvalSignatures() - before };
}
// The buyer's own check of purchase `p`, which reads its transfer from the chain again.
const verify = (b, p) => outcomeOf(() => b.service.verifyDeal({ accountId: b.stored(p.id).accountId, operationId: p.id }));
// One delivery for the purchase's one payment, after one wallet signature: the approval. A further check changes nothing.
async function assertDeliveredOnce({ b, p, walletSignatures }, label) {
  for (const when of [label, `${label}, checked again`]) {
    assertReceiptHeld(b, p, when);
    assert.equal(walletSignatures(), 1, when);
    await recheck(b, p);
  }
}
// The seller made nothing for the purchase, and the buyer's wallet signed nothing but the approval.
function assertNothingMade({ b, p, walletSignatures }, transfers, label) {
  assert.deepEqual([effectsOf(b, p), walletSignatures()], [{ transfers, ...NOTHING }, 1], label);
}
// From now on the node keeps what reaches it pending; `block()` puts it into a block of the current time, and `run()` makes one every few
// milliseconds.
function pendingBlocks(t, node) {
  const { setInterval } = globalThis;
  let block;
  globalThis.setInterval = (act) => { block = act; return { unref() {} }; };
  try { node.everyBlock(1); } finally { globalThis.setInterval = setInterval; }
  return { block, run: () => { const timer = setInterval(block, 10); t.after(() => clearInterval(timer)); } };
}

for (const [at, when] of [[31, 'with no restart'], [31, 'after a buyer restart'], [90, 'after a restart of both sides']]) {
  test(`a payment made at minute 21 and first named at minute ${at}, ${when}, is delivered once`, async (t) => {
    const w = await approved(t), { b, p } = w;
    w.minute(21);
    const txHash = b.buyerPays(p);
    await RESTARTS[when](b);
    w.minute(at);
    assert.deepEqual([b.stored(p.id).status, b.sent(COMMANDS).some(({ body }) => JSON.parse(body.toString('utf8')).body.route === PAYMENTS)], ['payment_handoff', false], 'nobody was told of the payment');
    await p.call('reportWalletResult', { txHash });
    await recheck(b, p);
    await assertDeliveredOnce(w, when);
  });
}

for (const [gate, label] of [['lose-request', 'never reached the seller'], ['lose-answer', 'reached the seller and its answer was lost']]) {
  test(`a payment made at minute 22 whose report ${label} is delivered once by a check at minute 31`, async (t) => {
    const w = await approved(t), { b, p } = w;
    w.minute(22);
    const txHash = b.buyerPays(p);
    b.gate(PAYMENTS, gate);
    await outcomeOf(() => p.call('reportWalletResult', { txHash }));
    assert.match(viewOf(b, p).next, /^paid, delivery not confirmed yet; do not pay again/);
    w.minute(31);
    await recheck(b, p);
    await assertDeliveredOnce(w, label);
  });
}

for (const when of ['with no restart', 'after a buyer restart']) {
  test(`a payment that is still pending is asked for again, and its block of before the end brings one delivery at minute 31, ${when}`, async (t) => {
    const w = await approved(t), { b, p } = w, { block, run } = pendingBlocks(t, b.native.node);
    w.minute(22);
    const txHash = b.buyerPays(p);
    await p.call('reportWalletResult', { txHash });
    w.minute(29);
    // The buyer cannot read the block that this makes before the end.
    b.native.node.script.transferRead = () => null;
    block();
    for (const minute of [29, 31]) {
      w.minute(minute);
      await verify(b, p);
      assert.ok(['broadcast_reported', 'payment_uncertain'].includes(b.stored(p.id).status), `held and not refused at minute ${minute}: ${b.stored(p.id).status}`);
      assertNothingMade(w, 1, `pending at minute ${minute}`);
    }
    await RESTARTS[when](b);
    b.native.node.script.transferRead = null;
    run();
    await b.native.node.committed(txHash); // a payment counts once the next block has recorded its result
    assert.equal(await verify(b, p), 'answered');
    await recheck(b, p);
    await assertDeliveredOnce(w, when);
  });
}

test('a payment that gets its block only after the end is held for a person, is never paid again, and is delivered once when a person at the seller takes it', async (t) => {
  const w = await approved(t), { b, p } = w, { block, run } = pendingBlocks(t, b.native.node);
  w.minute(22);
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  assertNothingMade(w, 0, 'pending');
  w.minute(31);
  block();
  run();
  await b.native.node.committed(txHash);
  for (const when of ['with no restart', 'after a restart of both sides']) {
    await RESTARTS[when](b);
    assert.equal(await verify(b, p), 'answered');
    await recheck(b, p);
    assertHeldText(b, p, when);
    assert.notEqual(await outcomeOf(() => b.service.nativePaymentLane({ operationId: p.id, token: p.token, key: 'TEST-lane' })), 'answered', when);
    assertNothingMade(w, 1, when);
  }
  await b.host.agent().submitPayment(payloadOf(savedReport(b)));
  await recheck(b, p);
  await assertDeliveredOnce(w, 'taken by a person');
});

// A seller whose deployment record can end: while `record.ended`, its wallet refuses before it signs, as it then does for every chain write.
function endingRecord() {
  const record = { ended: false };
  const onEvent = (name) => { if (record.ended && name === 'workSaved') throw new OperationError('deployment_unqualified', 'TEST the seller\'s own words', 'node_build_unverified'); };
  return { record, options: { world: { paidHost: { nativeOptions: { onEvent } } } } };
}

test('a seller whose deployment record has ended keeps a payment first reported at minute 31, and delivers it once under a new record', async (t) => {
  const { record, options } = endingRecord(), w = await approved(t, options), { b, p } = w;
  w.minute(21);
  const txHash = b.buyerPays(p);
  record.ended = true;
  w.minute(31);
  await p.call('reportWalletResult', { txHash });
  for (const when of ['with no restart', 'after a restart of both sides']) {
    await RESTARTS[when](b);
    await recheck(b, p);
    assert.match(viewOf(b, p).next, /^paid, delivery not confirmed yet; do not pay again/, when);
    assertNothingMade(w, 1, when);
  }
  record.ended = false;
  await recheck(b, p);
  await assertDeliveredOnce(w, 'under a new record');
});

test('a paid order says that its seller cannot write on chain after each check the seller answered so, and not after one without an answer', async (t) => {
  const { record, options } = endingRecord(), w = await approved(t, options), { b, p } = w, next = () => viewOf(b, p).next;
  const CANNOT_WRITE = /^paid, delivery not confirmed yet; do not pay again \(the seller has recorded your payment and keeps the order, but its deployment record does not let it write on chain now;/;
  w.minute(21);
  record.ended = true;
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assert.match(next(), CANNOT_WRITE);
  assert.doesNotMatch(next(), /own words/);
  b.gate(PAYMENTS, 'lose-request');
  await recheck(b, p);
  assert.equal(next(), 'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)');
  b.restart();
  await recheck(b, p);
  assert.match(next(), CANNOT_WRITE);
  assertNothingMade(w, 1, 'the record has ended');
  record.ended = false;
  await recheck(b, p);
  await assertDeliveredOnce(w, 'under a new record');
  assert.doesNotMatch(next(), /deployment record/);
});

test('two checks of one purchase that report its payment for the first time at minute 31 end in one delivery', async (t) => {
  const w = await approved(t), { b, p } = w;
  w.minute(21);
  const txHash = b.buyerPays(p), request = { operationId: p.id, token: p.token, txHash }, other = b.secondService().service;
  w.minute(31);
  await Promise.all([b.service, other].map((service) => outcomeOf(() => service.reportWalletResult(request))));
  await recheck(b, p);
  await assertDeliveredOnce(w, 'two at once');
});

test('an order that was approved and never paid starts no payment and sends no report after the end', async (t) => {
  const w = await approved(t), { b, p } = w, commands = () => b.commandSends(PAYMENTS).length;
  w.minute(31);
  assert.notEqual(await outcomeOf(() => b.service.nativePaymentLane({ operationId: p.id, token: p.token, key: 'TEST-lane' })), 'answered');
  await outcomeOf(() => p.call('protocolRecheck'));
  await outcomeOf(() => p.call('reportWalletResult', { txHash: 'ab'.repeat(32) }));
  await outcomeOf(() => p.call('protocolRecheck'));
  assert.notEqual(b.stored(p.id).status, 'settled_verified');
  assert.equal(commands(), 0);
  assertNothingMade(w, 0, 'never paid');
});

for (const [label, change] of [['another recipient', { to: `0x${'ee'.repeat(32)}` }], ['a smaller amount', { amountOs: '1' }]]) {
  test(`a transfer to ${label === 'another recipient' ? label : `the seller of ${label}`} named after the end is not reported as this order's payment`, async (t) => {
    const w = await approved(t), { b, p } = w, { from, target, amountOs } = b.coordinates(p.id);
    w.minute(21);
    const txHash = b.native.node.pay({ from, to: target, amountOs, ...change });
    w.minute(31);
    await outcomeOf(() => p.call('reportWalletResult', { txHash }));
    await outcomeOf(() => p.call('protocolRecheck'));
    assert.notEqual(b.stored(p.id).status, 'settled_verified');
    assert.equal(b.commandSends(PAYMENTS).length, 0);
    assertNothingMade(w, 1, label);
  });
}

test('a transfer signed after the end is held for a person and brings no delivery', async (t) => {
  const w = await approved(t), { b, p } = w;
  w.minute(31);
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  await recheck(b, p);
  assertHeldText(b, p, 'signed after the end');
  assert.ok(protocolOf(b, p).transfer.includedAt >= w.start + 30 * MINUTE);
  assertNothingMade(w, 1, 'signed after the end');
});
