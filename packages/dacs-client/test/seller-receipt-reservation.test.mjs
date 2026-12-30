// The seller receipt gate: an authenticated ordinary commit answer declares the most the buyer reserves for the purchase,
// and the buyer opens Pay only when that declaration covers the Pay debit (price plus the chain's network fee) and stays
// within both its own price plus Pay and anchor fee ceilings and its mandate cap. Every refusal counts zero native
// payment payloads, wallet guards and wallet signatures.
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { receiptWorld, osText, EXACT_SUM_OS, PRICE_OS, PAY_FEE_OS, ANCHOR_FEE_OS, NETWORK_FEE_OS } from './helpers/seller-receipt-reservation-world.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
const { assertWithinFeeCeiling, paymentFeeAllowanceOs } = await import('../src/public-admission.mjs');
const { registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { paymentFeeCeilingOs, OperationError, createProtocolPurchases, createSqlitePurchaseStore } = await import('../src/index.mjs');

const REFUSED = 'seller_receipt_reservation_insufficient';
const refused = (code = REFUSED) => (error) => error instanceof OperationError && error.code === code;
const NO_PAYMENT = { payloads: 0, guards: 0, signatures: 0 };
const paymentEffects = ({ effects: { payloads, guards, signatures } }) => ({ payloads, guards, signatures });
const protocolOf = (world) => world.get().state.protocol;
// The purchase's commit command handoff entries, `[requestId, entry]`, as the delegated adapter saved them.
const commitHandoffs = (world) => Object.entries(protocolOf(world).delegatedCommandHandoffs ?? {})
  .filter(([, entry]) => entry.route === DACS_SELLER_HTTP_PATHS.commitments);

// The purchase committed, approved and refused at handoff: it stays approved with no coordinates, and no guard can be read.
async function assertHandoffRefused(world, label) {
  const committed = await world.commit();
  assert.equal(committed.status, 'awaiting_approval', label);
  const result = await world.approve();
  assert.equal(result.payload, null, label);
  assert.equal(result.refused, REFUSED, label);
  assert.equal(world.get().status, 'approved', label);
  assert.equal(world.coordinates(), 0, label);
  assert.ok(world.events().some((event) => event.type === 'handoff_refused' && event.data.reason === REFUSED), label);
  await assert.rejects(world.pay(), refused('native_payment_lane_held'), label);
  assert.deepEqual(paymentEffects(world), NO_PAYMENT, label);
}

test('an authenticated seller receipt at price plus Pay and anchor ceilings opens exactly one native payment request', async (t) => {
  const world = await receiptWorld(t);
  assert.equal(Object.hasOwn(protocolOf(world), 'sellerReceipt'), false);
  const committed = await world.commit();
  assert.equal(committed.status, 'awaiting_approval');
  const signed = world.signedResponses.at(-1).sellerReceipt;
  assert.deepEqual(signed, { agreementHash: world.made.agreementHash, reservedMaximumOs: osText(EXACT_SUM_OS) });
  // The receipt is saved by the same write that records the verified commitment, and by no other.
  const saved = world.get(), history = world.events();
  assert.deepEqual(saved.state.protocol.sellerReceipt, signed);
  assert.deepEqual(commitHandoffs(world).map(([, entry]) => entry.stage), ['answered'], 'the commitment answer came from the commit command');
  assert.equal(saved.state.protocol.stage, 'seller-committed');
  assert.equal(saved.state.protocol.attempts.at(-1).step, 'commitment');
  assert.equal(saved.state.protocol.attempts.at(-1).outcome, 'verified');
  const verified = history.findLast((event) => event.type === 'protocol_commitment');
  assert.equal(verified.data.outcome, 'verified');
  assert.equal(history.indexOf(verified), history.findLastIndex((event) => event.type.startsWith('protocol_')));
  const handoff = await world.approve();
  assert.ok(handoff.payload, 'the handoff offers the payment payload');
  assert.equal(world.get().status, 'payment_handoff');
  assert.equal(world.coordinates(), 1);
  assert.deepEqual(await world.pay(), { hash: 'd'.repeat(64), nonce: 7 });
  assert.equal(protocolOf(world).nativePaymentLaneIssued, true);
  await assert.rejects(world.pay(), refused('native_payment_already_issued'));
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
});

test('an authenticated seller receipt one OS below the Pay debit of price plus network fee refuses before any payment request or signature', async (t) => {
  // The seller signs exactly the debit less one OS.
  const lowered = await receiptWorld(t, { receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(PRICE_OS + NETWORK_FEE_OS - 1n) }) });
  await assertHandoffRefused(lowered, 'one OS below the debit');
  // The buyer's price is the seller's whole total, so the network fee takes the debit one OS over it.
  const raised = await receiptWorld(t, { priceOs: EXACT_SUM_OS, payFeeOs: 0n, anchorFeeOs: 0n });
  await assertHandoffRefused(raised, 'price equal to the receipt');
  assert.equal(protocolOf(raised).sellerReceipt.reservedMaximumOs, osText(EXACT_SUM_OS));
});

