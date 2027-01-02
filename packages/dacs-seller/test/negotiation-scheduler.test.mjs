import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/kit-guard-fixture.mjs';
import { withinWindow } from '../src/dacs/negotiation/clock.mjs';

const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
const { createTalkScheduler } = await import('../src/dacs/negotiation/scheduler.mjs');
const { A, B, T, envelope, turn, world } = await import('./helpers/negotiation-scheduler.mjs');

const late = 'negotiation.turn_late';
const ids = state => state.sends.map(({ id }) => id);

test('missing facilities, invalid clocks and uncertain writes hold the job before sending', async () => {
  const w = world();
  w.queue('counter');
  const options = { ...w.options, signal: new AbortController().signal, startWall: A };
  for (const name of ['deadlineOf', 'talk', 'readLocked', 'applySavedProof', 'attempt', 'withSubmission']) {
    assert.equal(createTalkScheduler({ ...options, [name]: undefined }).code, 'runtime');
  }
  assert.equal((await w.start({ elapsed: () => Number.MAX_SAFE_INTEGER }).retry()).code, 'invalid');
  const missing = saved => ({ ...w.options.readLocked(saved), firstSubmitted: undefined });
  assert.equal((await w.start({ readLocked: missing }).retry()).code, 'runtime');
  const talk = { ...w.options.talk, compareAndSwap: () => ({ status: 'unavailable', reason: 'busy' }) };
  assert.equal((await w.start({ talk }).retry()).code, 'store');
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.sends, []);
});

test('scheduler methods check the kit guard before touching the job and again before dispatch', async t => {
  const w = world();
  w.queue('counter', A, A);
  w.wall++;
  let locks = 0;
  const job = w.start({ withJob: async (id, run) => {
    locks++;
    const result = await run();
    if (result.value?.send) setGuard('off');
    return result;
  } });
  t.after(() => setGuard('testnet-tp1'));
  setGuard('off');
  assert.equal((await job.check()).code, 'kit_operation_guard_off');
  assert.equal((await job.retry()).code, 'kit_operation_guard_off');
  assert.equal(locks, 0);
  setGuard('testnet-tp1');
  assert.equal((await job.check()).ok, true);
  assert.equal((await job.retry()).code, 'kit_operation_guard_off');
  assert.deepEqual(ids(w), []);
  setGuard('testnet-tp1');
  await w.start().retry();
  assert.deepEqual(ids(w), ['p2']);
});

test('missing clock, job, waiting numbers or attempt outcome holds the round', async () => {
  const w = world();
  const options = { ...w.options, signal: new AbortController().signal, startWall: A };
  assert.equal(createTalkScheduler({ ...options, jobId: 1 }).code, 'runtime');
  assert.equal(createTalkScheduler({ ...options, startWall: undefined }).code, 'runtime');
  assert.equal(createTalkScheduler({ ...options, startWall: -1 }).code, 'invalid');
  const readLocked = saved => ({ ...w.options.readLocked(saved), waiting: null });
  assert.equal((await w.start({ readLocked }).check()).code, 'runtime');
  w.queue('counter', A, A);
  w.queue('abort');
  for (const outcome of [null, undefined]) {
    const attempt = packet => { w.sends.push({ id: packet.packetId }); return outcome; };
    assert.equal((await w.start({ attempt }).retry()).code, 'runtime');
  }
  assert.deepEqual(ids(w), ['p2', 'p2']);
});

test('a scheduler requires a nonblank job name', () => {
  const w = world();
  const signal = new AbortController().signal;
  assert.equal(createTalkScheduler({ ...w.options, jobId: '  ', signal, startWall: A }).code, 'runtime');
});

