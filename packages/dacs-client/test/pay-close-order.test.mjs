import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { at, world } = await import('./helpers/two-sided-service.mjs');

function setup(t, status, single = false) {
  const dir = mkdtempSync(join(tmpdir(), 'pay-unpaid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const w = world(t, file, { single }), row = w.seed(status);
  function fresh() {
    const other = world(t, file, { single, reopen: true });
    other.request = other.requestFor(row.id);
    return other;
  }
  return { w, row, fresh };
}
const close = w => w.service.closeBeforePayment(w.request);

test('the private close ends an ordinary approval only once it is proven unpaid', async t => {
  for (const status of ['awaiting_approval', 'approved']) {
    const { w, row, fresh } = setup(t, status, true);
    for (const answer of [false, 'throw']) {
      w.proof = answer;
      await assert.rejects(close(w), answer === false ? { code: 'unresolved_payment' } : undefined);
      assert.equal(w.get().status, status);
      assert.equal(w.ops.history(row.id).some(e => e.type === 'cancelled'), false);
    }
    w.proof = true;
    for (const other of [w, fresh()]) {
      assert.deepEqual(await close(other), { closed: true });
      assert.equal(other.get().status, 'cancelled');
      assert.equal(other.ops.history(row.id).filter(e => e.type === 'cancelled').length, 1);
    }
    assert.equal(w.coordinates.get(row.id), null);
    assert.ok((await w.prepare()).created);
  }
});

test('a damaged party marker refuses closure on the live service and refuses startup', async t => {
  const { w, fresh } = setup(t, 'approved');
  const second = fresh();
  // A two-sided order also keeps the terms of its check. Another marker value alone, as an older version could save, is an ordinary order.
  w.db.exec("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'broken', '$.protocol.requirementHash', 'TEST')");
  for (const other of [w, second]) {
    await assert.rejects(close(other), { code: 'unresolved_payment' });
    assert.equal(other.get().status, 'approved');
    assert.equal(other.coordinates.get(other.request.operationId), null);
  }
  assert.throws(fresh, { code: 'previous_purchase_open' });
});

test('the two-sided close needs its own link and unpaid proof, persists once, and permits the next order', async t => {
  for (const status of ['approved', 'awaiting_approval']) {
    const { w, row, fresh } = setup(t, status);
    await assert.rejects(w.service.closeBeforePayment({ ...w.request, token: w.requestFor('other').token }), { code: 'not_found' });
    w.proof = false;
    await assert.rejects(close(w), { code: 'unresolved_payment' });
    assert.equal(w.get().status, status);
    w.proof = true;
    assert.deepEqual(await close(w), { closed: true });
    const reopened = fresh();
    assert.deepEqual(await close(reopened), { closed: true });
    assert.equal(reopened.get().status, 'cancelled');
    assert.equal(reopened.ops.history(row.id).filter(e => e.type === 'cancelled').length, 1);
    await assert.rejects(reopened.handout(), { code: 'invalid_state' });
    assert.equal(reopened.coordinates.get(row.id), null);
    assert.ok((await reopened.prepare()).created);
  }
});

test('a second connection closing during preparation stops the handout', async t => {
  const { w, fresh, row } = setup(t, 'approved');
  const closer = fresh();
  w.verify = async () => { assert.deepEqual(await close(closer), { closed: true }); };
  await assert.rejects(w.handout(), { code: 'invalid_state' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.coordinates.get(row.id), null);
});

test('two processes reaching the handout on opposite sides of the end return one payment in all', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const first of [true, false]) {
    const { w, fresh, row } = setup(t, 'approved');
    const other = fresh();
    const [early, late] = first ? [w, other] : [other, w];
    early.time = at + 899999;
    let issued;
    late.verify = async () => {
      if (!issued) issued = await early.handout();
      late.time = at + 900000;
    };
    const answer = await late.handout();
    assert.ok(issued.payload);
    assert.equal(issued.payLeftMs, 1);
    assert.equal(answer.payload, null);
    assert.equal(Object.hasOwn(answer, 'payLeftMs'), false);
    const reopened = fresh();
    assert.equal((await reopened.handout()).payload, null);
    assert.equal(reopened.coordinates.get(row.id).handoffs, 1);
    assert.deepEqual(await close(reopened), { closed: false });
    assert.equal(reopened.get().status, 'payment_handoff');
  }
});

test('a close repeats only on unissued terminal orders and rejects other states', async t => {
  for (const status of ['expired', 'terms_changed', 'cancelled', 'agreement_rejected']) {
    assert.deepEqual(await close(setup(t, status).w), { closed: true });
  }
  for (const status of ['agreement_pending', 'payment_uncertain', 'settled_verified']) {
    await assert.rejects(close(setup(t, status).w), { code: 'invalid_state' });
  }
});
