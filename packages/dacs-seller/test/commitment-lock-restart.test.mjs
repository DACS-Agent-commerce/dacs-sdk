import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { shop } from './helpers/commitment-close-world.mjs';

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