test('waiting numbers must be positive safe integers before a reply can confirm a turn', async () => {
  for (const number of [NaN, '3', 0, -1, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    const w = world();
    w.queue('counter', A, A);
    w.reply(turn(4, 'counter', 2), A);
    const readLocked = saved => ({ ...w.options.readLocked(saved), waiting: [number, 4] });
    assert.equal((await w.start({ readLocked }).retry()).code, 'invalid');
    assert.deepEqual(w.events, []);
    assert.deepEqual(ids(w), []);
  }
});

test('a held peer abort needs a valid sequence before either stop can apply', async () => {
  const w = world();
  w.queue('abort', A, A);
  w.receipt('p102', A);
  w.saved.heldAbort = turn(0, 'abort');
  assert.equal((await w.start().check()).code, 'invalid');
  assert.deepEqual(w.events, []);
});

test('silent waits wake just after equality and cancel a blocked signer despite wall rollback', async () => {
  for (const phase of ['opening', 'first', 'answer', 'accept', 'review', 'request']) {
    const w = world();
    let end = A + T;
    if (phase === 'opening') {
      w.record = null;
      w.saved.issuedAt = A;
      w.saved.entry = { expiresAt: end };
    }
    if (phase === 'answer') { w.record.session.awaitingSince = A + 1000; end += 1000; }
    if (phase === 'accept') w.record.session.status = 'accepted';
    if (phase === 'review') {
      w.record.session.status = 'accepted';
      w.record.agreementProposal = { arrivedAt: A + 280_000 };
      end = A + 580_000;
    }
    if (phase === 'request') {
      w.saved.closedAt = A;
      end = B + 21 * 60_000;
    }
    const job = w.start();
    await job.check();
    w.wall -= 10;
    for (const delta of [-1, 0]) {
      w.elapsed = end - A + delta;
      const { value } = await job.check();
      assert.equal(value.now, end + delta);
      assert.equal(value.inputOpen, phase !== 'request' && delta < 0);
      if (phase === 'request') assert.equal(withinWindow(value, 'complete'), false);
      assert.equal(w.wake.delay, 1 - delta);
    }
    let release;
    const signer = new Promise(resolve => { release = resolve; }).then(() => !job.signal.aborted);
    w.elapsed++;
    await w.wake.fn();
    release();
    assert.equal(await signer, false);
    assert.equal(w.saved.terminalCause, phase === 'request' ? 'late' : 'timeout');
    assert.equal(w.saved.actor, undefined);
    assert.equal(w.wake, null);
    assert.deepEqual(w.errors, []);
    w.wall = A;
    assert.equal((await w.start().check()).ok, false);
  }
});

test('complete requires closure and ends at the talk limit even while a request can still arrive', async () => {
  const w = world();
  w.record.session.status = 'accepted';
  w.record.agreementProposal = { arrivedAt: A };
  const job = w.start();
  assert.equal(withinWindow((await job.check()).value, 'complete'), false);
  w.saved.closedAt = A;
  for (const delta of [-1, 0, 1]) {
    w.wall = B + delta;
    const { value } = await w.start().check();
    assert.equal(withinWindow(value, 'complete'), delta <= 0);
    assert.equal(value.until, B + 21 * 60_000);
    assert.equal(value.inputOpen, false);
  }
});

test('the accept wait stays open through a timely dated proposal and a tie gives timeout', async () => {
  for (const proposal of [false, true]) {
    for (const delta of [-1, 0, 1]) {
      const w = world();
      w.record.session.status = 'accepted';
      const F = B - T - 30_000;
      w.record.session.awaitingSince = F;
      w.wall = F + 1;
      const job = w.start();
      const { value } = await job.check();
      assert.ok(withinWindow(value, 'propose', F));
      assert.ok(withinWindow(value, 'accept', F));
      w.record.session.awaitingSince = B - T + delta;
      if (proposal) w.record.agreementProposal = { arrivedAt: B - T + delta };
      w.wall = B + Math.min(delta, 0);
      assert.ok((await job.check()).ok);
      w.wall++;
      await w.wake.fn();
      assert.equal(w.saved.terminalCause, delta > 0 ? 'late' : 'timeout');
    }
  }
  for (const field of ['purchase', 'work']) {
    const w = world();
    w.saved.closedAt = A;
    w.wall = B + 22 * 60_000;
    if (field === 'purchase') w.saved.purchase = { jobId: 'talk', operationId: 'op', agreementHash: 'ag' };
    else w.work = true;
    assert.equal((await w.start().check()).ok, false);
    assert.equal(w.saved.terminalCause, undefined);
  }
});

test('each answer, accept and stop uses the later queue or wait start until first submission', async () => {
  for (const type of ['counter', 'accept', 'abort']) {
    for (const later of ['queue', 'wait']) {
      const w = world();
      const queued = A + (later === 'queue' ? 100 : 0);
      const packet = w.queue(type, queued);
      w.record.session.awaitingSince = A + (later === 'wait' ? 100 : 0);
      const first = A + T + 100;
      w.wall = first - 1;
      const job = w.start();
      assert.equal((await job.check()).value.until, first);
      w.wall++;
      await job.retry();
      assert.equal(w.sends[0].submitted, first);
      w.wall = first + T - 1;
      await job.retry();
      w.wall++;
      await w.start().retry();
      assert.deepEqual(w.sends.map(s => s.submitted), [first, first, first]);
      assert.ok(w.sends.every(s => s.bytes === packet.message));
      w.wall++;
      assert.equal((await w.scheduler.retry()).code, late);
      assert.equal(w.sends.length, 3);
      assert.equal(w.saved.terminalCause, 'timeout');
    }
  }
});

test('receipt verification at the packet limit counts before expiry and starts a fresh local wait', async () => {
  for (const type of ['counter', 'accept', 'abort']) {
    for (const delta of [-1, 0, 1]) {
      const w = world();
      const at = A + 2000;
      const packet = w.queue(type, A + 10, at);
      w.saved.observedAt = at + 10;
      w.receipt(packet.packetId, at + T + delta);
      w.wall = at + T + 80;
      const result = await w.start().check();
      if (delta <= 0) {
        assert.equal(w.record.outbox[0].state, 'acknowledged');
        assert.equal(w.events[0], 'confirm ' + packet.packetId);
        if (type !== 'abort') assert.equal(result.value.until, w.wall + T);
        assert.equal(w.saved.terminalCause, undefined);
      } else {
        assert.equal(result.code, late);
        assert.equal(w.saved.terminalCause, 'timeout');
        assert.equal(w.record.outbox[0].state, 'indeterminate');
      }
    }
  }
});

test('only a timely first passing explicit reply can confirm jointly with a malformed turn', async () => {
  for (const kind of ['equal', 'late', 'reread', 'unrelated', 'refused']) {
    const w = world();
    w.queue('counter', A, A + 50);
    const reply = turn(3, 'wrong', kind === 'unrelated' ? 1 : 2);
    if (kind === 'reread') w.reply(reply, A + 100, 'indeterminate');
    w.reply(reply, A + T + (kind === 'late' ? 51 : 50));
    w.refuseReply = kind === 'refused';
    w.wall = A + T + 80;
    await w.start().check();
    assert.equal(w.events.includes('receive 3'), kind === 'equal');
    assert.equal(w.saved.terminalCause, kind === 'equal' ? undefined : 'timeout');
  }
});

test('a saved reply across another number confirms alone and a reject waits behind accept', async () => {
  const w = world();
  w.queue('counter', A, A);
  w.reply(turn(4, 'counter', 2), A + T);
  w.saved.staged.push(turn(3, 'counter'));
  w.wall = A + T + 1;
  const job = w.start();
  for (const number of [3, 4]) {
    const { value } = await job.check();
    assert.equal(value.next, number);
    await w.options.receive(w.saved.staged.find(packet => envelope(packet).sequence === number));
  }
  assert.deepEqual(w.events, ['confirm p2', 'talk', 'receive 3', 'receive 4']);
  const held = world();
  held.queue('accept', A, A);
  held.saved.staged.push(turn(3, 'reject'));
  assert.equal((await held.start().check()).value.next, null);
  held.receipt('p2', A + T);
  held.wall = A + T;
  assert.equal((await held.scheduler.check()).value.next, 3);
});

test('a pending own stop between a turn and its reply requires separate confirmation', async () => {
  const w = world();
  w.queue('counter', A, A);
  w.queue('abort', A, A);
  w.reply(turn(103, 'counter', 2), A);
  const { value } = await w.start().check();
  assert.deepEqual(w.events, ['confirm p2']);
  assert.deepEqual(value.round, [102]);
  assert.equal(value.next, null);
});

test('proof replay reloads a conflict and holds a rejection without credit or expiry', async () => {
  for (const method of ['receive', 'applySavedProof']) {
    for (const status of ['conflict', 'rejected']) {
      const w = world();
      w.queue('counter', A, A);
      if (method === 'receive') w.reply(turn(3, 'counter', 2), A + T);
      else w.receipt('p2', A + T);
      w.wall += T + 1;
      let calls = 0;
      const replay = (...args) => ++calls === 1 ? { status } : w.options[method](...args);
      const result = await w.start({ [method]: replay }).check();
      if (status === 'conflict') {
        assert.equal(result.ok, true);
        assert.equal(w.record.outbox[0].state, 'acknowledged');
      } else {
        assert.equal(result.code, 'proof');
        assert.equal(w.record.outbox[0].state, 'indeterminate');
      }
      assert.equal(w.saved.terminalCause, undefined);
    }
  }
});

test('a staged proposal retains first arrival before and after acceptance proof and restart', async () => {
  for (const bound of ['confirmation', 'arrival', 'session']) {
    const w = world();
    const start = bound === 'session' ? B - 1000 : A;
    const arrival = start + (bound === 'confirmation' ? 200 : 10);
    const submitted = start + 100;
    w.queue('accept', start, submitted);
    w.saved.proposalId = 'proposal';
    w.saved.arrivals = {};
    w.wall = start + 300;
    assert.equal((await w.start().check()).code, 'indeterminate');
    w.saved.arrivals.proposal = arrival;
    assert.equal((await w.start().check()).value.until, Math.min(B, submitted + T, arrival + T));
    w.receipt('p2', w.wall);
    assert.equal((await w.start().check()).value.until, Math.min(B, arrival + T));
    w.record.agreementProposal = { arrivedAt: arrival };
    delete w.saved.arrivals;
    w.wall = Math.min(B, arrival + T);
    assert.ok((await w.start().check()).ok);
    w.wall++;
    await w.wake.fn();
    assert.equal(w.saved.terminalCause, bound === 'session' ? 'late' : 'timeout');
  }
});

test('each round retries the lowest message before the stop even on an uncertain answer', async () => {
  for (const result of ['ready', 'indeterminate', 'rejected', 'conflict', 'expiry', 'draft', 'denied']) {
    const w = world();
    if (result === 'draft') w.record.draft = envelope(turn(102, 'abort', undefined, 'withdrawn'));
    else w.queue('abort', A);
    w.queue('counter', A, A);
    if (result === 'denied') w.denied = 'p2';
    w.send = id => {
      if (result === 'expiry') w.wall = A + T + 1;
      if (id === 'p2' && result === 'ready') return { status: result, record: w.record };
      const status = ['rejected', 'conflict'].includes(result) ? result : 'indeterminate';
      return { status, reason: id };
    };
    const round = await w.start().retry();
    if (result === 'denied') assert.deepEqual(ids(w), []);
    else if (['rejected', 'conflict', 'expiry'].includes(result)) assert.deepEqual(ids(w), ['p2']);
    else {
      assert.deepEqual(ids(w), ['p2', result === 'draft' ? 'draft' : 'p102']);
      assert.equal(round.value.reason, result === 'ready' ? 'p102' : 'p2');
      await w.start().retry();
      assert.deepEqual(ids(w).slice(2), ids(w).slice(0, 2));
    }
  }
});

test('each stop keeps its own limit and an invalid message retains the wait before the stop', async () => {
  for (const kind of ['ordinary', 'draft', 'queued', 'sent']) {
    const w = world();
    w.queue('counter', A, A + 10);
    if (kind === 'ordinary') {
      w.queue('abort', A + 50, A + 100);
      w.wall = A + T + 11;
      await w.start().retry();
      assert.equal(w.saved.terminalCause, 'timeout');
      assert.deepEqual(ids(w), []);
      continue;
    }
    w.wall = A + 200;
    w.receipt('p2', w.wall);
    const beforeStop = await w.start().check();
    w.saved.preStopDeadline = beforeStop.value.until;
    assert.equal(w.saved.preStopDeadline, w.wall + T);
    w.record.wrongMessage = { sequence: 3, messageHash: 'wrong', message: 'eg', packetId: 'p3' };
    w.record.session.status = 'aborted';
    if (kind === 'draft') w.record.draft = envelope(turn(102, 'abort', undefined, 'invalid-message'));
    else w.queue('abort', w.wall + 10, kind === 'sent' ? w.wall + 30 : null, 'invalid-message');
    w.wall += T;
    assert.equal((await w.start().check()).value.until, w.wall);
    await w.scheduler.retry();
    assert.equal(w.sends.length, 1);
    w.wall++;
    if (kind !== 'draft') w.receipt('p102', w.wall);
    assert.equal((await w.start().retry()).code, late);
    assert.equal(w.sends.length, 1);
  }
});

test('a finished invalid message stop keeps the recorded ending through the saved cutoff', async () => {
  for (const state of ['acknowledged', 'rejected', 'exhausted']) {
    const w = world();
    w.record.wrongMessage = { sequence: 3, messageHash: 'wrong', message: 'eg', packetId: 'p3' };
    w.record.session.status = 'aborted';
    w.saved.preStopDeadline = A + T;
    if (state === 'exhausted') w.record.numberGiven = Number.MAX_SAFE_INTEGER;
    else {
      w.queue('abort', A, A, 'invalid-message');
      w.record.outbox[0].state = state;
    }
    w.wall += T + 1;
    assert.equal((await w.start().check()).code, 'changed');
    assert.equal(w.saved.terminalCause, undefined);
    assert.equal(w.wake, null);
  }
});

test('a finished wrong turn keeps a later peer abort as evidence only', async () => {
  const w = world();
  w.record.wrongMessage = { sequence: 3, messageHash: 'wrong', message: 'eg', packetId: 'p3' };
  w.record.session.status = 'aborted';
  w.record.numberGiven = Number.MAX_SAFE_INTEGER;
  w.saved.preStopDeadline = A + T;
  const peer = turn(103, 'abort');
  w.hold(peer);
  w.saved.staged.push(peer);
  assert.equal((await w.start().check()).code, 'changed');
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.saved.staged, [peer]);
  assert.deepEqual(w.record.transcript, []);
});

