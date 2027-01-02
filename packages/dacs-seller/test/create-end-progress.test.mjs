import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { proveCreateEnded } from '../src/devnet-demo/create-end-proof.mjs';
import { findHeldWrite } from '../src/devnet-demo/wallet-lane-hold.mjs';
import { knownVersion, scriptedChain, windowNetworkInfo } from './helpers/asked-line-world.mjs';
import { address, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

const first = 100, close = 2500, last = close + 16;
function transaction(nonce) {
  const content = { nonce, reference_block: first };
  return { content, hash: sha256Hex(JSON.stringify(content)) };
}

// One second per concurrent batch. Fire the proof's own deadline while
// requests are in flight, without making the suite sleep for minutes.
function slowNode(t) {
  const { version, commit } = windowNetworkInfo().nodeVersion;
  const state = { signed: transaction(1), pins: { ...sourceBinding }, build: version + '@' + commit, commit, rows: new Map() };
  let deadline, remaining, pending;
  const wait = () => pending ??= new Promise(resolve => setImmediate(() => {
    pending = undefined;
    remaining -= 1000;
    if (remaining <= 0) deadline();
    resolve();
  }));
  function restart() {
    const rows = state.rows = new Map(JSON.parse(JSON.stringify([...state.rows])));
    const node = state.node = scriptedChain({ head: last + 10, searched: true });
    state.block ??= { number: close, hash: node.blockHash(close) };
    state.source = {
      pins: state.pins,
      journal: {
        get: async key => structuredClone(rows.get(key)),
        put: async (key, value) => rows.set(key, structuredClone(value)),
      },
      checkRoute: node.proof.checkRoute,
      observeBinding: async () => ({ connectionId: node.connectionId }),
      async readRpc(url, request, { signal }) {
        const { message, data } = request.params[0];
        if (message === 'getBlockByNumber') {
          state.blocks.push(data.blockNumber);
          if (state.serial) {
            remaining -= state.blockMs ?? 1000;
            if (remaining <= 0) deadline();
          } else if (!state.fast) await wait();
          signal.throwIfAborted();
        }
        return (await node.proof.source.fetchImpl(url, { signal, body: JSON.stringify(request) })).json();
      },
    };
    node.answer = (message, data) => {
      const answer = state.answer?.(message, data);
      if (answer !== undefined) return answer;
      if (message === 'getNetworkInfo') return { ...windowNetworkInfo(), nodeVersion: { version: state.build.split('@')[0], commit: state.commit, dirty: false } };
    };
  }
  restart();
  state.restart = restart;
  state.tryProof = async () => {
    state.blocks = [];
    state.node.reads.length = 0;
    const { source, signed, block, build } = state;
    // Capture only the shared proof timer. Leave the history read's own deadline alone.
    t.mock.method(globalThis, 'setTimeout', (fire, ms) => {
      assert.equal(ms, 30_000);
      remaining = ms;
      deadline = fire;
    }, { times: 1 });
    await proveCreateEnded({ source, signed, address, row: { hash: signed.hash, closing: { build, block } } });
  };
  return state;
}

const timedOut = s => assert.rejects(s.tryProof(), { code: 'indeterminate', message: /resolver-timeout/ });

test('a late CREATE finishes over bounded attempts including a restart', async t => {
  const s = slowNode(t), starts = [], read = new Set();
  for (let attempt = 0; attempt < 14; attempt++) {
    if (attempt === 2) s.restart();
    let done = false;
    try { await s.tryProof(); done = true; }
    catch (error) {
      assert.equal(error.code, 'indeterminate');
      assert.match(error.message, /resolver-timeout/);
    }
    starts.push(s.blocks[0]);
    for (const n of s.blocks) read.add(n);
    if (!done) continue;
    assert.ok(attempt > 2);
    assert.ok(starts.slice(1).every((n, i) => n > starts[i]), JSON.stringify(starts));
    assert.deepEqual([...read], Array.from({ length: last - first + 1 }, (_, i) => first + i));
    for (let n = close; n <= last; n++) assert.ok(s.blocks.includes(n));
    for (const message of ['getLastBlockNumber', 'getNetworkInfo']) assert.equal(s.node.reads.filter(m => m === message).length, 2);
    for (const message of ['getTransactionStatus', 'getTxByHash']) assert.ok(s.node.reads.includes(message));
    return;
  }
  assert.fail('still held, first block on each attempt: ' + starts.join(', '));
});

for (const change of ['hash', 'closing height', 'closing hash', 'build', 'commit', 'network', 'chain', 'damage', 'unreadable']) {
  const different = ['build', 'commit', 'chain'].includes(change);
  for (const restart of different ? [false, true] : [false]) test('a prefix with foreign or unreadable evidence starts at the signed block: ' + change + (restart ? ' after restart' : ''), async t => {
    const s = slowNode(t);
    await timedOut(s);
    assert.equal(s.rows.size, 1, 'one saved prefix');
    s.restart();
    const [saved] = s.rows.values();
    // Even if the journal returns a valid record copied from a different key.
    if (!different) s.source.journal.get = async () => structuredClone(saved);
    switch (change) {
      case 'hash': s.signed = transaction(2); break;
      case 'closing height': s.block.number++; break;
      case 'closing hash': s.block.hash = 'f'.repeat(64); break;
      case 'build': knownVersion(t, s.build = 'test-other-version'); break;
      case 'commit': s.commit = 'b'.repeat(40); break;
      case 'network': s.pins.network = 'another'; break;
      case 'chain': s.pins.chainIdentity = 'e'.repeat(64); break;
      case 'damage': saved.checked.number++; break;
      case 'unreadable': s.source.journal.get = async () => { throw new Error('unreadable'); }; break;
    }
    if (different) {
      const signed = structuredClone(s.signed);
      const unreviewed = ['build', 'commit'].includes(change);
      const reason = change === 'build' ? 'only the reviewed clean rc.35 build can prove the end of a write'
        : change === 'commit' ? 'The closing block needs a known node build with an execution window'
          : 'the saved seller scan belongs to a different proof context';
      const expected = {
        code: 'indeterminate',
        message: `the chain does not prove that the CREATE ${signed.hash} can never run (${reason}); it stays held and nothing was signed`,
      };
      await assert.rejects(s.tryProof(), expected);
      assert.deepEqual(s.blocks, []);
      assert.deepEqual(s.signed, signed);
      assert.deepEqual([...s.rows.values()], unreviewed ? [saved] : [{}]);
      if (restart) s.restart();
      if (unreviewed) {
        await assert.rejects(s.tryProof(), expected);
        assert.deepEqual(s.blocks, []);
        assert.deepEqual([...s.rows.values()], [saved]);
        return;
      }
    }
    await timedOut(s);
    assert.equal(s.blocks[0], first);
  });
}

for (const fault of ['missing', 'listed']) {
  test('a later batch with the block ' + fault + ' keeps the CREATE held', async t => {
    const s = slowNode(t);
    await timedOut(s);
    const bad = 740;
    assert.ok(s.blocks.at(-1) < bad);
    s.restart();
    s.answer = (message, data) => {
      if (message !== 'getBlockByNumber' || data.blockNumber !== bad) return;
      if (fault === 'missing') return null;
      return { number: bad, status: 'confirmed', hash: s.node.blockHash(bad),
        content: { previousHash: s.node.blockHash(bad - 1), ordered_transactions: [s.signed.hash] } };
    };
    if (fault === 'missing') {
      await assert.rejects(s.tryProof(), { code: 'indeterminate', message: /740 cannot be read/ });
      assert.ok(s.blocks[0] > first);
      s.fast = true;
      s.answer = undefined;
      await s.tryProof();
      assert.ok(s.blocks.includes(bad));
    } else {
      await timedOut(s);
      assert.ok(s.blocks.includes(bad));
      s.restart();
      s.fast = true;
      await assert.rejects(s.tryProof(), { code: 'indeterminate', message: /740 lists/ });
      assert.ok(s.blocks[0] > bad, 'the saved prefix must preserve the listing');
    }
  });
}

test('even a nearly complete prefix needs the closing window and fresh final replies', async t => {
  const s = slowNode(t);
  s.fast = true;
  s.answer = (message, data) => message === 'getBlockByNumber' && data.blockNumber === last ? null : undefined;
  await assert.rejects(s.tryProof(), { code: 'indeterminate' });
  s.restart();
  for (const fail of ['getBlockByNumber', 'getTransactionStatus', 'getTxByHash', 'getLastBlockNumber', 'getNetworkInfo']) {
    let count = 0;
    s.answer = (message, data) => {
      if (message !== fail) return;
      if (message === 'getBlockByNumber' && data.blockNumber !== close) return;
      if (['getLastBlockNumber', 'getNetworkInfo'].includes(message) && ++count < 2) return;
      throw new Error('unavailable ' + message);
    };
    await assert.rejects(s.tryProof(), { code: 'indeterminate', message: /unavailable/ });
    assert.ok(s.blocks[0] > first && s.blocks[0] < close);
    assert.ok(s.blocks.includes(close));
  }
  s.answer = undefined;
  await s.tryProof();
});

test('a serialized wallet can stop immediately before the final window', async t => {
  const s = slowNode(t);
  s.serial = true;
  s.block = { number: 151, hash: s.node.blockHash(151) };
  for (let i = 0; i < 6; i++) {
    try { await s.tryProof(); }
    catch (error) {
      assert.equal(error.code, 'indeterminate');
      assert.match(error.message, /resolver-timeout/);
      continue;
    }
    assert.ok(i >= 2);
    assert.deepEqual(s.blocks, Array.from({ length: 18 }, (_, i) => 150 + i));
    return;
  }
  assert.fail('still held at block ' + s.blocks[0]);
});

test('a conflicting status before a lost body forces fresh blocks and finishes after reads speed up', async t => {
  const s = slowNode(t);
  s.block = { number: 151, hash: s.node.blockHash(151) };
  s.fast = true;
  s.answer = message => {
    if (message === 'getTransactionStatus') return { state: 'included', blockNumber: 105 };
    if (message === 'getTxByHash') throw new Error('body interrupted');
  };
  await assert.rejects(s.tryProof(), { code: 'indeterminate', message: /body interrupted/ });
  s.answer = undefined;
  s.serial = true;
  s.blockMs = 3_000;
  await timedOut(s);
  assert.equal(s.blocks[0], first);

  s.restart();
  s.blockMs = 500;
  await timedOut(s);
  assert.equal(s.blocks[0], first);
  s.restart();
  await s.tryProof();
  assert.ok(s.blocks[0] > first && s.blocks[0] < s.block.number);
  assert.equal(s.blocks.at(-1), s.block.number + 16);
  assert.ok(s.node.reads.includes('getTxByHash'));
});

test('checked blocks alone never appear as an open transport write', async t => {
  const s = slowNode(t);
  await timedOut(s);
  s.restart();
  assert.equal(s.rows.size, 1);
  assert.equal(findHeldWrite({ sourceRows: [...s.rows], artifactRows: [] }).state, 'free');
});

test('a late CREATE cannot finish on rc.33', async t => {
  const s = slowNode(t);
  s.build = '1.0.0-rc.33';
  s.commit = undefined;
  await assert.rejects(s.tryProof(), { code: 'indeterminate' });
  assert.equal(s.blocks.length, 0);
});
