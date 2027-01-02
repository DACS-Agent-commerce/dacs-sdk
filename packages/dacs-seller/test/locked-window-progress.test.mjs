import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction as signNode } from '../../../test/helpers/node-transaction-answer.mjs';
import { RC35_COMMIT, RC35_VERSION, rc35NetworkInfo } from '../../../test/helpers/rc35-node-answer.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { address, claim, closeSource, json, ok, pins, shop, useNumber } from './helpers/commitment-close-world.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';
import { confirmationFor, requestFor, T0 } from './helpers/d5-policy-fixtures.mjs';
import { WINDOW_BUILD } from './helpers/asked-line-world.mjs';

const path = import.meta.filename, stateLock = { held: () => true, path };
// The build and fork facts the wallet's transport saves with an end. Unlike WINDOW_BUILD its build has no fork states.
const RC35_MARK = { build: RC35_VERSION + '@' + RC35_COMMIT, forks: { l2psSettlement: 0, referenceBlockRoom10: true } };
const RC33_MARK = { build: '1.0.0-rc.33' };
const blockHash = n => sha256Hex(String(n));
const heights = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const restart = store => new Map(JSON.parse(JSON.stringify([...store])));

function clock(t) {
  const { timeout } = AbortSignal;
  let deadline;
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms !== 30_000) return timeout(ms);
    deadline = new AbortController();
    return deadline.signal;
  });
  return () => deadline.abort(new DOMException('slow chain', 'TimeoutError'));
}

function fixture(t, delivery) {
  const expire = clock(t);
  const scope = { ...pins }, reads = [];
  const node = { head: 230, number: 0, known: true };
  const request = requestFor({ artifactKind: delivery ? 'Deliverable' : 'FinalityCommitmentRecord',
    walletAddress: address, writer: claim, sourceBinding: pins });
  const content = { ...confirmationFor(request).response.data.transaction.content, reference_block: 99 };
  const tx = signedTransaction(content);
  const world = { scope, reads, tx, node, store: new Map(), claims: new Map(), reference: 99, close: 210, connection: {}, transportMark: RC35_MARK };
  world.run = async (limit = Infinity) => {
    const { reference, close, store, connection } = world;
    request.content.timestamp = world.tx.content.timestamp;
    node.blocks = [];
    node.calls = [];
    const closingBlock = { number: close, hash: world.closingHash ?? blockHash(close), build: WINDOW_BUILD };
    const line = { operationId: 'approved', walletAsked: true, request, referenceBlock: 99 };
    const states = ['signed', 'confirm-started', 'confirm-acknowledged'];
    if (delivery) states.push('dispatch-started');
    const lane = nativeWalletLaneKey(scope, address);
    const rows = signedHistory(world.tx, { lane, operationId: line.operationId, states });
    rows[2][1].confirmation = { response: { data: { reference_block: reference } } };
    if (delivery) {
      rows.push(['devnet/native-transfer/' + world.tx.hash, { hash: world.tx.hash, nonce: 1, signedTransaction: world.tx,
        networkBinding: scope, storageWriteReferenceBlock: reference, storageWriteTries: { count: 0, lastAt: T0 },
        closing: { ...world.transportMark, block: { number: close, hash: closingBlock.hash } },
        stage: 'failed', failure: { blockNumber: close, nonceFence: 0 } }]);
    } else line.closingBlock = closingBlock;
    const base = closeSource(scope, world.tx, node, () => {}, stateLock.held);
    const chain = { source: { ...base, currentLocal: () => ({ connectionId: connection }), async fetchImpl(url, options) {
      const { message, data } = JSON.parse(options.body).params[0];
      if (world.expireOn === message) {
        expire();
        options.signal.throwIfAborted();
      }
      if (message === 'getBlockByNumber' && data.blockNumber > limit) {
        if (world.refuse === data.blockNumber) return new Response(null, { status: 503 });
        await new Promise(resolve => setImmediate(resolve));
        expire();
        options.signal.throwIfAborted();
      }
      if (message === 'getTxByHash' && world.body) return world.body(options.signal, expire);
      const own = world.answer?.(message, data);
      if (own !== undefined) return json(ok(own));
      return base.fetchImpl(url, options);
    } } };
    const saved = key => store.get(key) ?? world.claims.get(key);
    const locks = world.locks = [];
    const artifactJournal = {
      withOwnedOrAcquiredLane(key, work) { locks.push(key); return work(); },
      get: async key => {
        reads.push(key);
        if (world.unread === key) throw new Error('row unavailable');
        return structuredClone(saved(key));
      },
      async compareAndPut(key, expected, value) {
        assert.deepEqual(saved(key), expected);
        // Count resumable data independently of an empty first claim.
        if (!store.has(key) && value.consumed && !value.witness) world.claims.set(key, structuredClone(value));
        else { world.claims.delete(key); store.set(key, structuredClone(value)); }
      },
      put: async (key, value) => store.set(key, structuredClone(value)) };
    const journal = { entries: async () => rows, withOwnedOrAcquiredLane: artifactJournal.withOwnedOrAcquiredLane };
    const prove = createNeverSignedProof({ journal, artifactJournal, pins: scope, address, stateLock, chain });
    const result = await prove(line, path, []);
    const all = node.blocks.map(b => b.number);
    // The used-number lookup may read genesis before opening the signed window.
    world.blocks = node.number && all[0] === 0 ? all.slice(1) : all;
    return result;
  };
  world.slow = async limit => {
    const result = await world.run(limit ?? 143);
    assert.equal(result.outcome, undefined);
    assert.equal(world.blocks[0], 99, JSON.stringify(result));
    assert.equal(world.store.size, 1, 'a timeout must save checked blocks');
    world.store = restart(world.store);
    world.connection = {};
    return [...world.store.keys()][0];
  };
  return world;
}

