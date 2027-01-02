import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { buildNegotiationMessage, createDurableRfqLifecycleClient, needsInvalidStop, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { talkWindow } from '../src/dacs/negotiation-clock.mjs';
import { createBuyerDriver } from '../src/dacs/negotiation-driver.mjs';
import { createNegotiationGate } from '../src/dacs/negotiation-gate.mjs';
import { checkReview } from '../src/dacs/negotiation-answer.mjs';
import { view } from '../src/dacs/negotiation-view.mjs';
import { hash, jobId } from './helpers/negotiation-gate.mjs';
import { now } from './helpers/negotiation-limits.mjs';
import { machine, offered } from './helpers/negotiation-peer.mjs';
import { withdrawal } from './helpers/negotiation-wire.mjs';

test('Delivery proof survives a conflicting turn or an earlier contradictory receipt', async () => {
  for (const receipt of [false, true]) {
    const s = await machine();
    s.own();
    await s.worker.stage(s.turn(3, 'counter', 1));
    await s.worker.stage(receipt ? s.receipt(1, hash('different')) : s.turn(3));
    s.restart();
    await s.worker.status();
    const { talk, lifecycle } = await restartStatus(s);
    assert.equal(talk.terminalCause, 'channel-failure');
    assert.equal(talk.stop.reason, 'channel-failure');
    assert.equal(lifecycle.outbox[0].state, 'acknowledged');
    assert.deepEqual(lifecycle.transcript.map(row => row.sequence), [1]);
    assert.deepEqual(talk.receipts, []);
    assert.deepEqual(s.events.filter(event => event.startsWith('confirm')), ['confirm 1']);
  }
});

async function restartStatus(s) {
  s.restart();
  await s.worker.status();
  return s.facts;
}

test('A colliding peer stop behind another turn rejects the unsent price and keeps the collision', async () => {
  const s = await machine();
  s.own(1, 'offer', false);
  const own = s.own(101, 'abort');
  s.talk.stop = { reason: 'withdrawn', sequence: 101, authorized: true, displaced: false, cutoff: now + 300_000 };
  await s.worker.stage(s.turn(2));
  await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
  const { talk, lifecycle } = await restartStatus(s);
  assert.equal(talk.stop.displaced, true);
  assert.equal(talk.incoming[1].conflict.other.messageHash, own.messageHash);
  assert.equal(talk.terminalCause, 'channel-failure');
  assert.equal(lifecycle.outbox[0].state, 'rejected');
  assert.deepEqual(lifecycle.transcript.map(row => row.sequence), [101]);
  assert.equal(lifecycle.session.status, 'aborted');
  assert.deepEqual(talk.receipts, []);
});

test('A collision with a price leaves no held abort', async () => {
  const s = await machine();
  offered(s);
  await s.worker.stage(s.turn(1, 'abort', null, withdrawal));
  const { talk } = await restartStatus(s);
  assert.equal(talk.terminalCause, 'channel-failure');
  assert.equal(talk.heldPeerAbort, undefined);
});

test('A decline checks its reference against the confirmed price at consumption', async () => {
  for (const mode of ['joint', 'receipt', 'other']) {
    const s = await machine();
    const { messageHash } = s.own();
    if (mode === 'receipt') await s.worker.stage(s.receipt(1, messageHash));
    await s.worker.stage(s.turn(3, 'reject', mode === 'other' ? 2 : 1, { rfqBodyVersion: '1', reason: 'price' }));
    await s.worker.run();
    assert.equal(s.facts.lifecycle.session.status, 'rejected');
    assert.equal(s.events.includes('receipt 3'), mode !== 'other');
    assert.equal(s.facts.talk.receipts.length, Number(mode !== 'other'));
  }
});

test('A pending failure stop waits on the wire through the saved cutoff', async t => {
  const s = await realCore(t, () => {});
  await s.worker.stage(s.turn(7, 'offer'));
  await s.worker.run();
  const { packet } = s.facts.lifecycle.outbox.at(-1);
  const { signature, ...body } = JSON.parse(Buffer.from(packet.message, 'base64url'));
  assert.ok(signature);
  s.facts.talk.boxes[packet.packetId] = 'saved';
  s.facts.talk.submissions.push({ packetId: packet.packetId, firstSubmitted: now, boxHash: sha256Hex('saved') });
  s.nextInput = s.receipt(107, hash(body));
  await s.worker.wait();
  assert.deepEqual(s.events.at(-1), ['wait', jobId, now + 300_001]);
  await s.worker.status();
  assert.equal(s.facts.lifecycle.outbox.at(-1).state, 'acknowledged');
});

test('A timely saved peer abort precedes expiry on restart with no outstanding delivery', async () => {
  for (const contribution of [false, true]) {
    const s = await machine();
    offered(s);
    if (contribution) {
      s.life.session.status = 'accepted';
      s.life.agreement = { contributions: ['buyer'] };
    }
    s.time += 299_000;
    await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
    s.time += 32_000;
    const { talk, lifecycle } = await restartStatus(s);
    assert.equal(talk.receipts[0]?.sequence, 101);
    if (contribution) assert.equal(lifecycle.failure.packetId, talk.incoming[0].packetId);
    else assert.equal(lifecycle.session.status, 'aborted');
  }
});

test('A timely delivery proof is applied before a late lower abort and the talk ends on their order', async () => {
  for (const proof of ['receipt', 'reply']) {
    const s = await machine();
    const { messageHash } = s.own(102);
    await s.worker.stage(proof === 'receipt' ? s.receipt(102, messageHash) : s.turn(103, 'counter', 102));
    s.time += 300_001;
    await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
    const { talk, lifecycle } = await restartStatus(s);
    assert.deepEqual(s.events.filter(event => /^(confirm|receive)/.test(event)), ['confirm 102'], proof);
    assert.equal(lifecycle.outbox[0].state, 'acknowledged');
    assert.equal(talk.terminalCause, 'channel-failure');
    assert.equal(talk.incoming.find(row => row.sequence === 101).conflict.code, 'negotiation.order_conflict');
    assert.deepEqual(talk.receipts, []);
  }
});

// By default the buyer's last time to sign is 20 s after the start, the seller's answer may still arrive until 330 s.
async function realCore(t, prepare = offered, end = 350_000, maxTurns = 4) {
  const s = await machine(undefined, maxTurns);
  s.talk.limits.until = now + end;
  const window = talkWindow(s.talk.terms, s.talk.limits.until);
  Object.assign(s.talk, window);
  const { sessionEnd } = window;
  Object.assign(s.talk.binding, { sessionEnd, approvalEnd: sessionEnd, delegationEnd: sessionEnd, commandKeyEnd: sessionEnd });
  Object.assign(s.live, structuredClone({ limits: s.talk.limits, binding: s.talk.binding }));
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  s.host.createDurableRfqLifecycleClient = createDurableRfqLifecycleClient;
  s.worker = createBuyerDriver(s.host)(jobId);
  prepare(s);
  return s;
}

test('A timely message processed after the last time to sign signs and sends nothing', async t => {
  const answers = {
    counter: s => s.turn(2, 'counter', 1),
    accept: s => s.turn(2, 'accept', 1, { rfqBodyVersion: '1', acceptedSequence: 1 }),
  };
  for (const [type, answer] of Object.entries(answers)) {
    const s = await realCore(t);
    s.time = s.talk.signBy;
    assert.equal(await s.worker.stage(answer(s)), 'saved');
    s.time++;
    s.events.length = 0;
    await s.worker.run();
    const { talk, lifecycle } = s.facts;
    assert.deepEqual(lifecycle.transcript.map(row => row.sequence), [1, 2], type);
    assert.equal(talk.terminalCause, 'late', type);
    assert.deepEqual(s.events, ['relay', 'receipt 2'], type);
    assert.equal(talk.plan, undefined);
    assert.equal(talk.slots, undefined);
    assert.equal(lifecycle.agreement, undefined);
    assert.equal(lifecycle.outbox.length, 1);
  }
});

test('The lifecycle takes a timely message after the limit of its wait and none that came later', async t => {
  for (const delta of [0, 1]) {
    const s = await realCore(t);
    s.time = now + 330_000 + delta;
    assert.equal(await s.worker.stage(s.turn(101, 'abort', null, withdrawal)), 'saved');
    s.time += 60_000;
    const { talk, lifecycle } = await restartStatus(s);
    assert.equal(lifecycle.session.status, delta ? 'open' : 'aborted');
    assert.equal(talk.terminalCause, delta ? 'late' : undefined);
    assert.equal(talk.receipts.length, delta ? 0 : 1);
  }
});

test('A timely reply that proves our offer starts the next wait when it is processed', async t => {
  const s = await realCore(t, saved => saved.own(), 4_000_000);
  s.time = now + 300_000;
  assert.equal(await s.worker.stage(s.turn(2, 'counter', 1)), 'saved');
  s.time += 60_000;
  await s.worker.status();
  const { session, outbox, transcript } = s.facts.lifecycle;
  assert.equal(outbox[0].state, 'acknowledged');
  assert.deepEqual(transcript.map(row => row.sequence), [1, 2]);
  assert.equal(session.awaitingSince, s.time);
});

// Each wait before a wrong turn that is processed at 100 s, with the limit that wait had.
const wrongTurns = {
  answer: { limit: 330_000, stop: 102, prepare: offered, input: s => s.turn(2, 'offer') },
  joint: { limit: 430_000, stop: 102, prepare: s => s.own(), input: s => s.turn(2, 'counter', 1, {}) },
  crossing: { limit: 350_000, stop: 105, input: s => s.turn(3, 'offer'), prepare(s) {
    const own = s.own(5);
    s.talk.submissions[0].firstSubmitted = now + 50_000;
    return own;
  } },
  first: { limit: 300_000, stop: 102, input: s => s.turn(2, 'offer'), prepare({ life }) {
    life.createdAt = life.updatedAt = life.session.startedAt = life.session.awaitingSince = now + 10_000;
  } },
};

async function wrongTurn(t, name) {
  const { prepare, input } = wrongTurns[name];
  const s = await realCore(t, saved => { saved.ours = prepare(saved); }, 4_000_000);
  s.facts.end = s.talk.end;
  s.time = now + 100_000;
  assert.equal(await s.worker.stage(input(s)), 'saved', name);
  return s;
}

const rev = s => ({ talk: s.facts.talk.revision, lifecycle: s.facts.lifecycle?.revision ?? null });
const sent = s => s.events.filter(event => /^(sign|send)/.test(event));

test('A wrong turn keeps the limit of its wait over a restart and our stop leaves up to that limit', async t => {
  for (const [name, { limit, stop }] of Object.entries(wrongTurns)) {
    for (const delta of [0, 1]) {
      const s = await wrongTurn(t, name);
      await s.worker.status();
      const { lifecycle } = s.facts;
      assert.equal(lifecycle.session.status, 'aborted', name);
      assert.equal(lifecycle.preStopDeadline, undefined);
      const saved = structuredClone(s.facts.talk.stop);
      assert.deepEqual([saved.reason, saved.sequence, saved.cutoff - now, saved.displaced],
        ['invalid-message', stop, limit, false], name);
      assert.equal((await s.worker.status()).limit, now + limit, name);
      s.time = now + limit + delta;
      s.restart();
      const { limit: after } = await s.worker.status();
      if (!delta) assert.equal(after, now + limit, name);
      assert.deepEqual(s.facts.talk.stop, { ...saved, displaced: delta === 1 }, name);
      assert.equal((await s.worker.goOn(rev(s))).ok, delta === 0, name);
      await s.worker.run();
      assert.deepEqual(sent(s), delta ? [] : ['sign abort', 'send ' + stop], name);
      assert.equal(s.facts.lifecycle.session.status, 'aborted', name);
      assert.equal(view(s.facts).state, 'stopped', name);
    }
  }
});

test('Our stop for a wrong first turn may leave after the last time to sign', async t => {
  const s = await realCore(t, () => {});
  s.facts.end = s.talk.end;
  await s.worker.stage(s.turn(2, 'offer'));
  await s.worker.status();
  s.time = s.talk.signBy + 1;
  await s.worker.run();
  assert.deepEqual(sent(s), ['sign abort', 'send 102']);
});

test('A wrong turn first processed after its limit ends the talk without a stop of ours', async t => {
  for (const [name, { limit }] of Object.entries(wrongTurns)) {
    if (name === 'joint') continue;
    const s = await wrongTurn(t, name);
    s.time = now + limit + 1;
    s.restart();
    await s.worker.status();
    assert.equal((await s.worker.goOn(rev(s))).ok, false, name);
    await s.worker.run();
    await s.worker.run();
    assert.equal(s.facts.lifecycle.session.status, 'aborted', name);
    assert.equal(s.facts.talk.stop, undefined, name);
    assert.deepEqual(sent(s), [], name);
  }
});

test('A held relay stop displaces the owed invalid-message stop across restart', async t => {
  const s = await wrongTurn(t, 'answer');
  s.interrupt = 'before lifecycle 2';
  await s.worker.status();
  assert.equal(needsInvalidStop(s.facts.lifecycle), true);
  assert.equal(s.facts.talk.stop.reason, 'invalid-message');
  const heldAbort = { packetId: hash('peer'), sequence: 103, reason: 'withdrawn' };
  s.facts.talk.heldAbort = heldAbort;
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.stop.displaced, true);
  assert.equal((await s.worker.goOn(rev(s))).ok, false);
  await s.worker.run();
  assert.deepEqual(s.facts.talk.heldAbort, heldAbort);
  delete s.facts.talk.heldAbort;
  s.facts.talk.ended = { reason: 'aborted', actor: 'peer', packetId: heldAbort.packetId, recordedAt: s.time };
  await restartStatus(s);
  await s.worker.run();
  assert.deepEqual(sent(s), []);
  assert.equal(s.facts.lifecycle.draft, undefined);
});

