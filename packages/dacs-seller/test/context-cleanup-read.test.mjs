// The cleanup of a context row whose request failed during one of the seller's two Vet record CREATEs, on the production host. A row in
// cleanup names no buyer, and its evidence is still read: a record that was never signed and a record that landed end the row and give
// its slot back, at once and after a restart. An unreadable journal and a signed record with no known result keep the row
// with its slot, and so does each state of the journals and the approval ledger in which the seller's key may have been asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contextCleanupWorld, failNonceAfter, failNonceOnceApproved, refuseBroadcast } from './helpers/context-cleanup-world.mjs';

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
  const running = ['running', null, 'live'], effects = w.effects();
  for (const [step, expected] of [[() => {}, running], [w.sweep, running], [w.restart, KEPT]]) {
    await step();
    assert.deepEqual(w.ended(), expected);
    assert.deepEqual(w.effects(), effects);
    assert.deepEqual(await w.ready(), OPEN);
  }
  refused.include();
  await w.sweep();
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  const settled = w.row();
  await w.sweep();
  assert.deepEqual(w.row(), settled);
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  assert.deepEqual(w.effects(), effects);
  assert.equal(w.node.broadcasts.length, 1, 'the cleanup sends nothing');
  assert.deepEqual(await w.ready(), OPEN);
});

// Each state in which the seller's own records do not prove that its key was never asked. `fail(w)` makes the request fail, `leave(w)` brings
// the kept row to its state, `approved` says whether the ledger then approves the seller's record, and `ends` is how the row ends once the
// ledger is as it was.
const MAY_HAVE_BEEN_ASKED = [
  { name: 'an approved record whose journal row is gone, as after an older journal was restored', approved: true,
    fail: (w) => { w.copyJournals(); refuseBroadcast(w); }, leave: (w) => w.restart(w.restoreJournals) },
  { name: 'an approved record whose journal row is still an open intent', approved: true, fail: failNonceOnceApproved },
  { name: 'an unreadable approval ledger', fail: (w) => failNonceAfter(w, 0, w.breakLedger), ends: ['aborted', null, 'released'] },
  { name: 'a missing approval ledger beside a kept journal row', approved: false, fail: (w) => failNonceAfter(w, 1, w.removeLedger), ends: ['settled', 'none', 'released'] },
  { name: 'an unsigned intent that replaces an earlier signed record', approved: true, fail: refuseBroadcast, leave: (w) => w.restart(w.replaceVet) },
];
for (const { name, fail, leave = () => {}, approved, ends } of MAY_HAVE_BEEN_ASKED) {
  test(`${name} keeps the row and its slot across a sweep and a restart, with nothing signed or sent`, async (t) => {
    const w = await contextCleanupWorld(t), mend = fail(w);
    const answer = await w.request();
    assert.equal(answer.status, 503, answer.text);
    if (typeof mend === 'function') mend();
    const { seller } = w.row().vetAddresses, before = w.effects();
    await leave(w);
    if (approved !== undefined) assert.equal(w.approved().includes(seller), approved);
    for (const [step, label] of [[() => {}, 'in this state'], [w.sweep, 'after a sweep'], [() => w.restart(), 'after a restart']]) {
      await step();
      assert.deepEqual(w.ended(), KEPT, label);
      assert.deepEqual(w.effects(), before, `${label}: nothing is signed or sent`);
    }
    if (ends === undefined) return;
    w.mendLedger();
    await w.sweep();
    assert.deepEqual(w.ended(), ends, 'over the ledger as it was');
    assert.deepEqual(w.effects(), before, 'the cleanup signs and sends nothing');
  });
}