const reviewedNode = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
for (const used of [false, true]) test('an approval rechecks its signed delivery from the new transport window, number used=' + used, async t => {
  const w = fixture(t, true);
  w.transportMark = RC33_MARK;
  w.node.versionInfo = reviewedNode;
  if (used) useNumber(w.node, 105);
  const mark = 'dacs/approval-closing/v1/' + w.tx.hash;
  const first = await w.run();
  assert.equal(first.outcome, undefined);
  assert.equal(first.until, 246);
  assert.equal(first.closingBlock, undefined, 'the ledger still matches the transport end');
  assert.deepEqual(w.store.get(mark).block, { number: 230, hash: blockHash(230),
    build: WINDOW_BUILD.replace('1.0.0-rc.33', reviewedNode.version + '@' + reviewedNode.commit) });
  assert.ok(w.node.blocks.every(block => block.locked));
  w.store = restart(w.store);
  w.connection = {};
  w.node.head = 245;
  assert.equal((await w.run()).outcome, undefined);
  w.node.head++;
  const result = await w.run();
  assert.equal(result.outcome, 'released', JSON.stringify(result));
  assert.equal(result.reason, 'never-executed');
  // The proof ends with the block of the other write that used the number.
  assert.deepEqual(w.blocks, [...heights(99, 246), ...(used ? [105] : [])]);
});

for (const seen of ['listed', 'included']) test('a ' + seen + ' delivery keeps the renewed approval held', async t => {
  const w = fixture(t, true);
  w.transportMark = RC33_MARK;
  w.node.versionInfo = reviewedNode;
  assert.equal((await w.run()).until, 246);
  w.node.head = 246;
  if (seen === 'listed') w.node.listedAt = 104;
  else w.node.included = true;
  assert.equal((await w.run()).outcome, undefined);
});

test('a different commit and a lower head cannot restart a delivery approval', async t => {
  const w = fixture(t, true);
  w.transportMark = RC33_MARK;
  const key = 'dacs/approval-closing/v1/' + w.tx.hash;
  w.node.versionInfo = { ...reviewedNode, commit: 'a'.repeat(40) };
  assert.equal((await w.run()).outcome, undefined);
  assert.equal(w.store.has(key), false);
  w.node.versionInfo = reviewedNode;
  w.node.head = w.close - 1;
  assert.equal((await w.run()).outcome, undefined);
  assert.equal(w.store.has(key), false);
  w.node.head = w.close;
  assert.equal((await w.run()).until, w.close + 16);
  assert.equal(w.store.get(key).block.number, w.close);
});

test('a node change inside a sent commitment window frees nothing, and the new node frees the wallet for its next write', async () => {
  const s = shop(0, true), { key } = s.first, close = () => s.artifacts.get(key).commitmentClose;
  const held = async (number, version) => {
    await s.open()();
    assert.equal(close().closingBlock.number, number);
    assert.ok(close().closingBlock.build.startsWith(version + ' '), close().closingBlock.build);
    assert.deepEqual([close().proven, s.released(), s.held().state], [false, false, 'held']);
    assert.equal(await s.completeNext(), false);
  };
  s.node.versionInfo = { version: '1.0.0-rc.33' };
  await held(100, '1.0.0-rc.33');
  s.node.head = 108;
  s.node.versionInfo = reviewedNode;
  const build = reviewedNode.version + '@' + reviewedNode.commit;
  await held(108, build);
  // Block 117 would have ended the window of the old build.
  s.node.head = 124;
  await held(108, build);
  s.node.head = 125;
  s.node.blocks = [];
  await s.open()();
  const read = new Set(s.node.blocks.map(({ number }) => number));
  for (const number of heights(89, 125)) assert.ok(read.has(number), 'missing block ' + number);
  assert.deepEqual([s.released(), s.held().state], [true, 'free']);
  assert.equal(await s.completeNext(), true);
});

for (const fault of ['deadline', 'refusal', 'other interruption']) {
  test('delivery reads HTTP headers before a body ' + fault, async t => {
    const w = fixture(t, true);
    let interrupted = false;
    w.body = (signal, expire) => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"result":')); },
      pull(controller) {
        interrupted = true;
        expire();
        controller.error(fault === 'deadline' ? signal.reason : new DOMException('interrupted', 'AbortError'));
      },
      cancel() { interrupted = true; expire(); },
    }), { status: fault === 'refusal' ? 503 : 200, headers: { 'content-type': 'application/json' } });
    assert.equal((await w.run()).outcome, undefined);
    assert.equal(interrupted, true);
    assert.deepEqual(w.blocks, heights(99, 226));
    if (fault === 'deadline') assert.equal([...w.store.values()][0].prefix.last.number, 209);
    else assert.equal(w.store.size, 0);
    w.store = restart(w.store);
    w.connection = {};
    delete w.body;
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(fault === 'deadline' ? 209 : 99, 226));
  });
}

