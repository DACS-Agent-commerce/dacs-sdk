import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { address, confirmedLine, lane, pins, shop, wallet } from './helpers/commitment-close-world.mjs';

function deadline(t) {
  const { setTimeout } = globalThis;
  let expire;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== 30_000) return setTimeout(callback, ms, ...args);
    expire = callback;
  });
  return () => expire();
}

function held(s) {
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
}

for (const sent of [false, true]) {
  const distance = sent ? 17 : 16;
  test('a locked timeout and a replaced close require all ' + distance + ' new blocks across restart', async t => {
    const expire = deadline(t), s = shop(0, sent);
    const { node, artifacts, first } = s;
    const close = () => artifacts.get(first.key).commitmentClose;
    const window = () => artifacts.get('dacs/locked-window/v1/commitment/' + first.hash);
    const sweep = s.open();
    await sweep();
    node.head += distance;
    node.onRead = (locked, options) => {
      if (locked && !options.body) {
        expire();
        options.signal.throwIfAborted();
      }
    };
    await sweep();
    held(s);
    assert.deepEqual(close().lockNext, { hash: first.hash, fresh: false });
    assert.equal(window().prefix.last.number, 99);

    node.onRead = undefined;
    node.fork = 'replacement';
    const head = node.head, needed = head + distance;
    // Stop after consuming the old scan, before the new closing block can be saved.
    node.unreadable = head;
    await sweep();
    held(s);
    assert.equal(window().consumed, true);
    assert.equal(close().closingBlock.number, 100);
    node.unreadable = undefined;
    await s.open()();
    held(s);
    assert.equal(close().closingBlock.hash, sha256Hex(head + node.fork));
    assert.equal(close().closingBlock.number, head);
    assert.equal(close().needed, needed);
    assert.equal(close().proven, undefined);

    node.head = needed - 1;
    await s.open()();
    held(s);
    node.head = needed;
    node.blocks = [];
    node.onlyLocked = true;
    node.unreadable = 90;
    await s.open()();
    held(s);
    assert.ok(node.blocks.some(b => b.locked && b.number === 90), 'repeat the interior of the old scan under lock');
    node.unreadable = undefined;
    await s.open()();
    assert.equal(s.held().state, 'free');
    assert.equal(s.saved.filter(key => key === 'approval').length, 1);
    assert.equal(await s.completeNext('Deliverable'), true);
  });
}

for (const [stopAt, name] of [
  [6, 'one changed closing block between retiring the transfer and the lane leaves the proof intact'],
  [7, 'a changed closing block after retiring both transfer and lane cannot replace their proof'],
]) test(name, async () => {
  const s = shop(stopAt, true), sweep = s.open();
  const { node, source, artifacts, first } = s;
  const history = () => [...source].filter(([key]) => key.startsWith('eb/'));
  const before = structuredClone(history());
  await sweep();
  const failure = { supersededByHash: sha256Hex('other'), blockNumber: 101 };
  for (const key of [first.transfer, lane]) source.set(key, { ...source.get(key), stage: 'failed', failure });
  node.head = 117;
  await sweep();
  assert.equal(s.stopped(), true);
  const proof = structuredClone(source.get(first.transfer).commitmentClose);
  assert.equal(proof.proven, true);
  if (stopAt === 6) {
    assert.equal(s.saved.at(-1), first.transfer);
    assert.deepEqual(source.get(lane).failure, failure);
  } else {
    assert.equal(s.saved.at(-1), lane);
    assert.equal(source.get(lane).expiredCommitment.hash, first.hash);
    assert.deepEqual(source.get(lane).commitmentClose, proof);
  }

  let changed = false;
  node.editBlock = (block, locked) => {
    if (locked && block.number === proof.closingBlock.number && !changed) {
      block.hash = sha256Hex('replacement');
      changed = true;
    }
  };
  await s.open()();
  assert.equal(changed, true);
  assert.deepEqual(artifacts.get(first.key).commitmentClose, proof);
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  const observed = { disposition: 'pending', tries: { count: 1, nextAt: 1 } };
  assert.equal(await s.recovery().resendIfEligible(first.hash, first.tx, observed, { resend: true }), false);

  await s.open()();
  assert.deepEqual(source.get(lane).commitmentClose, proof);
  for (const row of [source.get(first.transfer), artifacts.get(wallet), artifacts.get(first.key)]) {
    assert.equal(row.expiredCommitment.hash, first.hash);
    assert.deepEqual(row.commitmentClose, proof);
  }
  assert.equal(s.ended(), first.intent.input.artifact.agreementHash);
  assert.equal(s.held().state, 'free');
  assert.equal(s.saved.filter(key => key === 'approval').length, 1);
  assert.deepEqual(history(), before, 'no new signature or dispatch');
  assert.equal(await s.completeNext('Deliverable'), true);
});

