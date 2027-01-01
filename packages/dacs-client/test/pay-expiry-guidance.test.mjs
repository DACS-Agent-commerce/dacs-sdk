await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const { api, at, world } = await import('./helpers/two-sided-service.mjs');

const elapsed = 'The time to approve or to pay ran out before a payment was handed to your wallet. Prepare a new purchase if you still want it.';
const ordinary = 'The approval window expired before approval. Prepare a new purchase.';
const end = at + 900_000;
const count = w => w.db.prepare('SELECT count(*) n FROM write_coordinates').get().n;

function fileFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pay-expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'orders.sqlite');
}

test('expiry after approval gives the buyer accurate guidance before and after restart', async t => {
  t.mock.method(performance, 'now', () => 0);
  const file = fileFor(t), w = world(null, file);
  const row = w.seed();
  try {
    w.time = end - 1;
    assert.equal(w.status().operation.status, 'approved');
    w.time++;
    const projected = w.status();
    assert.equal(projected.operation.status, 'expired');
    assert.equal(projected.next, elapsed);
    assert.equal(w.portal().next, elapsed);
    assert.equal(w.get().status, 'approved');
    await assert.rejects(w.handout(), { code: 'invalid_state', message: 'purchase is expired' });
    assert.equal(w.ops.history(row.id).at(-1).data.reason, 'payment time over');
    assert.equal(count(w), 0);
  } finally { w.db.close(); }
  const again = world(t, file, { reopen: true });
  again.request = again.requestFor(row.id);
  assert.equal(again.get().status, 'expired');
  assert.equal(api.purchaseNext(again.get()), elapsed);
  await assert.rejects(again.handout(), { code: 'invalid_state' });
  assert.equal(count(again), 0);
  assert.equal(again.ops.history(row.id).filter(e => e.type === 'expired').length, 1);
  assert.ok((await again.prepare()).created);
});

test('the earlier purchase end applies, and the same service leaves an ordinary approval alone', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const single of [true, false]) {
    const w = world(t, fileFor(t), { single, released: single });
    w.seed('approved', { end: at + 500_000 });
    w.time += 499_999;
    assert.equal(w.status().operation.status, 'approved');
    w.time++;
    assert.equal(w.status().operation.status, single ? 'approved' : 'expired');
    if (!single) assert.equal(w.status().next, elapsed);
    w.seed('awaiting_approval', { end: w.time });
    assert.equal(w.status().next, single ? ordinary : elapsed);
  }
  assert.equal(api.purchaseHelp('expired'), ordinary);
});

test('an approval ending in the last listing read expires once without handing out', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = world(t, fileFor(t));
  const row = w.seed();
  let reads = 0;
  w.verify = () => { if (++reads === 2) w.time = end; };
  const result = await w.handout();
  assert.equal(reads, 2);
  assert.equal(result.refused, 'pay_time_over');
  assert.equal(result.payload, null);
  assert.match(result.refusal, /by this request.*Check the purchase status/);
  assert.equal(w.get().status, 'expired');
  assert.equal(w.ops.history(row.id).at(-1).data.reason, 'payment time over');
  assert.equal(count(w), 0);
  await assert.rejects(w.handout(), { code: 'invalid_state' });
  assert.deepEqual(await w.service.closeBeforePayment(w.request), { closed: true });
  assert.ok((await w.prepare()).created);
});
