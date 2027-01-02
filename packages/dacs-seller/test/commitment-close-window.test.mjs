import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { windowNetworkInfo, WINDOW_BUILD, knownVersion } from './helpers/asked-line-world.mjs';
import { address, closeSource, confirmedLine, json, lane, ok, order, pins, shop, useNumber, wallet } from './helpers/commitment-close-world.mjs';

const blocks = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);

test('the order waits for its commitment and preserves the observed transfer across reopen', async () => {
  const s = shop(0, true), { hash, transfer, key, tx } = s.first;
  const other = order('01J8N4YV7YVYQ4DB7M8T000002');
  assert.equal(other.tx.content.nonce, tx.content.nonce);
  assert.notEqual(other.hash, hash);
  s.node.head = 99;
  s.node.entries = new Map([[99, [other.hash]]]);
  s.node.number = other.tx.content.nonce;
  await s.open()();
  const saved = { ...s.source.get(transfer), stage: 'failed', failure: { blockNumber: 99, supersededByHash: other.hash } };
  s.source.set(transfer, saved);
  s.node.neverRuns = true;
  const reopened = s.open();
  await reopened(true);
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  assert.equal(await s.completeNext(), false);
  s.node.listedAt = 100;
  s.node.head = 101;
  await reopened();
  assert.equal(s.ended(), undefined);
  assert.equal(s.artifacts.get(key).commitmentClose.resolved, undefined);
  s.node.head = 118;
  await reopened();
  assert.ok(s.node.blocks.some(read => read.number === 99));
  assert.equal(s.node.calls.includes('getAddressNonce'), true, 'the complete window proof reads the account number');
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  assert.deepEqual(s.source.get(transfer), saved);
  assert.equal(s.source.get(lane).stage, 'broadcast-accepted');
  for (const name of [transfer, lane]) s.source.set(name, { ...s.source.get(lane), stage: 'observed' });
  await s.open()();
  assert.equal(s.artifacts.get(key).commitmentClose.observed, true);
  assert.equal(s.source.get(transfer).stage, 'observed');
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
});

for (const fault of ['missing', 'unreadable']) test(`a ${fault} block before the close holds all rows until a complete read`, async () => {
  const s = shop(), { key, transfer } = s.first;
  await s.open()();
  s.node[fault] = 92;
  s.node.head = 116;
  await s.open()();
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  assert.equal(s.artifacts.get(key).stage, 'issued');
  assert.equal(s.artifacts.get(wallet).stage, 'broadcast-started');
  for (const name of [transfer, lane]) assert.equal(s.source.get(name).stage, 'broadcast-started');
  s.node[fault] = undefined;
  useNumber(s.node, 97);
  s.node.blocks.length = 0;
  await s.open()();
  // Each proof reads its whole window, and then the block of the other write at the number.
  assert.deepEqual(s.node.blocks.filter(read => !read.locked).map(read => read.number), [...blocks(89, 116), 97]);
  assert.deepEqual(s.node.blocks.filter(read => read.locked).map(read => read.number), [...blocks(89, 116), 97]);
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  assert.equal(s.released(), true);
});

test('a second seller checks the complete window under the wallet lock', async () => {
  const s = shop(), first = s.open(), second = s.open();
  await first();
  s.node.head = 116;
  s.node.onlyLocked = true;
  s.node.unreadable = 94;
  s.node.onRead = async locked => {
    if (locked) return;
    s.node.onRead = undefined;
    await second();
  };
  await first();
  assert.equal(s.node.blocks.filter(read => read.locked && read.number === 94).length, 2);
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  assert.equal(await s.completeNext(), false);
  s.node.unreadable = undefined;
  await s.open()();
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
  assert.equal(s.artifacts.get(s.first.key).stage, 'expired');
});

