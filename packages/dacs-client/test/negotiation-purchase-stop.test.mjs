import assert from 'node:assert/strict';
import test from 'node:test';
import { suggest, answer } from '../src/dacs/negotiation-answer.mjs';
import { createNegotiationGate } from '../src/dacs/negotiation-gate.mjs';
import { jobId, hash } from './helpers/negotiation-gate.mjs';
import { machine } from './helpers/negotiation-peer.mjs';

const revision = s => ({ talk: s.facts.talk.revision, lifecycle: s.facts.lifecycle.revision });

test('Each buyer job entry saves the purchase Stop before work and keeps it across restart', async () => {
  const calls = {
    withdraw: s => s.worker.stop(),
    run: s => s.worker.run(),
    status: s => s.worker.status(),
    wait: s => s.worker.wait(),
    stage: s => s.worker.stage(s.turn(2)),
    goOn: s => s.worker.goOn(revision(s)),
    approveAgreement: s => s.worker.approveAgreement(revision(s), hash('plan')),
    talkAllowed: s => createNegotiationGate(s.host).talkAllowed(jobId),
    sign: s => createNegotiationGate(s.host).mayBuyerSign(jobId, revision(s), 'offer', new Uint8Array([1]), null),
    suggest: s => suggest(s.host, jobId, revision(s), { action: 'accept' }),
    answer: s => answer({ ...s.host, client: { sendOffer() {}, sendCounter() {}, sendAccept() {}, sendReject() {} } }, jobId),
    start: s => s.host.journal.start(s.talk),
    checkpoint: s => s.host.journal.checkpoint(jobId),
    reserveChannel: s => s.host.journal.reserveChannel(jobId, revision(s), s.talk.channelId),
    recordSubmission: s => s.host.journal.recordSubmission(jobId, revision(s), hash('turn'), s.talk.end),
  };
  for (const [name, enter] of Object.entries(calls)) {
    const s = await machine();
    const writes = [];
    const swap = s.host.store.talk.compareAndSwap;
    s.host.store.talk.compareAndSwap = (role, id, rev, next) => {
      writes.push(next.buyerStopped === true && next.paused === true);
      return swap(role, id, rev, next);
    };
    s.restart();
    s.facts.stopped = true;
    await enter(s);
    assert.equal(writes[0], true, name);
    assert.equal(s.facts.talk.buyerStopped, true, name);
    s.facts.stopped = false;
    s.restart();
    await s.worker.status();
    assert.equal((await s.worker.goOn(revision(s))).ok, false, name);
    await s.worker.run();
    assert.equal(s.facts.talk.paused, true, name);
    assert.deepEqual(s.events.filter(e => /^(relay|sign|send|retry|receipt)/.test(e)), [], name);
  }
});

test('Purchase Stop persists alongside automatic, displaced and unapproved stops', async () => {
  for (const [reason, displaced, authorized] of [['invalid-message', false, true], ['withdrawn', true, true], ['withdrawn', false, false]]) {
    const s = await machine();
    s.talk.stop = { reason, displaced, authorized, sequence: 101, cutoff: s.talk.end };
    s.facts.stopped = true;
    await s.worker.stop();
    s.facts.stopped = false;
    s.restart();
    assert.equal(s.facts.talk.buyerStopped, true);
    assert.equal(s.facts.talk.paused, true);
    assert.equal((await s.worker.goOn(revision(s))).ok, false);
  }
});

test('Personal withdrawal preserves a held stop, draft or prior end', async () => {
  for (const field of ['heldAbort', 'abortDraft', 'ended', 'heldPeerAbort']) {
    const s = await machine();
    s.talk[field] = { reason: 'invalid-message' };
    const prior = structuredClone(s.facts.talk);
    await s.worker.stop();
    assert.deepEqual(s.facts.talk, prior);
  }
});

test('An abort draft holds signing, negotiation and resume', async () => {
  const s = await machine();
  s.talk.abortDraft = { reason: 'invalid-message' };
  const gate = createNegotiationGate(s.host);
  assert.equal((await gate.talkAllowed(jobId)).ok, false);
  assert.equal((await s.worker.goOn(revision(s))).ok, false);
  await s.worker.run();
  assert.deepEqual(s.events.filter(e => /^(relay|sign|send|retry)/.test(e)), []);
});

test('A receipt collision and its end survive restart together at the saved check time', async () => {
  for (const delay of [0, 1, null]) {
    const s = await machine();
    s.own();
    const limit = s.time + s.talk.timeoutMs;
    assert.equal(await s.worker.stage(s.receipt(1, hash('different'))), 'saved');
    const row = s.facts.talk.incoming[0];
    row.verifiedAt = delay === null ? null : limit + delay;
    s.time = limit + 2;
    const swap = s.host.store.talk.compareAndSwap;
    let interrupted = false;
    s.host.store.talk.compareAndSwap = async (...args) => {
      const result = await swap(...args);
      if (result.record.terminalCause && !interrupted) {
        interrupted = true;
        throw new Error('interrupted after write');
      }
      return result;
    };
    await s.worker.status().catch(() => null);
    s.restart();
    await s.worker.run();
    assert.equal(interrupted, true);
    assert.equal(s.facts.talk.terminalCause, delay === 0 ? 'channel-failure' : 'timeout');
    assert.equal(s.facts.talk.incoming[0].conflict.code, 'negotiation.number_conflict');
    assert.deepEqual(s.events.filter(e => /^(sign|send|retry)/.test(e)), []);
  }
});

for (const timing of ['late', 'undated']) {
  test(`A timely offer proof precedes the ${timing} conflicting stop receipt`, async () => {
    const s = await machine();
    const offer = s.own();
    const stop = s.own(101, 'abort');
    const cutoff = s.time + s.talk.timeoutMs;
    s.talk.stop = { reason: 'withdrawn', authorized: true, sequence: 101, displaced: false, cutoff };
    s.time += 500;
    assert.equal(await s.worker.stage(s.receipt(1, offer.messageHash)), 'saved');
    s.time = cutoff + 1;
    const other = hash('different');
    assert.equal(await s.worker.stage(s.receipt(101, other)), 'saved');
    if (timing === 'undated') s.facts.talk.incoming[1].verifiedAt = null;
    s.restart();
    await s.worker.status();
    const { talk, lifecycle } = s.facts;
    assert.deepEqual(lifecycle.transcript.map(row => row.sequence), [1]);
    assert.deepEqual(s.events.filter(event => event.startsWith('confirm')), ['confirm 1']);
    assert.equal(talk.terminalCause, 'timeout');
    assert.equal(talk.stop.displaced, true);
    assert.equal(talk.incoming[1].messageHash, other);
    assert.equal(talk.incoming[1].conflict.code, 'negotiation.number_conflict');
    assert.equal(talk.incoming[1].conflict.other.messageHash, stop.messageHash);
  });
}
