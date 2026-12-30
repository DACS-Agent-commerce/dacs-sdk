// An approved two-sided order whose time is over and that never signed a payment frees its place: when its page is opened, when it is
// cancelled and when the next order starts. Each of them saves the end. Without proof that it is unpaid the order keeps its place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { at, world } from './helpers/two-sided-service.mjs';

const END = at + 50000;
const ended = (w, row) => { const { type, data } = w.ops.history(row.id).at(-1); return [w.get().status, type, data.reason]; };
const next = w => w.prepare({ accountId: 'second' }); // another account with the same wallet

test('opening the page, a cancel and the next start each save the end of an elapsed approval, and the next order starts', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const [how, act] of [
    ['page', (w, row) => w.service.portalOperation(row.id, w.request.token)],
    ['cancel', w => assert.rejects(w.cancel(), { code: 'invalid_state' })],
    ['next start', next],
  ]) {
    const w = world(t), row = w.seed('approved', { end: END });
    w.time = END - 1;
    await assert.rejects(next(w), { code: 'unpaid_purchase_wallet_limit' }, how);
    assert.equal(w.get().status, 'approved', `${how}: before its end it keeps its place`);
    w.time = END;
    const answer = await act(w, row);
    assert.deepEqual(ended(w, row), ['expired', 'expired', 'payment time over'], how);
    assert.ok((how === 'next start' ? answer : await next(w)).created, how);
  }
});

test('an elapsed approval without proof that it is unpaid, or with saved payment coordinates, keeps its place at the next start', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const doubt of [false, 'throw', 'coordinates']) {
    const w = world(t), row = w.seed('approved', { end: at + 600000 });
    if (doubt === 'coordinates') {
      assert.ok((await w.handout()).payload);
      w.db.prepare("UPDATE operations SET status = 'approved' WHERE id = ?").run(row.id);
    } else w.proof = doubt;
    w.time = at + 600000;
    await assert.rejects(next(w), String(doubt));
    assert.equal(w.get().status, 'approved', String(doubt));
    assert.equal(w.ops.history(row.id).some(event => event.type === 'expired'), false, String(doubt));
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 1, String(doubt));
  }
});