test('reopening between the transfer and lane saves requires the window again', async () => {
  const s = shop(6, true), sweep = s.open(), { key, transfer } = s.first;
  await sweep();
  s.node.head = 117;
  await sweep();
  assert.equal(s.stopped(), true);
  assert.equal(s.saved.at(-1), transfer);
  assert.equal(s.source.get(transfer).commitmentClose.proven, true);
  const prefix = structuredClone(s.saved);
  s.node.neverRuns = true;
  s.node.missing = 90;
  const restart = s.open();
  await restart(true);
  await restart();
  assert.deepEqual(s.saved, prefix);
  assert.equal(s.source.get(lane).stage, 'broadcast-accepted');
  assert.equal(s.artifacts.get(wallet).stage, 'broadcast-accepted');
  assert.equal(s.artifacts.get(key).stage, 'issued');
  assert.equal(s.ended(), undefined);
  assert.equal(await s.completeNext(), false);
  s.node.missing = undefined;
  await s.open()();
  assert.equal(s.artifacts.get(key).stage, 'expired');
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

test('a retained closing block covers the highest confirmation and the signed reference', async () => {
  const s = shop(), { key, transfer } = s.first;
  s.source.get(transfer).storageWriteReferenceBlock = 103;
  await s.open()();
  assert.equal(s.artifacts.get(key).commitmentClose.closingBlock, undefined);
  s.node.head = 114;
  await s.open()();
  assert.deepEqual(s.artifacts.get(key).commitmentClose.closingBlock, { number: 114, hash: sha256Hex('114'), build: WINDOW_BUILD });
  s.node.head = 129;
  await s.open()();
  assert.equal(s.released(), false);
  s.node.head++;
  await s.open()();
  assert.equal(s.released(), true);
});

test('a prior transport disposition is preserved through the commitment proof', async () => {
  const s = shop(0, true), { transfer, key } = s.first;
  const saved = { ...s.source.get(transfer), stage: 'failed', failure: { blockNumber: 98, supersededByHash: sha256Hex('prior') } };
  s.source.set(transfer, saved);
  await s.open()();
  s.node.head = 117;
  s.node.missing = 96;
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.source.get(lane).stage, 'broadcast-accepted');
  s.node.missing = undefined;
  await s.open()();
  assert.deepEqual(s.source.get(transfer).expiredCommitment, saved);
  assert.equal(s.source.get(transfer).commitmentClose.proven, true);
  assert.equal(s.held().state, 'free');
  assert.equal(s.artifacts.get(key).stage, 'expired');
  assert.equal(s.source.get(lane).commitmentClose.proven, true);
});

test('the sweep checks a retained commitment through its own window before releasing the order', async () => {
  const s = shop(0, true), { transfer, key, hash, intent } = s.first;
  const numberUsedBy = sha256Hex('prior');
  await s.open()();
  const row = s.artifacts.get(key);
  s.artifacts.set(key, { ...row, commitmentClose: { ...row.commitmentClose, resolved: true, numberUsedBy } });
  for (const name of [transfer, lane]) {
    s.source.set(name, { ...s.source.get(name), stage: 'failed', failure: { blockNumber: 100, supersededByHash: numberUsedBy } });
  }
  useNumber(s.node, 97);
  await s.open()(true);
  assert.equal(s.held().write.hash, hash);
  assert.equal(s.ended(), undefined);
  await s.open()();
  s.node.head = 117;
  s.node.missing = 96;
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  s.node.missing = undefined;
  await s.open()();
  assert.equal(s.released(), true);
  assert.equal(s.held().state, 'free');
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  for (const name of [transfer, lane]) {
    assert.equal(s.source.get(name).commitmentClose.hash, hash);
    assert.equal(s.source.get(name).expiredCommitment.failure.supersededByHash, numberUsedBy);
  }
  await s.open()(true);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
});

test('an asked commitment waits for the highest saved confirmation and its exact hash', async () => {
  const { tx, line, rows, journal } = confirmedLine();
  const [name, record] = rows.at(-1);
  rows[rows.length - 1] = [name.replace('confirm-unknown', 'confirm-acknowledged'),
    { ...record, state: 'confirm-acknowledged', confirmation: { response: { data: { reference_block: 103 } } } }];
  let head = 110, listed = true;
  const path = import.meta.filename, chain = { source: {
    observeIdentity: async () => pins.chainIdentity, currentLocal: () => ({ connectionId: 'highest-confirmation' }),
    fetchImpl: async (url, options) => {
      const { message, data } = JSON.parse(options.body).params[0];
      if (message === 'getAddressNonce') return json(ok(0));
      if (message === 'getLastBlockNumber') return json(ok(head));
      if (message === 'getNetworkInfo') return json(ok(windowNetworkInfo()));
      if (message === 'getTransactionStatus') return json({ result: 404, response: { state: 'unknown', checkedThroughBlock: head }, extra: { reason: 'not_found' }, require_reply: false });
      if (message === 'getTxByHash') return json({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: head }, require_reply: false });
      assert.equal(message, 'getBlockByNumber');
      return json(ok({ number: data.blockNumber, status: 'confirmed', hash: sha256Hex(String(data.blockNumber)),
        content: { previousHash: sha256Hex(String(data.blockNumber - 1)), ordered_transactions: listed && data.blockNumber === 101 ? [tx.hash] : [] } }));
    },
  } };
  const prove = createNeverSignedProof({ journal, artifactJournal: { get: async () => ({}) }, pins, address, stateLock: { held: () => true, path }, chain });
  assert.equal((await prove(line, path, [])).until, 130);
  head = 114;
  line.closingBlock = (await prove(line, path, [])).closingBlock;
  assert.equal(line.closingBlock.number, 114);
  head = 130;
  assert.equal((await prove(line, path, [])).reason, 'chain-unproven');
  listed = false;
  assert.equal((await prove(line, path, [])).reason, 'never-executed');
});