test('a different row at the locked restart is left intact for the next pass', async t => {
  const expire = deadline(t), s = shop(0, true);
  const { first, artifacts, node } = s;
  await s.open()();
  node.head = 117;
  node.editBlock = (_, locked) => { if (locked) expire(); };
  await s.open()();
  assert.equal(artifacts.get(first.key).commitmentClose.lockNext.hash, first.hash);
  node.fork = 'replacement';
  const other = structuredClone(artifacts.get(first.key));
  other.commitmentClose.reason = 'another process';
  node.editBlock = (block, locked) => {
    if (locked && block.number === node.head) artifacts.set(first.key, structuredClone(other));
  };
  await s.open()();
  held(s);
  assert.deepEqual(artifacts.get(first.key), other);
  node.editBlock = undefined;
  await s.open()();
  held(s);
  assert.equal(artifacts.get(first.key).commitmentClose.closingBlock.number, 117);
});

test('only a longer saved scan resets the growing delay between locked timeouts', async t => {
  const expire = deadline(t), s = shop(0, true), { node, first, artifacts } = s;
  const window = () => artifacts.get('dacs/locked-window/v1/commitment/' + first.hash);
  let now = 0;
  const sweep = s.open(() => now);
  const check = async (minute, reads) => {
    now = minute * 60_000;
    const locks = node.locks;
    await sweep();
    held(s);
    assert.equal(node.locks > locks, reads, 'wallet lock at minute ' + minute);
  };
  await sweep();
  node.head = 117;
  node.editBlock = (_, locked) => { if (locked) expire(); };
  await check(0, true);
  assert.equal(window().consumed, true);
  await check(1, false);
  await check(2, true);
  await check(5, false);

  // The first complete scan advances the boundary. Repeating it adds no blocks.
  node.editBlock = undefined;
  node.onRead = (locked, options) => {
    if (locked && !options.body) {
      expire();
      options.signal.throwIfAborted();
    }
  };
  await check(6, true);
  assert.equal(window().prefix.last.number, 99);
  await check(7, true);
  assert.equal(window().prefix.last.number, 99);
  await check(8, false);
  node.onRead = undefined;
  now = 9 * 60_000;
  await sweep();
  assert.equal(s.held().state, 'free');
});

test('handing a timed-out preflight to the locks preserves an existing delay', async t => {
  const expire = deadline(t), s = shop(0, true), { node } = s;
  let now = 0;
  const sweep = s.open(() => now);
  await sweep();
  await sweep(); // Same head, so the first retry is due in two minutes.
  now = 120_000;
  node.head = 117;
  node.editBlock = (_, locked) => { if (!locked) expire(); };
  await sweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.lockNext.fresh, true);
  held(s);
  node.editBlock = undefined;
  const locks = node.locks;
  now += 180_000;
  await sweep();
  held(s);
  assert.equal(node.locks, locks);
  now += 60_000;
  await sweep();
  assert.equal(s.held().state, 'free');
});

for (const lock of ['wallet', 'artifact']) test('a busy ' + lock + ' lock leaves the approval open with the journal reason', async () => {
  const { journal, line } = confirmedLine();
  const path = import.meta.filename, stateLock = { held: () => true, path };
  let code = 'journal-busy', writes = 0;
  const acquire = name => async (_, work) => {
    if (name === lock) throw Object.assign(new Error('lock unavailable'), { code });
    return work();
  };
  journal.withOwnedOrAcquiredLane = acquire('wallet');
  const artifactJournal = { get: async () => undefined, put: async () => { writes++; }, withOwnedOrAcquiredLane: acquire('artifact') };
  const prove = createNeverSignedProof({ journal, artifactJournal, address, pins, stateLock, chain: {} });
  assert.equal(await prove(line, path, []), 'journal-busy');
  code = 'journal-integrity';
  assert.equal(await prove(line, path, []), 'history-unreadable');
  assert.equal(writes, 0);
});