for (const delivery of [false, true]) {
  const label = delivery ? 'transport close' : 'signed commitment';
  for (const reopen of [false, true]) test(label + ' finishes across several deadlines, restart=' + reopen, async t => {
    const w = fixture(t, delivery);
    if (delivery && reopen) useNumber(w.node, 105);
    let first = 99;
    for (let turn = 0; turn < 6; turn++) {
      const result = await w.run(first + 44);
      assert.equal(w.blocks[0], first, JSON.stringify(result));
      if (result.outcome) {
        assert.ok(turn >= 2);
        assert.equal(result.reason, 'never-executed');
        assert.equal(result.numberUsed, delivery && reopen || undefined);
        assert.deepEqual(w.blocks, [...heights(first, 226), ...(delivery && reopen ? [105] : [])]);
        for (const rpc of ['getLastBlockNumber', 'getNetworkInfo']) assert.ok(w.node.calls.filter(m => m === rpc).length >= 2);
        for (const rpc of ['getTransactionStatus', 'getTxByHash']) assert.ok(w.node.calls.includes(rpc));
        return;
      }
      first = Math.min(w.close - 1, first + 39); // 45 fresh blocks, less the anchor itself and five linked successors.
      if (reopen) { w.store = restart(w.store); w.connection = {}; }
    }
    assert.fail('still held');
  });

  test(label + ' never looks up an earlier hash on a first try', async t => {
    const w = fixture(t, delivery);
    const key = await w.slow();
    const old = w.tx.hash;
    w.tx = signedTransaction({ ...w.tx.content, timestamp: 12345 });
    assert.notEqual(w.tx.hash, old);
    w.reads.length = 0;
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(99, 226));
    assert.ok(!w.reads.includes(key));
  });

  for (const field of ['hash', 'network', 'chain identity', 'build', 'reference', 'closing height', 'closing hash']) {
    test(label + ' drops progress for another ' + field, async t => {
      const w = fixture(t, delivery);
      const key = await w.slow();
      let active = key;
      if (field === 'hash') {
        const old = w.tx.hash;
        w.tx = signedTransaction({ ...w.tx.content, timestamp: 12345 });
        assert.notEqual(w.tx.hash, old);
        active = key.replace(old, w.tx.hash);
        w.store.set(active, w.store.get(key));
      }
      if (field === 'network') w.scope.network = 'another';
      if (field === 'chain identity') w.scope.chainIdentity = 'b'.repeat(64);
      if (field === 'build') w.node.versionInfo = { version: '1.0.0-rc.33', commit: 'different' };
      if (field === 'reference') w.reference++;
      if (field === 'closing height') { w.closingHash = blockHash(w.close); w.close++; }
      if (field === 'closing hash') w.closingHash = blockHash(500);
      const saved = w.store.get(active);
      assert.equal((await w.run()).outcome, undefined);
      assert.ok(!w.blocks.includes(138));
      assert.notDeepEqual(w.store.get(active), saved);
    });
  }

  for (const fault of ['damage', 'gap', 'old format', 'older head']) {
    test(label + ' discards progress with ' + fault, async t => {
      const w = fixture(t, delivery);
      const key = await w.slow();
      const row = w.store.get(key);
      if (fault === 'damage') row.prefix.last.hash = 'f'.repeat(64);
      if (fault === 'gap') row.prefix.first++;
      if (fault === 'old format') w.store.set(key, { checked: row.prefix });
      if (fault === 'older head') w.node.head--;
      assert.equal((await w.run()).outcome, undefined);
      assert.deepEqual(w.blocks, []);
      assert.equal((await w.run()).outcome, 'released');
      assert.deepEqual(w.blocks, heights(99, 226));
    });
  }

  test(label + ' never renews progress when a refusal and a timeout share a batch', async t => {
    const w = fixture(t, delivery);
    await w.slow();
    w.refuse = 184;
    assert.equal((await w.run(182)).outcome, undefined);
    assert.equal(w.blocks[0], 138);
    w.connection = {};
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(99, 226));
  });

  test(label + ' can retry after the deadline interrupts the final body read', async t => {
    const w = fixture(t, delivery);
    w.expireOn = 'getTxByHash';
    await w.slow(Infinity);
    w.expireOn = null;
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(209, 226));
    assert.ok(w.node.calls.includes('getTransactionStatus'));
    assert.ok(w.node.calls.includes('getTxByHash'));
  });

  test(label + ' consumes progress even if the opening build read fails', async t => {
    const w = fixture(t, delivery);
    await w.slow();
    w.node.fail = 'getNetworkInfo';
    assert.equal((await w.run()).outcome, undefined);
    delete w.node.fail;
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(99, 226));
  });

  test(label + ' rejects a changed last saved block and restarts from the reference', async t => {
    const w = fixture(t, delivery);
    await w.slow();
    w.node.editBlock = block => { if (block.number === 138) block.hash = blockHash(500); };
    assert.equal((await w.run()).outcome, undefined);
    assert.equal(w.blocks[0], 138);
    w.node.editBlock = undefined;
    w.connection = {};
    assert.equal((await w.run()).outcome, 'released');
    assert.equal(w.blocks[0], 99);
  });

  test(label + ' saves only blocks followed by five checked successors', async t => {
    const w = fixture(t, delivery);
    await w.slow();
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, heights(138, 226));
  });

  test(label + ' carries a listing through restart even when later replies omit it', async t => {
    const w = fixture(t, delivery);
    w.node.listedAt = 110;
    await w.slow();
    delete w.node.listedAt;
    assert.equal((await w.run()).outcome, undefined);
    assert.equal(w.blocks[0], 138);
    assert.ok(!w.blocks.includes(110));
    // The failed attempt spent its right to skip blocks, but the listing
    // remains evidence against absence after another shutdown.
    w.store = restart(w.store);
    w.connection = {};
    assert.equal((await w.run()).outcome, undefined);
    assert.deepEqual(w.blocks.slice(0, 12), heights(99, 110));
  });

  for (const failure of ['block', 'status', 'body', 'contradiction']) test(label + ' consumes a full prefix on ' + failure, async t => {
    const w = fixture(t, delivery);
    if (failure === 'contradiction') {
      // An inconclusive status still allows a full retry. A confirmed block
      // listing below is stronger and must survive the very same retry.
      await w.slow(218);
      w.node.included = true;
      assert.equal((await w.run()).outcome, undefined);
      assert.equal(w.blocks[0], 209);
      delete w.node.included;
      w.connection = {};
      assert.equal((await w.run()).outcome, 'released');
      assert.deepEqual(w.blocks, heights(99, 226));
    }
    await w.slow(218);
    if (failure === 'block') w.node.unreadable = 212;
    if (failure === 'status') w.node.fail = 'getTransactionStatus';
    if (failure === 'body') w.node.fail = 'getTxByHash';
    if (failure === 'contradiction') w.node.listedAt = 213;
    assert.equal((await w.run()).outcome, undefined);
    assert.equal(w.blocks[0], 209);
    delete w.node.unreadable;
    delete w.node.listedAt;
    delete w.node.fail;
    w.connection = {};
    const retry = await w.run();
    if (failure === 'contradiction') {
      assert.equal(retry.outcome, undefined);
      assert.equal([...w.store.values()][0].witness.prefix.listed.number, 213);
    } else assert.equal(retry.outcome, 'released');
    assert.deepEqual(w.blocks, heights(99, 226));
  });
}