test('Our stop for a wrong turn leaves once when a restart came before its draft', async t => {
  const s = await wrongTurn(t, 'answer');
  s.interrupt = 'before lifecycle 2';
  await s.worker.status();
  assert.ok(s.facts.lifecycle.wrongMessage);
  assert.equal(s.facts.lifecycle.draft, undefined);
  s.restart();
  await s.worker.status();
  assert.equal((await s.worker.goOn(rev(s))).ok, true);
  await s.worker.run();
  await s.worker.run();
  assert.deepEqual(sent(s), ['sign abort', 'send 102']);
});

test('A legal proposal above the last turn ends the talk and no stop of ours leaves', async t => {
  const s = await realCore(t, saved => { offered(saved); saved.ours = saved.own(3, 'counter', true, 2); }, 4_000_000, 3);
  s.facts.end = s.talk.end;
  for (const input of [s.turn(2, 'counter', 1), s.receipt(3, s.ours.messageHash), s.turn(4, 'counter', 3)]) {
    assert.equal(await s.worker.stage(input), 'saved');
    await s.worker.status();
  }
  await s.worker.run();
  await s.worker.run();
  const { lifecycle } = s.facts;
  assert.deepEqual([lifecycle.session.status, lifecycle.wrongMessage.sequence], ['max-turns', 4]);
  assert.deepEqual(s.events, ['relay', 'receipt 2', 'receipt 4']);
});

