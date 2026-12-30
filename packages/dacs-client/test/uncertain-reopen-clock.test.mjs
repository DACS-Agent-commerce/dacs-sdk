import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { confirmedWithheldTransfer } from './helpers/confirmed-withheld-transfer.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';

for (const twoSided of [true, false]) {
  test(`uncertain ${twoSided ? 'two-sided' : 'ordinary'} reopen uses only its saved row despite another handoff`, async t => {
    const { w, tx, reopen, restart } = await confirmedWithheldTransfer(t);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE operations (id, account_id, status, terms);
      CREATE TABLE write_coordinates (operation_id, from_address, expected_nonce, payload, reported_tx_hash, target, amount_os)`);
    const save = (id, content, status, timed) => {
      db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?)').run(id, 'local', status,
        JSON.stringify({ protocol: timed ? { partyCheck: 'two-sided' } : {} }));
      db.prepare('INSERT INTO write_coordinates VALUES (?, ?, ?, ?, NULL, ?, ?)').run(
        id, w.address, content.nonce, JSON.stringify({ content }), content.to, String(content.amount));
    };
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