test('a held peer abort rejects an unsent turn before retry, expiry or restart rollback', async () => {
  for (const offset of [0, T + 1, -1]) {
    const w = world();
    w.queue('counter');
    const abort = turn(3, 'abort', 2, 'withdrawn');
    w.hold(abort);
    w.saved.staged.push(abort);
    w.wall += offset;
    const job = w.start();
    const result = await (offset ? job.check() : job.retry());
    assert.equal(w.record.outbox[0].state, 'rejected');
    assert.equal(result.code, 'changed');
    assert.deepEqual(w.record.transcript, [abort]);
    assert.equal(w.record.session.status, 'aborted');
    assert.equal(w.saved.terminalCause, undefined);
    assert.equal(w.saved.submissions.p2, undefined);
    assert.deepEqual(ids(w), []);
  }
});

test('a held peer abort allows only the identical submitted turn until its proof arrives', async () => {
  for (const kind of ['queued', 'draft']) {
    const w = world();
    const lower = w.queue('counter', A, A);
    if (kind === 'queued') w.queue('abort');
    else w.record.draft = envelope(turn(102, 'abort', undefined, 'withdrawn'));
    w.hold(turn(3, 'abort'));
    const job = w.start();
    const { value } = await job.check();
    assert.deepEqual(value.round, [2]);
    assert.equal(value.inputOpen, false);
    assert.deepEqual((await job.retry()).value, { status: 'indeterminate', reason: 'p2' });
    assert.deepEqual(ids(w), ['p2']);
    assert.equal(w.sends[0].bytes, lower.message);
    w.receipt('p2', A);
    await job.check();
    assert.deepEqual(w.events, ['confirm p2', 'receive 3']);
  }
});