test('a seller receipt with smaller fee ceilings than the buyer opens exactly one native payment request when it covers the Pay debit', async (t) => {
  // The seller's ceilings differ from the buyer's: its total is exactly the price plus the network fee.
  const smaller = await receiptWorld(t, { receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(PRICE_OS + NETWORK_FEE_OS) }) });
  await smaller.commit();
  assert.ok((await smaller.approve()).payload, 'the handoff offers the payment payload');
  await smaller.pay();
  assert.deepEqual(paymentEffects(smaller), { payloads: 1, guards: 1, signatures: 1 });
  // A buyer whose own ceilings are far above the seller's also pays the seller's exact total.
  const larger = await receiptWorld(t, { payFeeOs: 1000n * PAY_FEE_OS, anchorFeeOs: 1000n * ANCHOR_FEE_OS });
  await larger.commit();
  assert.ok((await larger.approve()).payload, 'the handoff offers the payment payload');
  await larger.pay();
  assert.deepEqual(paymentEffects(larger), { payloads: 1, guards: 1, signatures: 1 });
});

test('a network fee that takes the Pay debit above the seller receipt and mandate cap refuses before any payment request or signature', async (t) => {
  // One DEM price; seller and buyer share the ceilings 0.007000013 and 0.000300007 DEM; the mandate cap is the receipt.
  const oneDem = 1000000000n, payCeiling = 7000013n, anchorCeiling = 300007n, receiptTotal = oneDem + payCeiling + anchorCeiling;
  const limits = { priceOs: oneDem, payFeeOs: payCeiling, anchorFeeOs: anchorCeiling, capOs: receiptTotal,
    receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(receiptTotal) }) };
  // The chain's fee for a native Pay: the wallet's 1 DEM gas plus 1 DEM network and 1 DEM RPC fee.
  const live = await receiptWorld(t, limits);
  live.hooks.networkFee = async () => 3n * oneDem;
  await assertHandoffRefused(live, 'live network fee');
  // The fee that fills the receipt exactly still opens Pay; one OS more refuses.
  const exact = await receiptWorld(t, limits);
  exact.hooks.networkFee = async () => payCeiling + anchorCeiling;
  await exact.commit();
  assert.ok((await exact.approve()).payload, 'a debit equal to the receipt is handed off');
  const over = await receiptWorld(t, limits);
  over.hooks.networkFee = async () => payCeiling + anchorCeiling + 1n;
  await assertHandoffRefused(over, 'one OS over the receipt');
});

test('a seller session ending during the lane read leaves the handoff held without a guard or signature', async (t) => {
  const world = await receiptWorld(t);
  await world.commit();
  assert.ok((await world.approve()).payload);
  const before = world.get(), events = world.events(), { payment } = world.hooks;
  const read = payment.readLane;
  payment.readLane = async (...args) => {
    const result = await read(...args);
    world.w.state.time = before.state.protocol.sessionBegin.scope.expiresAt;
    return result;
  };
  await assert.rejects(world.pay(), refused('session_key_expired'));
  assert.deepEqual(world.get(), before);
  assert.deepEqual(world.events(), events);
  assert.equal(world.effects.signatures, 0);
  assert.equal(world.coordinates(), 1);
});

