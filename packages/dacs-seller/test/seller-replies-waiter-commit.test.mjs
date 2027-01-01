import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { bytes, conflict } = await import('./helpers/seller-replies-store.mjs');
const { savedReplies, unavailable } = await import('./helpers/saved-replies.mjs');

test('a roll-back cannot publish rules and an unusable question cannot strand its waiters', async t => {
  const w = await savedReplies(t);
  const control = new AbortController();
  t.after(() => control.abort());
  w.db.exec('CREATE TRIGGER no_question BEFORE INSERT ON seller_replies BEGIN SELECT RAISE(IGNORE); END');
  const first = w.send();
  const waiting = assert.rejects(w.ask(control.signal), /buyer answer unavailable/);
  await assert.rejects(first, conflict);
  assert.deepEqual(w.rows(), []);
  w.db.exec('DROP TRIGGER no_question');
  w.wire.policyDigest = 'a'.repeat(64);
  const expected = bytes({ kind: 'challenge', ...w.challenge });
  assert.deepEqual((await w.send()).bodyBytes, expected);
  assert.deepEqual((await w.send()).bodyBytes, expected);
  control.abort();
  await waiting;
  const previous = w.restart();
  w.close();
  const after = await savedReplies(t, previous);
  after.wire.policyDigest = 'a'.repeat(64);
  assert.deepEqual((await after.send()).bodyBytes, expected);
  await after.nextPurchase();

  const read = await savedReplies(t);
  const poll = read.send();
  const tuple = read.wire.tuple;
  read.wire.tuple = () => { throw new Error('unreadable'); };
  const failed = assert.rejects(read.ask(), /buyer answer unavailable/);
  await assert.rejects(poll, unavailable);
  assert.equal(await Promise.race([failed.then(() => 'closed'), setImmediate('pending')]), 'closed');
  assert.deepEqual(read.rows(), []);
  read.wire.tuple = tuple;

  const stale = assert.rejects(read.ask(), /buyer answer unavailable/);
  read.clock.time += 10000;
  const innocent = read.send();
  const fresh = { ...read.challenge, idempotencyKey: 'next-question' };
  const stop = assert.rejects(read.ask(undefined, fresh), /buyer answer unavailable/);
  assert.deepEqual((await innocent).bodyBytes, bytes({ kind: 'challenge', ...fresh }));
  await stale;
  read.control.abort();
  await stop;
});