test('A receipt for our unanswered turn after a wrong turn does not hold back our stop', async t => {
  const s = await wrongTurn(t, 'crossing');
  await s.worker.status();
  await s.worker.stage(s.receipt(5, s.ours.messageHash));
  assert.equal((await s.worker.status()).held, undefined);
  await s.worker.run();
  assert.deepEqual(sent(s), ['sign abort', 'send 105']);
});

test('A wrong turn is taken without asking for the job lock a second time', async t => {
  const s = await wrongTurn(t, 'answer');
  const { withJobLock } = s.host;
  let nested = 0;
  s.host.withJobLock = (...args) => {
    nested += Number(s.locked);
    return withJobLock(...args);
  };
  await s.worker.status();
  assert.equal(s.facts.lifecycle.draft.sequence, 102);
  assert.equal(nested, 0);
});

test('A local failure reports the saved contribution and its current revision', async () => {
  const s = await machine();
  offered(s);
  s.life.agreement = { contributions: ['buyer'] };
  s.life.session.status = 'accepted';
  await s.worker.stage(s.receipt(1, hash('different')));
  const { talk, life } = await s.worker.status();
  assert.equal(life.failure?.reason, 'channel-failure');
  assert.equal(talk.lifecycleRevision, s.facts.lifecycle.revision);
});

test('The first signing cutoff gives late at the next millisecond', async () => {
  const s = await machine();
  s.talk.openedAt = s.life.session.startedAt = s.talk.signBy - 100_000;
  s.talk.lastClock = s.time = s.talk.signBy;
  assert.equal((await s.worker.status()).limit, s.time);
  s.time++;
  assert.equal((await s.worker.status()).talk.terminalCause, 'late');
});

async function withdraw(s) {
  // The personal withdrawal must already be saved when the purchase Stop reaches the lock.
  assert.equal((await s.worker.stop()).ok, true);
  assert.equal(s.facts.talk.stop?.reason, 'withdrawn');
  s.facts.stopped = true;
}

test('A timely reject with the number of our unsigned stop ends the talk as declined after the limit', async t => {
  const s = await realCore(t, offered, 4_000_000);
  s.facts.end = s.talk.end;
  const { mayBuyerSign } = s.host;
  s.host.mayBuyerSign = () => ({ ok: false });
  await withdraw(s);
  await s.worker.run();
  assert.equal(s.facts.lifecycle.draft.sequence, 101);
  s.host.mayBuyerSign = mayBuyerSign;
  assert.equal(await s.worker.stage(s.turn(101, 'reject', 1, { rfqBodyVersion: '1', reason: 'price' })), 'saved');
  s.time = s.facts.talk.stop.cutoff + 1;
  await restartStatus(s);
  assert.equal(s.facts.lifecycle.session.status, 'rejected');
  assert.equal(s.facts.talk.terminalCause, undefined);
});

async function realStopScenario(t, reason, withLower) {
  const s = await realCore(t, saved => {
    if (withLower) saved.ours = saved.own(5);
    else offered(saved);
  }, 4_000_000);
  s.facts.end = s.talk.end;
  s.time = now + 100_000;
  if (reason === 'withdrawn') {
    await withdraw(s);
  } else if (reason === 'invalid-message') {
    const input = withLower ? s.turn(3, 'offer') : s.turn(2, 'offer');
    assert.equal(await s.worker.stage(input), 'saved');
    await s.worker.status();
  } else {
    const conflictInput = withLower ? s.receipt(5, hash('different')) : s.turn(1, 'counter');
    assert.equal(await s.worker.stage(conflictInput), 'saved');
    await s.worker.status();
  }
  const sealAndRecord = async (packetId, cutoff = s.facts.talk.stop?.cutoff ?? s.talk.end) => {
    await s.host.withJobLock(jobId, async ({ talk }) => {
      const next = structuredClone(talk);
      next.boxes[packetId] = 'sealed-' + packetId;
      next.revision = talk.revision + 1;
      assert.equal((await s.host.store.talk.compareAndSwap('buyer', jobId, talk.revision, next)).status, 'written');
    });
    return s.host.journal.recordSubmission(jobId, rev(s), packetId, cutoff);
  };
  let abortPacket;
  let abortRecord;
  const origPublish = s.wire.publish;
  s.wire.publish = async packet => {
    abortPacket = structuredClone(packet);
    // The wire part saves firstSubmitted immediately before the first attempt.
    abortRecord = await sealAndRecord(packet.packetId, s.facts.talk.stop.cutoff);
    return origPublish(packet);
  };
  return { s, sealAndRecord, getAbort: () => abortPacket, getAbortRecord: () => abortRecord };
}

test('goOn releases channel-failure stop across two restarts and keeps original cutoff and order', async t => {
  const { s } = await realStopScenario(t, 'channel-failure', true);
  const originalCutoff = s.facts.talk.stop.cutoff;
  assert.equal(s.facts.talk.terminalCause, 'channel-failure');
  assert.equal(s.facts.talk.stop.reason, 'channel-failure');
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.paused, true);
  assert.equal((await s.worker.goOn(rev(s))).ok, true);
  assert.equal(s.facts.talk.stop.cutoff, originalCutoff);
  assert.equal(s.facts.talk.terminalCause, 'channel-failure');
  await s.worker.run();
  assert.deepEqual(s.events.filter(event => /^(retry|sign|send) /.test(event)), ['retry 5', 'sign abort', 'send 105']);
  assert.equal(s.facts.talk.plan, undefined);
  assert.equal(s.facts.lifecycle.agreement, undefined);
  // Second restart before proof: cutoff stays unchanged and goOn succeeds at cutoff, refuses after.
  s.time = originalCutoff;
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.paused, true);
  assert.equal(s.facts.talk.stop.cutoff, originalCutoff);
  assert.equal((await s.worker.goOn(rev(s))).ok, true);
  s.time = originalCutoff + 1;
  s.restart();
  await s.worker.status();
  assert.equal((await s.worker.goOn(rev(s))).ok, false);
  assert.equal(s.facts.talk.paused, true);
});

