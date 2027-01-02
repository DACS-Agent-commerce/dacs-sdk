import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs/canonical';
import { negotiationChannelId, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { createBuyerDriver } from '../src/dacs/negotiation-driver.mjs';
import { hash, jobId } from './helpers/negotiation-gate.mjs';
import { buyer, seller, now } from './helpers/negotiation-limits.mjs';
import { machine, offered, unopened } from './helpers/negotiation-peer.mjs';
import { bytes, price, sign, withdrawal } from './helpers/negotiation-wire.mjs';

const sends = s => s.events.filter(value => /^(sign|send|retry|receipt) /.test(value));
const consumed = s => s.events.filter(value => /^(confirm|receive) /.test(value));
const resume = async s => {
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.paused, true);
  s.facts.talk.paused = false;
};

test('Opening checks the signed pair and reserves the channel before starting the first wait', async () => {
  for (const point of ['before talk 2', 'after talk 2', 'before lifecycle 0', 'after lifecycle 0']) {
    const s = await machine();
    unopened(s);
    s.interrupt = point;
    if (point.includes('lifecycle')) await assert.rejects(s.worker.run(), /interrupted/);
    else assert.equal((await s.worker.run()).ok, false);
    assert.equal(s.facts.talk.openedAt, point === 'before talk 2' ? undefined : now);
    s.time += 1000;
    await resume(s);
    await s.worker.run();
    assert.equal(s.facts.lifecycle.channelId, s.life.channelId);
    assert.equal(s.facts.talk.openedAt, point === 'before talk 2' ? s.time : now);
    await s.worker.wait();
    assert.deepEqual(s.events.at(-2), ['wait', jobId, s.facts.talk.openedAt + 300_001]);
  }
  for (const field of ['role', 'contextHash', 'prior', 'lockKey']) {
    const s = await machine();
    unopened(s);
    s.talk.sellerOpening[field] = 'other';
    s.life.sellerNonce = hash(s.talk.sellerOpening);
    s.life.channelId = negotiationChannelId({ jobId, listingRef: s.life.authority.verifiedListing.pin, buyer, seller,
      buyerNonce: s.life.buyerNonce, sellerNonce: s.life.sellerNonce });
    await assert.rejects(s.worker.run(), /Different opening/);
    assert.equal(s.facts.talk.channelId, undefined);
  }
});

test('Blackout requires the replay operation and four locked hooks before dispatch', async () => {
  const s = await machine();
  const original = s.host.createDurableRfqLifecycleClient;
  delete s.host.createDurableRfqLifecycleClient;
  await assert.rejects(createBuyerDriver(s.host)(jobId).run(), /Incomplete buyer runtime/);
  for (const name of ['numberFloor', 'mayConfirmReply', 'firstArrival', 'firstSubmitted']) {
    s.host.createDurableRfqLifecycleClient = options => {
      delete options[name];
      return original(options);
    };
    await assert.rejects(createBuyerDriver(s.host)(jobId).run(), /function/);
  }
  assert.deepEqual(s.events, []);
  assert.equal(s.facts.talk.revision, 1);
});

test('Blackout checks the opening authority and saves a timely receipt before applying it', async () => {
  for (const change of ['algorithm', 'publicKey', 'missing', 'invalid', 'unknown', 'pass']) {
    const s = await machine();
    const { messageHash } = s.own();
    if (change === 'missing') delete s.facts.peer;
    if (change === 'algorithm') s.facts.peer.algorithm = 'other';
    if (change === 'publicKey') s.facts.peer.publicKey[0]++;
    if (['unknown', 'invalid'].includes(change)) s.verdict = change;
    const input = s.receipt(1, messageHash);
    const bad = JSON.parse(new TextDecoder().decode(input.bytes));
    delete bad.sequence;
    if (change === 'pass') assert.equal(await s.worker.stage(s.input('receipt', bad)), 'error');
    s.time += 300_000;
    const decision = await s.worker.stage(input);
    if (change !== 'pass') {
      assert.equal(decision, ['missing', 'unknown'].includes(change) ? 'indeterminate' : 'fail');
      assert.equal(s.facts.talk.submissions[0].proof, undefined);
      continue;
    }
    assert.equal(decision, 'saved');
    assert.equal(s.facts.talk.submissions[0].proof.verifiedAt, s.time);
    s.time += 31_000;
    await resume(s);
    assert.equal(s.facts.lifecycle.outbox[0].state, 'acknowledged');
    assert.equal(s.events[0], 'confirm 1');
    assert.deepEqual(sends(s), []);
  }
});

