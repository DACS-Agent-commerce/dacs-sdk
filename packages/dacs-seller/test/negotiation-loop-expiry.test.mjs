import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();

// The routes and limits of a price talk exist only on the Phase 1 wire, which the source keeps off. Select it before the SDK loads.
await import('../../../test/wire/privateProfile.mjs');


// Observe the host's actual loop and worker at their public boundaries. The
// seller fixture installs its local relay before the SDK is first imported.
const hook = registerHooks({ load(url, context, next) {
  if (!url.endsWith('/dacs/negotiation/worker.mjs')) return next(url, context);
  return { format: 'module', shortCircuit: true, source: `
    import * as real from './worker.mjs?real';
    export * from './worker.mjs?real';
    export const observe = {};
    export const runTalks = host => observe.loop(real.runTalks, host);
    export const createTalkWorker = host => observe.worker(real.createTalkWorker(host));
  ` };
} });
const { jobId, talkWorld, until } = await import('./helpers/talk-seller.mjs');
const { observe } = await import('../src/dacs/negotiation/worker.mjs');
hook.deregister();
const { deadlineOf, rfqLifecyclePacketId } = await import('@kynesyslabs/dacs/negotiate');

function watchRounds() {
  const trace = { rounds: [] };
  const ready = Promise.withResolvers(), resume = Promise.withResolvers();
  observe.loop = (run, host) => {
    const result = run({
      ...host, sweepIntervalMs: 1,
      setTimer(fn, ms) {
        if (ms !== 1) return host.setTimer(fn, ms);
        trace.sweep = fn;
        return fn;
      },
      async processJob(id, event, signal) {
        if (trace.record) trace.rounds.push(event.kind);
        await host.processJob(id, event, signal);
        // Hold the queue only after the wake has finished all its clock reads.
        if (trace.hold && event.kind === 'wake') {
          trace.hold = false;
          ready.resolve();
          await resume.promise;
        }
      },
    });
    trace.loop = result.value;
    return result;
  };
  observe.worker = result => {
    const worker = result.value;
    return { ...result, value: { ...worker, async ingest(id, input) {
      const answer = await worker.ingest(id, input);
      if (input === trace.input) {
        trace.ingested = { answer, rounds: [...trace.rounds] };
      }
      return answer;
    } } };
  };
  return { trace, ready, resume };
}

async function confirmed(w, proposal) {
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await w.peer.offer(proposal ? '10' : '9');
  const turn = await until(() => w.peer.turns[0], 'seller answer', 40_000);
  assert.equal(turn.value.type, proposal ? 'accept' : 'counter');
  await w.peer.take(turn);
  await w.peer.receipt(turn);
  return until(async () => {
    const life = await w.life();
    return life?.outbox[0]?.state === 'acknowledged'
      && (proposal ? life.session.status === 'accepted' : life.session.expectedSender === w.buyer) && life;
  }, 'confirmed seller answer', 40_000);
}

// Keep the signed bytes in transit so the buyer's own deadline cannot
// prevent delivery. Supply the same input as connection.take after unsealing.
async function buyerMessage(t, w, proposal) {
  let bytes;
  t.mock.method(w.peer, 'post', async message => { bytes = message; });
  if (proposal) {
    await w.peer.propose();
    assert.ok(bytes);
    return { kind: 'propose', bytes };
  }
  const accepted = await w.peer.client.sendAccept(jobId);
  assert.equal(accepted.status, 'ready');
  const packet = { packetVersion: '1', kind: 'turn', jobId, channelId: w.peer.channelId,
    sender: w.buyer, recipient: w.seller, message: bytes.toString('base64url') };
  return { kind: 'turn', packet: { ...packet, packetId: rfqLifecyclePacketId(packet) } };
}

for (const [name, proposal, offset] of [
  ['late buyer acceptance', false, 1],
  ['late buyer Agreement proposal', true, 1],
  ['buyer acceptance one millisecond before expiry', false, -1],
]) {
  test(name + ' passes a waiting timer and is judged on arrival', { timeout: 120_000 }, async t => {
    const { trace, ready, resume } = watchRounds();
    const w = await talkWorld(t);
    const before = await confirmed(w, proposal);
    const end = deadlineOf(before);
    const loop = trace.loop;
    await loop.done();
    trace.hold = true;
    assert.ok(loop.wake(jobId).ok);
    try {
      await ready.promise;
      // List the job while still in time. The host's inventory sweep can
      // otherwise end the talk itself, before the timer even enters the queue.
      trace.sweep();
      await until(() => loop.queueSize(jobId) === 1, 'queued timer');
      // The relay needs increasing timestamps during opening and history.
      // Freeze time only once both peers have confirmed the seller's turn.
      let elapsed = performance.now();
      t.mock.method(performance, 'now', () => elapsed);
      const buyer = await w.peer.client.getStatus(jobId);
      elapsed += Math.min(end, deadlineOf(buyer.record)) - 1 - w.now();
      const message = await buyerMessage(t, w, proposal);
      elapsed += end + offset - w.now();
      assert.equal(w.now(), end + offset);
      assert.equal((await w.row()).terminalCause, undefined);
      trace.signed = w.signed.length;
      trace.record = true;
      trace.input = { ...message, observedAt: w.now() };
      assert.ok(w.host.runtime.push(jobId, trace.input).ok);
      assert.equal(loop.queueSize(jobId), 2);
    } finally {
      resume.resolve();
    }
    await loop.done();
    assert.deepEqual(w.errors, []);
    assert.deepEqual(trace.rounds.slice(0, 2), ['push', 'timer']);
    assert.deepEqual(trace.ingested.rounds, ['push']);
    const row = await w.row(), life = await w.life();
    if (offset > 0) {
      assert.equal(trace.ingested.answer.code, proposal ? 'expired' : 'timeout');
      assert.equal(w.signed.length, trace.signed);
      assert.equal(row.terminalCause, 'timeout');
      assert.equal(row.closedAt, undefined);
      assert.equal(life.session.status, before.session.status);
      assert.equal(life.agreementProposal, undefined);
      assert.equal(life.agreement, undefined);
    } else {
      assert.ok(trace.ingested.answer.ok);
      assert.equal(life.session.status, 'accepted');
      assert.equal(row.terminalCause, undefined);
    }
    if (!proposal) {
      const read = Object.values(row.first).find(item => item.sequence === before.session.lastSequence + 1);
      assert.equal(read.verdict, 'pass');
      assert.equal(read.verifiedAt, end + offset);
    }
  });
}
