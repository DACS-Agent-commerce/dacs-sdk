import test from 'node:test';
import assert from 'node:assert/strict';
import { commitmentSweep } from '../src/devnet-demo/commitment-sweep.mjs';

const key = n => 'demo/artifact/' + n;
const order = (n, stage = 'verified') => [key(n), { stage, input: { artifactKind: 'FinalityCommitmentRecord', artifact: { jobId: n } } }];

function clock(t) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return ms => { now += ms; t.mock.timers.tick(ms); };
}

test('a timed sweep continues behind the last read and reaches 200 unpaid orders among 10,000 closed rows', async t => {
  const advance = clock(t), rows = [];
  for (let n = 0; n < 200; n++) {
    for (let i = 0; i < 50; i++) rows.push(order(200 + n * 50 + i, 'expired'));
    rows.push(order(n));
  }
  const reads = [], closed = new Set(), visited = new Set();
  let answering = false, started;
  const sweep = commitmentSweep({ entries: async () => rows }, async (name, row, turn) => {
    visited.add(row.stage);
    if (closed.has(name)) return;
    await turn.read(async () => {
      reads.push(name);
      started.resolve();
      if (!answering) await new Promise(() => {});
    });
    turn.check();
    closed.add(name);
    row.unpaidClose = { digest: name };
  });
  for (let n = 0; n < 200; n++) {
    started = Promise.withResolvers();
    const pass = sweep();
    await started.promise;
    advance(30_000);
    await pass;
    assert.equal(reads.length, n + 1);
    assert.equal(closed.size, 0);
    advance(30_000);
  }
  assert.equal(new Set(reads).size, 200);
  answering = true;
  for (let n = 0; n < 13; n++) {
    const count = reads.length;
    await sweep();
    assert.equal(reads.length - count, Math.min(16, 400 - count));
    advance(60_000);
  }
  assert.equal(closed.size, 200);
  assert.deepEqual([...visited], ['verified']);
});

test('idle reads wait up to fifteen minutes, a checkpoint resets the delay and a saved proof is usable immediately', async t => {
  const advance = clock(t), rows = [order(1)];
  let reads = 0, saved = 0, checkpoint = false;
  const sweep = commitmentSweep({ entries: async () => rows }, async (name, row, turn) => {
    if (row.unpaidClose?.digest) { saved++; return; }
    await turn.read(async () => { reads++; });
    if (checkpoint) turn.progress();
  });
  for (const delay of [120, 240, 480, 900, 900]) {
    const count = reads;
    await sweep();
    advance(delay * 1000 - 1);
    await sweep();
    assert.equal(reads, count + 1);
    advance(1);
  }
  checkpoint = true;
  await sweep();
  checkpoint = false;
  await sweep();
  assert.equal(reads, 7);
  rows[0][1].unpaidClose = { digest: 'saved' };
  await sweep();
  assert.equal(saved, 1);
  assert.equal(reads, 7);
});

test('a resolved inclusion enters unpaid review when the commitment verifies', async () => {
  const entry = order(1, 'intent'), row = entry[1], ended = new Map(), visits = [];
  row.commitmentClose = { resolved: true, observed: true };
  const sweep = commitmentSweep({ entries: () => [entry] }, async (name, value, turn) => {
    visits.push([value.stage, Boolean(turn.read)]);
  }, ended);
  await sweep();
  row.stage = 'verified';
  await sweep();
  row.unpaidClose = { digest: 'saved' };
  await sweep(true);
  assert.deepEqual(visits, [['verified', true], ['verified', false]]);
  assert.equal(ended.size, 0);
});

test('local non-execution evidence needs a current row and a fresh review on restart', async () => {
  const rows = [order(1, 'issued'), order(2, 'issued')], ended = new Map();
  rows[0][1].commitmentClose = { resolved: true, neverRuns: true };
  rows[1][1].commitmentClose = { resolved: true, numberUsedBy: 'b'.repeat(64) };
  const sweep = commitmentSweep({ entries: () => rows }, async (name, row, turn) => {
    assert.equal(turn.read, undefined);
    ended.set(row.input.artifact.jobId, name);
  }, ended);
  await sweep(true);
  assert.deepEqual([...ended.keys()], [1, 2]);
  rows.pop();
  await sweep();
  assert.deepEqual([...ended.keys()], [1]);
});

test('the retry clock admits another read at two minutes', async () => {
  let now = 0, reads = 0;
  const sweep = commitmentSweep({ entries: () => [order(1)] }, (name, row, turn) =>
    turn.read(async () => { reads++; }), new Map(), () => now);
  await sweep();
  now += 119_999;
  await sweep();
  assert.equal(reads, 1);
  now++;
  await sweep();
  assert.equal(reads, 2);
});

test('a shared deadline interrupts the next proof with only the rest of the turn available', async t => {
  const advance = clock(t), reads = [], ready = Promise.withResolvers();
  const sweep = commitmentSweep({ entries: async () => [order(1), order(2), order(3)] }, async (name, row, turn) => {
    await turn.read(async () => {
      reads.push(name);
      if (name === key(1)) advance(29_999);
      else if (name === key(2)) { ready.resolve(turn.signal); await new Promise(() => {}); }
    });
  });
  const pass = sweep(), signal = await ready.promise;
  assert.equal(signal.aborted, false);
  advance(1);
  await pass;
  assert.equal(signal.aborted, true);
  assert.deepEqual(reads, [key(1), key(2)]);
  await sweep();
  assert.equal(reads[2], key(3));
});

test('a late reply keeps the order held when the deadline has interrupted its proof', async t => {
  const advance = clock(t), entered = Promise.withResolvers(), answer = Promise.withResolvers();
  let saves = 0;
  const sweep = commitmentSweep({ entries: async () => [order(1)] }, async (name, row, turn) => {
    await turn.read(async () => {
      entered.resolve();
      await answer.promise;
      turn.check();
      saves++;
    });
  });
  const pass = sweep();
  await entered.promise;
  advance(30_000);
  await pass;
  answer.resolve();
  await Promise.resolve();
  assert.equal(saves, 0);
});

test('an order whose records cannot be checked waits like one that was read, and the orders behind it go on', async t => {
  const advance = clock(t), visits = [];
  const sweep = commitmentSweep({ entries: async () => [order(1), order(2)] }, async name => {
    visits.push(name);
    if (name === key(1)) throw new Error('TEST unreadable record');
  });
  await sweep();
  advance(119_999);
  await sweep();
  assert.deepEqual(visits, [key(1), key(2), key(2)]);
  advance(1);
  await sweep();
  assert.equal(visits.filter(name => name === key(1)).length, 2);
});