test('One order separates an intervening turn from joint confirmation and preserves ignored evidence', async () => {
  for (const gap of [false, true]) {
    const s = await machine();
    s.own(1, 'accept');
    await s.worker.stage(s.turn(3, 'counter', 1));
    if (gap) {
      await s.worker.stage(s.turn(2, 'reject', null, { rfqBodyVersion: '1', reason: 'price' }));
    }
    await s.worker.status();
    assert.deepEqual(consumed(s), gap ? ['confirm 1', 'receive 2', 'receive 3'] : ['receive 3']);
    assert.equal(s.facts.lifecycle.revision, gap ? 3 : 1);
    assert.equal(s.facts.lifecycle.session.status, 'accepted');
    delete s.facts.talk.processed;
    await resume(s);
    assert.equal(s.facts.talk.processedHigh, 3);
    assert.equal(s.facts.talk.processed.at(-1).messageHash, s.facts.lifecycle.processedMessages.at(-1).messageHash);
    assert.equal(await s.worker.stage(s.turn(3, 'counter', 1)), 'duplicate');
  }
  const s = await machine();
  const { messageHash } = s.own(1, 'accept');
  await s.worker.stage(s.turn(2, 'reject'));
  await s.worker.stage(s.input('complete', { directVersion: '1', kind: 'complete' }));
  await s.worker.status();
  assert.deepEqual(consumed(s), []);
  await s.worker.stage(s.receipt(1, messageHash));
  await s.worker.status();
  assert.deepEqual(consumed(s), ['confirm 1', 'receive 2']);
});

test('Broken order retains both messages and recovers one channel failure after a restart', async t => {
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  for (const source of ['applied', 'ignored', 'own', 'wrong']) {
    const s = await machine();
    if (source === 'own') {
      const { messageHash } = s.own(5);
      await s.worker.stage(s.receipt(5, messageHash));
    } else {
      if (source !== 'wrong') offered(s);
      if (source === 'ignored') {
        await s.worker.stage(s.turn(2, 'accept', 1, { rfqBodyVersion: '1', acceptedSequence: 1 }));
        await s.worker.status();
      }
      await s.worker.stage(s.turn(5, source === 'wrong' ? 'offer' : 'counter'));
    }
    await s.worker.status();
    await s.worker.stage(s.turn(3));
    await s.worker.status();
    const { talk } = s.facts;
    const lower = talk.incoming.at(-1);
    assert.equal(lower.conflict.code, 'negotiation.order_conflict');
    assert.equal(lower.conflict.other.messageHash, talk.processed.at(-1).messageHash);
    assert.equal(talk.receipts.some(row => row.sequence === 3), false);
    assert.equal(consumed(s).includes('receive 3'), false);
    assert.equal(talk.stop.reason, source === 'wrong' ? 'invalid-message' : 'channel-failure');
    await resume(s);
    await s.worker.run();
    assert.deepEqual(sends(s).filter(event => !event.startsWith('receipt')), ['sign abort', 'send 105']);
    await s.worker.stage(s.turn(3));
    await s.worker.status();
    assert.equal(s.facts.lifecycle.outbox.filter(row => row.state === 'pending').length, 1);
  }
});