for (const timing of ['before the payment lock', 'during the lane read']) {
  test(`a cancellation ${timing} leaves the wallet guard unissued`, async (t) => {
    const world = await receiptWorld(t);
    await world.commit();
    assert.ok((await world.approve()).payload);
    const { payment } = world.hooks, beforeLock = timing === 'before the payment lock';
    const step = beforeLock ? 'withPaymentLane' : 'readLane';
    const enter = payment[step];
    let cancelled, events;
    payment[step] = async (...args) => {
      await Promise.resolve();
      const { id } = world.get();
      world.p.ops.transition(id, 'payment_handoff', 'cancelled', { data: { reason: 'TEST buyer cancellation' } });
      cancelled = world.get();
      events = world.events();
      return enter(...args);
    };
    await assert.rejects(world.pay(), refused(beforeLock ? 'native_payment_lane_held' : 'invalid_state'));
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(world.get(), cancelled);
    assert.deepEqual(world.events(), events);
    assert.equal(protocolOf(world).nativePaymentLaneIssued, undefined);
    // The fixture counts internal lane reads. Only a guard returned to the caller reaches the signature.
    assert.equal(world.effects.guards, beforeLock ? 0 : 1);
    assert.equal(world.effects.signatures, 0);
  });
}

test('a network fee that rises above the seller receipt after handoff refuses the one time wallet guard', async (t) => {
  const world = await receiptWorld(t);
  await world.commit();
  assert.ok((await world.approve()).payload, 'the handoff offers the payment payload');
  world.hooks.networkFee = async () => PAY_FEE_OS + ANCHOR_FEE_OS + 1n;
  await assert.rejects(world.pay(), refused());
  assert.equal(protocolOf(world).nativePaymentLaneIssued ?? false, false, 'the once-only issue bit is unchanged');
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 0, signatures: 0 });
  // Once the fee is back within the receipt, the guard is issued once.
  world.hooks.networkFee = async () => NETWORK_FEE_OS;
  await world.pay();
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
});

test('a network fee read that fails at the wallet guard leaves the guard unissued and keeps the read error', async (t) => {
  const world = await receiptWorld(t);
  await world.commit();
  assert.ok((await world.approve()).payload, 'the handoff offers the payment payload');
  const cause = new Error('TEST fee read timed out');
  world.hooks.networkFee = async () => { throw cause; };
  await assert.rejects(world.pay(), (error) => refused('write-fee-cap')(error) && error.cause === cause);
  assert.equal(protocolOf(world).nativePaymentLaneIssued ?? false, false, 'the once-only issue bit is unchanged');
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 0, signatures: 0 });
});

// Regression coverage: the seller receipt check that was there before the purchase total.
test('a missing, malformed or differently bound seller receipt refuses before any payment request or signature', async (t) => {
  const wrongHash = 'e'.repeat(64);
  for (const [label, receipt, kept] of [
    ['missing', () => undefined, false],
    ['canonical zero', (agreementHash) => ({ agreementHash, reservedMaximumOs: '0' }), true],
    ['leading zero', (agreementHash) => ({ agreementHash, reservedMaximumOs: `0${osText(EXACT_SUM_OS)}` }), false],
    ['plus sign', (agreementHash) => ({ agreementHash, reservedMaximumOs: `+${osText(EXACT_SUM_OS)}` }), false],
    ['minus sign', (agreementHash) => ({ agreementHash, reservedMaximumOs: `-${osText(EXACT_SUM_OS)}` }), false],
    ['not a string', (agreementHash) => ({ agreementHash, reservedMaximumOs: Number(EXACT_SUM_OS) }), false],
    ['79 digits', (agreementHash) => ({ agreementHash, reservedMaximumOs: `1${'0'.repeat(78)}` }), false],
    ['an extra member', (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(EXACT_SUM_OS), note: 'TEST' }), false],
    ['wrong Agreement hash', () => ({ agreementHash: wrongHash, reservedMaximumOs: osText(EXACT_SUM_OS) }), false],
  ]) {
    const world = await receiptWorld(t, { receipt });
    await assertHandoffRefused(world, label);
    // Only a shape-valid receipt bound to this Agreement is kept; canonical zero is kept and then fails equality.
    assert.equal(Object.hasOwn(protocolOf(world), 'sellerReceipt'), kept, label);
  }
  // An answer the command client refuses as not matching the saved command is never read for its receipt.
  const otherJob = await receiptWorld(t);
  otherJob.seller.refuse = new OperationError('seller_command_answer_invalid', 'TEST the answer names another job');
  const pending = await otherJob.commit();
  assert.equal(pending.status, 'agreement_pending');
  assert.equal(pending.state.protocol.stage, 'agreement-anchored');
  assert.equal(Object.hasOwn(pending.state.protocol, 'sellerReceipt'), false);
  assert.ok(otherJob.effects.commitRequests > 0);
  assert.ok(pending.state.protocol.attempts.some((attempt) => attempt.step === 'commit-request' && attempt.reason === otherJob.seller.refuse.message));
  await assert.rejects(otherJob.prepareHandoff(), refused('invalid_state'));
  assert.deepEqual(paymentEffects(otherJob), NO_PAYMENT);
});

