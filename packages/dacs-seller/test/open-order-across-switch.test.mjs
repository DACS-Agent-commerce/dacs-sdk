// An ordinary order that is open when the Phase 1 switch is turned goes on and ends as it would have before. The same orders run twice
// through the real seller routes: once restarted with the switch off, once with it on. Both must end alike.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ordersAcrossSwitch } from './helpers/open-order-switch-process.mjs';

test('open ordinary orders end after the switch as without it, a damaged one is held alone, and a new ordinary order is refused unsigned', async (t) => {
  const off = await ordersAcrossSwitch(t, { switchOn: false });
  const on = await ordersAcrossSwitch(t, { switchOn: true });

  // The orders were opened as ordinary: one unpaid, one paid with nothing written, one delivered.
  for (const { before } of [off, on]) {
    assert.equal(before.revision, 'TP-1');
    assert.deepEqual(before.states.unpaid.creates, [0, 0, 0]);
    assert.deepEqual(before.states.paid.creates, [0, 0, 0]);
    assert.notEqual(before.cut.body.status, 'payment-evidenced');
    assert.deepEqual([before.done.status, before.done.body.delivery?.status, before.states.delivered.creates], [200, 'delivered', [1, 1, 1]]);
  }
  assert.equal(off.after.revision, 'TP-1');
  assert.notEqual(on.after.revision, 'TP-1');

  // Each order is delivered exactly once, and the delivered one keeps its answer, also once its place is given back.
  for (const name of ['unpaid', 'paid', 'delivered']) {
    assert.equal(on.after.answers[name].status, 200, `${name}: ${JSON.stringify(on.after.answers[name])}`);
    assert.equal(on.after.answers[name].body.delivery.status, 'delivered', name);
    assert.deepEqual(on.after.states[name].creates, [1, 1, 1], name);
  }
  assert.deepEqual(on.after.answers.delivered, on.before.done);
  assert.ok(on.after.released > 0, 'a place was given back');
  assert.deepEqual(on.after.replays, { delivered: on.after.answers.delivered, unpaid: on.after.answers.unpaid });
  // The two runs drew their own challenge values, so their hashes differ; what each order came to does not.
  const outcome = ({ answers, states, replays, released, keptProfile, afterRelease }) => ({ states, released, keptProfile, afterRelease,
    answers: Object.entries({ ...answers, replayed: replays.delivered }).map(([name, { status, body }]) => [name, status, body.status, body.delivery.status, Object.keys(body)]) });
  assert.deepEqual(outcome(on.after), outcome(off.after));
  assert.equal(on.after.keptProfile, 1, 'the ended order keeps the profile it is answered under');

  // The order with the unreadable saved kind is refused and named; the seller started and served the others.
  for (const run of [off, on]) {
    assert.ok(run.after.refused.status >= 400, JSON.stringify(run.after.refused));
    assert.deepEqual(run.after.refusedSigned, { wallet: 0, evidence: 0 });
    assert.ok(run.log.split('\n').some((line) => line.includes('PROFILE-JOB-HELD') && line.includes(run.jobs.damaged)), run.log);
    assert.ok(!run.log.split('\n').some((line) => line.includes('PROFILE-JOB-HELD') && line.includes(run.jobs.paid)), run.log);
  }

  // The seller answers an ordinary request for a new order as before this change: 409, with no signature and no write.
  assert.deepEqual(on.after.newOrder, { answers: Array(3).fill({ status: 409, code: 'tp1_profile_revision_unknown', signed: false }), signedMore: 0, walletMore: 0, createdMore: 0 });
});
