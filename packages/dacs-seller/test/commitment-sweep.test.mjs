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
    turn.end(row);
  }, ended);
  await sweep(true);
  assert.deepEqual([...ended.keys()], [1]);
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

const resolvedOrder = n => {
  const entry = order(n, 'issued');
  entry[1].commitmentClose = { resolved: true, neverRuns: true };
  return entry;
};

test('an ended order stays readable during the next pass and is reviewed again only when its row changes', async () => {
  const rows = [resolvedOrder(1), order(2, 'expired')], ended = new Map(), visits = [], seen = [];
  rows[1][1].commitmentClose = { proven: true };
  let confirms = true;
  const sweep = commitmentSweep({ entries: async () => { seen.push([...ended.keys()]); return structuredClone(rows); } }, async (name, row, turn) => {
    visits.push(name);
    if (confirms) turn.end(row);
  }, ended);
  await sweep();
  await sweep();
  assert.deepEqual(seen, [[], [1, 2]]);
  assert.deepEqual(visits, [key(1)]);
  confirms = false;
  rows[0][1].hash = 'c'.repeat(64);
  await sweep();
  assert.deepEqual(visits, [key(1), key(1)]);
  assert.deepEqual([...ended.keys()], [2]);
  rows[1][1].stage = 'verified';
  await sweep();
  assert.equal(ended.size, 0);
});

test('a failed look keeps the end that was confirmed before and is not confirmed by it', async () => {
  const rows = [resolvedOrder(1)], ended = new Map();
  let now = 0, fails = true, looks = 0;
  const sweep = commitmentSweep({ entries: async () => structuredClone(rows) }, async (name, row, turn) => {
    looks++;
    if (fails) throw new Error('TEST busy lock');
    turn.end(row);
  }, ended, () => now);
  await sweep();
  await sweep();
  assert.deepEqual([looks, ended.size], [1, 0]);
  now += 120_000;
  fails = false;
  await sweep();
  assert.deepEqual([looks, ended.size], [2, 1]);
  fails = true;
  await sweep();
  assert.deepEqual([looks, ended.size], [2, 1]);
});

test('an order resolved outside the sweep is reviewed in the next pass, whatever its last node read waits for', async () => {
  const rows = [order(1, 'issued')], ended = new Map(), row = rows[0][1];
  let looks = 0;
  const sweep = commitmentSweep({ entries: () => structuredClone(rows) }, async (name, current, turn) => {
    looks++;
    if (current.commitmentClose?.resolved) turn.end(current);
    else await turn.read(async () => {});
  }, ended, () => 0);
  await sweep();
  await sweep();
  assert.deepEqual([looks, ended.size], [1, 0]);
  row.commitmentClose = { resolved: true, neverRuns: true };
  await sweep();
  assert.deepEqual([looks, ended.size], [2, 1]);
});

test('sixty slow resolved rows leave an open order its read in every pass', async t => {
  const advance = clock(t), rows = [...Array.from({ length: 60 }, (_, n) => resolvedOrder(n + 1)), order(100, 'issued')], ended = new Map();
  let reads = 0;
  const sweep = commitmentSweep({ entries: async () => structuredClone(rows) }, async (name, row, turn) => {
    if (name === key(100)) { await turn.read(async () => { reads++; }); turn.progress(); return; }
    advance(500);
    turn.end(row);
  }, ended);
  await sweep();
  assert.deepEqual([reads, ended.size], [1, 30]);
  await sweep();
  assert.deepEqual([reads, ended.size], [2, 60]);
  await sweep();
  assert.deepEqual([reads, ended.size], [3, 60]);
});

test('a replacement waits for its own proof when the wallet lock is busy', async () => {
  const rows = [order(1, 'expired')], ended = new Map(), row = rows[0][1];
  row.commitmentClose = { proven: true };
  const sweep = commitmentSweep({ entries: () => structuredClone(rows) }, async () => {
    throw new Error('TEST busy lock');
  }, ended);
  await sweep(true);
  assert.ok(ended.has(1));
  Object.assign(row, { stage: 'issued', supersedes: { hash: 'a'.repeat(64) } });
  delete row.commitmentClose;
  await sweep();
  assert.equal(ended.size, 0);
});

test('the snapshot withdraws verified and missing rows before a review waits or stops', async () => {
  const rows = [resolvedOrder(1), resolvedOrder(2), resolvedOrder(3)], ended = new Map();
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers(), stop = new AbortController();
  const sweep = commitmentSweep({ entries: () => structuredClone(rows) }, async (name, row, turn) => {
    if (name === key(4)) {
      waiting.resolve([...ended.keys()]);
      await resume.promise;
      turn.check();
    }
    turn.end(row);
  }, ended);
  await sweep(true);
  assert.deepEqual([...ended.keys()], [1, 2, 3]);
  rows.pop();
  rows[1][1].stage = 'verified';
  rows.unshift(resolvedOrder(4));
  const pass = sweep(false, stop.signal);
  const seen = await waiting.promise;
  stop.abort();
  resume.resolve();
  await pass;
  assert.deepEqual(seen, [1]);
  assert.deepEqual([...ended.keys()], [1]);
});

test('reviews of signed orders rotate within their share while the next order gets a read', async t => {
  const advance = clock(t), ended = new Map(), visits = [];
  const rows = [resolvedOrder(1), resolvedOrder(2), order(3)];
  const sweep = commitmentSweep({ entries: () => structuredClone(rows) }, async (name, row, turn) => {
    visits.push(name);
    if (name === key(3)) {
      await turn.read(async () => turn.progress());
      return;
    }
    advance(15_000);
    turn.end(row, () => false);
  }, ended);
  await sweep();
  await sweep();
  await sweep();
  assert.deepEqual(visits, [key(1), key(3), key(2), key(3), key(1), key(3)]);
  assert.deepEqual([...ended.keys()], [1, 2]);
});

test('startup reviews a pending number-use decision before the first block read', async () => {
  const entry = order(1, 'issued'), visits = [], ended = new Map();
  entry[1].commitmentClose = { resolved: false, numberUsedBy: 'b'.repeat(64) };
  const sweep = commitmentSweep({ entries: () => [entry] }, async (key, row, turn) => {
    visits.push([key, typeof turn.read]);
    row.commitmentClose = { reason: 'waiting for closing block' };
  }, ended);
  await sweep(true);
  assert.deepEqual(visits, [[entry[0], 'undefined']]);
  assert.equal(ended.size, 0);
  await sweep();
  assert.deepEqual(visits.at(-1), [entry[0], 'function']);
});
