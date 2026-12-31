await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
const { contentHash } = await import('@kynesyslabs/dacs');
const { world } = await import('./helpers/payment-proof-world.mjs');
const { paymentDirectory } = await import('./helpers/settlement-readback.mjs');

const { readDisplayFacts } = await import('../src/dacs/purchase-display-facts.mjs');
const { paymentReceipts } = await import('../src/dacs/purchase-completion.mjs');
const { moneyFacts, paymentShown, displayNext } = await import('../src/dacs/purchase-display.mjs');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');

test('only this payment’s proof changes possible to paid while saved delivery stays readable across restart', async t => {
  const path = paymentDirectory(t), first = world(t, path);
  const txHash = 'a'.repeat(64), id = first.seed({ txHash, hint: 103 });
  first.ops.appendEvent(id, 'broadcast_reported', { txHash, source: 'retained-native-journal' });
  const report = { body: 'saved' }, payloadHash = contentHash(report);
  const view = { stage: 'delivered', delivery: { status: 'delivered', payloadHash, report,
    deliverableRef: { contentHash: payloadHash }, anchorReceipt: { contentHash: payloadHash, writer: first.get(id).terms.seller.claim } } };
  function check(w, paid) {
    const operation = w.get(id), coords = w.coordinates.get(id), history = w.ops.history(id);
    const receipts = paymentReceipts({ operation, coordinates: coords, history });
    const input = { db: w.db, operation, coords, receipts, history, view, nowMs: Date.now(), purchaseChecks: w.checks };
    const f = readDisplayFacts(input);
    assert.equal(f.paymentFinal, paid);
    assert.equal(f.paymentBasis, paid ? 'signed-block' : 'node-only');
    assert.equal(f.delivery, 'verified');
    assert.equal(f.payloadHash, payloadHash);
    const facts = moneyFacts({ ...input, held: f.paymentHeld, final: f.paymentFinal, paymentBasis: f.paymentBasis });
    const row = { ...facts, paymentBasis: f.paymentBasis, mode: 'active', job: { ...f, status: operation.status } };
    const payment = paymentShown(row);
    assert.equal(payment.state, paid ? 'paid' : 'possible');
    assert.equal(payment.txHash, txHash);
    const next = displayNext(row, payment);
    assert.deepEqual(next.actions, ['check status', 'fetch delivery']);
    if (!paid) assert.equal(next.reason, PAYMENT_NODE_ONLY);
    assert.equal(w.stats.reads, 0);
  }
  check(first, false);
  first.ops.appendEvent(id, 'payment_in_signed_block', { txHash: 'b'.repeat(64), height: 103, hash: 'c'.repeat(64) });
  const again = world(t, path);
  check(again, false);
  const next = again.approved('next');
  await assert.rejects(again.service().completionRequest(again.args(id)), { code: 'payment_state_unknown' });
  again.ops.appendEvent(id, 'payment_in_signed_block', { txHash, height: 103, hash: 'c'.repeat(64) });
  check(again, true);
  check(world(t, path), true);
  assert.equal(again.get(next).state.protocol.transfer, undefined);
});
