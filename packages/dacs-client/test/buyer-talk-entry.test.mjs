import test from 'node:test';
import assert from 'node:assert/strict';
import { jobId, people, supported, time, world } from './helpers/buyer-talk-world.mjs';

const options = { skip: !supported && 'needs WebSocket and module hooks' };

test('the seller\'s entry is checked and saved once', options, async () => {
  const s = await world();
  const entry = s.entry();
  assert.deepEqual(await s.host.verifyEntry(jobId, entry), { ok: true, value: entry });
  assert.deepEqual(s.facts.talk.entry, entry);
  const saved = structuredClone(s.facts.talk);
  assert.equal((await s.host.verifyEntry(jobId, entry)).ok, true);
  assert.equal((await s.host.verifyEntry(jobId, s.entry({ expiresAt: entry.expiresAt - 1 }))).code, 'entry');
  assert.deepEqual(s.facts.talk, saved);
  assert.deepEqual(s.signed, []);
});

test('an entry for another purchase, key, relay, signer or time is refused and not saved', options, async () => {
  const s = await world();
  for (const entry of [
    s.entry({ jobId: jobId.slice(0, -1) + '2' }), s.entry({ buyer: people.seller.claim }), s.entry({ nodeKey: 'e'.repeat(64) }),
    s.entry({ origin: 'wss://other.test' }), s.entry({ expiresAt: time() - 1 }), s.entry({ expiresAt: time() + 400_000 }),
    s.entry({}, people.buyer), { ...s.entry(), extra: true }, null,
  ]) assert.equal((await s.host.verifyEntry(jobId, entry)).code, 'entry');
  s.others.push({ entry: { entryKey: s.entry().entryKey } });
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).code, 'entry');
  assert.equal(s.facts.talk.entry, undefined);
});

test('no entry is saved without both checks, the own list, the session or while stopped', options, async () => {
  for (const change of [
    s => { s.live.reverse = 'deny'; }, s => { delete s.live.local; }, s => { s.live.sellerListed = false; },
    s => { s.live.reverseSigned = false; }, s => { s.live.limits.topPrice = '9'; }, s => { s.live.sessionAuthenticated = false; },
    s => { s.stopped = true; }, s => { s.facts.talk.paused = true; },
  ]) {
    const s = await world();
    change(s);
    assert.equal((await s.host.verifyEntry(jobId, s.entry())).code, 'denied');
    assert.equal(s.facts.talk.entry, undefined);
  }
});
