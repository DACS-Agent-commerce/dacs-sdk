import { paymentStore } from './helpers/two-sided-order.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmedWithheldTransfer } from './helpers/confirmed-withheld-transfer.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';

for (const twoSided of [true, false]) {
  test(`uncertain ${twoSided ? 'two-sided' : 'ordinary'} reopen uses only its saved row despite another handoff`, async t => {
    const { w, tx, reopen, restart } = await confirmedWithheldTransfer(t);
    const { db, save } = await paymentStore(t);
    save('own', tx.content, 'payment_uncertain', twoSided);
    save('other', w.signedTransfer(2).content, 'payment_handoff', true);
    const reads = [];
    registerPaymentClock(db, row => { reads.push(row.id); return row.id === 'own' ? 1000 : 0; });
    await restart();
    bindPaymentLane({}, w.transport(), db);
    bindPaymentStore(w.journal(), db);
    await reopen();
    assert.deepEqual(reads, twoSided ? ['own'] : []);
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.equal(w.node.confirms, 1);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.equal(db.prepare("SELECT status FROM operations WHERE id = 'other'").get().status, 'payment_handoff');
  });
}
