import test from 'node:test';
import assert from 'node:assert/strict';
import { eventually, forward, jobId, supported, world } from './helpers/buyer-talk-world.mjs';

const options = { skip: !supported && 'needs WebSocket and module hooks' };

async function admitted(t) {
  const s = await world();
  t.after(() => s.close());
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  return s;
}

test('the talk opens over the relay, sends one offer and saves the seller\'s answer', options, async t => {
  const s = await admitted(t);
  await s.worker.run();
  const { talk, lifecycle } = s.facts;
  assert.equal(talk.channelId, s.seller.channelId);
  assert.equal(lifecycle.channelId, talk.channelId);
  assert.ok(await eventually(() => s.seller.turns.length));
  assert.deepEqual(s.seller.turns.map(turn => [turn.type, turn.body.price]), [['offer', { amount: talk.limits.firstOffer, currency: 'DEM' }]]);
  await s.sellerTurn('counter', { price: { amount: '9', currency: 'DEM' } });
  await s.worker.wait();
  assert.equal(s.facts.talk.incoming.length, 1);
  await s.worker.run();
  assert.equal(s.facts.lifecycle.transcript.length, 2);
  assert.ok(await eventually(() => s.seller.receipts.length));
  assert.equal(s.seller.receipts[0].channelId, talk.channelId);
});

test('an answer the seller repeats in a new box does not hold back its next message', options, async t => {
  const s = await admitted(t);
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length));
  const repeat = await s.sellerTurn('counter', { price: { amount: '10', currency: 'DEM' } });
  await s.worker.wait();
  await s.worker.run();
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length === 2));
  await repeat();
  await s.sellerTurn('reject', { reason: 'price' });
  for (let i = 0; i < 3; i++) {
    await s.worker.wait(AbortSignal.timeout(1000));
    await s.worker.run();
  }
  assert.deepEqual(s.facts.talk.incoming.map(item => item.sequence), [2, 4]);
  assert.equal(s.facts.lifecycle.session.status, 'rejected');
});

test('a message repeated in a new box is judged once. The next scan does not bring it back', options, async t => {
  const s = await admitted(t);
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length));
  const repeat = await s.sellerTurn('counter', { price: { amount: '9', currency: 'DEM' } });
  assert.equal(await s.worker.wait(), 'saved');
  await repeat();
  assert.equal(await s.worker.wait(), 'duplicate');
  forward(61_000);
  assert.notEqual(await s.worker.wait(AbortSignal.timeout(2000)), 'duplicate');
  assert.equal(s.facts.talk.incoming.length, 1);
});

test('without an answer the opening waits. A later join uses the same saved opening', options, async t => {
  const s = await admitted(t);
  s.replies = false;
  const wire = await s.connect();
  const first = wire.join(jobId);
  setTimeout(() => forward(31_000), 2500);
  setTimeout(() => s.wire.close(), 3000);
  assert.deepEqual(await first, { ok: false, code: 'waiting' });
  const saved = structuredClone(s.facts.talk.openingBox);
  s.restart();
  s.replies = true;
  const joined = await (await s.connect()).join(jobId);
  assert.equal(joined.channelId, s.seller.channelId);
  assert.deepEqual(s.facts.talk.openingBox, saved);
  assert.equal(new Set(s.relay.sent).size, 1);
});

test('an offline relay loses nothing. The same saved offer goes out later', options, async t => {
  const s = await admitted(t);
  const wire = await s.connect();
  await wire.join(jobId);
  wire.close();
  await s.worker.run().catch(() => {});
  const before = s.seller.turns.length;
  s.relay.offline = true;
  s.relay.drop();
  await s.worker.run().catch(() => {});
  s.relay.offline = false;
  await s.worker.run().catch(() => {});
  await s.worker.run().catch(() => {});
  assert.ok(before <= 1);
  assert.ok(await eventually(() => s.seller.turns.length));
  assert.equal(s.seller.turns.length, 1);
  assert.equal(s.facts.lifecycle.outbox.length, 1);
  assert.equal(Object.keys(s.facts.talk.boxes).length, 1);
});

test('a stopped buyer opens no relay connection and signs nothing', options, async t => {
  const s = await admitted(t);
  s.stopped = true;
  const result = await (await s.connect()).join(jobId);
  assert.equal(result.ok, false);
  assert.deepEqual(s.signed, []);
  assert.deepEqual(s.relay.sent, []);
});