for (const fault of ['lists the signed hash', 'never answers']) test(`an asked commitment stays held when a previously read block ${fault}`, { timeout: 2_000 }, async t => {
  const { tx, line, journal } = confirmedLine();
  const path = import.meta.filename, stateLock = { held: () => true, path };
  const node = useNumber({ head: 110, known: true, calls: [], blocks: [] }, 103);
  const source = closeSource(pins, tx, node, () => {}, stateLock.held);
  const chain = { source: { ...source, currentLocal: () => ({ connectionId: fault }) } };
  const prove = createNeverSignedProof({ journal, artifactJournal: { get: async () => ({}) }, pins, address, stateLock, chain });
  const check = () => prove(line, path, []);
  line.closingBlock = (await check()).closingBlock;
  assert.equal(line.closingBlock.number, 110);

  // Interrupt after the scan so the connection remembers the blocks but the line is still open.
  node.head = 126;
  node.fail = 'getTransactionStatus';
  assert.equal((await check()).reason, 'chain-unproven');
  assert.ok(node.blocks.some(read => read.number === 106));
  node.fail = undefined;
  node.blocks.length = 0;

  const deadline = new AbortController(), { timeout } = AbortSignal;
  let blocked;
  if (fault === 'never answers') {
    t.mock.method(AbortSignal, 'timeout', ms => ms === 30_000 ? deadline.signal : timeout(ms));
    chain.source.fetchImpl = (url, options) => {
      const { message, data } = JSON.parse(options.body).params[0];
      if (message !== 'getBlockByNumber' || data.blockNumber !== 106) return source.fetchImpl(url, options);
      blocked = options.signal;
      setImmediate(() => deadline.abort(new DOMException('proof deadline', 'TimeoutError')));
      return new Promise(() => {});
    };
  } else node.listedAt = 106;
  const overdue = new Promise((_, reject) => {
    deadline.signal.onabort = () => setImmediate(() => reject(new Error('proof still pending after its deadline')));
  });
  const held = await Promise.race([check(), overdue]);
  assert.deepEqual([held.reason, held.outcome, held.numberUsed], ['chain-unproven', undefined, undefined]);
  if (fault === 'never answers') {
    assert.equal(deadline.signal.aborted, true);
    assert.equal(blocked.aborted, true);
    assert.equal(blocked.reason, deadline.signal.reason);
  } else assert.ok(node.blocks.some(read => read.number === 106));

  t.mock.restoreAll();
  chain.source.fetchImpl = source.fetchImpl;
  node.listedAt = undefined;
  node.blocks.length = 0;
  node.calls.length = 0;
  const end = await check();
  assert.deepEqual([end.outcome, end.reason], ['released', 'never-executed']);
  // The whole window, and then the block of the other write at the number, which is asked once.
  assert.deepEqual(node.blocks.map(read => read.number), [...blocks(99, 126), 103]);
  assert.equal(node.calls.filter(message => message === 'getAddressNonce').length, 1);
});

test('a late commitment continues its confirmed blocks across restarts and checks the close under lock', async () => {
  for (const fault of ['listedAt', 'unreadable']) {
    const s = shop(0, true), { key } = s.first;
    s.node.head = 600;
    await s.open()();
    const close = () => s.artifacts.get(key).commitmentClose;
    assert.equal(close().closingBlock.number, 600);
    s.node.head = 617;
    s.node[fault] = 398;
    await s.open()();
    const through = close().checked.number;
    assert.ok(through >= 89 && through < 398);
    assert.equal(s.released(), false);
    s.node.blocks.length = 0;
    await s.open()();
    assert.ok(s.node.blocks.every(read => read.number >= through));
    assert.ok(s.node.blocks.some(read => read.number === 398));
    assert.equal(s.ended(), undefined);
    s.node.listedAt = undefined;
    s.node.onlyLocked = true;
    s.node.unreadable = 600;
    for (let i = 0; i < 3; i++) await s.open()();
    assert.ok(s.node.blocks.some(read => read.locked && read.number === 600));
    assert.equal(s.released(), false);
    s.node.unreadable = undefined;
    await s.open()();
    const locked = s.node.blocks.filter(read => read.locked).map(read => read.number);
    if (fault === 'listedAt') {
      assert.ok(locked.every(number => number >= 600));
      assert.equal(s.ended(), undefined);
      assert.equal(s.released(), false);
      assert.equal(s.saved.filter(name => name === 'approval').length, 0);
      assert.equal(s.artifacts.get('dacs/locked-window/v1/commitment/' + s.first.hash).witness.prefix.listed.number, 398);
      continue;
    }
    // The proof that ends the commitment reads the whole window once more under the lock.
    assert.deepEqual(locked.slice(-529), blocks(89, 617));
    assert.ok(locked.slice(0, -529).every(number => number >= 600));
    assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
    assert.equal(s.saved.filter(name => name === 'approval').length, 1);
  }
});