function crossingStops(sequence, submitted = A) {
  const w = world();
  w.queue('abort', A, submitted);
  const peer = turn(sequence, 'abort', undefined, 'withdrawn', 'buyer');
  peer.packetId = 'peer' + sequence;
  w.hold(peer);
  w.saved.staged.push(peer);
  return w;
}

test('a higher peer abort preserves timely proof of our submitted stop on restart', async () => {
  const w = crossingStops(103);
  w.receipt('p102', A + T);
  w.wall += T + 1;
  assert.equal((await w.start().check()).code, 'changed');
  assert.deepEqual(w.events, ['confirm p102']);
  assert.equal(w.record.outbox[0].state, 'acknowledged');
  assert.equal(w.saved.terminalCause, undefined);
  assert.deepEqual(w.saved.staged, [w.saved.heldAbort]);
});

test('a higher peer abort allows only the identical lowest submitted packet in each round', async () => {
  const w = crossingStops(103);
  const stop = w.record.outbox[0].packet;
  w.queue('counter', A, A);
  await w.start().retry();
  assert.deepEqual(ids(w), ['p2']);
  w.receipt('p2', A);
  w.wall += T;
  await w.start().retry();
  assert.deepEqual(ids(w), ['p2', 'p102']);
  assert.equal(w.sends[1].bytes, stop.message);
  assert.equal(w.sends[1].submitted, A);
  assert.equal((await w.scheduler.check()).value.inputOpen, false);
  assert.deepEqual(w.record.transcript, []);
});

