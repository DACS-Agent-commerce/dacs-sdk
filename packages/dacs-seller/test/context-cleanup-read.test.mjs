// The cleanup of a context row whose request failed during one of the seller's two Vet record CREATEs, on the production host. A row in
// cleanup names no buyer, and its evidence is still read: a record that was never signed and a record that landed end the row and give
// its slot back, at once and after a restart. An unreadable journal and a signed record with no known result keep the row
// with its slot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contextCleanupWorld, failNonceAfter, refuseBroadcast } from './helpers/context-cleanup-world.mjs';

// A row in cleanup holds back its own order alone (README, `kit_admission_cleanup_pending`), so the host stays ready for others.
const OPEN = [200, []];
const KEPT = ['compensating', null, 'live'];
const OUTCOMES = [
  { name: 'neither record was signed', landed: 0, ends: ['aborted', null, 'released'], kinds: ['proven-unsigned', 'proven-unsigned'] },
  { name: 'the seller\'s record landed and the buyer\'s was never signed', landed: 1, ends: ['settled', 'none', 'released'], kinds: ['proven-unsigned', 'executed'] },
];

for (const { name, landed, ends, kinds } of OUTCOMES) {
  test(`${name}: the failed request ends its row, and the host takes the next buyer`, async (t) => {
    const w = await contextCleanupWorld(t), mend = failNonceAfter(w, landed);
    const answer = await w.request();
    assert.equal(answer.status, 503, answer.text);
    mend();
    assert.deepEqual(w.ended(), ends);
    assert.deepEqual(w.row().compensation.evidence.map(({ kind }) => kind), kinds);
    assert.equal(w.node.broadcasts.length, landed, 'the cleanup sends nothing');
    assert.deepEqual(await w.ready(), OPEN);
    const next = await w.nextPurchase();
    assert.equal(next.status, 200, next.text);
  });

  test(`${name}: an unreadable journal keeps the row and its slot, and a restart over the readable journal ends the row`, async (t) => {
    const w = await contextCleanupWorld(t), mend = failNonceAfter(w, landed, w.breakJournal);
    const answer = await w.request();
    assert.equal(answer.status, 503, answer.text);
    mend();
    assert.deepEqual(w.ended(), KEPT);
    await w.sweep();
    assert.deepEqual(w.ended(), KEPT, 'after a sweep');
    // The room for a new purchase cannot be read from that journal either.
    assert.deepEqual(await w.ready(), [503, ['kit_capacity_drain']]);
    w.mendJournal();
    assert.deepEqual([w.ended(), await w.ready()], [KEPT, OPEN], 'over the readable journal, before a sweep');
    await w.restart();
    assert.deepEqual(w.ended(), ends);
    assert.equal(w.node.broadcasts.length, landed, 'the cleanup sends nothing');
    assert.deepEqual(await w.ready(), OPEN);
    const next = await w.nextPurchase();
    assert.equal(next.status, 200, next.text);
  });
}

test('a signed record with no known result keeps the row and its slot across a sweep and a restart, is never sent again, and ends the row once it lands', async (t) => {
  const w = await contextCleanupWorld(t), refused = refuseBroadcast(w);
  const answer = await w.request();
  assert.equal(answer.status, 503, answer.text);
  assert.equal(w.node.broadcasts.length, 1, 'the seller\'s record was signed and sent once');
  for (const step of [() => {}, w.sweep, w.restart]) {
    await step();
    assert.deepEqual(w.ended(), KEPT);
    assert.deepEqual(await w.ready(), OPEN);
  }
  refused.include();
  await w.sweep();
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  assert.equal(w.node.broadcasts.length, 1, 'the cleanup sends nothing');
  assert.deepEqual(await w.ready(), OPEN);
});
