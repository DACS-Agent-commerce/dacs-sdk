import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('uncertainty, an unknown handoff and an unreadable journal hold the same unpaid purchase', async t => {
  const w = await world(t);
  const original = w.get().state.protocol.paymentRequest;
  w.uncertainty = Date.parse(w.get().expiresAt) - w.at;
  await assert.rejects(w.step(assert.fail), { code: 'purchase_deadline_passed' });
  w.uncertainty = 0;
  w.patch({ paymentRequest: null });
  await assert.rejects(w.step(assert.fail), { code: 'payment_state_unknown' });
  w.patch({ paymentRequest: original });
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  let saved = 0;
  assert.equal(await w.step(result => {
    assert.equal(w.db.isTransaction, true);
    assert.deepEqual(result.buyerAboutSeller.record, w.local);
    assert.deepEqual(result.sellerAboutBuyer.record, w.remote);
    return ++saved;
  }), 1);
  w.onReceipt = () => { w.unknown = true; w.list.remove(w.seller.claim); };
  await assert.rejects(w.step(assert.fail), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  w.onReceipt = undefined;
  w.unknown = false;
  await assert.rejects(w.step(assert.fail), { code: 'admission_ended' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.get().state.protocol.session, 'aborted-by-self');
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});
