// The saved refusal limit of a two-sided order lasts over a restart. Only a build that speaks the two-sided profile starts again with
// such an order, so that build is chosen before the SDK is loaded.
import test from 'node:test';
import assert from 'node:assert/strict';

await import('../../../test/wire/privateProfile.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { conflict, openReplies } = await import('./helpers/seller-replies-store.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const invalid = { status: 400, code: 'seller_session_request_invalid' };

test('the persistent refusal limit recognizes only the live capability of this saved order', async t => {
  let w = await openReplies(t);
  const mark = (request, profile) => w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(request.jobId, canonicalize(profile), w.clock.time);
  mark(w.request, FIXTURE_PROFILE);
  const guessed = { ...w.request, capability: 'x'.repeat(43) };
  const full = { status: 503, code: 'refused_message_limit' };
  const count = source => w.db.prepare('SELECT count(*) AS n FROM kit_refused_messages WHERE source = ?').get(source).n;
  for (let i = 0; i < 20; i++) await assert.rejects(w.send(guessed), conflict);
  await assert.rejects(w.send(guessed), full);
  const ask = request => w.ask(undefined, { ...w.challenge, jobId: request.jobId }).catch(() => {});
  ask(w.request);
  const first = await w.send();
  assert.equal(first.status, 200);
  assert.deepEqual((await w.send()).bodyBytes, first.bodyBytes);
  assert.equal(count('connection loopback'), 20);
  assert.equal(count('job ' + w.request.jobId), 0);
  w.control.abort();
  w.close();
  w = await openReplies(t, w.restart());
  assert.deepEqual((await w.send()).bodyBytes, first.bodyBytes);
  for (let i = 0; i < 20; i++) await assert.rejects(w.send({ ...w.request, extra: true }), invalid);
  assert.equal(count('job ' + w.request.jobId), 20);
  await assert.rejects(w.send(w.request, undefined, 'other'), full);
  const nextJob = await w.makeRequest(2);
  mark(nextJob, FIXTURE_PROFILE);
  await assert.rejects(w.send({ ...nextJob, capability: w.request.capability }), full);
  ask(nextJob);
  assert.equal((await w.send(nextJob)).status, 200);
  const { modules, recordWrites, ...plain } = FIXTURE_PROFILE;
  assert.ok(modules && recordWrites);
  const ordinary = await w.makeRequest(3);
  mark(ordinary, { ...plain, revision: 'TP-1' });
  // An ordinary order has no allowance of its own. Its message counts on the connection, which is full.
  await assert.rejects(w.send(ordinary), full);
  assert.equal(count('job ' + ordinary.jobId), 0);
  w.clock.time += 60_000;
  assert.deepEqual((await w.send()).bodyBytes, first.bodyBytes);
});