test('a higher peer abort leaves an expired submitted stop stopped without an actor', async () => {
  for (const offset of [T + 1, -1]) {
    const w = crossingStops(103);
    w.wall += offset;
    if (offset > 0) w.receipt('p102', w.wall);
    assert.equal((await w.start().retry()).code, 'channel-failure');
    assert.equal(w.saved.terminalCause, 'channel-failure');
    assert.equal(w.saved.stopped, true);
    assert.equal(w.saved.actor, undefined);
    assert.deepEqual(w.saved.staged, [w.saved.heldAbort]);
    assert.deepEqual(w.record.transcript, []);
    assert.deepEqual(ids(w), []);
  }
});

test('a lower or colliding peer abort takes priority with or without saved stop proof', async () => {
  for (const sequence of [3, 102]) {
    for (const proven of [false, true]) {
      const w = crossingStops(sequence);
      if (proven) w.receipt('p102', A);
      const peer = w.saved.heldAbort;
      assert.equal((await w.start().retry()).code, 'changed');
      assert.deepEqual(w.events, ['receive ' + sequence]);
      assert.deepEqual(w.record.transcript, [peer]);
      assert.equal(w.record.outbox[0].state, 'indeterminate');
      assert.deepEqual(ids(w), []);
    }
  }
});

test('a higher peer abort applies immediately when our stop is unsent', async () => {
  const w = crossingStops(103, null);
  assert.equal((await w.start().retry()).code, 'changed');
  assert.deepEqual(w.events, ['receive 103']);
  assert.equal(w.record.outbox[0].state, 'rejected');
  assert.deepEqual(ids(w), []);
});