test('Endings keep a reserved signature local and link only a seller abort to a saved contribution', async () => {
  for (const kind of ['abort', 'malformed', 'receipt', 'collision', 'order']) {
    for (const saved of ['slot', 'contribution', 'final', 'closed']) {
      const s = await machine();
      s.life.session.status = 'accepted';
      s.talk.slots = [{ kind: 'agreement' }];
      if (saved !== 'slot') s.life.agreement = { contributions: ['buyer'] };
      if (['final', 'closed'].includes(saved)) s.life.agreement.finalized = {};
      if (saved === 'closed') s.talk.closedAt = now;
      const peer = ['abort', 'malformed'].includes(kind);
      if (!peer) {
        const { entry } = s.own(5);
        entry.state = 'acknowledged';
        s.life.transcript.push({ sequence: 5, messageHash: hash('five'), message: entry.packet.message });
      }
      const input = peer ? s.turn(105, 'abort', null, kind === 'abort' ? withdrawal : {}) :
        kind === 'receipt' ? s.receipt(5, hash('other')) : s.turn(kind === 'order' ? 3 : 5);
      const initial = structuredClone(s.life);
      await s.worker.stage(input);
      await s.worker.status();
      const { talk, lifecycle } = s.facts;
      assert.deepEqual(sends(s), []);
      if (saved !== 'contribution') {
        assert.deepEqual(lifecycle, initial);
        assert.equal(talk.terminalCause, saved === 'closed' ? undefined : peer ? 'aborted' : 'channel-failure');
      } else {
        assert.equal(lifecycle.failure?.class, 'aborted');
        assert.equal(lifecycle.failure.reason, peer ? kind === 'abort' ? 'withdrawn' : 'unspecified' : 'channel-failure');
        assert.equal(lifecycle.failure.packetId, peer ? talk.incoming[0].packetId : undefined);
        assert.deepEqual(lifecycle.inboxPacketIds, peer ? [lifecycle.failure.packetId] : []);
      }
    }
  }
});

test('Crossing stops keep submitted boxes until proof and reject unsent work immediately', async () => {
  for (const mode of ['unsent', 'timely', 'late']) {
    for (const valid of [false, true]) {
      const s = await machine();
      const { messageHash } = s.own(1, 'offer', mode !== 'unsent');
      await s.worker.stage(s.turn(101, 'abort', null, valid ? withdrawal : {}));
      assert.ok(s.facts.talk.heldPeerAbort);
      if (mode !== 'unsent') {
        await s.worker.run();
        assert.deepEqual(sends(s), ['retry 1']);
        s.time += mode === 'late' ? 300_001 : 300_000;
        await s.worker.stage(s.receipt(1, messageHash));
      }
      await s.worker.run();
      const { talk, lifecycle } = s.facts;
      assert.equal(lifecycle.session.turnCount, mode === 'timely' ? 1 : 0);
      if (mode === 'late') {
        assert.equal(talk.terminalCause, 'channel-failure');
        assert.deepEqual(talk.receipts, []);
      } else {
        assert.equal(lifecycle.session.status, 'aborted');
        assert.equal(lifecycle.outbox[0].state, mode === 'unsent' ? 'rejected' : 'acknowledged');
        assert.equal(sends(s).includes('receipt 101'), valid);
      }
    }
  }
});

test('First send retries a lower box before a signed stop or its draft in each round', async () => {
  for (const draft of [true, false]) {
    for (const outcome of ['indeterminate', 'rejected']) {
      const s = await machine();
      s.own();
      s.facts.stopped = true;
      s.talk.stop = { reason: 'withdrawn', authorized: true, sequence: 101, displaced: false, cutoff: now + 300_000 };
      if (draft) {
        s.life.numberGiven = 101;
        s.life.draft = { canonicalChannelMessageVersion: '1', channelId: s.life.channelId,
          sequence: 101, sender: buyer, sentAt: now, type: 'abort', body: withdrawal };
      } else s.own(101, 'abort');
      s.disposition = outcome;
      await resume(s);
      assert.deepEqual(sends(s), []);
      await s.worker.run();
      assert.deepEqual(sends(s), outcome === 'rejected' ? ['retry 1'] :
        draft ? ['retry 1', 'sign abort', 'send 101'] : ['retry 1', 'retry 101']);
      assert.equal(s.facts.talk.submissions[0].firstSubmitted, now);
    }
  }
});

