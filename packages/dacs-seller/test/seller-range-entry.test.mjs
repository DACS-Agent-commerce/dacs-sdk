import assert from 'node:assert/strict';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { canonicalize } = await import('@kynesyslabs/dacs');
const { entryCommand, hash, world } = await import('./helpers/seller-range-session.mjs');

test('Concurrent entry commands dispatch one accepted context under the live lease', async t => {
  const w = world(t), send = entryCommand(w);
  let answers = 0;
  w.onCommand = command => {
    assert.equal(command.checkEntry(), w.record.contextScopeHash);
    assert.equal(command.capabilityDigest, w.lookup().capabilityDigest);
    assert.equal(command.scope.agreementHash, null);
    assert.equal(command.lease, w.lease);
  };
  w.onAnswer = () => { answers++; };
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.status, 200);
  assert.deepEqual(b, a);
  assert.deepEqual(await send(), a);
  assert.deepEqual([w.signs, w.calls, answers], [1, 1, 1]);
});

for (const [reason, corrupt] of [
  ['missing envelope', () => null],
  ['unreadable envelope', () => '{'],
  ['missing signature', saved => canonicalize({ ...saved, signature: null })],
  ['another talk', saved => canonicalize({ ...saved, payload: { ...saved.payload, agreementHash: hash('other') } })],
  ['another delegation', saved => canonicalize({ ...saved, delegation: { ...saved.delegation, signature: 'other' } })],
]) test('Pending entry cannot dispatch with ' + reason, async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = 'pending';
  await assert.rejects(send(), { message: 'pending' });
  w.pause = null;
  const saved = w.row('SELECT envelope FROM delegated_command_requests');
  w.db.prepare('UPDATE delegated_command_requests SET envelope = ?').run(corrupt(JSON.parse(saved.envelope)));
  await assert.rejects(send(), { code: 'session_scope_refused' });
  assert.deepEqual([w.signs, w.calls], [1, 0]);
});

test('Pending entry cannot dispatch when the request ends during endpoint lookup', async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = 'pending';
  await assert.rejects(send(), { message: 'pending' });
  w.pause = null;
  w.onCurrent = () => { w.time = w.row('SELECT expiresAt FROM delegated_command_requests').expiresAt; };
  await assert.rejects(send(), { code: 'peer_expired' });
  assert.deepEqual([w.signs, w.calls], [1, 0]);
});

test('Prepared entry cannot use a nonce from another command', async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = 'prepared';
  await assert.rejects(send(), { message: 'prepared' });
  w.pause = null;
  w.db.prepare('UPDATE delegated_command_requests SET nonce = ?').run(Buffer.alloc(24, 1).toString('base64url'));
  await assert.rejects(send(), { code: 'session_scope_refused' });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
});

test('Completed entry cannot release a derived header for another request', async t => {
  const w = world(t), send = entryCommand(w);
  assert.equal((await send()).status, 200);
  w.db.exec("UPDATE delegated_command_requests SET derivedHeader = 'other'");
  await assert.rejects(send(), { code: 'session_scope_refused' });
  assert.deepEqual([w.signs, w.calls], [1, 1]);
});