test('a lost ordinary commitment answer holds at agreement anchored until the retained request recovers a signed receipt', async (t) => {
  const world = await receiptWorld(t);
  world.seller.drop = true;
  const held = await world.commit();
  assert.equal(world.effects.creates, 1);
  assert.equal(held.status, 'agreement_pending');
  assert.equal(held.state.protocol.stage, 'agreement-anchored');
  assert.equal(held.state.protocol.chainReadback, undefined, 'no signed CREATE pointer was obtained');
  assert.match(held.state.protocol.attempts.at(-1).reason, /signed FinalityCommitment CREATE is not available/);
  assert.equal(Object.hasOwn(held.state.protocol, 'sellerReceipt'), false);
  await assert.rejects(world.prepareHandoff(), refused('invalid_state'));
  // The explicit retry repeats the stored commit request; the seller replays its stored answer and creates nothing new.
  world.seller.drop = false;
  const sentBefore = world.effects.commitRequests;
  const recovered = await world.retry();
  assert.equal(recovered.status, 'awaiting_approval');
  assert.ok(world.effects.commitRequests > sentBefore);
  assert.equal(world.effects.creates, 1);
  assert.deepEqual(recovered.state.protocol.sellerReceipt, world.receiptFor(osText(EXACT_SUM_OS)));
  assert.ok((await world.approve()).payload);
  await world.pay();
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });

  // A verified answer that kept its signed CREATE pointer but carried no receipt: chain readback still verifies from
  // the pointer, and that observation never opens Pay. The buyer cancels and prepares a new purchase.
  const pointerOnly = await receiptWorld(t, { receipt: () => undefined });
  const committed = await pointerOnly.commit();
  assert.equal(committed.status, 'awaiting_approval');
  assert.ok(committed.state.protocol.chainReadback, 'the signed CREATE pointer is kept');
  assert.equal(Object.hasOwn(committed.state.protocol, 'sellerReceipt'), false);
  const refusal = await pointerOnly.approve();
  assert.equal(refusal.refused, REFUSED);
  assert.equal(Object.hasOwn(protocolOf(pointerOnly), 'sellerReceipt'), false, 'the chain observation does not create a receipt');
  assert.equal((await pointerOnly.prepareHandoff()).refused, REFUSED);
  assert.equal(pointerOnly.effects.creates, 1);
  assert.deepEqual(paymentEffects(pointerOnly), NO_PAYMENT);
});

test('a forward Agreement submit after a lost commit answer sends the same commit command again and saves the commitment only with the seller receipt; exactly one payment opens', async (t) => {
  const world = await receiptWorld(t);
  world.seller.drop = true;
  await world.commit();
  const [[lostId, lost], ...others] = commitHandoffs(world);
  assert.deepEqual([lost.stage, others], ['pending', []], 'the lost commit command stays pending');
  assert.equal(Object.hasOwn(protocolOf(world), 'sellerReceipt'), false);
  // A chain that would verify the commitment by itself does not save it: only the seller's answer, with its receipt, does.
  world.seller.drop = false;
  world.readback.verifiesWithoutAnswer = true;
  const requests = world.effects.commitRequests;
  const committed = await world.commit();
  assert.equal(world.effects.commitRequests, requests + 1, 'the forward submit sends the pending commit command once more');
  assert.deepEqual(commitHandoffs(world).map(([requestId, entry]) => [requestId, entry.stage]), [[lostId, 'answered']], 'under its own request ID');
  assert.equal(committed.state.protocol.stage, 'seller-committed');
  assert.deepEqual(committed.state.protocol.sellerReceipt, world.receiptFor(osText(EXACT_SUM_OS)));
  assert.equal(world.effects.creates, 1);
  assert.ok((await world.approve()).payload);
  await world.pay();
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
});