test('a never-transmitted commitment can start its proof at the last eligible block after a long stop', async () => {
  const s = shop();
  s.node.head = 5000;
  await s.open()();
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.closingBlock.number, 100);
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
});

test('an asked commitment saves a later close for a higher confirmation and waits for its full window', async () => {
  const { line, rows, journal } = confirmedLine();
  const [name, record] = rows.at(-1);
  rows[rows.length - 1] = [name.replace('confirm-unknown', 'confirm-acknowledged'),
    { ...record, state: 'confirm-acknowledged', confirmation: { response: { data: { reference_block: 103 } } } }];
  line.closingBlock = { number: 110, hash: sha256Hex('110') };
  let head = 114;
  const path = import.meta.filename, chain = { source: {
    observeIdentity: async () => pins.chainIdentity, currentLocal: () => ({ connectionId: 'earlier-close' }),
    fetchImpl: async (url, options) => {
      const { message, data } = JSON.parse(options.body).params[0];
      if (message === 'getAddressNonce') return json(ok(0));
      if (message === 'getLastBlockNumber') return json(ok(head));
      if (message === 'getNetworkInfo') return json(ok(windowNetworkInfo()));
      if (message === 'getTransactionStatus') return json({ result: 404, response: { state: 'unknown', checkedThroughBlock: head }, extra: { reason: 'not_found' }, require_reply: false });
      if (message === 'getTxByHash') return json({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: head }, require_reply: false });
      assert.equal(message, 'getBlockByNumber');
      return json(ok({ number: data.blockNumber, status: 'confirmed', hash: sha256Hex(String(data.blockNumber)),
        content: { previousHash: sha256Hex(String(data.blockNumber - 1)), ordered_transactions: [] } }));
    },
  } };
  const prove = createNeverSignedProof({ journal, artifactJournal: { get: async () => ({}) }, pins, address, stateLock: { held: () => true, path }, chain });
  const kept = await prove(line, path, []);
  assert.deepEqual([kept.reason, kept.outcome, kept.closingBlock], ['wallet-asked', undefined, undefined], 'an earlier close without a build is not replaced');
  line.closingBlock.build = WINDOW_BUILD;
  head = 113;
  assert.equal((await prove(line, path, [])).until, 130);
  head = 114;
  line.closingBlock = (await prove(line, path, [])).closingBlock;
  assert.deepEqual(line.closingBlock, { number: 114, hash: sha256Hex('114'), build: WINDOW_BUILD });
  head = 129;
  assert.equal((await prove(line, path, [])).outcome, undefined);
  head = 130;
  assert.equal((await prove(line, path, [])).reason, 'never-executed');
});

for (const state of ['approval', 'closing block']) test(`a saved ${state} waits for the commitment’s complete proof after restart`, async () => {
  const s = shop(), { key, hash, intent } = s.first;
  const approval = state === 'approval';
  const close = approval ? { hash, resolved: true, neverRuns: true } : {
    hash, nonce: 1, proven: true, sent: false, closingBlock: { number: 99, hash: sha256Hex('99'), build: WINDOW_BUILD }, head: 115, needed: 115,
  };
  s.artifacts.get(key).commitmentClose = close;
  s.node.neverRuns = approval;
  s.node.head = 115;
  await s.open()();
  const current = () => s.artifacts.get(key).commitmentClose;
  assert.equal(current().proven, undefined);
  assert.equal(current().resolved, undefined);
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  s.node.missing = 97;
  s.node.head = 116;
  await s.open()();
  assert.equal(current().closingBlock.number, 100);
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
  s.node.missing = undefined;
  await s.open()();
  assert.equal(current().proven, true);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.equal(s.saved.filter(name => name === 'approval').length, approval ? 0 : 1);
});

// The builds a node can report after a restart, other than the one the closing block was saved on.
const OTHER_BUILDS = {
  'unknown version': { versionInfo: { version: '1.0.0-rc.36' } },
  'another fork state': { forks: { referenceBlockRoom10: { activated: true }, nonceEnforcement: { activated: true, activationHeight: 7 } } },
  'a build without an execution window': { versionInfo: { version: '0.9.8' }, forks: {}, commit: QUALIFIED_LEGACY_ROOM1_COMMIT },
  'an unreadable build': { fail: 'getNetworkInfo' },
};
const SAVED_BUILD = { versionInfo: undefined, forks: undefined, commit: undefined, fail: undefined };
/** The label the seller saves for a build without a reviewed commit, with the fork states of WINDOW_BUILD. */
const labelOf = version => `${version} ${WINDOW_BUILD.split(' ')[1]}`;
const nothingEnded = (s, close, saves, label) => {
  assert.deepEqual(s.artifacts.get(s.first.key).commitmentClose.closingBlock, close, label);
  assert.equal(s.saved.slice(saves).some(name => name !== s.first.key), false, label);
  assert.equal(s.released(), false, label);
  assert.equal(s.ended(), undefined, label);
  assert.equal(s.held().state, 'held', label);
};