test('Recovery repairs durable consumption across staging, application and receipt writes', async () => {
  for (const point of ['before talk 2', 'after talk 2', 'before talk 3', 'after talk 3',
    'before lifecycle 1', 'after lifecycle 1', 'before talk 4', 'after talk 4', 'receipt', 'before talk 5', 'after talk 5']) {
    const s = await machine();
    s.life.session.expectedSender = seller;
    s.interrupt = point;
    const input = s.turn(2, 'counter', null, price);
    await assert.rejects(async () => {
      await s.worker.stage(input);
      await s.worker.run();
    }, /interrupted/, point);
    await resume(s);
    await s.worker.stage(input);
    await s.worker.run();
    assert.equal(s.facts.lifecycle.revision, 1);
    assert.equal(s.facts.talk.receipts.length, 1);
    assert.equal(s.facts.talk.receipts[0].label, hash([jobId, 2, s.facts.talk.incoming[0].messageHash]));
    assert.equal(s.facts.talk.incoming[0].observedAt, now);
  }
});

test('Endings use the saved wrong turn cutoff and distinguish legal excess', async t => {
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  for (const extra of [true, false]) {
    for (const delta of [0, 1]) {
      const s = await machine();
      if (extra) {
        const { channelId } = s.life;
        for (const [seq, type, sender, reply] of [
          [1, 'offer', buyer], [2, 'counter', seller, 1], [3, 'counter', buyer, 2], [4, 'counter', seller, 3],
        ]) {
          const unsigned = {
            canonicalChannelMessageVersion: '1', channelId, sender, sequence: seq, type, sentAt: now, body: price,
            ...(reply ? { refs: { repliesTo: reply } } : {}),
          };
          const messageHash = hash(unsigned);
          const encoded = Buffer.from(bytes({ ...unsigned, signature: sign(sender) })).toString('base64url');
          const recipient = sender === buyer ? seller : buyer;
          const base = { packetVersion: '1', jobId, channelId, sender, recipient, kind: 'turn', message: encoded };
          const packet = { ...base, packetId: rfqLifecyclePacketId(base) };
          s.life.transcript.push({ sequence: seq, messageHash, message: encoded });
          if (sender === buyer) {
            s.life.outbox.push({ packet, state: 'acknowledged', attempts: 1, queuedAt: now, updatedAt: now });
          } else s.life.inboxPacketIds.push(packet.packetId);
          Object.assign(s.life.session, {
            turnCount: seq, lastSequence: seq, lastMessageHash: messageHash, expectedSender: recipient,
            standingProposal: { rfqProposalVersion: '1', price: price.price, sequence: seq, proposer: sender },
          });
        }
        s.life.numberGiven = 4;
      }
      await s.worker.stage(s.turn(7, 'offer'));
      await s.worker.status();
      const { lifecycle, talk } = s.facts;
      assert.equal(lifecycle.session.status, extra ? 'max-turns' : 'aborted');
      assert.equal(lifecycle.wrongMessage.sequence, 7);
      assert.equal(talk.stop.cutoff, now + 300_000);
      assert.equal(talk.stop.sequence, 107);
      s.time = talk.stop.cutoff + delta;
      await resume(s);
      await s.worker.run();
      assert.equal(sends(s).includes('send 107'), delta === 0);
      assert.equal(lifecycle.session.turnCount, extra ? lifecycle.session.maxTurns + 1 : 1);
    }
  }
  const s = await machine();
  s.life.session.turnCount = s.life.session.maxTurns;
  await s.worker.stage(s.turn(7));
  await s.worker.run();
  assert.equal(s.facts.lifecycle.session.status, 'max-turns');
  assert.equal(s.facts.talk.stop, undefined);
});

test('Stop proof waits for the lower packet and survives the lower timeout', async () => {
  const s = await machine();
  s.own();
  const { messageHash } = s.own(101, 'abort');
  s.talk.stop = { reason: 'withdrawn', sequence: 101, displaced: false, authorized: true, cutoff: now + 300_000 };
  await s.worker.stage(s.receipt(101, messageHash));
  await s.worker.status();
  assert.deepEqual(consumed(s), []);
  s.time += 300_001;
  await resume(s);
  assert.equal(s.facts.talk.terminalCause, 'channel-failure');
  assert.ok(s.facts.talk.submissions[1].proof);
  assert.equal(s.facts.talk.submissions[0].expired, true);
  assert.deepEqual(sends(s), []);
});

