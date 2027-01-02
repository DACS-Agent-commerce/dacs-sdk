import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect, restore, stage } from '../src/dacs/negotiation-evidence.mjs';
import { cutoff, history, hooks, nextStep } from '../src/dacs/negotiation-order.mjs';
import { now } from './helpers/negotiation-limits.mjs';
import { envelope, scene, withdrawal } from './helpers/negotiation-wire.mjs';

function save(s, input) {
  const row = inspect(s.facts, input, envelope);
  assert.equal(row.decision, undefined);
  delete row.check;
  return stage(s.talk, s.life, row);
}

const step = ({ talk, life }) => nextStep(talk, life, restore(talk, life));

test('One order separates ignored numbers from reservations and staged turns', async () => {
  const s = await scene();
  const { life, talk, turn } = s;
  life.numberGiven = 8;
  save(s, turn(5));
  save(s, turn(3));
  assert.equal(step(s).row.sequence, 3);
  assert.equal(talk.processedHigh, 0);
  assert.equal(talk.numberFloor, 8);
  const [five] = talk.incoming;
  life.processedMessages.push({ sequence: 5, messageHash: five.messageHash });
  life.inboxPacketIds.push(five.packetId);
  assert.equal(step(s).conflict?.code, 'negotiation.order_conflict');
  assert.equal(talk.processedHigh, 5);
  assert.equal(talk.receipts.length, 1);
  assert.equal(save(s, turn(5)), 'duplicate');
  assert.equal(talk.incoming.length, 2);
});

test('Blackout keeps the first read and shares confirmation only with the next staged reply', async () => {
  const s = await scene();
  const { life, talk, turn, own } = s;
  const { packetId } = own();
  save(s, turn(3, 'counter', 1, {}));
  const [reply] = talk.incoming;
  talk.lastClock = now + 340_000;
  assert.equal(step(s).action, 'receive');
  save(s, turn(2));
  assert.deepEqual(step(s), { action: 'confirm', id: packetId, proof: reply.packet });
  const bound = hooks(talk, history(talk, life));
  assert.equal(bound.mayConfirmReply(reply.messageHash), true);
  assert.equal(bound.firstArrival(reply.packetId), now);
  assert.equal(bound.firstArrival('absent'), null);
  assert.equal(bound.firstSubmitted(packetId), now);
  assert.equal(bound.numberFloor(talk.jobId), 3);
  assert.throws(() => bound.numberFloor('another'));
});

test('First send uses verification finish for receipts and explicit replies including equality', async () => {
  for (const receipt of [false, true]) {
    for (const delta of [-1, 0, 1]) {
      const s = await scene();
      const { messageHash } = s.own();
      s.talk.lastClock = now + 300_000 + delta;
      const input = receipt ? s.receipt(1, messageHash) : s.turn(2, 'counter', 1);
      save(s, input);
      s.talk.lastClock = now + 325_000;
      save(s, input);
      if (receipt) step(s).row.done = true;
      assert.equal(!!s.talk.submissions[0].proof, delta <= 0);
      assert.equal(step(s).action, delta > 0 ? 'end' : receipt ? 'confirm' : 'receive');
      if (receipt && delta <= 0) assert.deepEqual(step(s).proof, { disposition: 'acknowledged', verifiedAt: now + 300_000 + delta });
    }
  }
});

test('Crossing stops distinguish a saved queue from an attempted send', async () => {
  for (const sent of [false, true]) {
    const s = await scene();
    s.own(1, 'offer', sent);
    save(s, s.turn(101, 'abort', null, withdrawal));
    assert.equal(step(s).action, sent ? 'wait' : 'receive');
    assert.deepEqual(s.talk.receipts, []);
    if (sent) {
      s.talk.lastClock += 300_001;
      assert.equal(step(s).cause, 'channel-failure');
    }
  }
  const late = await scene();
  save(late, late.turn(101, 'abort', null, withdrawal));
  late.talk.lastClock += 300_001;
  assert.equal(step(late).action, 'receive');
  late.talk.incoming[0].verifiedAt = now + 300_001;
  assert.equal(step(late).cause, 'timeout');
});