function peerAbort(sequence, type, proven, submitted = A) {
  const w = world();
  w.queue(type, A, submitted);
  const peer = turn(sequence, 'abort', undefined, 'withdrawn', 'buyer');
  peer.packetId = 'peer' + sequence;
  w.hold(peer);
  w.saved.staged.push(peer);
  if (proven) w.receipt('p2', A);
  return { w, peer };
}

test('a colliding peer abort takes priority over an unconfirmed accept with timely receipt', async () => {
  const { w, peer } = peerAbort(2, 'accept', true);
  assert.equal((await w.start().retry()).code, 'changed');
  assert.deepEqual(w.events, ['receive 2']);
  assert.deepEqual(w.record.transcript, [peer]);
  assert.equal(w.record.outbox[0].state, 'indeterminate');
  assert.deepEqual(ids(w), []);
});

test('a colliding peer abort takes priority over an unconfirmed counter with timely receipt', async () => {
  const { w, peer } = peerAbort(2, 'counter', true);
  assert.equal((await w.start().retry()).code, 'changed');
  assert.deepEqual(w.events, ['receive 2']);
  assert.deepEqual(w.record.transcript, [peer]);
  assert.equal(w.record.outbox[0].state, 'indeterminate');
  assert.deepEqual(ids(w), []);
});

test('a lower peer abort takes priority over an unconfirmed turn with or without timely receipt', async () => {
  for (const type of ['accept', 'counter']) {
    for (const proven of [false, true]) {
      const { w, peer } = peerAbort(1, type, proven);
      assert.equal((await w.start().retry()).code, 'changed');
      assert.deepEqual(w.events, ['receive 1']);
      assert.deepEqual(w.record.transcript, [peer]);
      assert.equal(w.record.outbox[0].state, 'indeterminate');
      assert.deepEqual(ids(w), []);
    }
  }
});

test('a colliding peer abort without a receipt applies without retrying an unconfirmed turn', async () => {
  for (const type of ['accept', 'counter']) {
    const { w, peer } = peerAbort(2, type, false);
    assert.equal((await w.start().retry()).code, 'changed');
    assert.deepEqual(w.events, ['receive 2']);
    assert.deepEqual(w.record.transcript, [peer]);
    assert.equal(w.record.outbox[0].state, 'indeterminate');
    assert.deepEqual(ids(w), []);
  }
});

test('a higher peer abort waits behind an unconfirmed accept or counter', async () => {
  for (const type of ['accept', 'counter']) {
    const { w, peer } = peerAbort(3, type, true);
    assert.equal((await w.start().check()).code, 'changed');
    assert.deepEqual(w.events, ['confirm p2', 'receive 3']);
    assert.deepEqual(w.record.transcript, [peer]);
    assert.equal(w.record.outbox[0].state, 'acknowledged');
  }
});