test('a restart rechecks the retained receipt before handoff and before the one time wallet guard', async (t) => {
  const world = await receiptWorld(t);
  await world.commit();
  world.restart();
  assert.ok((await world.approve()).payload, 'the reloaded row hands off');
  const kept = protocolOf(world).sellerReceipt;
  world.change({ sellerReceipt: { ...kept, reservedMaximumOs: osText(PRICE_OS) } });
  world.restart();
  await assert.rejects(world.pay(), refused());
  assert.equal(protocolOf(world).nativePaymentLaneIssued ?? false, false, 'the once-only issue bit is unchanged');
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 0, signatures: 0 });
  // A valid row issues the guard once and never again.
  world.change({ sellerReceipt: kept });
  await world.pay();
  assert.equal(protocolOf(world).nativePaymentLaneIssued, true);
  world.restart();
  await assert.rejects(world.pay(), refused('native_payment_already_issued'));
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
});

test('a stale operation cannot open Pay after the winning row changes', async (t) => {
  const world = await receiptWorld(t);
  await world.commit();
  // The handoff's first check passes on the row it loaded; the durable row changes before the coordinate transaction.
  world.hooks.beforeNonce = () => { world.change({ sellerReceipt: world.receiptFor(osText(EXACT_SUM_OS + 1n)) }); };
  await assert.rejects(world.approve(), refused());
  assert.equal(world.get().status, 'approved');
  assert.equal(world.coordinates(), 0);
  await assert.rejects(world.pay(), refused('native_payment_lane_held'));
  assert.deepEqual(paymentEffects(world), NO_PAYMENT);
});

test('missing fee ceilings refuse native payment composition and fixture only composition cannot open native Pay', async (t) => {
  const world = await receiptWorld(t);
  const options = { db: world.p.db, ops: world.p.ops, coordinates: { unresolvedForSender: () => [] }, dacsProtocol: world.p.config, admission: world.w.admission,
    buyerAccess: { assertWallet() {} }, store: createSqlitePurchaseStore(), feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };
  const ceilings = FIXTURE_RECEIPT_LIMITS.receiptFeeCeilings, cap = FIXTURE_RECEIPT_LIMITS.buyerMandateCapOs;
  const build = (limits) => () => createProtocolPurchases({ ...options, ...limits });
  for (const receiptFeeCeilings of [undefined, null, {}, { payFeeCeilingOs: '1' }, { ...ceilings, extra: '1' }, { ...ceilings, payFeeCeilingOs: 1 },
    { ...ceilings, anchorFeeCeilingOs: '01' }, { ...ceilings, payFeeCeilingOs: '-1' }, { ...ceilings, anchorFeeCeilingOs: '9'.repeat(79) }, '1000']) {
    assert.throws(build({ receiptFeeCeilings, buyerMandateCapOs: cap }), refused('receipt_fee_ceilings_invalid'), JSON.stringify(receiptFeeCeilings));
  }
  for (const buyerMandateCapOs of [undefined, null, '', '01', '+1', '1.5', '9'.repeat(79), 100000000000]) {
    assert.throws(build({ receiptFeeCeilings: ceilings, buyerMandateCapOs }), refused('buyer_mandate_cap_invalid'), JSON.stringify(buyerMandateCapOs));
  }
  // With both invalid the ceilings are refused first, and an existing constructor check comes before either.
  assert.throws(build({ receiptFeeCeilings: null, buyerMandateCapOs: null }), refused('receipt_fee_ceilings_invalid'));
  const config = { ...world.p.config, nativePaymentEvidence: { ...world.p.config.nativePaymentEvidence, rpcOrigin: 'https://other.invalid' } };
  assert.throws(() => createProtocolPurchases({ ...options, dacsProtocol: config }), TypeError);
  assert.equal(typeof build(FIXTURE_RECEIPT_LIMITS)().assertSellerReceiptReservation, 'function');

  // A fixture-only composition (no native payment) needs no ceilings and cannot open native Pay for a receipt-bearing row.
  await world.commit();
  const nativeOnly = new Set(['nativeAgreementPayment', 'nativePaymentEvidence', 'sellerTransport']);
  const fixtureOnly = Object.fromEntries(Object.entries(world.p.config).filter(([name]) => !nativeOnly.has(name)));
  const fixture = createProtocolPurchases({ ...options, dacsProtocol: fixtureOnly });
  assert.throws(() => fixture.assertSellerReceiptReservation(world.get(), NETWORK_FEE_OS), refused());
  await assert.rejects(fixture.readNativePaymentLane(world.get(), 'TEST-wallet-key'), refused('dacs_protocol_unavailable'));
  assert.deepEqual(paymentEffects(world), NO_PAYMENT);
});

