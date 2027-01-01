import test from 'node:test';
import assert from 'node:assert/strict';
await import('../../../test/wire/privateProfile.mjs');
const { api, at, world } = await import('./helpers/two-sided-service.mjs');
const { createProtocolPurchases, registerPlanFlightReader } = await import('../src/dacs/protocol-purchases.mjs');

const ordinary = { single: true, released: true };

for (const paired of [true, false]) {
  test(`a service without the two-sided route reads a saved ${paired ? 'two-sided' : 'ordinary'} payment past the approval window`, async t => {
    const w = world(t, ':memory:', paired ? {} : ordinary);
    const service = api.createPurchaseService({ ...w.options, purchaseChecks: null, protocol: { ...w.protocol, vetStep: undefined } });
    const row = w.seed();
    assert.ok((await w.handout()).payload);
    w.time = at + 1800000;
    for (const status of ['awaiting_approval', 'agreement_pending', 'approved']) {
      w.db.prepare('UPDATE operations SET status=? WHERE id=?').run(status, row.id);
      const expected = paired || status === 'approved' ? status : 'expired';
      assert.equal(service.status(row.accountId, row.id).operation.status, expected);
      assert.equal(service.portalEvidence(row.id, w.request.token).actionable, !paired && status === 'approved');
      assert.ok(w.coordinates.get(row.id));
      assert.equal(w.get().status, status);
    }
  });

  test(`a saved payment keeps a ${paired ? 'two-sided' : 'one-sided'} approval open on the active service`, async t => {
    t.mock.method(performance, 'now', () => 0);
    for (const saved of [false, true]) {
      const w = world(t, ':memory:', paired ? {} : ordinary);
      const row = w.seed();
      if (saved) {
        assert.ok((await w.handout()).payload);
        w.db.prepare("UPDATE operations SET status='approved' WHERE id=?").run(row.id);
      }
      w.time = at + 899999;
      assert.equal(w.status().operation.status, 'approved');
      await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
      w.time++;
      const expires = paired && !saved;
      assert.equal(w.status().operation.status, expires ? 'expired' : 'approved');
      if (expires) assert.ok((await w.prepare({ accountId: 'second' })).created);
      else await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
    }
  });
}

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
  const row = w.seed();
  assert.ok((await w.handout()).payload);
  assert.equal(w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(row.id).changes, 1);
  w.calls.length = 0;
  await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unresolved_payment' });
  // Every host checks for handoffs whose coordinates went missing, whether or not it closes payments.
  const unexpected = () => assert.fail('no wallet action during readback');
  registerPlanFlightReader(w.protocol, createProtocolPurchases({
    ...w.options, dacsProtocol: { signedLane: unexpected, closePayment: unexpected },
  }));
  const reply = await w.handout();
  assert.deepEqual([reply.payload, reply.refused, reply.refusal.replace(row.id, '<purchase>')], [null, 'payment_state_unknown',
    "Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: <purchase>."]);
  assert.equal((await w.cancel()).cancelled, false);
  assert.equal(w.get().status, 'payment_handoff');
  await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unresolved_payment' });
  assert.equal(w.calls.length, 0);
});