test('the short retained commitment repeats the boundary and finishes under both locks after restart', async t => {
  const expire = clock(t), s = shop(0, true);
  const { node } = s;
  node.head = 210;
  await s.open()();
  node.head = 227;
  let first = 89;
  for (let turn = 0; turn < 6; turn++) {
    node.blocks = [];
    node.editBlock = (block, locked) => {
      if (locked && node.blocks.filter(b => b.locked).length > 47) expire();
    };
    await s.open()();
    const locked = node.blocks.filter(b => b.locked).map(b => b.number);
    assert.deepEqual(locked.slice(0, 3), [210, 211, first]);
    if (s.released()) {
      assert.ok(turn >= 2);
      assert.deepEqual(locked.slice(2), heights(first, 227));
      assert.equal(s.held().state, 'free');
      return;
    }
    assert.equal(s.held().state, 'held');
    first += 39;
  }
  assert.fail('still held');
});

test('delivery cannot use shared interior blocks after a refused first status', async t => {
  const w = fixture(t, true);
  w.node.fail = 'getTransactionStatus';
  assert.equal((await w.run()).outcome, undefined);
  assert.deepEqual(w.blocks, heights(99, 226));
  assert.equal(w.store.size, 0);
  delete w.node.fail;
  w.node.unreadable = 110;
  assert.equal((await w.run()).outcome, undefined);
  assert.ok(w.blocks.includes(110));
});

for (const delivery of [false, true]) test('approval owns the nonce and artifact before taking a fresh token, delivery=' + delivery, async t => {
  const w = fixture(t, delivery);
  const key = await w.slow();
  const first = w.store.get(key).token;
  assert.equal(typeof first, 'string');
  assert.equal(w.locks[0], nativeWalletLaneKey(w.scope, address));
  assert.match(w.locks[1], /^demo\/artifact\//);
  w.node.fail = 'getNetworkInfo';
  assert.equal((await w.run()).outcome, undefined);
  const claimed = w.store.get(key);
  assert.equal(claimed.consumed, true);
  assert.equal(typeof claimed.token, 'string');
  assert.notEqual(claimed.token, first);
});

for (const slow of ['status', 'save']) test('a second process cannot restore a clean prefix after a newer listing, slow ' + slow,
  { timeout: 15000 }, async t => {
    const { fork } = await import('node:child_process');
    const { once } = await import('node:events');
    const expire = turnClock(t), s = shop(0, true);
    const { node, first, artifacts } = s;
    node.head = 210;
    await s.open()();
    const key = 'dacs/locked-window/v1/commitment/' + first.hash;
    const child = fork(new URL('./helpers/window-writer.mjs', import.meta.url));
    const exited = once(child, 'exit');
    t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
    const read = async () => (await Promise.race([once(child, 'message'), exited]))[0];
    child.send({ slow, tx: first.tx, closingBlock: artifacts.get(first.key).commitmentClose.closingBlock });
    let paused = false, fenced = false, newer;
    for (;;) {
      const msg = await read();
      assert.ok(msg?.action, 'old process ended without reporting its result');
      if (msg.action === 'done') {
        assert.equal(msg.result.proven, undefined);
        break;
      }
      if (msg.action === 'pause') {
        paused = true;
        node.head = 227;
        const underLocks = [];
        node.windowRead = (_, both) => underLocks.push(both);
        // The preflight stops before reaching the listing. Process two
        // first sees it in a fresh locked scan, with several batches left.
        node.editBlock = (block, locked) => { if (!locked && block.number === 100) expire(); };
        await s.open()();
        node.blocks = [];
        node.editBlock = (block, locked) => {
          if (locked && block.number === 110) block.content.ordered_transactions.push(first.hash);
          if (locked && node.blocks.filter(b => b.locked).length > 47) expire();
        };
        await s.open()();
        assert.ok(underLocks.length && underLocks.every(Boolean));
        newer = structuredClone(artifacts.get(key));
        assert.equal(newer?.prefix?.listed?.number, 110);
        assert.equal(newer.witness.prefix.listed.number, 110);
        child.send({});
      } else {
        if (msg.action === 'get') {
          assert.ok([key, key.replace('/commitment/', '/approval/')].includes(msg.key));
          child.send({ value: artifacts.get(msg.key) });
        }
        else {
          assert.equal(msg.key, key);
          const { isDeepStrictEqual } = await import('node:util');
          fenced = msg.action === 'compare' && !isDeepStrictEqual(artifacts.get(key), msg.expected);
          if (!fenced) artifacts.set(key, msg.value);
          child.send({ fenced });
        }
      }
    }
    assert.ok(paused && fenced);
    assert.deepEqual(artifacts.get(key), newer);
    delete node.editBlock;
    await s.open()();
    assert.equal(s.held().state, 'held');
    assert.equal(s.released(), false);
    assert.equal(artifacts.get(key).witness.prefix.listed.number, 110);
  });

for (const delivery of [false, true]) {
  const role = delivery ? 'delivery' : 'commitment';
  for (const change of ['read error', 'build', 'close']) test(role + ' keeps the listing across a ' + change, async t => {
    const w = fixture(t, delivery);
    w.node.listedAt = 110;
    const key = await w.slow();
    delete w.node.listedAt;
    assert.equal((await w.run()).outcome, undefined);
    const before = structuredClone(w.store.get(key));
    assert.equal(before.witness.prefix.listed.number, 110);
    if (change === 'read error') w.unread = key;
    if (change === 'build') w.node.versionInfo = { version: '1.0.0-rc.33', commit: 'different' };
    if (change === 'close') w.close++;
    assert.equal((await w.run(143)).outcome, undefined);
    if (w.unread) assert.deepEqual(w.store.get(key), before, 'a read error permits no write');
    assert.deepEqual(w.store.get(key).witness, before.witness);
    w.store = restart(w.store);
    delete w.unread;
    delete w.node.versionInfo;
    w.close = 210;
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await w.run()).outcome, undefined);
      assert.equal(w.store.get(key).witness.prefix.listed.number, 110);
    }
  });

  test(role + ' keeps a listing even when a sibling read in the first batch fails', async t => {
    const w = fixture(t, delivery);
    w.node.unreadable = 108;
    w.node.listedAt = 110;
    assert.equal((await w.run()).outcome, undefined);
    assert.ok(w.blocks.includes(110));
    const [row] = w.store.values();
    assert.equal(row?.witness?.prefix.listed.number, 110);
    assert.equal(row.prefix, undefined);
    delete w.node.unreadable;
    delete w.node.listedAt;
    w.store = restart(w.store);
    assert.equal((await w.run()).outcome, undefined);
  });
}