test('goOn refuses every closed way for stops', async t => {
  const cases = [
    ['displaced', f => { f.talk.stop.displaced = true; }],
    ['past cutoff', (f, s) => { s.time = f.talk.stop.cutoff + 1; }],
    ['other terminalCause late', f => { f.talk.terminalCause = 'late'; }],
    ['other terminalCause timeout', f => { f.talk.terminalCause = 'timeout'; }],
    ['other terminalCause stopped', f => { f.talk.terminalCause = 'stopped'; }],
    ['other terminalCause agreement', f => { f.talk.terminalCause = 'agreement'; }],
    ['other terminalCause aborted', f => { f.talk.terminalCause = 'aborted'; }],
    ['closedAt', f => { f.talk.closedAt = now; }],
    ['purchase', f => { f.talk.purchase = { id: 'p1' }; }],
    ['lifecycle failure', f => { f.lifecycle.failure = { class: 'aborted', reason: 'timeout', recordedAt: now }; }],
    ['lifecycle agreement', f => { f.lifecycle.agreement = { plan: {}, contributions: [] }; }],
    ['agreementApproval', f => { f.talk.agreementApproval = { agreementHash: hash('a'), generatedAt: now }; }],
    ['agreement slot', f => { f.talk.slots = [{ id: ['agreement'], kind: 'agreement' }]; }],
    ['bad stop reason', f => { f.talk.stop.reason = 'timeout'; f.talk.stop.failure = 'timeout'; }],
    ['mismatched stop failure', f => { f.talk.stop.failure = 'invalid-message'; }],
    ['proven abort', f => {
      const id = 'abort-id';
      f.lifecycle.outbox.push({
        packet: { packetVersion: '1', packetId: id, jobId, channelId: f.talk.channelId, sender: f.talk.binding.buyer,
          recipient: f.talk.binding.seller, kind: 'turn',
          message: Buffer.from(JSON.stringify({ type: 'abort', channelId: f.talk.channelId, sequence: f.talk.stop.sequence,
            sender: f.talk.binding.buyer, body: { rfqBodyVersion: '1', reason: 'channel-failure' }, signature: {} })).toString('base64url') },
        state: 'acknowledged', attempts: 1, queuedAt: now, updatedAt: now,
      });
    }],
  ];
  for (const [label, mutate] of cases) {
    const { s } = await realStopScenario(t, 'channel-failure', false);
    s.restart();
    await s.worker.status();
    mutate(s.facts, s);
    assert.equal((await s.worker.goOn(rev(s))).ok, false, label);
    assert.equal(s.facts.talk.paused, true, label);
  }
  for (const reason of ['withdrawn', 'invalid-message']) {
    const { s } = await realStopScenario(t, reason, false);
    s.restart();
    await s.worker.status();
    s.facts.talk.terminalCause = 'channel-failure';
    assert.equal((await s.worker.goOn(rev(s))).ok, false, reason + ' with channel-failure');
  }
});

test('driver and gates refuse mismatched terminalCause, bad stop reason and unsent lower message', async t => {
  for (const [label, mutate] of [
    ['withdrawn with channel-failure cause', f => { f.talk.terminalCause = 'channel-failure'; }],
    ['withdrawn with late cause', f => { f.talk.terminalCause = 'late'; }],
    ['bad stop reason', f => { f.talk.stop.reason = 'timeout'; f.talk.stop.failure = 'timeout'; }],
    ['channel-failure with lifecycle failure', f => {
      f.talk.stop.reason = 'channel-failure';
      f.talk.stop.failure = 'channel-failure';
      f.talk.terminalCause = 'channel-failure';
      f.lifecycle.failure = { class: 'aborted', reason: 'channel-failure', recordedAt: now };
    }],
  ]) {
    const { s } = await realStopScenario(t, 'withdrawn', false);
    mutate(s.facts);
    s.events.length = 0;
    await s.worker.run();
    assert.deepEqual(sent(s), [], label);
    assert.equal(s.events.includes('relay'), false, label + ' no relay');
  }
  // Gate (negotiation-authority) refuses mismatched terminalCause and lifecycle failure on abort signing.
  const { s: gateScene } = await realStopScenario(t, 'invalid-message', false);
  await gateScene.worker.run();
  assert.equal(checkReview({ ...gateScene.facts, now: gateScene.time }).ok, false);
  const gate = createNegotiationGate(gateScene.host);
  const abortDraft = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId: gateScene.talk.channelId, sequence: 102,
    sender: gateScene.talk.binding.buyer, sentAt: gateScene.time, type: 'abort', body: { rfqBodyVersion: '1', reason: 'invalid-message' },
  });
  gateScene.facts.lifecycle.draft = abortDraft.message;
  gateScene.facts.lifecycle.numberGiven = 102;
  gateScene.facts.talk.slots = [];
  gateScene.facts.talk.terminalCause = 'late';
  assert.equal((await gate.talkAllowed(jobId)).ok, false);
  await assert.rejects(() => gate.signers(jobId, rev(gateScene), gateScene.facts.talk.stop).signChannelMessage(abortDraft),
    /Buyer signature unavailable/);
  gateScene.facts.talk.terminalCause = undefined;
  gateScene.facts.lifecycle.failure = { class: 'aborted', reason: 'timeout', recordedAt: gateScene.time };
  await assert.rejects(() => gate.signers(jobId, rev(gateScene), gateScene.facts.talk.stop).signChannelMessage(abortDraft),
    /Buyer signature unavailable/);
  // Unsent lower message is not sent under a withdrawn stop.
  const unsent = await realCore(t, saved => { saved.ours = saved.own(5, 'offer', false); }, 4_000_000);
  unsent.facts.end = unsent.talk.end;
  await withdraw(unsent);
  unsent.events.length = 0;
  await unsent.worker.run();
  assert.equal(unsent.events.includes('send 5'), false);
  assert.equal(unsent.events.includes('retry 5'), false);
  // With a matching stop cutoff shorter than packetDeadline, recordSubmission refuses strictly past stop.cutoff.
  const shortCutoff = await realStopScenario(t, 'withdrawn', false);
  shortCutoff.s.facts.talk.stop.cutoff = shortCutoff.s.time + 1000;
  await shortCutoff.s.worker.run();
  const shortAbort = shortCutoff.getAbort();
  shortCutoff.s.time = shortCutoff.s.facts.talk.stop.cutoff + 1;
  assert.deepEqual(await shortCutoff.s.host.journal.recordSubmission(jobId, rev(shortCutoff.s), shortAbort.packetId, shortCutoff.s.talk.end),
    { ok: false, code: 'late' });
});

