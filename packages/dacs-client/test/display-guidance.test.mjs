import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { orders } from './helpers/display-orders.mjs';

const { purchaseNext } = await import('../src/purchases.mjs');

test('the public display uses its own next step and order number while payment is held', t => {
  const dir = mkdtempSync(join(tmpdir(), 'display-guidance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const first = orders(t, file);
  const id = first.seed('held'), next = first.seed('next', true), ordinary = first.seed('ordinary', false, true);
  for (const w of [first, orders(t, file)]) {
    w.checks.provenUnpaid = row => row.id !== id;
    for (let i = 0; i < 2; i++) {
      const d = w.show(id);
      assert.equal(d.payment.state, 'unknown');
      assert.deepEqual(d.actions, ['check status']);
      assert.equal(d.next, 'Check payment status and your wallet. Do not pay again. Keep your order number: ' + id + '.');
      assert.equal(w.show(next).next, 'Review Pay on the local page.');
    }
    const row = w.get(id), other = w.get(ordinary);
    assert.equal(purchaseNext(row, null, { next: 'Check status.' }), 'Check status.');
    assert.equal(purchaseNext(row, null, { next: '' }), purchaseNext(row, null));
    assert.equal(purchaseNext(other, null, { next: 'Check status.' }), purchaseNext(other, null));
    w.checks.provenUnpaid = () => true;
    assert.equal(w.show(id).next, 'Review Start on the local page.');
  }
});