test('a stop number shared by a draft and a packet is attempted once as the packet', async () => {
  const w = world();
  const stop = w.queue('abort', A, A);
  w.record.draft = envelope(stop);
  await w.start().retry();
  assert.deepEqual(ids(w), ['p102']);
});

test('a proved higher stop or held peer abort keeps a lower timeout stopped without an actor', async () => {
  for (const kind of ['own', 'peer']) {
    const w = world();
    w.queue('counter', A, A);
    if (kind === 'own') {
      w.queue('abort', A + 10, A + 10);
      w.receipt('p102', A + 100);
    } else w.saved.heldAbort = turn(3, 'abort');
    w.saved.evidence = ['lower', 'stop'];
    w.wall = A + T;
    await w.start().retry();
    assert.deepEqual(ids(w), ['p2']);
    w.wall++;
    assert.equal((await w.start().retry()).code, 'channel-failure');
    assert.equal(w.saved.stopped, true);
    assert.equal(w.saved.terminalCause, 'channel-failure');
    assert.equal(w.saved.actor, undefined);
    assert.deepEqual(w.saved.evidence, ['lower', 'stop']);
  }
});

test('restart compares raw wall time first and applies saved proof before expiring open confirmations', async () => {
  for (const kind of ['open', 'proven', 'ordinary', 'downtime', 'partial']) {
    const w = world();
    w.saved.lastClock = A + 1000;
    w.wall = w.saved.lastClock - 1;
    if (kind !== 'ordinary') w.queue('accept', A, A);
    if (kind === 'proven') w.receipt('p2', A + 500);
    if (kind === 'downtime') w.wall = A + 301_000;
    if (kind === 'partial') w.wall = A + 1001;
    const result = await w.start().check();
    if (kind === 'open' || kind === 'downtime') assert.equal(result.code, late);
    else {
      assert.equal(result.value.now, Math.max(w.wall, A + 1000));
      assert.equal(w.saved.terminalCause, undefined);
      if (kind === 'proven') assert.equal(w.record.outbox[0].state, 'acknowledged');
    }
  }
  const w = world();
  w.queue('counter', A, A);
  const job = w.start();
  await job.check();
  w.wall += 301_000;
  assert.equal((await job.check()).code, late);
  assert.equal(w.saved.lastClock, w.wall);
});

test('a restart saves the monotonic high time including elapsed time during a clock write', async () => {
  const w = world();
  w.saved.lastClock = A + 5;
  w.wall = A + 10;
  w.elapsed = 20;
  w.interrupt = when => {
    if (when === 'after' && w.writes.length === 1) w.elapsed += 30;
  };
  const { value } = await w.start({ startWall: A }).check();
  assert.equal(value.now, A + 50);
  assert.equal(w.saved.lastClock, value.now);
  assert.equal(w.wake.delay, T - 49);
});

test('a clock advancing during both writes governs the returned time, wake and next save', async () => {
  const w = world();
  w.wall += 10;
  w.interrupt = when => {
    if (when === 'after' && w.writes.length <= 2) w.wall += 10;
  };
  const job = w.start();
  const { value } = await job.check();
  assert.equal(value.now, A + 30);
  assert.equal(w.wake.delay, value.until + 1 - value.now);
  w.wall = A;
  assert.equal((await job.check()).value.now, A + 30);
  assert.equal(w.saved.lastClock, A + 30);
});

test('a crash around first submission or a slow durable write leaves no fresh send after the cutoff', async () => {
  for (const point of ['before', 'after', 'slow']) {
    const w = world();
    w.queue('accept', A);
    w.wall = w.saved.lastClock = A + 100;
    w.interrupt = when => {
      if (when === point) throw new Error('power loss');
      if (point === 'slow' && when === 'after') w.wall = A + T + 101;
    };
    const job = w.start();
    if (point === 'slow') assert.equal((await job.retry()).code, late);
    else await assert.rejects(job.retry(), /power loss/);
    assert.equal(w.saved.submissions.p2, point === 'before' ? undefined : A + 100);
    w.interrupt = null;
    w.wall = A + T + 101;
    assert.equal((await w.start().retry()).code, late);
    assert.deepEqual(w.sends, []);
    assert.equal(w.saved.terminalCause, 'timeout');
  }
});

