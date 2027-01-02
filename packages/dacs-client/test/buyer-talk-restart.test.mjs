import test from 'node:test';
import assert from 'node:assert/strict';
import { eventually, jobId, supported, world } from './helpers/buyer-talk-world.mjs';

const options = { skip: !supported && 'needs WebSocket and module hooks' };
const attempt = async work => { try { return await work(); } catch { return null; } };

async function offered(s) {
  await attempt(() => s.host.verifyEntry(jobId, s.offeredEntry));
  for (let i = 0; i < 4 && !s.seller.turns.length && !s.cutReached(); i++) {
    await attempt(() => s.worker.run());
    await eventually(() => s.seller.turns.length || s.cutReached() || !s.facts.lifecycle?.outbox.length);
  }
}
async function start() {
  const s = await world();
  s.offeredEntry = s.entry();
  s.cutReached = () => s.process.stopped;
  return s;
}

test('a stop before or after each saved step leaves one opening, one channel and one offer', options, async t => {
  const plain = await start();
  await offered(plain);
  const steps = plain.writes.length;
  plain.close();
  assert.equal(plain.seller.turns.length, 1);
  assert.ok(steps > 8);
  t.diagnostic('saved steps: ' + steps);
  for (let step = 0; step < steps; step++) {
    for (const side of ['before ', 'after ']) {
      const s = await start(), where = side + step;
      s.cut = where;
      await offered(s);
      assert.ok(s.cutReached(), where);
      s.restart();
      await s.host.journal.checkpoint(jobId);
      assert.equal(s.facts.talk.paused, true, where);
      const quiet = s.signed.length;
      await attempt(() => s.worker.run());
      assert.equal(s.signed.length, quiet, 'a paused talk signs nothing');
      s.goOn();
      await offered(s);
      assert.equal(s.seller.openings.size, 1, where);
      assert.equal(s.facts.talk.channelId, s.seller.channelId, where);
      assert.equal(s.seller.turns.length, 1, where);
      const turns = s.facts.talk.slots.filter(slot => slot.kind === 'offer');
      assert.equal(turns.length, 1, where);
      // After a stop between the key and the save only the same bytes are signed again.
      assert.equal(new Set(s.signed.filter(item => item === turns[0].bytes)).size, 1, where);
      assert.equal(s.facts.lifecycle.outbox.length, 1, where);
      s.close();
    }
  }
});