test('recordSubmission accepts real driver and lifecycle records for all three stop reasons and held peer abort', async t => {
  for (const reason of ['withdrawn', 'invalid-message', 'channel-failure']) {
    for (const withLower of [false, true]) {
      const label = `${reason}/${withLower ? 'lower' : 'single'}`;
      const { s, getAbort, getAbortRecord } = await realStopScenario(t, reason, withLower);
      const stopCutoff = s.facts.talk.stop.cutoff;
      if (withLower) {
        assert.equal((await s.host.journal.recordSubmission(jobId, rev(s), s.ours.packetId, stopCutoff)).ok, true, label + ' lower before');
      }
      // Run driver so realCore signs and queues the abort packet and gate writes the abort slot.
      await s.worker.run();
      const abort = getAbort();
      assert.ok(abort, label + ' abort queued');
      assert.equal(getAbortRecord().ok, true, label + ' abort before');
      // After restart + goOn: both lower (when applicable) and abort still pass.
      s.restart();
      await s.worker.status();
      assert.equal(s.facts.talk.paused, true, label);
      assert.equal((await s.worker.goOn(rev(s))).ok, true, label + ' goOn');
      if (withLower) {
        assert.equal((await s.host.journal.recordSubmission(jobId, rev(s), s.ours.packetId, stopCutoff)).ok, true, label + ' lower after');
      }
      assert.equal((await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff)).ok, true, label + ' abort after');
      // Negative checks on the real record.
      const saved = structuredClone(s.facts.talk);
      s.facts.talk.stop.displaced = true;
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' displaced');
      s.facts.talk = structuredClone(saved);
      s.facts.talk.stop.reason = reason === 'withdrawn' ? 'invalid-message' : 'withdrawn';
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' wrong reason');
      s.facts.talk = structuredClone(saved);
      s.facts.talk.stop.sequence += 1;
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' wrong sequence');
      s.facts.talk = structuredClone(saved);
      if (reason === 'withdrawn') {
        s.facts.talk.stop.authorized = false;
        assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' unauthorized');
        assert.equal(s.facts.talk.buyerStopped, true);
        assert.equal(s.facts.talk.paused, true);
        s.facts.talk = structuredClone(saved);
      }
      if (reason === 'invalid-message') {
        const lifeSaved = structuredClone(s.facts.lifecycle);
        delete s.facts.lifecycle.wrongMessage;
        assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' aborted without wrongMessage');
        s.facts.lifecycle = lifeSaved;
      }
      if (reason === 'channel-failure') {
        s.facts.talk.terminalCause = 'late';
        assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' other terminalCause');
        s.facts.talk = structuredClone(saved);
      }
      s.facts.talk.slots = [];
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'stopped' }, label + ' missing abort slot');
      s.facts.talk = structuredClone(saved);
      s.facts.talk.boxes[abort.packetId] = 'tampered';
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, stopCutoff), { ok: false, code: 'store' }, label + ' changed box');
      s.facts.talk = structuredClone(saved);
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, { talk: rev(s).talk - 1, lifecycle: rev(s).lifecycle }, abort.packetId, stopCutoff),
        { ok: false, code: 'changed' }, label + ' stale rev');
      s.time = stopCutoff + 1;
      assert.deepEqual(await s.host.journal.recordSubmission(jobId, rev(s), abort.packetId, s.talk.end), { ok: false, code: 'late' }, label + ' past cutoff');
    }
  }
  // Held peer abort with real driver and realCore repeating the lower submitted message.
  const peer = await realCore(t, saved => { saved.ours = saved.own(5); }, 4_000_000);
  peer.facts.end = peer.talk.end;
  assert.equal(await peer.worker.stage(peer.turn(105, 'abort', null, withdrawal)), 'saved');
  await peer.worker.status();
  assert.ok(peer.facts.talk.heldPeerAbort);
  assert.equal((await peer.host.journal.recordSubmission(jobId, rev(peer), peer.ours.packetId, peer.talk.end)).ok, true);
  peer.restart();
  await peer.worker.status();
  assert.equal((await peer.worker.goOn(rev(peer))).ok, true);
  assert.equal((await peer.host.journal.recordSubmission(jobId, rev(peer), peer.ours.packetId, peer.talk.end)).ok, true);
});

test('Malformed excess turn owes one invalid-message stop for maxTurns 2 and 3 across restart', async t => {
  for (const maxTurns of [2, 3]) {
    const s = await realCore(t, saved => {
      offered(saved);
      if (maxTurns === 3) saved.ours = saved.own(3, 'counter', true, 2);
    }, 4_000_000, maxTurns);
    s.facts.end = s.talk.end;
    const inputs = maxTurns === 2
      ? [s.turn(2, 'counter', 1), s.turn(3, 'offer')]
      : [s.turn(2, 'counter', 1), s.receipt(3, s.ours.messageHash), s.turn(4, 'counter', 3, {})];
    for (const input of inputs) {
      assert.equal(await s.worker.stage(input), 'saved');
      await s.worker.status();
    }
    const wrongSeq = maxTurns === 2 ? 3 : 4;
    const stopSeq = wrongSeq + 100;
    assert.deepEqual([s.facts.lifecycle.session.status, s.facts.lifecycle.wrongMessage.sequence], ['max-turns', wrongSeq]);
    assert.equal(s.facts.talk.stop.reason, 'invalid-message');
    assert.equal(s.facts.talk.stop.failure, 'invalid-message');
    assert.equal(s.facts.talk.stop.sequence, stopSeq);
    assert.equal(s.facts.lifecycle.draft.type, 'abort');
    // Restart before signing: goOn allows resuming the drafted stop.
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.paused, true);
    assert.equal((await s.worker.goOn(rev(s))).ok, true, `maxTurns ${maxTurns} goOn drafted`);
    // Wire saves firstSubmitted immediately before the first attempt.
    let abortPacket;
    let abortRecord;
    const origPublish = s.wire.publish;
    s.wire.publish = async packet => {
      abortPacket = structuredClone(packet);
      await s.host.withJobLock(jobId, async ({ talk }) => {
        const next = structuredClone(talk);
        next.boxes[packet.packetId] = 'sealed-' + packet.packetId;
        next.revision = talk.revision + 1;
        assert.equal((await s.host.store.talk.compareAndSwap('buyer', jobId, talk.revision, next)).status, 'written');
      });
      abortRecord = await s.host.journal.recordSubmission(jobId, rev(s), packet.packetId, s.facts.talk.stop.cutoff);
      return origPublish(packet);
    };
    s.events.length = 0;
    await s.worker.run();
    assert.ok(abortPacket, `maxTurns ${maxTurns} abort packet`);
    assert.equal(abortRecord.ok, true, `maxTurns ${maxTurns} recordSubmission before`);
    assert.deepEqual(sent(s), ['sign abort', 'send ' + stopSeq], `maxTurns ${maxTurns} sent`);
    // Restart after signing/queuing: goOn and recordSubmission still accept the owed stop.
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.paused, true);
    assert.equal((await s.worker.goOn(rev(s))).ok, true, `maxTurns ${maxTurns} goOn queued`);
    assert.equal((await s.host.journal.recordSubmission(jobId, rev(s), abortPacket.packetId, s.facts.talk.stop.cutoff)).ok,
      true, `maxTurns ${maxTurns} recordSubmission after`);
  }
});

test('Legal excess turn refuses goOn and sends or records nothing even with a saved stop', async t => {
  const s = await realCore(t, saved => { offered(saved); saved.ours = saved.own(3, 'counter', true, 2); }, 4_000_000, 3);
  s.facts.end = s.talk.end;
  for (const input of [s.turn(2, 'counter', 1), s.receipt(3, s.ours.messageHash), s.turn(4, 'counter', 3)]) {
    assert.equal(await s.worker.stage(input), 'saved');
    await s.worker.status();
  }
  assert.deepEqual([s.facts.lifecycle.session.status, s.facts.lifecycle.wrongMessage.sequence], ['max-turns', 4]);
  assert.equal(s.facts.talk.stop, undefined);
  assert.equal(s.facts.lifecycle.draft, undefined);
  s.restart();
  await s.worker.status();
  assert.equal((await s.worker.goOn(rev(s))).ok, false);
  // Even with a stale or forged stop, nothing leaves and goOn/recordSubmission refuse.
  const baseStop = { reason: 'invalid-message', failure: 'invalid-message', sequence: 104, cutoff: s.time + 100_000, displaced: false };
  for (const stop of [
    baseStop,
    { reason: 'withdrawn', sequence: 104, cutoff: s.time + 100_000, displaced: false, authorized: true },
    { reason: 'channel-failure', failure: 'channel-failure', sequence: 104, cutoff: s.time + 100_000, displaced: false },
  ]) {
    s.facts.talk.stop = stop;
    s.facts.talk.paused = true;
    assert.equal((await s.worker.goOn(rev(s))).ok, false, stop.reason);
    s.facts.talk.paused = false;
    s.events.length = 0;
    await s.worker.run();
    assert.deepEqual(sent(s), [], stop.reason);
  }
});

