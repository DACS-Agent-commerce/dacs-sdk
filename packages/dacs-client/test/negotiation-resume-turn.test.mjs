import test from 'node:test';
import assert from 'node:assert/strict';
import { jobId, supported, world } from './helpers/buyer-talk-world.mjs';

const { unconfirmed } = await import('../src/dacs/negotiation-view.mjs');
const options = { skip: !supported && 'needs WebSocket and module hooks' };

test('Go on pairs a missing receipt with its signed review only', options, async t => {
  const s = await world();
  t.after(() => s.close());
  const deliver = s.relay.onBox;
  s.relay.onBox = box => s.seller.channelId ? undefined : deliver(box);
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  assert.deepEqual(await s.worker.run(), { ok: false, code: 'unconfirmed' });
  const sent = s.relay.sent.at(-1);
  const copies = () => s.relay.sent.filter(hash => hash === sent).length;
  assert.equal(copies(), 1);
  s.restart();
  await s.worker.status();
  const { talk, lifecycle } = s.facts;
  assert.equal(talk.paused, true);
  assert.equal(lifecycle.outbox.length, 1);
  // Removing the packet alone still leaves the very same missing receipt on the review.
  const empty = { ...lifecycle, outbox: [] };
  assert.equal(unconfirmed({ lifecycle }), true);
  assert.equal(unconfirmed({ talk, lifecycle: empty }), true);
  assert.equal(unconfirmed({ lifecycle: empty }), false);
  const resume = () => s.worker.goOn({ talk: talk.revision, lifecycle: lifecycle.revision });
  const review = talk.review;
  talk.review = { ...review, decisionId: 'different' };
  assert.equal((await resume()).ok, false);
  assert.equal(s.facts.talk.paused, true);
  talk.review = review;
  const slot = talk.slots.find(item => item.kind === 'offer');
  assert.deepEqual(slot.approval, review);
  assert.equal((await resume()).ok, true);
  await s.worker.run();
  assert.equal(copies(), 2);
  assert.equal(s.signed.filter(text => text === slot.bytes).length, 1);
  assert.equal(s.facts.lifecycle.outbox.length, 1);
});
