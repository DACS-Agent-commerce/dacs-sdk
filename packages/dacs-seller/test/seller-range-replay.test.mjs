import assert from 'node:assert/strict';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { commands, entryCommand, expiresAt, prepare, start, world } = await import('./helpers/seller-range-session.mjs');

test('Finished entry replays the original headers and bytes after request expiry across restart', async t => {
  const w = world(t);
  prepare(w);
  const { capability } = w.mint();
  w.accept();
  let answers = 0;
  w.onAnswer = () => { answers++; };
  const first = await commands(w, capability)();
  const end = w.row('SELECT expiresAt FROM delegated_command_requests').expiresAt;
  assert.equal(end, start + 30_000);
  w.open();
  const retry = commands(w, capability);
  w.time = end;
  assert.deepEqual(await retry(), first);
  w.time++;
  assert.deepEqual(await retry(), first);
  w.allowed = false;
  await assert.rejects(retry(), { code: 'seller_stopped' });
  w.allowed = true;
  w.time = expiresAt;
  await assert.rejects(retry(), { code: 'seller_session_capability_expired' });
  assert.deepEqual([w.signs, w.calls, answers], [1, 1, 1]);
});

for (const state of ['prepared', 'pending']) test('Unfinished entry expires while ' + state, async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = state;
  await assert.rejects(send(), { message: state });
  w.pause = null;
  w.time = start + 30_000;
  await assert.rejects(send(), { code: 'peer_expired' });
  assert.deepEqual([w.signs, w.calls], [state === 'pending' ? 1 : 0, 0]);
  assert.equal((await send({ requestId: 'fresh' })).status, 200);
  assert.equal(w.calls, 1);
});

test('Pending entry completed during the endpoint read is replayed without a second dispatch', async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = 'pending';
  await assert.rejects(send(), { message: 'pending' });
  w.pause = null;
  let completed, answers = 0;
  w.onAnswer = () => { answers++; };
  w.onCurrent = async () => {
    w.onCurrent = null;
    completed = await send();
  };
  const retry = await send();
  assert.equal(completed.status, 200);
  assert.deepEqual(retry, completed);
  assert.deepEqual([w.signs, w.calls, answers], [1, 1, 1]);
});

for (const [label, change] of [['extra field', { extra: true }], ['non-text signature', { signature: 1 }]]) {
  test('Pending entry rejects a saved envelope with ' + label, async t => {
    const w = world(t), send = entryCommand(w);
    w.pause = 'pending';
    await assert.rejects(send(), { message: 'pending' });
    w.pause = null;
    const saved = JSON.parse(w.row('SELECT envelope FROM delegated_command_requests').envelope);
    w.db.prepare('UPDATE delegated_command_requests SET envelope = ?').run(JSON.stringify({ ...saved, ...change }));
    await assert.rejects(send(), { code: 'session_scope_refused' });
    assert.deepEqual([w.signs, w.calls], [1, 0]);
  });
}

test('Entry maps a throwing permission check to the stopped response', async t => {
  const w = world(t), send = entryCommand(w);
  Object.defineProperty(w, 'allowed', { get() { throw new Error('unreadable'); } });
  await assert.rejects(send(), { code: 'seller_stopped', status: 503 });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
});

test('Entry signs with the wire profile even when the delegation has its own equal copy', async t => {
  const w = world(t), send = entryCommand(w);
  const bindingProfile = w.delegation.payload.profile;
  w.delegation.payload.profile = structuredClone(bindingProfile);
  let signed;
  w.atKey = request => { signed = request.profile; };
  assert.equal((await send()).status, 200);
  assert.equal(signed, bindingProfile);
});
