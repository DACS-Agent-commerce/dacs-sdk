import test from 'node:test';
import assert from 'node:assert/strict';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { openReplies, bytes } = await import('./helpers/seller-replies-store.mjs');
const { keepPurchaseProfileIfMissing } = await import('./helpers/bound-transport-store.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

function saveProfile(w, jobId) {
  w.custody.internals.transaction(() => keepPurchaseProfileIfMissing(w.store, jobId, FIXTURE_PROFILE, w.clock.time));
}

async function ask(w, request) {
  const challenge = { ...w.challenge, jobId: request.jobId };
  const pending = w.ask(w.control.signal, challenge);
  pending.catch(() => {});
  assert.deepEqual((await w.send(request)).bodyBytes, bytes({ kind: 'challenge', ...challenge }));
}

test('a live capability gets its own reply places on a full connection across restart', async t => {
  const w = await openReplies(t);
  saveProfile(w, w.request.jobId);
  const stranger = { ...w.request, capability: 'x'.repeat(43) };
  const full = { status: 503, code: 'refused_message_limit' };
  for (let i = 0; i < 20; i++) await assert.rejects(w.send(stranger), { status: 409 });
  await assert.rejects(w.send(stranger), full);
  const saved = w.restart();
  w.close();
  const next = await openReplies(t, saved);
  await assert.rejects(next.send(stranger), full);
  await ask(next, next.request);
  const first = next.rows();
  assert.equal(first.length, 1);
  assert.deepEqual((await next.send()).bodyBytes, bytes({ kind: 'challenge', ...next.challenge }));
  assert.deepEqual(next.rows(), first);

  const other = await next.makeRequest(2);
  saveProfile(next, other.jobId);
  await assert.rejects(next.send({ ...other, capability: next.request.capability }), full);
  for (let i = 0; i < 20; i++) await assert.rejects(next.send({ ...next.request, extra: true }), { status: 400 });
  await assert.rejects(next.send(), full);
  await ask(next, other);
  next.clock.time += 60_000;
  await assert.rejects(next.send(stranger), { status: 409 });
  assert.equal(next.db.prepare('SELECT count(*) AS n FROM kit_refused_messages').get().n, 1);
});