function turnClock(t) {
  const { setTimeout } = globalThis;
  let expire;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== 30_000) return setTimeout(callback, ms, ...args);
    expire = callback;
  });
  return () => expire();
}

for (const restart of [false, true]) for (const budget of [47, 175]) {
  test('short sweep finishes with one shared budget of ' + budget + ' blocks, restart=' + restart, async t => {
    const expire = turnClock(t), s = shop(0, true);
    const { node, artifacts, first } = s;
    let sweep = s.open();
    node.head = 210;
    await sweep();
    node.head = 227;
    const key = 'dacs/locked-window/v1/commitment/' + first.hash;
    let boundary = 89;
    for (let turn = 0; turn < 8; turn++) {
      if (restart) sweep = s.open();
      node.blocks = [];
      node.editBlock = () => { if (node.blocks.length > budget) expire(); };
      await sweep();
      await new Promise(resolve => setImmediate(resolve));
      const locked = node.blocks.filter(b => b.locked).map(b => b.number);
      if (turn === 0) {
        const mark = artifacts.get(first.key).commitmentClose.lockNext;
        assert.deepEqual(mark, { hash: first.hash, fresh: budget === 47 });
        assert.equal(s.released(), false);
        if (budget === 47) {
          assert.deepEqual(locked, []);
          assert.equal(artifacts.has(key), false);
          continue;
        }
      } else assert.ok(node.blocks.every(b => b.locked), 'preflight spent the next turn');
      assert.deepEqual(locked.slice(0, 3), [210, 211, boundary]);
      if (s.released()) {
        assert.ok(turn > 0);
        assert.deepEqual(locked.slice(2), heights(boundary, 227));
        assert.equal(s.held().state, 'free');
        assert.equal(s.saved.filter(name => name === 'approval').length, 1);
        return;
      }
      assert.equal(s.held().state, 'held');
      const next = artifacts.get(key).prefix.last.number;
      assert.ok(next > boundary);
      boundary = next;
    }
    assert.fail('finite window did not finish');
  });
}

for (const pause of ['status', 'save']) test('sweep drains a slow locked ' + pause + ' before giving either lock back', async t => {
  const expire = turnClock(t), s = shop(0, true);
  const { node } = s;
  node.head = 210;
  await s.open()();
  node.head = 227;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let elapsed = false;
  node.onRead = async (locked, options) => {
    if (!locked || elapsed || !options.body || JSON.parse(options.body).params[0].message !== 'getTxByHash') return;
    elapsed = true;
    expire();
    if (pause === 'status') { started.resolve(); await gate.promise; }
  };
  node.beforeWindowWrite = async value => {
    if (pause === 'save' && value.prefix) { started.resolve(); await gate.promise; }
  };
  let ended = false;
  const running = s.open()().finally(() => { ended = true; });
  try {
    await Promise.race([started.promise, running]);
    assert.ok(node.ownsBoth());
    assert.equal(ended, false);
    assert.equal(s.released(), false);
  } finally { gate.resolve(); await running; }
  assert.equal(node.ownsBoth(), false);
  assert.ok(node.windowWrites.at(-1)?.prefix);
  assert.ok(node.windowWrites[0].token);
  assert.equal(s.held().state, 'held');
});

