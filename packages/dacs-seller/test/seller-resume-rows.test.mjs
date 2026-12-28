import assert from 'node:assert/strict';
import test from 'node:test';
import { delivered, paymentStore, pending, suspended } from './helpers/payment-command-store.mjs';

const refused = { code: 'session_scope_refused', status: 403 };
const stop = () => { throw new Error('TEST stop before pending'); };

for (const [state, first] of [['pending', pending], ['suspended', suspended]]) {
  test(`a fresh resume can take the exact ${state} payment of a prepared request`, async (t) => {
    const { ask, calls, controls, db, envelopes, row } = paymentStore();
    t.after(() => db.close());
    controls.dispatch = () => first;
    await ask('payment', false);
    controls.prepare = stop;
    await assert.rejects(ask('first'), /stop before pending/);
    assert.deepEqual([row('first').state, row('first').envelope], ['prepared', null]);
    assert.equal(row('payment').resumedBy, 'first');

    controls.prepare = () => {};
    controls.dispatch = () => delivered;
    const answer = await ask('next');
    assert.equal(answer.status, 200);
    assert.deepEqual([row('payment').state, row('payment').resumedBy], [state === 'pending' ? 'pending' : 'resumed', 'next']);
    await assert.rejects(ask('first'), refused);
    await assert.rejects(ask('third'), refused);
    assert.deepEqual(calls, ['payment', 'next']);
    assert.equal(envelopes.length, 2);
  });
}

test('the prepared owner must match the payment and have no envelope', async (t) => {
  const { ask, calls, controls, db, row } = paymentStore();
  t.after(() => db.close());
  controls.dispatch = () => pending;
  await ask('payment', false);
  controls.prepare = stop;
  await assert.rejects(ask('first'), /stop before pending/);
  controls.prepare = () => {};
  const original = row('payment'), owner = row('first');
  const { rowid } = db.prepare("SELECT rowid FROM delegated_command_requests WHERE requestId = 'first'").get();
  for (const change of ["pointer = '{}'", "wireBody = '{}'", "jobId = 'other'", "route = 'other'",
    "capabilityDigest = 'other'", "envelope = '{}'", "state = 'pending'", "state = 'completed'", "requestId = 'other'"]) {
    const field = change.split(' ')[0];
    db.exec(`UPDATE delegated_command_requests SET ${change} WHERE requestId = 'first'`);
    await assert.rejects(ask('next'), refused, change);
    assert.deepEqual(row('payment'), original);
    assert.equal(row('next'), undefined);
    db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE rowid = ?`).run(owner[field], rowid);
  }
  assert.deepEqual(calls, ['payment']);
});

test('a live preparation holds the payment until the signed request is stored', async (t) => {
  const { ask, calls, controls, db } = paymentStore();
  t.after(() => db.close());
  controls.dispatch = () => suspended;
  await ask('payment', false);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  controls.prepare = () => { started.resolve(); return release.promise; };
  controls.dispatch = () => delivered;
  const first = ask('first');
  await started.promise;
  try { await assert.rejects(ask('next'), refused); }
  finally { release.resolve(); await first; }
  assert.deepEqual(calls, ['payment', 'first']);
});