test('an authenticated seller receipt above the buyer price plus both fee ceilings refuses with no native payment effect', async (t) => {
  const world = await receiptWorld(t, { receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(EXACT_SUM_OS + 1n) }) });
  await assertHandoffRefused(world, 'one OS above the exact sum');
  assert.throws(() => world.protocol.assertSellerReceiptReservation(world.get(), NETWORK_FEE_OS), refused());
});

test('an authenticated seller receipt above the buyer mandate cap refuses with no native payment effect', async (t) => {
  const world = await receiptWorld(t, { capOs: EXACT_SUM_OS - 1n });
  await assertHandoffRefused(world, 'the exact sum one OS above the mandate cap');
  assert.deepEqual(protocolOf(world).sellerReceipt, world.receiptFor(osText(EXACT_SUM_OS)));
  assert.throws(() => world.protocol.assertSellerReceiptReservation(world.get(), NETWORK_FEE_OS), refused());
});

const DEM = 1_000_000_000n;
const CEILING = 18n * DEM;
const overBudget = refused('write-fee-cap');
const unreadable = (error) => overBudget(error) && error.details?.reason === 'agreement_fee_unreadable';

async function purchaseAt(t, createCharge, { storage = 1, gas = 1, extra = 0n, fee = 9n * DEM, drop = false } = {}) {
  const createFees = { network_fee: osText(createCharge - BigInt(storage + 1) * DEM), rpc_fee: 0, additional_fee: '0' };
  const world = await receiptWorld(t, { feeCeilingOs: osText(CEILING), payFeeOs: CEILING, anchorFeeOs: CEILING, capOs: 200n * DEM,
    receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: osText(PRICE_OS + 2n * CEILING) }),
    createFees, storage: osText(BigInt(storage) * DEM + extra), gas });
  world.hooks.networkFee = async () => 7_499_999_999n;
  world.seller.drop = drop;
  assert.equal((await world.commit()).status, drop ? 'agreement_pending' : 'awaiting_approval');
  world.hooks.networkFee = async () => fee;
  return world;
}

async function assertPaid(world) {
  const handoff = await world.approve();
  assert.ok(handoff.payload);
  await world.pay();
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
  return handoff;
}

async function assertNoOffer(world, check = overBudget) {
  await assert.rejects(world.approve(), check);
  assert.equal(world.get().status, 'approved');
  assert.equal(world.coordinates(), 0);
  assert.deepEqual(paymentEffects(world), NO_PAYMENT);
}

test('a purchase just under the ceiling still goes all the way through', async (t) => {
  const world = await purchaseAt(t, 9n * DEM - 1n);
  assert.equal((await assertPaid(world)).paymentFeeCeilingOs, '9000000001');
});

test('a CREATE and a payment that add up to exactly 18 DEM are paid, and one OS over is refused with nothing offered', async (t) => {
  await assertPaid(await purchaseAt(t, 9n * DEM));
  await assertNoOffer(await purchaseAt(t, 9n * DEM + 1n));
});

test('the storage and the gas of the signed CREATE count, not only its fees', async (t) => {
  for (const storage of [1, 2, 3]) await assertPaid(await purchaseAt(t, 9n * DEM, { storage }));
  await assertNoOffer(await purchaseAt(t, 9n * DEM, { extra: 1n }));
  await assertNoOffer(await purchaseAt(t, 9n * DEM, { gas: '1000000001' }));
});

test('a CREATE that leaves exactly the gas of the payment allows it, and one OS over is refused', async (t) => {
  await assertPaid(await purchaseAt(t, 17n * DEM, { fee: DEM }));
  await assertNoOffer(await purchaseAt(t, 17n * DEM + 1n, { fee: DEM }));
});

test('two writes that are each under the ceiling are refused when their cost together is over it', async (t) => {
  for (const fee of [10n * DEM, 9n * DEM]) assertWithinFeeCeiling(osText(CEILING), fee);
  await assertNoOffer(await purchaseAt(t, 10n * DEM));
});

test('the CREATE cost still counts after a restart', async (t) => {
  for (const delta of [0n, 1n]) {
    const world = await purchaseAt(t, 9n * DEM + delta);
    world.journal.entries = async () => [];
    world.restart();
    await (delta ? assertNoOffer(world) : assertPaid(world));
  }
});

