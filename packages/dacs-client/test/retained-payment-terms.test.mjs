import { paymentStore } from './helpers/two-sided-order.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmedWithheldTransfer } from './helpers/confirmed-withheld-transfer.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';

for (const status of ['payment_handoff', 'payment_uncertain']) {
  test(`reopen refuses malformed ${status} terms before and after restart, preserving the next payment`, async t => {
    const { w, tx, reopen, restart } = await confirmedWithheldTransfer(t);
    const { db, save } = await paymentStore(t);
    const next = w.signedTransfer(2);
    save('own', tx.content, status, true);
    save('next', next.content, 'payment_handoff', true);
    const change = db.prepare("UPDATE operations SET terms = ? WHERE id = 'own'");
    const reads = [];
    registerPaymentClock(db, row => { reads.push(row.id); return row.id === 'next' ? 2345 : 0; });
    const shapes = [null, false, 1, 'two-sided', []];
    const bad = shapes.map(protocol => ({ protocol }));
    const damaged = status === 'payment_handoff' ? [...shapes.reverse(), ...bad] : [...bad, ...shapes];
    for (const again of [false, true]) {
      if (again) await restart();
      bindPaymentLane({}, w.transport(), db);
      bindPaymentStore(w.journal(), db);
      for (const terms of [...damaged, { protocol: { partyCheck: null } }]) {
        change.run(JSON.stringify(terms));
        await assert.rejects(reopen(), { code: 'outcome_unknown' }, JSON.stringify(terms));
      }
      assert.deepEqual(reads, []);
      assert.equal(w.node.confirms, 1);
      assert.deepEqual(w.node.broadcasts, []);
    }
    // A readable ordinary row has no party check. A neighbouring clock cannot time its reopen.
    change.run(status === 'payment_handoff' ? '{}' : '{"protocol":{}}');
    await reopen();
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.deepEqual(reads, []);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    const wallet = body => w.transport().walletBinding({ address: w.address, ...body }, w.authHeaders());
    assert.equal((await wallet({ phase: 'readback', hash: tx.hash })).disposition, 'included');

    const { nonce, to, amount } = next.content;
    const transfer = { nonce, to, amountOs: String(amount), payloadDigest: await nativePayloadDigest(next.content) };
    const lease = await wallet({ phase: 'signature', binding: await w.bind(), transfer });
    assert.equal(lease.signWithinMs, 2345);
    assert.deepEqual(reads, ['next']);
    const confirmation = await w.confirm(next);
    await w.prepareBroadcast(lease.leaseId, next.hash);
    await w.broadcast(confirmation);
    await w.release(lease.leaseId);
    assert.equal((await wallet({ phase: 'readback', hash: next.hash })).disposition, 'included');
    assert.equal(w.node.confirms, 2);
    assert.deepEqual(w.node.broadcasts, [tx.hash, next.hash]);
  });
}
