import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs/canonical';
import { machine, unopened } from './helpers/negotiation-peer.mjs';
import { hash } from './helpers/negotiation-gate.mjs';
import { now } from './helpers/negotiation-limits.mjs';
import { withdrawal } from './helpers/negotiation-wire.mjs';

test('An abort colliding with our stop waits for a lower submission across restart', async () => {
  for (const late of [false, true]) {
    const s = await machine();
    const lower = s.own();
    const stop = s.own(101, 'abort');
    s.talk.stop = { reason: 'withdrawn', authorized: true, sequence: 101, displaced: false, cutoff: now + 300_000 };
    await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.stop.displaced, true);
    assert.equal(s.facts.talk.incoming[0].conflict.other.messageHash, stop.messageHash);
    s.facts.talk.paused = false;
    await assert.rejects(s.worker.run(), { message: 'Buyer work held' });
    assert.deepEqual(s.events.filter(event => /^(sign|send|retry|receipt) /.test(event)), []);
    s.time += late ? 300_001 : 300_000;
    await s.worker.stage(s.receipt(1, lower.messageHash));
    await s.worker.status();
    const { talk, lifecycle } = s.facts;
    assert.equal(talk.terminalCause, 'channel-failure');
    assert.deepEqual(talk.receipts, []);
    assert.deepEqual(lifecycle.transcript.map(row => row.sequence), late ? [] : [1, 101]);
    if (!late) {
      assert.equal(lifecycle.session.status, 'aborted');
      assert.equal(lifecycle.transcript[1].messageHash, talk.incoming[0].messageHash);
    }
  }
});

test('The saved opening and both nonces bind a resumed channel before relay access', async () => {
  const s = await machine();
  unopened(s);
  await s.worker.run();
  assert.equal(s.facts.talk.openedAt, now);
  s.restart();
  s.facts.lifecycle.buyerNonce = hash('another');
  await assert.rejects(s.worker.run(), /Different lifecycle/);
  assert.deepEqual(s.events.filter(event => event === 'relay'), ['relay']);
});

test('Contradiction recovery sends a single reserved abort and applies its receipt passively', async () => {
  const s = await machine();
  const lower = s.own();
  await s.worker.stage(s.receipt(1, hash('different')));
  await s.worker.status();
  s.restart();
  await s.worker.status();
  s.facts.talk.paused = false;
  await s.worker.run();
  assert.deepEqual(s.events.filter(entry => entry !== 'relay'), ['retry 1', 'sign abort', 'send 101']);
  const { talk, lifecycle } = s.facts;
  assert.equal(talk.stop.reason, 'channel-failure');
  const sent = lifecycle.outbox.at(-1);
  const { signature, ...unsigned } = JSON.parse(Buffer.from(sent.packet.message, 'base64url'));
  assert.ok(signature);
  talk.boxes[sent.packet.packetId] = 'saved';
  talk.submissions.push({ packetId: sent.packet.packetId, firstSubmitted: now, boxHash: sha256Hex('saved') });
  await s.worker.stage(s.receipt(101, hash(unsigned)));
  await s.worker.status();
  assert.equal(s.facts.lifecycle.outbox.at(-1).state, 'pending');
  assert.equal(s.facts.talk.submissions.at(-1).proof.verifiedAt, now);
  assert.equal(s.events.includes('confirm 101'), false);
  await s.worker.stage(s.receipt(1, lower.messageHash));
  await s.worker.status();
  assert.deepEqual(s.events.slice(-2), ['confirm 1', 'confirm 101']);
});