// The save that holds the proof comes after the mark, the block and the wait. A late one saves its progress four more times before it.
for (const [label, sent, head, proofSave] of [['never sent', false, 100, 4], ['sent', true, 100, 4], ['sent and closed late', true, 600, 8]]) {
  for (const stop of ['closing block', 'proof']) test(`a commitment ${label} and stopped after the save of its ${stop} ends only on the saved build`, async () => {
    const s = shop(stop === 'proof' ? proofSave : 2, sent), { key, intent } = s.first, close = () => s.artifacts.get(key).commitmentClose;
    const at = head === 600 ? 600 : 100, saved = { number: at, hash: sha256Hex(String(at)), build: WINDOW_BUILD };
    s.node.head = head;
    await s.open()();
    s.node.head = at + (sent ? 17 : 16);
    for (let turn = 0; turn < 4 && !s.stopped(); turn++) await s.open()();
    assert.equal(s.stopped(), true);
    assert.equal(close().proven, stop === 'proof' ? true : undefined);
    nothingEnded(s, saved, 0, 'the stop');
    const saves = s.saved.length;
    for (const [build, change] of Object.entries(OTHER_BUILDS)) {
      Object.assign(s.node, SAVED_BUILD, change);
      for (let turn = 0; turn < 2; turn++) await s.open()();
      nothingEnded(s, saved, saves, build);
    }
    Object.assign(s.node, SAVED_BUILD);
    for (let turn = 0; turn < 4 && !s.ended(); turn++) await s.open()();
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
    assert.equal(s.artifacts.get(key).stage, 'expired');
    assert.deepEqual(close().closingBlock, saved);
    assert.equal(s.saved.filter(name => name === 'approval').length, 1);
  });
}

test('no read of a commitment’s proof may show another build, nor the read after its closing block', async () => {
  for (let from = 1, ended = false; !ended; from++) {
    assert.ok(from < 30);
    const s = shop();
    let reads = 0;
    const changeAt = number => Object.defineProperty(s.node, 'versionInfo', { configurable: true, get: () => (++reads >= number ? { version: '1.0.0-rc.36' } : undefined) });
    changeAt(2);
    await s.open()();
    assert.equal(reads, 2);
    assert.equal(s.artifacts.get(s.first.key).commitmentClose.closingBlock, undefined);
    changeAt(Infinity);
    await s.open()();
    s.node.head = 116;
    reads = 0;
    changeAt(from);
    await s.open()();
    ended = reads < from;
    if (ended) assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
    else nothingEnded(s, { number: 100, hash: sha256Hex('100'), build: WINDOW_BUILD }, 0, `from read ${from}`);
    if (ended) assert.ok(from > 6, 'both proofs read the build at their start, during the window and at their end');
  }
});

