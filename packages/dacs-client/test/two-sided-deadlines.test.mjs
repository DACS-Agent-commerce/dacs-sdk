import test from 'node:test';
import assert from 'node:assert/strict';
import { api, at, world } from './helpers/two-sided-service.mjs';

test('a service without the two-sided route holds a saved payment past the approval window', async t => {
  const w = world(t, ':memory:', { single: true });
  const service = api.createPurchaseService({ ...w.options, purchaseChecks: null, protocol: { ...w.protocol, vetStep: undefined } });
  const row = w.seed();
  await w.handout();
  w.time = at + 1800000;
  for (const status of ['awaiting_approval', 'agreement_pending', 'approved']) {
    w.db.prepare('UPDATE operations SET status=? WHERE id=?').run(status, row.id);
    assert.equal(service.status(row.accountId, row.id).operation.status, status);
    assert.equal(service.portalEvidence(row.id, w.request.token).actionable, false);
    assert.ok(w.coordinates.get(row.id));
    assert.equal(w.get().status, status);
  }
});

test('a one-sided approval on the active service holds its place through a saved payment', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const saved of [false, true]) {
    const w = world(t, ':memory:', { single: true });
    const row = w.seed();
    if (saved) {
      await w.handout();
      w.db.prepare("UPDATE operations SET status='approved' WHERE id=?").run(row.id);
    }
    w.time = at + 899999;
    assert.equal(w.status().operation.status, 'approved');
    await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
    w.time++;
    assert.equal(w.status().operation.status, saved ? 'approved' : 'expired');
    if (saved) await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
    else assert.ok((await w.prepare({ accountId: 'second' })).created);
  }
});

test('a challenge still needs an open window when the credential read finishes', async t => {
  const w = world(t);
  w.seed('awaiting_approval', { end: at + 1800000 });
  w.refresh = () => { w.time += 1800000; };
  await assert.rejects(w.issue(), { code: 'invalid_state' });
  assert.equal(w.challenges.length, 0);
  assert.equal(w.status().operation.status, 'expired');
});

test('a two-sided handout with no saved coordinates holds the wallet for readback', async t => {
  const w = world(t);
  w.seed('payment_handoff');
  const reply = await w.handout();
  assert.deepEqual([reply.payload, reply.refused, reply.refusal], [null, 'payment_state_unknown', api.PURCHASE_HELD]);
  assert.equal((await w.cancel()).cancelled, false);
  assert.equal(w.get().status, 'payment_handoff');
  await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unresolved_payment' });
  assert.equal(w.calls.length, 0);
});