test('A held abort is received when its check finished by the limit of the wait and the talk ends otherwise', async () => {
  const accepted = ({ life }) => {
    life.session.status = 'accepted';
    life.session.awaitingSince = now;
  };
  const waits = {
    accepted: { limit: 300_000, prepare: accepted, after: { action: 'end', cause: 'late' } },
    final: { limit: 330_000, prepare(s) {
      accepted(s);
      s.life.agreement = { finalized: {} };
      s.life.outbox.push({ packet: { kind: 'agreement-proposal' }, queuedAt: now });
    }, after: { action: 'end', cause: 'timeout' } },
  };
  for (const [name, { limit, prepare, after }] of Object.entries(waits)) {
    for (const delta of [-1, 0, 1]) {
      for (const verified of [0, limit + delta]) {
        const s = await scene();
        prepare(s);
        s.talk.lastClock = now + verified;
        save(s, s.turn(101, 'abort', null, withdrawal));
        s.talk.lastClock = now + limit + delta;
        const result = step(s);
        if (!verified || delta <= 0) assert.deepEqual([result.action, result.row?.sequence], ['receive', 101], name);
        else assert.deepEqual(result, after, name);
      }
    }
  }
});

test('A timely held abort that answers an own offer is received after the limit too', async () => {
  for (const delta of [0, 1]) {
    const s = await scene();
    s.own();
    save(s, s.turn(101, 'abort', 1, withdrawal));
    s.talk.lastClock = now + 300_000 + delta;
    const [row] = s.talk.incoming;
    assert.deepEqual(step(s), { action: 'receive', row });
  }
  const late = await scene();
  late.own();
  late.talk.lastClock = now + 300_001;
  save(late, late.turn(101, 'abort', 1, withdrawal));
  assert.deepEqual(step(late), { action: 'end', cause: 'channel-failure' });
});

test('An earlier row is received before the held abort while the Agreement is not final', async () => {
  const s = await scene();
  s.life.session.status = 'accepted';
  s.life.session.awaitingSince = now;
  save(s, s.turn(101, 'abort', null, withdrawal));
  save(s, s.turn(99));
  s.talk.lastClock = now + 300_001;
  const first = step(s);
  assert.deepEqual([first.action, first.row.sequence], ['receive', 99]);
  first.row.done = true;
  assert.deepEqual(step(s), { action: 'receive', row: s.talk.incoming[0] });
  s.talk.incoming[0].verifiedAt = now + 300_001;
  assert.deepEqual(step(s), { action: 'end', cause: 'late' });
});

// One peer message in each wait that can take one, processed a minute after the limit of that wait.
const waits = {
  opening: { limit: 300_000, sequence: 101 },
  answer: { limit: 330_000, sequence: 2, prepare({ life, talk }) {
    life.transcript.push({ sequence: 1, messageHash: 'first' });
    Object.assign(life.session, { expectedSender: talk.binding.seller, awaitingSince: now });
  } },
  accepted: { limit: 300_000, sequence: 7, prepare({ life }) {
    Object.assign(life.session, { status: 'accepted', awaitingSince: now });
  } },
  final: { limit: 330_000, sequence: 101, prepare({ life }) {
    Object.assign(life.session, { status: 'accepted', awaitingSince: now });
    life.agreement = { finalized: {} };
    life.outbox.push({ packet: { kind: 'agreement-proposal' }, queuedAt: now });
  } },
  stop: { limit: 200_000, sequence: 2, prepare(s) {
    s.own(102, 'abort');
    s.talk.stop = { reason: 'withdrawn', sequence: 102, displaced: false, cutoff: now + 200_000 };
  } },
};

async function finished(name, delta) {
  const { limit, sequence, prepare } = waits[name];
  const s = await scene();
  prepare?.(s);
  s.talk.lastClock = now + limit + delta;
  save(s, sequence === 101 ? s.turn(101, 'abort', null, withdrawal) : s.turn(sequence));
  s.talk.lastClock = now + limit + 60_000;
  return s;
}