for (const [label, sent, head, stop] of [
  ['never sent', false, 100, 2], ['never sent', false, 100, 4],
  ['sent', true, 100, 2], ['sent', true, 100, 4], ['sent and closed late', true, 600, 2],
  ['changed from the first proof read', false, 100, 0],
]) test(`a commitment ${label} after save ${stop} waits a full window on rc.34`, async t => {
  // rc.34 takes a closing block of its own and proves nothing from it. Only the reviewed rc.35 ends the commitment, after one more whole window.
  knownVersion(t, '1.0.0-rc.34');
  const s = stop ? shop(stop, sent) : shop(), { key, intent } = s.first;
  const wait = sent ? 17 : 16, at = head + wait;
  s.node.head = head;
  await s.open()();
  s.node.head = at;
  if (stop) {
    for (let turn = 0; turn < 4 && !s.stopped(); turn++) await s.open()();
    assert.equal(s.stopped(), true);
  }
  const close = () => s.artifacts.get(key).commitmentClose;
  assert.equal(close().closingBlock.number, head);
  assert.equal(close().proven, stop === 4 ? true : stop ? undefined : false);
  const saves = s.saved.length;
  const next = { number: at, hash: sha256Hex(String(at)), build: labelOf('1.0.0-rc.34') };
  s.node.versionInfo = { version: '1.0.0-rc.34' };
  for (const n of [at, at + wait - 1]) {
    s.node.head = n;
    await s.open()();
    nothingEnded(s, next, saves, label);
    assert.deepEqual([close().proven, close().resolved], [stop === 4 && n === at ? undefined : false, undefined]);
  }
  s.node.head++;
  for (let turn = 0; turn < 4; turn++) await s.open()();
  nothingEnded(s, next, saves, 'rc.34 after its whole window');
  assert.notEqual(close().proven, true);
  const end = s.node.head + 1, last = { number: end, hash: sha256Hex(String(end)), build: WINDOW_BUILD };
  s.node.versionInfo = undefined;
  for (const n of [end, end + wait - 1]) {
    s.node.head = n;
    for (let turn = 0; turn < 2; turn++) await s.open()();
    nothingEnded(s, last, saves, `back on rc.35 at ${n}`);
  }
  s.node.head++;
  for (let turn = 0; turn < 4 && !s.ended(); turn++) await s.open()();
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.equal(s.artifacts.get(key).stage, 'expired');
  assert.deepEqual(close().closingBlock, last);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

test('returning from rc.34 cannot revive the first closing block', async t => {
  knownVersion(t, '1.0.0-rc.34');
  const s = shop();
  await s.open()();
  const saves = s.saved.length;
  for (const [head, version, build] of [[116, '1.0.0-rc.34', labelOf('1.0.0-rc.34')], [132, '1.0.0-rc.35', WINDOW_BUILD]]) {
    Object.assign(s.node, { head, versionInfo: version === '1.0.0-rc.35' ? undefined : { version } });
    await s.open()();
    nothingEnded(s, { number: head, hash: sha256Hex(String(head)), build }, saves, version);
  }
});

// The reviewed release after rc.33, with the same window rules. A closing block saved on rc.33 frees nothing there: the sweep starts a
// new one, and nothing ends before that one has its whole window. A build that is not known starts none.
const BEFORE = { version: '1.0.0-rc.33' }, BEFORE_BUILD = labelOf(BEFORE.version);
const NEXT = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
const NEXT_BUILD = labelOf(`${NEXT.version}@${NEXT.commit}`);
const UNKNOWN = [{ ...NEXT, version: '1.0.0-rc.36' }, { ...NEXT, commit: 'a'.repeat(40) }, { ...NEXT, dirty: true }, { version: NEXT.version }];
for (const sent of [false, true]) for (const stop of ['closing block', 'proof']) {
  test(`a commitment ${sent ? 'sent' : 'never sent'} and stopped after the save of its ${stop} ends on another known build only after the whole window of a new closing block`, async () => {
    const s = shop(stop === 'proof' ? 4 : 2, sent), { key, intent } = s.first, close = () => s.artifacts.get(key).commitmentClose, wait = sent ? 17 : 16;
    s.node.versionInfo = BEFORE;
    const old = { number: 100, hash: sha256Hex('100'), build: BEFORE_BUILD }, at = 100 + wait, next = { number: at, hash: sha256Hex(String(at)), build: NEXT_BUILD };
    await s.open()();
    s.node.head = at;
    for (let turn = 0; turn < 4 && !s.stopped(); turn++) await s.open()();
    assert.equal(s.stopped(), true);
    // rc.33 no longer proves an end, so the row of the proof is the one an earlier release saved there.
    if (stop === 'proof') Object.assign(close(), { proven: true, sent, head: at, needed: at, reason: 'proof recorded' });
    const saves = s.saved.length, sweeps = async (versionInfo, head, expected, label) => {
      Object.assign(s.node, { versionInfo, head });
      for (let turn = 0; turn < 2; turn++) await s.open()();
      nothingEnded(s, expected, saves, label);
    };
    for (const info of UNKNOWN) await sweeps(info, at, old, `unknown build ${JSON.stringify(info)}`);
    await sweeps(NEXT, at, next, 'the end of the old window');
    assert.deepEqual([close().proven, close().resolved, close().checked], [false, undefined, undefined], 'nothing read for the old block is kept');
    await sweeps(BEFORE, at, next, 'the old build again');
    await sweeps(NEXT, at + wait - 1, next, 'one block before the end of the new window');
    for (const info of UNKNOWN) await sweeps(info, at + wait, next, `unknown build after the new window ${JSON.stringify(info)}`);
    Object.assign(s.node, { versionInfo: NEXT, head: at + wait });
    for (let turn = 0; turn < 4 && !s.ended(); turn++) await s.open()();
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
    assert.equal(s.artifacts.get(key).stage, 'expired');
    assert.deepEqual(close().closingBlock, next);
    assert.equal(s.saved.filter(name => name === 'approval').length, 1);
  });
}

for (const [label, refused] of [['names another connection', { route: 'TEST-other-connection' }], ['refuses', { routeLost: new Error('The proof connection changed') }]]) {
  test(`while the route check ${label} no closing block is saved and no commitment ends`, async () => {
    const s = shop(), { key, intent } = s.first, own = { route: undefined, routeLost: undefined };
    Object.assign(s.node, refused);
    for (let turn = 0; turn < 2; turn++) await s.open()();
    nothingEnded(s, undefined, 0, 'before the closing block');
    Object.assign(s.node, own);
    await s.open()();
    const saved = { number: 100, hash: sha256Hex('100'), build: WINDOW_BUILD };
    Object.assign(s.node, refused, { head: 116 });
    for (let turn = 0; turn < 2; turn++) await s.open()();
    nothingEnded(s, saved, 0, 'after the whole window');
    assert.equal(s.artifacts.get(key).commitmentClose.proven ?? false, false);
    Object.assign(s.node, own);
    for (let turn = 0; turn < 4 && !s.ended(); turn++) await s.open()();
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
    assert.equal(s.saved.filter(name => name === 'approval').length, 1);
  });
}

const proven = { proven: true, sent: false, head: 116, needed: 116, reason: 'proof recorded' };
for (const [state, fields, startup] of [
  ['waiting', { sent: false, head: 100, needed: 116, reason: 'waiting for confirmed blocks' }],
  ['shorter', { ...proven, head: 115, needed: 115 }],
  ['decided by its number', { resolved: true, numberUsedBy: sha256Hex('other') }],
  ['proven', proven],
  ['approved', { ...proven, resolved: true, neverRuns: true }],
  ['approved at startup', { ...proven, resolved: true, neverRuns: true }, true],
]) test(`a ${state} commitment whose closing block names no build stays held and keeps its block`, async () => {
  const s = shop(), { key, hash, intent } = s.first, number = state === 'shorter' ? 99 : 100;
  const block = { number, hash: sha256Hex(String(number)) }, close = { hash, nonce: 1, closingBlock: block, ...fields };
  const row = { ...s.artifacts.get(key), commitmentClose: close };
  s.node.neverRuns = fields.neverRuns;
  s.node.head = 200;
  for (const closingBlock of [block, { ...block, build: null }, { ...block, build: '' }]) {
    s.artifacts.set(key, { ...row, commitmentClose: { ...close, closingBlock } });
    for (let turn = 0; turn < 2; turn++) await s.open()(startup);
    assert.deepEqual(s.artifacts.get(key), { ...row, commitmentClose: { ...close, closingBlock } });
    nothingEnded(s, closingBlock, 0, String(closingBlock.build));
    assert.deepEqual(s.saved, []);
    assert.equal(s.held().write.reason, `Commitment deadline reached. Its saved closing block ${number} names no known node build, so nothing is proven from it and it is not replaced. Only a person can close it.`);
  }
  s.artifacts.set(key, { ...row, commitmentClose: { ...close, closingBlock: { ...block, build: WINDOW_BUILD } } });
  for (let turn = 0; turn < 3; turn++) await s.open()(startup);
  assert.equal(s.ended(), intent.input.artifact.agreementHash, 'with its build it ends');
});

for (const [label, change] of [
  ['a missing parent', block => { delete block.content.previousHash; }],
  ['a null parent', block => { block.content.previousHash = null; }],
  ['a malformed parent', block => { block.content.previousHash = 'other'; }],
  ['another network', block => { block.network = 'another'; }],
  ['another content chain', block => { block.content.chainIdentity = 'b'.repeat(64); }],
]) test(`a late commitment waits for a complete window after reading ${label}`, async () => {
  const s = shop(0, true);
  s.node.head = 300;
  await s.open()();
  s.node.head = 317;
  s.node.editBlock = block => { if (block.number === 98) change(block); };
  for (let turn = 0; turn < 2; turn++) await s.open()();
  assert.equal(s.released(), false);
  s.node.editBlock = block => { block.network = pins.network; block.content.chainIdentity = pins.chainIdentity; };
  for (let turn = 0; turn < 2; turn++) await s.open()();
  assert.equal(s.released(), true);
});

for (const version of [undefined, '1.0.0-rc.34']) test(`an active room fork with version ${version} cannot set the first closing block`, async () => {
  const s = shop();
  useNumber(s.node, 97);
  s.node.head = 116;
  s.node.versionInfo = { version };
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  assert.equal(s.artifacts.get(s.first.key).commitmentClose?.closingBlock, undefined);
  s.node.versionInfo = windowNetworkInfo().nodeVersion;
  await s.open()();
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

for (const version of [undefined, 33, '1.0.0-rc.34', '0.9.8']) test(`a late commitment waits when version ${version} does not name the active room fork`, async () => {
  const s = shop(0, true);
  s.node.head = 300;
  await s.open()();
  s.node.head = 317;
  s.node.versionInfo = { version };
  for (let turn = 0; turn < 2; turn++) await s.open()();
  assert.equal(s.released(), false);
  s.node.versionInfo = windowNetworkInfo().nodeVersion;
  for (let turn = 0; turn < 2; turn++) await s.open()();
  assert.equal(s.released(), true);
});

test('a late commitment reads a prefix from an earlier rule again', async () => {
  const s = shop(0, true);
  s.node.head = 300;
  await s.open()();
  s.node.head = 317;
  await s.open()();
  const { checked } = s.artifacts.get(s.first.key).commitmentClose;
  checked.scope = JSON.stringify(JSON.parse(checked.scope).slice(-9));
  s.node.blocks.length = 0;
  s.node.missing = 98;
  await s.open()();
  assert.ok(s.node.blocks.some(read => read.number === 98));
  assert.equal(s.released(), false);
});

test('a late commitment requires the parent of the closing successor on its first read', async () => {
  const s = shop(0, true);
  s.node.head = 300;
  await s.open()();
  s.node.head = 317;
  let once = true;
  s.node.editBlock = block => {
    if (once && block.number === 301) { delete block.content.previousHash; once = false; }
  };
  await s.open()();
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.checked, undefined);
});

for (const fault of ['missing', 'unreadable', 'listedAt']) test(`a middle block ${fault} only under the lock holds the commitment`, async () => {
  let time = 0;
  const s = shop(), sweep = s.open(() => time);
  await sweep();
  if (fault === 'listedAt') useNumber(s.node, 97);
  s.node.head = 116;
  s.node.onLock = () => { s.node[fault] = 96; };
  await sweep();
  assert.ok(s.node.blocks.some(read => read.locked && read.number === 96));
  assert.deepEqual(s.node.blocks.filter(read => read.number === 96).map(read => read.locked), [false, true]);
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  s.node.onLock = undefined;
  s.node[fault] = undefined;
  time += 120_000;
  await sweep();
  if (fault === 'listedAt') {
    assert.equal(s.held().state, 'held');
    assert.equal(s.released(), false);
    assert.equal(s.ended(), undefined);
    assert.equal(s.saved.filter(name => name === 'approval').length, 0);
    assert.equal(s.artifacts.get('dacs/locked-window/v1/commitment/' + s.first.hash).witness.prefix.listed.number, 96);
    return;
  }
  assert.equal(s.released(), true);
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

for (const change of ['another network', 'another commitment hash', 'missing last block', 'different last block']) {
  test(`a saved prefix with ${change} cannot end a commitment`, async () => {
    const s = shop(0, true);
    s.node.head = 300;
    await s.open()();
    s.node.head = 317;
    await s.open()();
    const { checked } = s.artifacts.get(s.first.key).commitmentClose;
    const scope = JSON.parse(checked.scope);
    assert.equal(scope[4], s.first.hash);
    if (change === 'another network') scope[1] = 'other';
    if (change === 'another commitment hash') scope[4] = sha256Hex('another commitment');
    checked.scope = JSON.stringify(scope);
    if (change === 'missing last block') s.node.missing = checked.number;
    if (change === 'different last block') s.node.editBlock = block => {
      if (block.number === checked.number) block.hash = sha256Hex('another block');
    };
    s.node.blocks.length = 0;
    await s.open()();
    const expectedRead = change === 'missing last block' ? checked.number : 98;
    assert.ok(s.node.blocks.some(read => read.number === expectedRead));
    assert.equal(s.ended(), undefined);
    assert.equal(s.released(), false);
    assert.ok(!s.saved.includes('approval'));
  });
}

// The window is 211 blocks, from the signed height 89 to the closing block 300. Every block of it is read and none lists the commitment.
const SIGNED_HEIGHT = 89, LONG_CLOSE = 300;
async function longWindowTurns(l2psSettlement) {
  const s = shop(0, true, SIGNED_HEIGHT);
  s.node.forks = { ...windowNetworkInfo().forks, l2psSettlement };
  if (!l2psSettlement) delete s.node.forks.l2psSettlement;
  s.node.head = LONG_CLOSE;
  await s.open()();
  s.node.head = LONG_CLOSE + 17;
  for (let turn = 0; turn < 4; turn++) await s.open()();
  const read = new Set(s.node.blocks.map(({ number }) => number));
  for (let number = SIGNED_HEIGHT; number <= LONG_CLOSE + 16; number++) assert.ok(read.has(number), `block ${number} was read`);
  const { closingBlock, checked } = s.artifacts.get(s.first.key).commitmentClose;
  assert.deepEqual([closingBlock.number, checked.number], [LONG_CLOSE, LONG_CLOSE]);
  return s;
}

for (const [label, l2psSettlement] of [
  ['is not active', { activated: false, activationHeight: null }],
  ['is active only from the signed height', { activated: true, activationHeight: SIGNED_HEIGHT }],
  ['is not named', undefined],
]) test(`a window of more than 200 blocks frees nothing when l2psSettlement ${label}`, async () => {
  const s = await longWindowTurns(l2psSettlement);
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  assert.ok(!s.saved.includes('approval'));
});

for (const activationHeight of [0, SIGNED_HEIGHT - 1]) test(`a window of more than 200 blocks ends the commitment when l2psSettlement is active from block ${activationHeight}`, async () => {
  const s = await longWindowTurns({ activated: true, activationHeight });
  assert.equal(s.released(), true);
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

test('neither a late nor a never-transmitted commitment is freed on rc.33', async () => {
  for (const transmitted of [true, false]) {
    const s = shop(0, transmitted);
    s.node.versionInfo = { version: '1.0.0-rc.33' };
    s.node.head = 300;
    await s.open()();
    s.node.head = 317;
    await s.open()();
    assert.equal(s.released(), false);
    assert.equal(s.ended(), undefined);
  }
});