test('goOn, authority and driver enforce unified owedStop checks', async t => {
  const abortOutbox = (reason, state = 'pending', sequence = 102, packetId = 'abort-id', channelId = 'unused') => ({
    packet: {
      packetVersion: '1', packetId, jobId, channelId, sender: 'b', recipient: 's', kind: 'turn',
      message: Buffer.from(JSON.stringify({
        type: 'abort', channelId, sequence, sender: 'b',
        body: { rfqBodyVersion: '1', reason }, signature: {},
      })).toString('base64url'),
    },
    state, attempts: 1, queuedAt: now, updatedAt: now,
  });
  const extraCases = [
    ['undefined cutoff', f => { delete f.talk.stop.cutoff; }],
    ['non-integer cutoff', f => { f.talk.stop.cutoff = f.talk.stop.cutoff + 0.5; }],
    ['expired own submission', f => {
      f.talk.boxes.prev = 'b';
      f.talk.submissions.push({ packetId: 'prev', firstSubmitted: now, boxHash: sha256Hex('b'), expired: true });
    }],
    ['rejected abort', f => {
      f.lifecycle.outbox.push(abortOutbox('channel-failure', 'rejected', f.talk.stop.sequence, 'rej-id', f.talk.channelId));
    }],
    ['wrong abort body reason', f => {
      f.lifecycle.outbox.push(abortOutbox('withdrawn', 'pending', f.talk.stop.sequence, 'bad-reason', f.talk.channelId));
    }],
    ['channel-failure on max-turns', f => { f.lifecycle.session.status = 'max-turns'; }],
  ];
  for (const [label, mutate] of extraCases) {
    const { s } = await realStopScenario(t, 'channel-failure', false);
    s.restart();
    await s.worker.status();
    mutate(s.facts);
    assert.equal((await s.worker.goOn(rev(s))).ok, false, label);
    assert.equal(s.facts.talk.paused, true, label);
  }
  // Missing wrongMessage for invalid-message refuses goOn.
  const noWrong = await realStopScenario(t, 'invalid-message', false);
  noWrong.s.restart();
  await noWrong.s.worker.status();
  delete noWrong.s.facts.lifecycle.wrongMessage;
  assert.equal((await noWrong.s.worker.goOn(rev(noWrong.s))).ok, false);
  // invalid-message does not gain authorized: true from goOn.
  const wrong = await realStopScenario(t, 'invalid-message', false);
  wrong.s.restart();
  await wrong.s.worker.status();
  delete wrong.s.facts.talk.stop.authorized;
  assert.equal((await wrong.s.worker.goOn(rev(wrong.s))).ok, true);
  assert.equal(wrong.s.facts.talk.stop.authorized, undefined);
  // channel-failure does not gain authorized: true from goOn.
  const cf = await realStopScenario(t, 'channel-failure', false);
  cf.s.restart();
  await cf.s.worker.status();
  delete cf.s.facts.talk.stop.authorized;
  assert.equal((await cf.s.worker.goOn(rev(cf.s))).ok, true);
  assert.equal(cf.s.facts.talk.stop.authorized, undefined);
  // A purchase stop cannot authorize a previously unapproved withdrawal. Only the person's own Stop carries
  // the personal mark, and negotiation-person.test.mjs covers it.
  const wd = await realStopScenario(t, 'withdrawn', false);
  wd.s.restart();
  await wd.s.worker.status();
  delete wd.s.facts.talk.stop.personal;
  wd.s.facts.talk.stop.authorized = false;
  wd.s.facts.stopped = false;
  assert.equal((await wd.s.worker.goOn(rev(wd.s))).ok, false);
  wd.s.facts.stopped = true;
  assert.equal((await wd.s.worker.goOn(rev(wd.s))).ok, false);
  assert.equal(wd.s.facts.talk.buyerStopped, true);
  assert.equal(wd.s.facts.talk.stop.authorized, false);
  wd.s.facts.stopped = false;
  wd.s.restart();
  await wd.s.worker.status();
  assert.equal((await wd.s.worker.goOn(rev(wd.s))).ok, false);
  assert.equal(wd.s.facts.talk.stop.authorized, false);
  // A fresh purchase can authorize its own withdrawal before the purchase stop.
  const { s: fresh } = await realStopScenario(t, 'withdrawn', false);
  assert.equal(fresh.facts.talk.stop.authorized, true);
  fresh.restart();
  await fresh.worker.status();
  assert.equal((await fresh.worker.goOn(rev(fresh))).ok, true);
  // authority refuses signing abort when stop.failure mismatches or outbox has mismatched/proven abort.
  const gateScene = await realStopScenario(t, 'invalid-message', false);
  await gateScene.s.worker.run();
  const gate = createNegotiationGate(gateScene.s.host);
  const abortDraft = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId: gateScene.s.talk.channelId, sequence: 102,
    sender: gateScene.s.talk.binding.buyer, sentAt: gateScene.s.time, type: 'abort',
    body: { rfqBodyVersion: '1', reason: 'invalid-message' },
  });
  gateScene.s.facts.lifecycle.draft = abortDraft.message;
  gateScene.s.facts.lifecycle.numberGiven = 102;
  gateScene.s.facts.talk.slots = [];
  gateScene.s.facts.talk.stop.failure = 'channel-failure';
  await assert.rejects(() => gate.signers(jobId, rev(gateScene.s), gateScene.s.facts.talk.stop).signChannelMessage(abortDraft),
    /Buyer signature unavailable/);
  gateScene.s.facts.talk.stop.failure = 'invalid-message';
  gateScene.s.facts.lifecycle.outbox = [abortOutbox('withdrawn', 'pending', 102, 'bad-abort', gateScene.s.talk.channelId)];
  await assert.rejects(() => gate.signers(jobId, rev(gateScene.s), gateScene.s.facts.talk.stop).signChannelMessage(abortDraft),
    /Buyer signature unavailable/);
  gateScene.s.facts.lifecycle.outbox = [abortOutbox('invalid-message', 'acknowledged', 102, 'ack-abort', gateScene.s.talk.channelId)];
  await assert.rejects(() => gate.signers(jobId, rev(gateScene.s), gateScene.s.facts.talk.stop).signChannelMessage(abortDraft),
    /Buyer signature unavailable/);
});

