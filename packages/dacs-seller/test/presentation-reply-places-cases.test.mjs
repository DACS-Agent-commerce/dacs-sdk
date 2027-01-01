// A buyer's message with a live reply capability is counted on its own job, so a full shared connection does not keep it out.
// The real reply handler, the real limit and the real capability store on one seller database.
import test from 'node:test';
import assert from 'node:assert/strict';

// The two-sided orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { canonicalize } = await import('@kynesyslabs/dacs');
const { bytes, openReplies } = await import('./helpers/seller-replies-store.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const FULL = { status: 503, code: 'refused_message_limit' };
const conflict = { status: 409, code: 'seller_session_request_conflict' };
const places = (w, source) => w.db.prepare('SELECT count(*) AS n FROM kit_refused_messages WHERE source = ?').get(source).n;
// Only an order with its own saved two-sided profile has places of its own.
const twoSided = (w, ...requests) => {
  const save = w.db.prepare("INSERT INTO kit_purchase_profiles VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET profile = excluded.profile");
  for (const { jobId } of requests) save.run(jobId, canonicalize(FIXTURE_PROFILE), w.clock.time);
};
function fill(w, source) {
  const insert = w.db.prepare('INSERT INTO kit_refused_messages (source, at) VALUES (?, ?)');
  for (let n = 0; n < 20; n += 1) insert.run(source, w.clock.time);
}

test('a message with a live reply capability passes a full connection, and one with another job\'s or a guessed capability does not', async (t) => {
  const w = await openReplies(t), other = await w.makeRequest(2);
  twoSided(w, w.request, other);
  fill(w, 'connection loopback');
  const question = w.ask();
  question.catch(() => {});
  await assert.rejects(w.send({ ...w.request, capability: other.capability }), FULL);
  await assert.rejects(w.send({ ...w.request, capability: 'TEST-guessed' }), FULL);
  await assert.rejects(w.send({ ...w.request, capability: null }), FULL);
  const answer = await w.send();
  assert.deepEqual([answer.status, answer.bodyBytes], [200, bytes({ kind: 'challenge', ...w.challenge })]);
  assert.deepEqual([places(w, `job ${w.request.jobId}`), places(w, 'connection loopback')], [0, 20], 'a good message keeps no place');
});

test('a live reply capability has twenty refused messages of its own, also after a restart, and no other job pays for them', async (t) => {
  let w = await openReplies(t);
  const other = await w.makeRequest(2), source = `job ${w.request.jobId}`;
  twoSided(w, w.request, other);
  w.ask().catch(() => {});
  const first = await w.send();
  const wrong = { ...w.request, requestId: w.request.requestId.replace(/\d+$/, '7') };
  for (let n = 0; n < 20; n += 1) await assert.rejects(w.send(wrong), conflict);
  assert.deepEqual([places(w, source), places(w, 'connection loopback')], [20, 0]);
  await assert.rejects(w.send(), FULL);
  const saved = w.restart();
  w.close();
  w = await openReplies(t, saved);
  await assert.rejects(w.send(), FULL);
  assert.equal((await w.send(other)).status, 200, 'the other job is still served');
  w.clock.time += 60_000;
  const again = await w.send();
  assert.deepEqual([again.status, again.bodyBytes], [200, first.bodyBytes], 'the saved answer is given again once the minute is over');
});