function rehash(agreement) {
  const signed = agreement.signedProjection;
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  agreement.anchorReceipt.transactionRef.value = signed.hash;
}

test('another purchase of the same wallet is never counted', async (t) => {
  for (const delta of [0n, 1n]) {
    const world = await purchaseAt(t, 9n * DEM + delta);
    const { id, terms, state, accountId, termsHash, expiresAt } = world.get();
    state.protocol.agreement.signedProjection.content.transaction_fee.network_fee = 15;
    rehash(state.protocol.agreement);
    const { operation: other } = world.p.ops.createIdempotent({ accountId, kind: 'purchase', terms, state, termsHash, expiresAt,
      idempotencyKey: 'TEST-ended', request: {}, status: 'cancelled' });
    await world.service.acknowledgePaidOrders({ operationId: id, token: world.p.ops.handoffTokenFor(id), operationIds: [other.id] }, ordersForReview({ db: world.p.db, ops: world.p.ops, accountId }, id));
    await (delta ? assertNoOffer(world) : assertPaid(world));
  }
});

test('a missing, changed or unreadable CREATE cost refuses the payment', async (t) => {
  const world = await purchaseAt(t, 8n * DEM);
  const original = protocolOf(world).agreement;
  const check = async (change, updateHash = true) => {
    const agreement = structuredClone(original);
    change(agreement.signedProjection.content, agreement);
    if (updateHash) rehash(agreement);
    world.change({ agreement });
    if (world.get().status === 'awaiting_approval') await assertNoOffer(world, unreadable);
    else await assert.rejects(world.prepareHandoff(), unreadable);
    assert.equal(world.coordinates(), 0);
    assert.deepEqual(paymentEffects(world), NO_PAYMENT);
  };
  await check((content, agreement) => { delete agreement.signedProjection; }, false);
  await check((content) => { content.transaction_fee.rpc_fee = 1; }, false);
  await check((content, agreement) => { agreement.anchorReceipt.transactionRef.value = 'b'.repeat(64); }, false);
  for (const amount of [-1, 1.5, '01', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    for (const member of ['network_fee', 'rpc_fee', 'additional_fee']) await check((content) => { content.transaction_fee[member] = amount; });
    for (const index of [0, 2]) await check((content) => { content.gcr_edits[index].amount = amount; });
  }
  await check(({ gcr_edits: edits }) => edits.push(edits[0]));
  await check(({ gcr_edits: edits }) => edits.shift());
  await check(({ gcr_edits: edits }) => { edits[0].operation = 'add'; });
  await check(({ gcr_edits: edits }) => { edits[2].account = 'another buyer'; });
});

test('a repeated commit or send of the same CREATE counts once', async (t) => {
  for (const delta of [0n, 1n]) {
    const world = await purchaseAt(t, 9n * DEM + delta, { drop: true });
    // The exchange stand-in returns the receipt directly. Keep the intent a real wallet writes before handing off.
    const { artifact, hash, anchorReceipt } = protocolOf(world).agreement;
    world.change({ walletAnchor: { artifact, artifactKind: 'Agreement', jobId: artifact.jobId, writer: anchorReceipt.writer,
      logicalAddress: anchorReceipt.logicalAddress, receiptContentHash: hash } });
    const entries = await world.journal.entries();
    const sent = { stage: 'broadcast-accepted', signedTransaction: entries[0][1].authorizedTransaction };
    world.journal.entries = async () => [...entries, ['devnet/native-transfer/first', sent], ['devnet/native-transfer/repeat', sent]];
    world.seller.drop = false;
    assert.equal((await world.retry()).status, 'awaiting_approval');
    assert.equal(world.effects.commitRequests, 2);
    assert.equal(world.effects.creates, 1);
    await (delta ? assertNoOffer(world) : assertPaid(world));
  }
});

test('a fee that rises after the handoff refuses the wallet guard when the total goes over', async (t) => {
  const world = await purchaseAt(t, 9n * DEM);
  assert.ok((await world.approve()).payload);
  world.restart();
  world.hooks.networkFee = async () => 9n * DEM + 1n;
  await assert.rejects(world.pay(), overBudget);
  assert.equal(protocolOf(world).nativePaymentLaneIssued, undefined);
  assert.equal(world.effects.guards, 0);
  world.hooks.networkFee = async () => 9n * DEM;
  await world.pay();
  assert.equal(world.effects.guards, 1);
});

test('a restart after guard issuance never grants another payment', async (t) => {
  const world = await purchaseAt(t, 9n * DEM);
  await assertPaid(world);
  world.restart();
  await assert.rejects(world.pay(), refused('native_payment_already_issued'));
  assert.deepEqual(paymentEffects(world), { payloads: 1, guards: 1, signatures: 1 });
});

test('the payment handoff carries the fee limit that is left', async (t) => {
  for (const [charge, limit, allowance] of [[9n, '9000000000', '8000000000'], [2n, '16000000000', '15000000000'], [17n, '1000000000', '0']]) {
    const world = await purchaseAt(t, charge * DEM, { fee: DEM });
    assert.equal(paymentFeeCeilingOs(world.get(), osText(CEILING)), limit);
    world.restart();
    assert.equal(paymentFeeCeilingOs(world.get(), osText(CEILING)), limit);
    const handoff = await assertPaid(world);
    assert.equal(handoff.paymentFeeCeilingOs, limit);
    assert.equal(paymentFeeCeilingOs(handoff.operation, osText(CEILING)), limit);
    assert.equal(paymentFeeAllowanceOs(handoff.operation, osText(CEILING)), allowance);
  }
});

test('the payment fee limit refuses malformed ceilings and too little left for gas', async (t) => {
  const operation = (await purchaseAt(t, 9n * DEM)).get();
  for (const ceiling of ['9999999999', '0', '01', '-1', '1.2', undefined, CEILING, Number(CEILING)]) {
    assert.throws(() => paymentFeeCeilingOs(operation, ceiling), overBudget);
  }
});

test('the payment fee limit refuses a non-purchase and a missing or unreadable Agreement CREATE', async (t) => {
  const operation = (await purchaseAt(t, 9n * DEM)).get();
  const withoutCreate = structuredClone(operation), changed = structuredClone(operation);
  delete withoutCreate.state.protocol.agreement.signedProjection;
  changed.state.protocol.agreement.signedProjection.content.transaction_fee.network_fee = '1';
  for (const row of [null, {}, { ...operation, kind: 'other' }, { ...operation, state: {} }, withoutCreate, changed]) {
    assert.throws(() => paymentFeeCeilingOs(row, osText(CEILING)), unreadable);
  }
});

test('a purchase refused for its total can be cancelled without a fee read', async (t) => {
  const world = await purchaseAt(t, 9n * DEM + 1n);
  await assertNoOffer(world);
  let reads = 0;
  world.hooks.networkFee = async () => { reads++; throw new Error('fee unavailable'); };
  const answer = await world.cancel();
  assert.equal(answer.operation.status, 'cancelled');
  assert.equal(answer.release, undefined);
  assert.equal(reads, 0);
  assert.deepEqual(paymentEffects(world), NO_PAYMENT);
});

test('the CREATE bridge reserves storage and the quoted payment before signing and a refusal leaves the purchase cancellable', async (t) => {
  for (const increase of [0n, 1n]) {
    const world = await receiptWorld(t, { feeCeilingOs: osText(CEILING) });
    let reads = 0, signatures = 0, sends = 0;
    const quoted = 7_500_000_000n;
    world.hooks.networkFee = async () => { reads++; return quoted; };
    world.hooks.bridge = registerCreatePath({}, { async anchor(intent, _claim, limit) {
      assert.equal(intent.artifactKind, 'Agreement');
      if (quoted + increase > BigInt(limit)) return { status: 'rejected', code: 'write-fee-cap' };
      signatures++;
      sends++;
      return { status: 'native-read-visible' };
    } });
    const result = await world.commit();
    assert.equal(reads, 1);
    if (increase) {
      assert.equal(result.status, 'agreement_pending');
      assert.equal(protocolOf(world).attempts.at(-1).reason, 'agreement-anchor: write-fee-cap');
      assert.deepEqual([signatures, sends, world.effects.commitRequests], [0, 0, 0]);
      assert.equal((await world.cancel()).operation.status, 'cancelled');
    } else {
      assert.equal(result.status, 'awaiting_approval');
      assert.deepEqual([signatures, sends, world.effects.commitRequests], [1, 1, 1]);
    }
  }
});