for (const close of [210, 600]) test('preflight keeps a late sibling after a failed block, close ' + close, async () => {
  const s = shop(0, true), { node, first, artifacts } = s;
  node.head = close;
  await s.open()();
  node.head += 17;
  // The short scan reads 95–97 together. The long scan reads 89–108 together.
  const failed = close === 210 ? 95 : 89;
  node.unreadable = failed;
  node.listedAt = 96;
  node.onRead = async (locked, options) => {
    if (!locked && options.body && JSON.parse(options.body).params[0].data.blockNumber === 96) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  await s.open()();
  const key = 'dacs/locked-window/v1/commitment/' + first.hash;
  assert.deepEqual(node.blocks.filter(b => b.number === failed || b.number === 96),
    [{ number: failed, locked: false }, { number: 96, locked: false }]);
  assert.equal(artifacts.get(key).witness.prefix.listed.number, 96);
  assert.equal(artifacts.get(key).prefix, undefined);
  assert.equal(s.released(), false);
  delete node.unreadable;
  delete node.listedAt;
  delete node.onRead;
  for (let turn = 0; turn < 4; turn++) await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
});

test('the sweep can stop waiting for a sibling that ignores cancellation', { timeout: 5000 }, async t => {
  const expire = turnClock(t), s = shop(0, true), { node } = s;
  node.head = 600;
  await s.open()();
  node.head = 617;
  node.unreadable = 89;
  const gate = Promise.withResolvers();
  let interrupted = false;
  node.onRead = async (locked, options) => {
    if (locked || !options.body || JSON.parse(options.body).params[0].data.blockNumber !== 96) return;
    await new Promise(resolve => setImmediate(resolve));
    expire();
    interrupted = options.signal.aborted;
    await gate.promise;
  };
  try {
    await s.open()();
    assert.ok(interrupted);
    assert.equal(s.released(), false);
    assert.equal(s.held().state, 'held');
  } finally { gate.resolve(); }
});

for (const staysBusy of [false, true]) test('a busy lane keeps a preflight listing pending, still busy=' + staysBusy, async () => {
  const s = shop(0, true), { node, first, artifacts } = s;
  const sweep = s.open(() => 0);
  node.head = 210;
  await sweep();
  node.head = 227;
  node.listedAt = 96;
  let busy = 0;
  node.onLock = () => {
    if (!staysBusy && busy) return;
    busy++;
    throw Object.assign(new Error('wallet lane held'), { code: 'journal-busy' });
  };
  await sweep();
  const key = 'dacs/locked-window/v1/commitment/' + first.hash;
  assert.ok(busy > 0);
  assert.equal(s.released(), false);
  delete node.listedAt;
  delete node.onLock;
  if (staysBusy) {
    assert.equal(artifacts.has(key), false);
    node.blocks = [];
    await sweep();
    assert.deepEqual(node.blocks, [], 'file the veto before starting another proof');
  }
  assert.equal(artifacts.get(key).witness.prefix.listed.number, 96);
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
});

test('a listing seen only by preflight survives omission on restart', async () => {
  const s = shop(0, true), { node, first, artifacts } = s;
  node.head = 210;
  await s.open()();
  const accesses = [];
  node.windowRead = (_, both) => accesses.push(both);
  node.head = 227;
  node.listedAt = 110;
  await s.open()();
  assert.ok(node.blocks.some(b => b.number === 110 && !b.locked));
  assert.equal(s.released(), false);
  assert.ok(accesses.length && accesses.every(Boolean));
  const key = 'dacs/locked-window/v1/commitment/' + first.hash;
  assert.equal(artifacts.get(key).witness.prefix.listed.number, 110);
  assert.equal(artifacts.get(key).prefix, undefined);
  delete node.listedAt;
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
});

test('a late unlocked hash reply cannot write over a later locked listing', async t => {
  const expire = turnClock(t), s = shop(0, true), { node, first, artifacts } = s;
  node.head = 210;
  await s.open()();
  const gate = Promise.withResolvers();
  let orphan = false;
  node.head = 227;
  node.onRead = async (locked, options) => {
    if (locked || !options.body || JSON.parse(options.body).params[0].message !== 'getTxByHash') return;
    orphan = true;
    expire();
    await gate.promise;
  };
  const key = 'dacs/locked-window/v1/commitment/' + first.hash;
  try {
    await s.open()();
    assert.ok(orphan);
    assert.equal(artifacts.has(key), false);
    delete node.onRead;
    node.listedAt = 110;
    node.editBlock = (block, locked) => { if (locked && block.number === 151) expire(); };
    await s.open()();
  } finally { gate.resolve(); }
  const newer = structuredClone(artifacts.get(key));
  assert.equal(newer?.witness?.prefix.listed.number, 110);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(artifacts.get(key), newer);
  delete node.listedAt;
  delete node.editBlock;
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
});

// A turn that read the whole window has no time left for `late`, a read after the scan. A turn with a saved stretch has.
function lateDeadline(t, late, s = shop(0, true)) {
  const expire = turnClock(t), { node } = s;
  const turn = async (sweep, at = late, least = 100) => {
    let programs = 0;
    node.blocks = [];
    node.onIdentity = ({ signal }) => {
      if (at !== 'identity' || !programs || node.blocks.length <= least) return;
      expire();
      signal.throwIfAborted();
    };
    node.onRead = async (_, options) => {
      const message = options.body ? JSON.parse(options.body).params[0].message : 'program ' + ++programs;
      if (message !== at || !programs || node.blocks.length <= least) return;
      expire();
      options.signal.throwIfAborted();
    };
    await sweep();
    await new Promise(resolve => setImmediate(resolve));
    return node.blocks.filter(b => b.locked).map(b => b.number);
  };
  const saved = () => s.artifacts.get('dacs/locked-window/v1/commitment/' + s.first.hash);
  const start = async () => {
    node.head = 210;
    await s.open()();
    node.head = 227;
    assert.deepEqual(await turn(s.open(), 'program 1'), [], 'the preflight hands over to the locks');
  };
  return { s, node, turn, saved, start };
}

test('a caller cancelling a locked proof after the blocks saves no prefix', async t => {
  const { s, node, saved, start } = lateDeadline(t);
  await start();
  const stop = new AbortController();
  node.onRead = (locked, options) => {
    if (locked && options.body && JSON.parse(options.body).params[0].message === 'getTxByHash') {
      stop.abort(new DOMException('caller stopped', 'TimeoutError'));
      options.signal.throwIfAborted();
    }
  };
  await s.open()(false, stop.signal);
  assert.ok(stop.signal.aborted);
  assert.equal(saved().consumed, true);
  assert.equal(saved().prefix, undefined);
  assert.equal(s.released(), false);
});

test('a stop after recording the proof does not reset every later timeout', async t => {
  const { s, start, turn, saved } = lateDeadline(t, 'program 1', shop(5, true));
  await start();
  await turn(s.open(), 'none');
  const close = () => s.artifacts.get(s.first.key).commitmentClose;
  assert.ok(s.stopped() && close().proven && close().lockNext.fresh);
  assert.equal(s.released(), false);
  assert.deepEqual(await turn(s.open()), [210, 211, ...heights(89, 227)]);
  assert.equal(saved().prefix.last.number, 209);
  assert.equal(close().lockNext.fresh, false);
  assert.equal(s.released(), false);
  assert.deepEqual(await turn(s.open()), [210, 211, ...heights(209, 227)]);
  assert.equal(s.released(), true);
  assert.equal(s.saved.filter(name => name === 'approval').length, 1);
});

const LATE_READS = ['program 1', 'searchStoragePrograms', 'getTransactionStatus', 'getTxByHash', 'getAddressNonce', 'getLastBlockNumber', 'getNetworkInfo', 'identity'];
for (const reopen of [false, true]) for (const late of LATE_READS) {
  test(`a deadline in ${late} after the scan keeps the finished stretch, restart=${reopen}`, async t => {
    const { s, turn, saved, start } = lateDeadline(t, late);
    await start();
    let sweep = s.open();
    assert.deepEqual(await turn(sweep), [210, 211, ...heights(89, 227)]);
    assert.equal(s.released(), false);
    assert.equal(s.held().state, 'held');
    assert.equal(saved().prefix?.last.number, 209);
    for (let next = 0; next < 6; next++) {
      if (reopen) sweep = s.open();
      const locked = await turn(sweep);
      assert.deepEqual(locked, [210, 211, ...heights(209, 227)]);
      if (s.released()) {
        assert.equal(s.saved.filter(name => name === 'approval').length, 1);
        return;
      }
    }
    assert.fail('still held');
  });
}

for (const [label, late, before] of [
  ['an included status', 'getTxByHash', node => { node.states = ['unknown', 'included']; }],
  ['a dropped status', 'getTxByHash', node => { node.states = ['unknown', 'dropped']; }],
  ['a refused program of that name', 'program 3', node => { node.others = ['1', '2'].map(n => 'stor-' + n.repeat(40)); }],
  ['a listing in the successor', 'program 1', (node, first) => {
    let reads = 0;
    node.editBlock = (block, locked) => { if (locked && block.number === 211 && reads++ === 0) block.content.ordered_transactions.push(first.hash); };
  }],
]) test(`a deadline after the scan saves no stretch beside ${label}`, async t => {
  const { s, node, turn, saved, start } = lateDeadline(t, late);
  await start();
  await turn(s.open(), 'program 1');
  assert.equal(saved().prefix?.last.number, 209, 'the deadline alone saves the stretch');
  before(node, s.first);
  assert.deepEqual(await turn(s.open(), late, 0), [210, 211, ...heights(209, 227)]);
  assert.equal(s.released(), false);
  assert.equal(saved().consumed, true);
  assert.equal(saved().prefix, undefined);
  assert.deepEqual((await turn(s.open())).slice(0, 3), [210, 211, 89]);
});

for (const listed of [false, true]) {
  test('a dropped commitment interrupted at the final body read ' + (listed ? 'stays held after a listing' : 'ends once after restart'), async t => {
    const { s, node, turn, saved, start } = lateDeadline(t, 'getTxByHash');
    node.states = ['dropped'];
    await start();
    node.states = ['dropped', 'dropped'];
    const full = [210, 211, ...heights(89, 227)];
    assert.deepEqual(await turn(s.open()), full);
    assert.deepEqual(node.states, []);
    assert.equal(s.released(), false);
    assert.equal(saved().prefix, undefined);

    if (listed) node.listedAt = 110;
    node.states = ['dropped', 'dropped'];
    node.calls = [];
    const blocks = await turn(s.open(), 'none');
    if (listed) {
      assert.equal(saved().witness.prefix.listed.number, 110);
      delete node.listedAt;
    } else {
      assert.deepEqual(blocks, full);
      assert.deepEqual(node.calls.filter(m => m === 'getTransactionStatus' || m === 'getTxByHash'),
        ['getTransactionStatus', 'getTxByHash', 'getTransactionStatus', 'getTxByHash']);
    }
    assert.equal(s.released(), !listed);
    node.states = ['dropped', 'dropped'];
    await turn(s.open(), 'none');
    assert.equal(s.held().state, listed ? 'held' : 'free');
    assert.equal(s.saved.filter(name => name === 'approval').length, listed ? 0 : 1);
  });
}

// The locked proof reads the close and its successor before the scan. Only that first read lists the hash here.
for (const [size, close] of [['short', 210], ['long', 600]]) for (const [read, at, prefix] of [['successor', close + 1, ''], ['close', close, '0x']]) {
  test(`a listing in the first locked read of the ${read} ends that proof, ${size} window`, async () => {
    const s = shop(0, true), { node, first, artifacts } = s;
    node.head = close;
    await s.open()();
    node.head = close + 17;
    let reads = 0;
    node.editBlock = (block, locked) => {
      if (locked && block.number === at && reads++ === 0) block.content.ordered_transactions.push(prefix + first.hash);
    };
    const held = () => {
      assert.equal(s.released(), false);
      assert.equal(s.saved.filter(name => name === 'approval').length, 0);
      assert.equal(s.held().state, 'held');
      assert.notEqual(artifacts.get(first.key).stage, 'expired');
      assert.equal(s.ended(), undefined);
    };
    for (let turn = 0; turn < 8 && reads === 0; turn++) await s.open()();
    assert.ok(reads > 1, 'the same proof read the block again without the listing');
    held();
    assert.equal(artifacts.get('dacs/locked-window/v1/commitment/' + first.hash).witness.prefix.listed.number, at);
    for (let turn = 0; turn < 3; turn++) await s.open()();
    held();
  });
}

for (const [source, last, listed] of [
  ['history', 'ambiguous history'], ['history', 'status 404'], ['history', 'body 404'],
  ['history', 'network failure'], ['history', 'block failure'], ['history', 'spent'],
  ['history', 'spent', true],
  ['status', 'body failure'], ['status', 'other write'], ['body', 'wrong hash'],
]) test('a locked delivery sees its hash in the used-number ' + source + ' before ' + last + (listed ? ' after a saved listing' : ''), async t => {
  const w = fixture(t, true), blockNumber = 105;
  const sign = text => '0x' + seller.signBytes(Buffer.from(text)).toString('hex');
  // Sign in the seller's member order so the node's answer can be rebuilt all the way to spent.
  const { gcr_edits, reference_block, ...members } = w.tx.content;
  const sorted = Object.fromEntries(Object.keys(members).sort().map(key => [key, members[key]]));
  w.tx = signNode({ ...sorted, gcr_edits, reference_block }, sign);
  const other = signNode(nativePaymentContent({ from: address, to: '0x' + '5'.repeat(64), amount: '1', nonce: 1, timestamp: T0 }), sign);
  const found = source === 'history' ? w.tx : other;
  const row = tx => nodeTransactionAnswer(tx, { blockNumber });
  let reached, history = 0;
  if (listed) {
    w.node.listedAt = blockNumber;
    const key = await w.slow();
    assert.equal(w.store.get(key).witness.prefix.listed.number, blockNumber);
    delete w.node.listedAt;
  }
  w.node.number = 1;
  w.node.editBlock = block => {
    if (block.number === 0) block.hash = pins.chainIdentity;
    if (block.number !== blockNumber || reached) return;
    reached = found === other ? 'other write' : 'spent';
    block.content.ordered_transactions.push(found.hash);
  };
  w.answer = (message, data) => {
    if (message === 'getTransactionHistory') {
      if (history++) return [];
      if (last === 'ambiguous history') { reached = last; return [row(w.tx), row(other)]; }
      return [row(found)];
    }
    if (reached) return; // Any later reads omit the signed write.
    if (message === 'getTransactionStatus' && data.hash === found.hash) {
      if (last === 'status 404') { reached = last; return; }
      return { state: 'included', blockNumber, ...(source === 'status' && { hash: w.tx.hash }) };
    }
    if (message === 'getTxByHash' && data.hash === found.hash) {
      if (last === 'body 404') { reached = last; return; }
      if (last === 'body failure') { reached = last; throw new Error(last); }
      if (source === 'body') { reached = 'wrong hash'; return row(w.tx); }
      return row(found);
    }
    if (message === 'getNetworkInfo') {
      if (history && last === 'network failure') { reached = last; throw new Error(last); }
      return rc35NetworkInfo();
    }
    if (message === 'getBlockByNumber' && data.blockNumber === blockNumber && last === 'block failure') {
      reached = last;
      throw new Error(last);
    }
  };
  const result = await w.run();
  assert.equal(reached, last, JSON.stringify(result));
  assert.equal(result.outcome, last === 'spent' ? 'spent' : undefined);
  assert.equal(result.reason, last === 'spent' ? 'spent' : 'number-used');
  assert.ok(!w.node.calls.includes('getLastBlockNumber'), 'the same proof cannot fall back to an absence scan');
  if (['status 404', 'body failure', 'wrong hash'].includes(last)) {
    // No confirmed block listed it. A separate proof must check the whole window.
    w.store = restart(w.store);
    w.connection = {};
    // The node now shows in full which other write used the number. Genesis is not edited, so the lookup before the window stops there.
    delete w.answer;
    delete w.node.editBlock;
    useNumber(w.node, blockNumber, other);
    assert.equal((await w.run()).outcome, 'released');
    assert.deepEqual(w.blocks, [...heights(99, 226), blockNumber]);
  }
});

test('a listing in the block of the used number ends the approval proof of the other hash', async t => {
  const w = fixture(t, true), at = 150;
  const other = signNode(nativePaymentContent({ from: address, to: '0x' + '5'.repeat(64), amount: '1', nonce: 1, timestamp: T0 }),
    text => '0x' + seller.signBytes(Buffer.from(text)).toString('hex'));
  w.node.number = 1;
  let reads = 0;
  w.node.editBlock = block => {
    if (block.number === 0) block.hash = pins.chainIdentity;
    if (block.number === at) block.content.ordered_transactions.push(other.hash, ...(reads++ === 0 ? [w.tx.hash] : []));
  };
  w.answer = (message, data) => {
    const shown = nodeTransactionAnswer(other, { blockNumber: at });
    if (message === 'getTransactionHistory') return data.start === 0 ? [shown] : [];
    if (message === 'getTransactionStatus' && data.hash === other.hash) return { state: 'included', blockNumber: at };
    if (message === 'getTxByHash' && data.hash === other.hash) return shown;
    if (message === 'getNetworkInfo') return rc35NetworkInfo();
  };
  const result = await w.run();
  assert.equal(reads, 3, 'the scan and the check of the other write read the block again without the listing');
  assert.deepEqual(w.blocks, [at, ...heights(99, 226), at]);
  assert.equal(result.outcome, undefined);
  assert.equal(result.reason, 'number-used');
  assert.equal([...w.store.values()][0].witness.prefix.listed.number, at);
  assert.equal((await w.run()).outcome, undefined);
});

test('a locked listing that contradicts a cached preflight block still vetoes later omission', async () => {
  const s = shop(0, true), { node, first, artifacts } = s;
  node.head = 210;
  await s.open()();
  node.head = 227;
  node.editBlock = (block, locked) => {
    if (locked && block.number === 110) block.content.ordered_transactions.push(first.hash);
  };
  await s.open()();
  const key = 'dacs/locked-window/v1/commitment/' + first.hash;
  assert.equal(artifacts.get(key)?.witness?.prefix.listed.number, 110);
  assert.equal(s.released(), false);
  delete node.editBlock;
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
});

for (const delivery of [false, true]) for (const change of ['another chain', 'another node build', 'a damaged row']) {
  test((delivery ? 'transport close' : 'signed commitment') + ' stays held for one turn after ' + change + ', then ends only on the full proof', async t => {
    const w = fixture(t, delivery), key = await w.slow();
    if (change === 'another chain') w.scope.chainIdentity = 'b'.repeat(64);
    if (change === 'another node build') w.node.versionInfo = { ...reviewedNode, commit: 'd'.repeat(40) };
    if (change === 'a damaged row') w.store.get(key).prefix.last.hash = 'f'.repeat(64);
    assert.equal((await w.run()).outcome, undefined);
    assert.ok(!w.blocks.includes(138), 'the saved position earned credit');
    assert.equal(w.store.get(key).consumed, true);
    assert.equal(w.store.get(key).prefix, undefined);
    // Only the reviewed build proves an end, so the full proof needs it back.
    if (change === 'another node build') delete w.node.versionInfo;
    // The next turn begins at the first block. One missing block near the end still frees nothing.
    w.refuse = 226;
    assert.equal((await w.run(225)).outcome, undefined);
    assert.equal(w.blocks[0], 99);
    const last = await w.run();
    assert.equal(last.outcome, 'released', JSON.stringify(last));
    assert.equal(last.reason, 'never-executed');
    assert.deepEqual(w.blocks, heights(99, 226));
  });
}