test('Table: owed-stop states agree across goOn, driver, authority and store after restart', async t => {
  const mkAbortDraft = (s, sequence) => buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId: s.talk.channelId, sequence,
    sender: s.talk.binding.buyer, sentAt: s.time, type: 'abort',
    body: { rfqBodyVersion: '1', reason: 'invalid-message' },
  });
  const mkOutboxAbort = (s, reason, sequence, state = 'pending', extra = {}) => {
    const msg = {
      canonicalChannelMessageVersion: '1', channelId: s.talk.channelId, sequence,
      sender: s.talk.binding.buyer, sentAt: s.time, type: 'abort',
      body: { rfqBodyVersion: '1', reason },
      signature: { signatureVersion: '1', signer: s.talk.binding.buyer, algorithm: 'ed25519', value: 'A'.repeat(86) },
      ...extra,
    };
    const base = {
      packetVersion: '1', jobId, channelId: s.talk.channelId,
      sender: s.talk.binding.buyer, recipient: s.talk.binding.seller, kind: 'turn',
      message: Buffer.from(canonicalize(msg)).toString('base64url'),
    };
    return { packet: { ...base, packetId: rfqLifecyclePacketId(base) }, state, attempts: 0, queuedAt: s.time, updatedAt: s.time };
  };
  const authorityAllows = async (s, draft, approval = s.facts.talk.stop) => {
    const savedTalk = structuredClone(s.facts.talk);
    const savedLife = structuredClone(s.facts.lifecycle);
    const gate = createNegotiationGate(s.host);
    try {
      await gate.signers(jobId, rev(s), approval).signChannelMessage(draft);
      return true;
    } catch {
      return false;
    } finally {
      s.facts.talk = savedTalk;
      s.facts.lifecycle = savedLife;
    }
  };
  const storeAllows = async (s, abortPkt) => {
    const savedTalk = structuredClone(s.facts.talk);
    const savedLife = structuredClone(s.facts.lifecycle);
    try {
      await s.host.withJobLock(jobId, async ({ talk }) => {
        const next = structuredClone(talk);
        next.paused = false;
        next.boxes[abortPkt.packetId] = 'sealed-' + abortPkt.packetId;
        next.slots = [{ id: ['turn', s.facts.talk.stop?.sequence ?? 102], kind: 'abort', channelId: talk.channelId }];
        next.revision = talk.revision + 1;
        await s.host.store.talk.compareAndSwap('buyer', jobId, talk.revision, next);
      });
      const res = await s.host.journal.recordSubmission(jobId, rev(s), abortPkt.packetId, s.facts.talk.stop?.cutoff ?? s.talk.end);
      return res.ok;
    } finally {
      s.facts.talk = savedTalk;
      s.facts.lifecycle = savedLife;
    }
  };
  const makeExcess = async (maxTurns, malformed) => {
    const s = await realCore(t, saved => {
      offered(saved);
      if (maxTurns === 3) saved.ours = saved.own(3, 'counter', true, 2);
    }, 4_000_000, maxTurns);
    s.facts.end = s.talk.end;
    const inputs = maxTurns === 2
      ? [s.turn(2, 'counter', 1), s.turn(3, 'offer')]
      : [s.turn(2, 'counter', 1), s.receipt(3, s.ours.messageHash), s.turn(4, 'counter', 3, malformed ? {} : undefined)];
    return { s, inputs, wrongSeq: maxTurns === 2 ? 3 : 4 };
  };

  // Rows 1 & 2: restart between saving wrong turn (malformed excess or aborted) and saving its abort draft.
  for (const kind of ['aborted', 'excess2', 'excess3']) {
    const s = kind === 'aborted' ? await wrongTurn(t, 'answer') : (await makeExcess(kind === 'excess2' ? 2 : 3, true)).s;
    const inputs = kind === 'aborted' ? [] : (kind === 'excess2'
      ? [s.turn(2, 'counter', 1), s.turn(3, 'offer')]
      : [s.turn(2, 'counter', 1), s.receipt(3, s.ours.messageHash), s.turn(4, 'counter', 3, {})]);
    const wrongSeq = kind === 'aborted' ? 2 : (kind === 'excess2' ? 3 : 4);
    if (kind === 'aborted') {
      s.interrupt = 'before lifecycle 2';
      await s.worker.status();
    } else {
      for (const input of inputs.slice(0, -1)) {
        assert.equal(await s.worker.stage(input), 'saved', kind);
        await s.worker.status();
      }
      assert.equal(await s.worker.stage(inputs.at(-1)), 'saved', kind);
      const origCas = s.host.store.lifecycle.compareAndSwap;
      let dropped = false;
      s.host.store.lifecycle.compareAndSwap = async (...args) => {
        const res = await origCas(...args);
        if (!dropped && args[3].wrongMessage && !args[3].draft) {
          dropped = true;
          throw new Error('interrupted');
        }
        return res;
      };
      await s.worker.status();
      assert.equal(dropped, true, kind);
      s.host.store.lifecycle.compareAndSwap = origCas;
    }
    assert.ok(s.facts.lifecycle.wrongMessage, kind);
    assert.equal(s.facts.lifecycle.draft, undefined, kind);
    delete s.facts.talk.stop;
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.stop.reason, 'invalid-message', kind);
    assert.equal(s.facts.talk.stop.sequence, wrongSeq + 100, kind);
    assert.equal((await s.worker.goOn(rev(s))).ok, true, kind + ' goOn');
    let abortPkt;
    const origPub = s.wire.publish;
    s.wire.publish = async packet => {
      abortPkt = structuredClone(packet);
      await s.host.withJobLock(jobId, async ({ talk }) => {
        const next = structuredClone(talk);
        next.boxes[packet.packetId] = 'sealed-' + packet.packetId;
        next.revision = talk.revision + 1;
        await s.host.store.talk.compareAndSwap('buyer', jobId, talk.revision, next);
      });
      assert.equal((await s.host.journal.recordSubmission(jobId, rev(s), packet.packetId, s.facts.talk.stop.cutoff)).ok, true, kind + ' store');
      return origPub(packet);
    };
    s.events.length = 0;
    await s.worker.run();
    assert.ok(abortPkt, kind + ' sent');
    assert.deepEqual(sent(s), ['sign abort', 'send ' + (wrongSeq + 100)], kind + ' single sign');
  }

  // Rows 3, 4 & 5: legal excess turn owes no stop even with a matching forged draft or outbox abort.
  for (const mode of ['none', 'draft', 'outbox']) {
    const { s, inputs, wrongSeq } = await makeExcess(3, false);
    for (const input of inputs) {
      assert.equal(await s.worker.stage(input), 'saved', mode);
      await s.worker.status();
    }
    const stopSeq = wrongSeq + 100;
    const forgedDraft = mkAbortDraft(s, stopSeq);
    const forgedOutbox = mkOutboxAbort(s, 'invalid-message', stopSeq, 'pending');
    if (mode === 'draft') s.facts.lifecycle.draft = forgedDraft.message;
    if (mode === 'outbox') s.facts.lifecycle.outbox.push(forgedOutbox);
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.stop, undefined, mode + ' settle writes no stop');
    s.facts.talk.stop = { reason: 'invalid-message', failure: 'invalid-message', sequence: stopSeq, cutoff: s.time + 100_000, displaced: false };
    s.facts.talk.paused = true;
    assert.equal((await s.worker.goOn(rev(s))).ok, false, mode + ' goOn');
    assert.equal(await authorityAllows(s, forgedDraft), false, mode + ' authority');
    s.facts.lifecycle.outbox = mode === 'outbox' ? s.facts.lifecycle.outbox : [...s.facts.lifecycle.outbox, forgedOutbox];
    assert.equal(await storeAllows(s, forgedOutbox.packet), false, mode + ' store');
    s.facts.talk.paused = false;
    s.events.length = 0;
    await s.worker.run();
    assert.deepEqual(sent(s), [], mode + ' driver');
  }

  // Row 6: draft.sequence > talk.stop.sequence advances talk.stop.sequence before comparison (aborted & max-turns).
  for (const kind of ['aborted', 'max-turns']) {
    const s = kind === 'aborted' ? await wrongTurn(t, 'answer') : (await makeExcess(2, true)).s;
    const inputs = kind === 'aborted' ? [] : [s.turn(2, 'counter', 1), s.turn(3, 'offer')];
    const wrongSeq = kind === 'aborted' ? 2 : 3;
    const oldSeq = wrongSeq + 100;
    const highSeq = oldSeq + 3;
    for (const input of inputs) {
      assert.equal(await s.worker.stage(input), 'saved', kind);
      await s.worker.status();
    }
    if (kind === 'aborted') await s.worker.status();
    assert.equal(s.facts.talk.stop.sequence, oldSeq, kind);
    const highDraft = mkAbortDraft(s, highSeq);
    s.facts.lifecycle.draft = highDraft.message;
    s.facts.lifecycle.numberGiven = highSeq;
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.stop.sequence, highSeq, kind + ' bumped by settle');
    assert.equal((await s.worker.goOn(rev(s))).ok, true, kind + ' goOn');
    assert.equal(await authorityAllows(s, highDraft), true, kind + ' authority');
    s.events.length = 0;
    await s.worker.run();
    assert.deepEqual(sent(s), ['sign abort', 'send ' + highSeq], kind + ' single sign');
  }

  // Row 7: stop sequence never moves with a slot, a sent abort, or downward.
  for (const guard of ['slot', 'sent', 'downward']) {
    const s = await wrongTurn(t, 'answer');
    await s.worker.status();
    const oldSeq = s.facts.talk.stop.sequence;
    const draftSeq = guard === 'downward' ? oldSeq - 1 : oldSeq + 3;
    const draft = mkAbortDraft(s, draftSeq);
    s.facts.lifecycle.draft = draft.message;
    s.facts.lifecycle.numberGiven = Math.max(oldSeq, draftSeq);
    if (guard === 'slot') s.facts.talk.slots = [{ id: ['turn', oldSeq], kind: 'abort', channelId: s.talk.channelId }];
    if (guard === 'sent') s.facts.lifecycle.outbox.push(mkOutboxAbort(s, 'invalid-message', oldSeq, 'pending'));
    if (guard === 'downward') s.facts.talk.stop.sequence = oldSeq + 3;
    const expectedSeq = s.facts.talk.stop.sequence;
    s.restart();
    await s.worker.status();
    assert.equal(s.facts.talk.stop.sequence, expectedSeq, guard + ' unchanged');
    assert.equal((await s.worker.goOn(rev(s))).ok, false, guard + ' goOn');
    assert.equal(await authorityAllows(s, draft), false, guard + ' authority');
    s.facts.talk.paused = false;
    s.events.length = 0;
    await s.worker.run();
    assert.deepEqual(sent(s), [], guard + ' driver');
  }

  // Row 8: crossing wrong turn, malformed excess and legal excess displace prior withdrawn/channel-failure stop without a second stop.
  for (const priorReason of ['withdrawn', 'channel-failure']) {
    for (const incoming of ['crossing', 'malformed-excess', 'legal-excess']) {
      const s = await realCore(t, offered, 4_000_000, 2);
      s.facts.end = s.talk.end;
      s.facts.talk.stop = {
        reason: priorReason, sequence: 101, cutoff: s.time + 100_000, displaced: false,
        ...(priorReason === 'withdrawn' ? { authorized: true } : { failure: priorReason }),
      };
      if (incoming === 'crossing') {
        assert.equal(await s.worker.stage(s.turn(2, 'offer')), 'saved');
      } else {
        assert.equal(await s.worker.stage(s.turn(2, 'counter', 1)), 'saved');
        await s.worker.status();
        assert.equal(await s.worker.stage(s.turn(3, incoming === 'malformed-excess' ? 'offer' : 'counter', incoming === 'malformed-excess' ? undefined : 2)), 'saved');
      }
      await s.worker.status();
      const label = priorReason + '/' + incoming;
      assert.equal(s.facts.talk.stop.reason, priorReason, label + ' no second stop');
      assert.equal(s.facts.talk.stop.displaced, true, label + ' displaced');
      // Even if displaced were artificially cleared, all four callers refuse on ended session.
      s.facts.talk.stop.displaced = false;
      const priorDraft = buildNegotiationMessage({
        canonicalChannelMessageVersion: '1', channelId: s.talk.channelId, sequence: 101,
        sender: s.talk.binding.buyer, sentAt: s.time, type: 'abort',
        body: { rfqBodyVersion: '1', reason: priorReason },
      });
      const priorOutbox = mkOutboxAbort(s, priorReason, 101, 'pending');
      s.facts.lifecycle.draft = priorDraft.message;
      s.facts.lifecycle.numberGiven = 101;
      s.facts.talk.paused = true;
      assert.equal((await s.worker.goOn(rev(s))).ok, false, label + ' goOn');
      assert.equal(await authorityAllows(s, priorDraft), false, label + ' authority');
      s.facts.lifecycle.outbox.push(priorOutbox);
      assert.equal(await storeAllows(s, priorOutbox.packet), false, label + ' store');
      s.facts.talk.paused = false;
      s.events.length = 0;
      await s.worker.run();
      assert.deepEqual(sent(s), [], label + ' driver');
    }
  }

  // Crafted outbox abort keys cannot overwrite entry.state/packet, and authority refuses non-owed invalid-message.
  const crafted = await realStopScenario(t, 'invalid-message', false);
  await crafted.s.worker.status();
  const craftedDraft = mkAbortDraft(crafted.s, 102);
  crafted.s.facts.lifecycle.draft = craftedDraft.message;
  crafted.s.facts.lifecycle.numberGiven = 102;
  crafted.s.facts.talk.slots = [];
  crafted.s.facts.talk.paused = false;
  // Sanity: without the acknowledged abort, authority allows signing.
  assert.equal(await authorityAllows(crafted.s, craftedDraft), true, 'owed invalid-message allowed');
  const offerOnly = crafted.s.facts.lifecycle.outbox.filter(entry => entry.state === 'acknowledged');
  crafted.s.facts.lifecycle.outbox = [
    ...offerOnly,
    mkOutboxAbort(crafted.s, 'invalid-message', 102, 'rejected', { state: 'pending', packet: { packetId: 'fake' } }),
  ];
  assert.equal(await authorityAllows(crafted.s, craftedDraft), false, 'crafted state/packet keys ignored');
  // Non-owed invalid-message: status open with no wrongMessage and no abort in outbox.
  crafted.s.facts.lifecycle.outbox = offerOnly;
  delete crafted.s.facts.lifecycle.wrongMessage;
  delete crafted.s.facts.lifecycle.session.terminalReason;
  crafted.s.facts.lifecycle.session.status = 'open';
  crafted.s.facts.lifecycle.session.lastSequence = 1;
  crafted.s.facts.lifecycle.session.turnCount = 1;
  crafted.s.facts.lifecycle.session.expectedSender = crafted.s.talk.binding.seller;
  crafted.s.facts.lifecycle.session.standingProposal = {
    rfqProposalVersion: '1', price: { amount: '8', currency: 'DEM' }, sequence: 1, proposer: crafted.s.talk.binding.buyer,
  };
  crafted.s.facts.lifecycle.draft = mkAbortDraft(crafted.s, 102).message;
  assert.equal(await authorityAllows(crafted.s, mkAbortDraft(crafted.s, 102)), false, 'authority refuses non-owed invalid-message');
});