test('A message whose check finished exactly at the limit is received after the limit', async () => {
  for (const name of Object.keys(waits)) {
    const s = await finished(name, 0);
    assert.deepEqual(step(s), { action: 'receive', row: s.talk.incoming[0] }, name);
  }
});

test('A message whose check finished 1 ms after the limit leaves the wait to its end', async () => {
  for (const name of Object.keys(waits)) {
    const s = await finished(name, 1);
    assert.equal(step(s).action, 'end', name);
  }
});

test('A message without a readable finish of its check is never received', async () => {
  for (const name of Object.keys(waits)) {
    for (const verifiedAt of [undefined, null, -1, String(now)]) {
      const s = await finished(name, 0);
      s.talk.incoming[0].verifiedAt = verifiedAt;
      assert.equal(step(s).action, 'end', name);
      s.talk.lastClock = now + waits[name].limit;
      assert.equal(step(s).action, 'wait', name);
    }
  }
});

test('A timely delivery proof is confirmed before a late held abort of a lower number', async () => {
  for (const proof of ['receipt', 'reply']) {
    for (const delta of [0, 1]) {
      const s = await scene();
      const { entry, packetId, messageHash } = s.own(102);
      save(s, proof === 'receipt' ? s.receipt(102, messageHash) : s.turn(103, 'counter', 102));
      s.talk.lastClock = now + 300_000 + delta;
      save(s, s.turn(101, 'abort', null, withdrawal));
      s.talk.lastClock = now + 360_000;
      const [first, abort] = s.talk.incoming;
      if (!delta) {
        assert.deepEqual(step(s), { action: 'receive', row: abort }, proof);
        continue;
      }
      assert.deepEqual(step(s), { action: 'confirm', id: packetId, proof: proof === 'reply'
        ? first.packet : { disposition: 'acknowledged', verifiedAt: now } }, proof);
      entry.state = 'acknowledged';
      s.life.transcript.push({ sequence: 102, messageHash });
      assert.deepEqual(step(s), { action: 'conflict', row: abort,
        conflict: { code: 'negotiation.order_conflict', other: { sequence: 102, messageHash } } }, proof);
    }
  }
});

test('A timely message behind our own unsent stop does not outlive the wait', async () => {
  const s = await finished('answer', 0);
  s.life.draft = { type: 'abort', sequence: 2 };
  assert.equal(step(s).action, 'end');
  s.talk.lastClock = now + waits.answer.limit;
  assert.equal(step(s).action, 'receive');
  s.talk.lastClock++;
  s.life.draft.sequence = 3;
  assert.equal(step(s).action, 'receive');
});

test('A timely reject with the number of our own unsent stop is received after the limit, and only before acceptance', async () => {
  const declined = async (delta, number) => {
    const s = await scene();
    waits.answer.prepare(s);
    s.life.draft = { type: 'abort', sequence: 101 };
    s.talk.lastClock = now + waits.answer.limit + delta;
    save(s, s.turn(number, 'reject', null, { rfqBodyVersion: '1', reason: 'price' }));
    s.talk.lastClock = now + waits.answer.limit + 60_000;
    return s;
  };
  const s = await declined(0, 101);
  assert.deepEqual(step(s), { action: 'receive', row: s.talk.incoming[0] });
  s.life.session.status = 'accepted';
  s.talk.incoming[0].verifiedAt = cutoff(s.talk, s.life, []);
  assert.equal(step(s).action, 'end');
  assert.equal(step(await declined(1, 101)).action, 'end');
  assert.equal(step(await declined(0, 102)).action, 'end');
});

test('Silence caps the initial wait at channel reservation and limits grace to the seller scan', async () => {
  const { talk, life, own } = await scene();
  life.session.startedAt = now + 10_000;
  assert.equal(cutoff(talk, life, []), now + 300_000);
  life.transcript.push({ sequence: 1, messageHash: 'first' });
  life.session.expectedSender = talk.binding.seller;
  life.session.awaitingSince = now;
  assert.equal(cutoff(talk, life, []), now + 330_000);
  own(2, 'counter', false);
  assert.equal(cutoff(talk, life, history(talk, life).pending), now + 300_000);
});
