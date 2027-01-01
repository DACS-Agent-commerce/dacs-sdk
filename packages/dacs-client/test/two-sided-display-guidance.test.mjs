import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

await import('../../../test/wire/privateProfile.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

const { purchaseNext } = await import('../src/purchases.mjs');
const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');

test('H1 H3 Q03-S1 keep the order number and no-retry advice on a possible payment', t => {
  const path = mkdtempSync(join(tmpdir(), 'display-guidance-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const first = world(null, path);
  // There is no matching broadcast receipt yet.
  const id = first.seed();
  const read = (w, key) => w.service().status('account', key, undefined, 'display');
  const expected = 'Check payment status and your wallet. Do not pay again. Keep your order number: ' + id + '.';
  function check(w) {
    const before = w.ops.history(id);
    const display = read(w, id);
    assert.equal(display.payment.state, 'possible');
    assert.equal(display.next, expected);
    assert.equal(display.review, null);
    assert.deepEqual(display.actions, ['check status']);
    assert.deepEqual(read(w, id), display);
    assert.deepEqual(w.ops.history(id), before);
    assert.equal(w.stats.reads, 0);
    assert.equal(w.stats.proofs.length, 0);
  }
  try { check(first); } finally { first.db.close(); first.journal.close(); }
  const again = world(t, path);
  check(again);
  const ordinary = again.approved('ordinary', undefined, false);
  // An ordinary order keeps phase 0's status answer; the private display is for two-sided orders only.
  assert.equal(again.service().status('account', ordinary).next, purchaseNext(again.get(ordinary)));
  assert.equal(read(again, ordinary), UNAVAILABLE_DISPLAY);
  check(again);
});