test('A colliding peer abort displaces the signed stop and keeps only the peer ending', async () => {
  const s = await machine();
  s.own(101, 'abort');
  s.talk.stop = { reason: 'withdrawn', sequence: 101, displaced: false, authorized: true, cutoff: now + 300_000 };
  await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
  await resume(s);
  await s.worker.run();
  const { talk, lifecycle } = s.facts;
  assert.equal(talk.stop.displaced, true);
  assert.equal(talk.terminalCause, 'channel-failure');
  assert.equal(lifecycle.session.status, 'aborted');
  assert.deepEqual(lifecycle.transcript.map(row => row.messageHash), [talk.incoming[0].messageHash]);
  assert.deepEqual(sends(s), []);
});

test('A waiting stop permits a lower turn and a crossing failure displaces either form of stop', async () => {
  for (const type of ['counter', 'offer']) {
    for (const draft of [true, false]) {
      const s = await machine();
      offered(s);
      s.facts.stopped = true;
      s.talk.stop = { reason: 'withdrawn', sequence: 101, displaced: false, authorized: true, cutoff: now + 300_000 };
      if (draft) {
        s.life.numberGiven = 101;
        s.life.draft = { canonicalChannelMessageVersion: '1', channelId: s.life.channelId,
          sequence: 101, sender: buyer, sentAt: now, type: 'abort', body: withdrawal };
      } else s.own(101, 'abort');
      await s.worker.stage(s.turn(2, type));
      await resume(s);
      await s.worker.run();
      assert.equal(s.facts.talk.stop.displaced, type === 'offer');
      assert.equal(s.facts.talk.stop.sequence, 101);
      if (type === 'offer') {
        assert.equal(s.facts.lifecycle.session.status, 'aborted');
        assert.equal(s.facts.talk.buyerStopped, true);
        assert.deepEqual(s.facts.talk.receipts.map(row => row.sequence), [2]);
        assert.deepEqual(sends(s), []);
      } else {
        assert.equal(sends(s)[0], 'receipt 2');
        assert.equal(sends(s).at(-1), draft ? 'send 101' : 'retry 101');
      }
    }
  }
});

test('A timely explicit reply confirms delivery before its wrong body ends the turn', async t => {
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  const s = await machine();
  s.own();
  s.time += 300_000;
  await s.worker.stage(s.turn(2, 'counter', 1, {}));
  s.time++;
  await resume(s);
  assert.equal(s.facts.lifecycle.outbox[0].state, 'acknowledged');
  assert.equal(s.facts.lifecycle.revision, 1);
  assert.equal(s.facts.lifecycle.wrongMessage.sequence, 2);
  assert.equal(s.facts.talk.stop.reason, 'invalid-message');
  assert.equal(s.facts.talk.receipts[0].sequence, 2);
  assert.equal(s.facts.lifecycle.session.turnCount, 2);
});

test('A first read before submission leaves dependent input waiting for a separate receipt', async () => {
  const s = await machine();
  const { packetId, messageHash } = s.own(1, 'offer', false);
  const input = s.turn(2, 'counter', 1);
  await s.worker.stage(input);
  s.facts.talk.submissions.push({ packetId, firstSubmitted: now, boxHash: sha256Hex(s.facts.talk.boxes[packetId]) });
  await s.worker.stage(input);
  await s.worker.status();
  assert.equal(s.facts.talk.submissions[0].proof, undefined);
  assert.deepEqual(consumed(s), []);
  await s.worker.stage(s.receipt(1, messageHash));
  await s.worker.status();
  assert.deepEqual(consumed(s), ['confirm 1', 'receive 2']);
});

test('Silence ends an unproven stop and wakes a seller scan at the ordinary cutoff', async () => {
  const s = await machine();
  offered(s);
  await s.worker.run();
  await s.worker.wait();
  assert.deepEqual(s.events.at(-2), ['wait', jobId, now + 300_000]);
  s.time += 300_000;
  await s.worker.wait();
  assert.deepEqual(s.events.at(-2), ['wait', jobId, now + 330_001]);
  const stopping = await machine();
  stopping.own(100, 'abort');
  stopping.talk.stop = { reason: 'withdrawn', sequence: 100, displaced: false, authorized: true, cutoff: now + 300_000 };
  stopping.time += 300_001;
  await stopping.worker.run();
  assert.equal(stopping.facts.talk.terminalCause, 'timeout');
  assert.deepEqual(sends(stopping), []);
});