test('restart around proof and clock saves applies one acknowledgement and preserves the high time', async () => {
  for (const [phase, event] of [['before', 'confirm p2'], ['after', 'confirm p2'], ['before', 'talk'], ['after', 'talk']]) {
    const w = world();
    w.queue('accept', A, A);
    w.receipt('p2', A + T);
    w.wall = A + T + 1;
    w.interrupt = (when, name) => { if (when === phase && name === event) throw new Error('power loss'); };
    await assert.rejects(w.start().check(), /power loss/);
    w.interrupt = null;
    assert.equal((await w.start().check()).value.until, w.wall + T);
    assert.equal(w.saved.lastClock, w.wall);
    assert.deepEqual(w.events, ['confirm p2', 'talk']);
  }
});

test('expiry survives restarts around its write and a later lifecycle success', async () => {
  for (const point of ['before', 'after']) {
    const w = world();
    w.queue('counter', A, A);
    w.wall = A + T + 1;
    w.interrupt = when => { if (when === point) throw new Error('power loss'); };
    await assert.rejects(w.start().check(), /power loss/);
    w.interrupt = null;
    assert.equal((await w.start().check()).code, late);
    w.record.outbox[0].state = 'acknowledged';
    w.record.session.awaitingSince = w.wall;
    w.wall++;
    assert.equal((await w.start().retry()).code, late);
    assert.equal(w.writes.length, 1);
    assert.equal(w.saved.terminalCause, 'timeout');
    assert.deepEqual(w.sends, []);
  }
});

test('shutdown and expiry settle a round even when the attempt stays pending', async () => {
  for (const expiry of [false, true]) {
    const w = world();
    w.queue('counter');
    w.queue('abort');
    let started;
    const sending = new Promise(resolve => { started = resolve; });
    w.send = (id, signal) => {
      started(signal);
      return new Promise(() => {});
    };
    const retry = w.start().retry();
    const signal = await sending;
    if (expiry) {
      w.wall += T + 1;
      await w.wake.fn();
    } else w.shutdown.abort();
    const result = await Promise.race([retry, new Promise(resolve => setImmediate(() => resolve({ code: 'stalled' })))]);
    assert.equal(result.code, expiry ? late : 'cancelled');
    assert.equal(signal.aborted, true);
    assert.equal(w.saved.terminalCause, expiry ? 'timeout' : undefined);
    assert.equal(w.wake, null);
    assert.deepEqual(ids(w), ['p2']);
  }
});

test('shutdown settles the round when the attempt rejects asynchronously after cancellation', async () => {
  const w = world();
  w.queue('counter');
  w.queue('abort');
  w.send = async () => {
    w.shutdown.abort();
    await new Promise(resolve => setImmediate(resolve));
    throw new Error('send cancelled');
  };
  const result = await w.start().retry();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.code, 'cancelled');
  assert.deepEqual(ids(w), ['p2']);
  assert.deepEqual(w.errors, []);
  assert.equal(w.saved.terminalCause, undefined);
  assert.equal(w.wake, null);
});

test('shutdown cancels a blocked round and preserves its deadline for the next start', async () => {
  const w = world();
  w.queue('counter', A);
  w.queue('abort', A);
  w.send = (id, signal) => {
    w.shutdown.abort();
    assert.equal(signal.aborted, true);
    return { status: 'indeterminate', reason: id };
  };
  assert.equal((await w.start().retry()).code, 'cancelled');
  assert.deepEqual(ids(w), ['p2']);
  assert.equal(w.wake, null);
  assert.equal(w.saved.paused, false);
  assert.equal(w.saved.terminalCause, undefined);
  w.wall++;
  assert.equal((await w.start().check()).value.until, A + T);
});

test('a saved invalid-message draft uses the existing answer wait on the first timer check', async () => {
  const w = world();
  w.record.wrongMessage = { sequence: 3, messageHash: 'wrong', message: 'eg', packetId: 'p3' };
  w.record.draft = envelope(turn(102, 'abort', undefined, 'invalid-message'));
  w.wall = A + 100;
  const first = await w.start().check();
  assert.equal(first.value?.until, A + T);
  assert.equal(w.saved.preStopDeadline, A + T);
  w.wall = A + T + 1;
  assert.equal((await w.start().retry()).code, late);
  assert.deepEqual(ids(w), []);
});
