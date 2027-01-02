import test from 'node:test';
import assert from 'node:assert/strict';
import { runTalks } from '../src/dacs/negotiation/loop.mjs';

test('a message that arrived goes before a waiting timer round, and messages keep their order', async t => {
  const seen = [], timers = [], ends = [];
  const loop = runTalks({
    account: 'a', nodeKey: 'n', subnet: 's', socketPool: new Map(), now: () => 1, sweepIntervalMs: 1,
    connectSocket: async () => ({ ok: false, code: 'offline' }), listJobs: async () => ['job'],
    setTimer(run, ms) { if (ms === 1) timers.push(run); return ms; }, clearTimer() {}, onError: error => { throw error; },
    processJob: (_job, { kind, input }) => new Promise(resolve => { seen.push(input ?? kind); ends.push(resolve); }),
  }).value;
  t.after(async () => { ends.forEach(end => end()); await loop.stop(); });
  const settle = () => new Promise(resolve => setImmediate(resolve));

  loop.wake('job'); // This round is running while the rest arrives.
  timers.shift()();
  await settle();
  loop.push('job', 'first message');
  loop.push('job', 'second message');
  assert.equal(loop.queueSize('job'), 3);
  for (let round = 0; round < 4; round++) { ends.at(-1)(); await settle(); }
  assert.deepEqual(seen, ['wake', 'first message', 'timer', 'second message']);
});

test('continuous messages cannot starve a waiting timer or wake round', async t => {
  const seen = [], timers = [], ends = [];
  const loop = runTalks({
    account: 'a', nodeKey: 'n', subnet: 's', socketPool: new Map(), now: () => 1, sweepIntervalMs: 1,
    connectSocket: async () => ({ ok: false, code: 'offline' }), listJobs: async () => ['job'],
    setTimer(run, ms) { if (ms === 1) timers.push(run); return ms; }, clearTimer() {}, onError: error => { throw error; },
    processJob: (_job, { kind, input }) => new Promise(resolve => { seen.push(input ?? kind); ends.push(resolve); }),
  }).value;
  t.after(async () => { ends.forEach(end => end()); await loop.stop(); });
  const settle = () => new Promise(resolve => setImmediate(resolve));

  loop.push('job', 'm0'); // Running while timer, wake, and new messages arrive.
  timers.shift()();
  await settle();
  loop.wake('job');
  loop.push('job', 'm1');
  for (let round = 2; round <= 5; round++) {
    ends.at(-1)();
    await settle();
    loop.push('job', 'm' + round);
  }
  ends.at(-1)();
  await settle();
  assert.deepEqual(seen, ['m0', 'm1', 'timer', 'm2', 'wake', 'm3']);
});
