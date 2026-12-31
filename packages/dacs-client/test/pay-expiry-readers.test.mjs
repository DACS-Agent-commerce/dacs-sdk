await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { api, at, world } = await import('./helpers/two-sided-service.mjs');

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pay-readers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchase.sqlite');
}

test('diagnostic expiry only projects, cancel records the right reason once and frees the unpaid place', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const status of ['awaiting_approval', 'approved']) {
    const w = world(t, database(t));
    const diagnostic = api.createPurchaseService(w.options, () => true, true);
    const { id } = w.seed(status);
    const history = w.ops.history(id);
    w.time = at + (status === 'approved' ? 900000 : 1800000);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(diagnostic.portalOperation(id, w.request.token).status, 'expired');
      assert.equal(w.get().status, status);
      assert.deepEqual(w.ops.history(id), history);
    }
    await assert.rejects(w.cancel(), { code: 'invalid_state', message: /expired/ });
    assert.equal(w.get().status, 'expired');
    assert.equal(w.ops.history(id).at(-1).data.reason, status === 'approved' ? 'payment time over' : 'approval window elapsed');
    assert.equal(w.coordinates.get(id), null);
    assert.deepEqual(await w.service.closeBeforePayment(w.request), { closed: true });
    assert.equal(w.ops.history(id).filter(e => e.type === 'expired').length, 1);
    assert.ok((await w.prepare()).created);
  }
});

test('after a restart a clock behind the saved two-sided approval cannot issue a payment until it catches up', async t => {
  t.mock.method(performance, 'now', () => 0);
  const path = database(t), first = world(null, path);
  const { id } = first.seed();
  first.db.close();
  const second = world(t, path, { reopen: true });
  second.request = second.requestFor(id);
  second.time = at - 1;
  assert.equal(second.status().operation.status, 'approved');
  const held = await second.handout();
  assert.equal(held.payload, null);
  assert.equal(held.refused, 'payment_state_unknown');
  assert.equal(second.coordinates.get(id), null);
  second.time = at;
  const issued = await second.handout();
  assert.ok(issued.payload);
  assert.equal(issued.payLeftMs, 900000);
  assert.equal((await second.handout()).payload, null);
  assert.equal(second.coordinates.get(id).handoffs, 1);
});
