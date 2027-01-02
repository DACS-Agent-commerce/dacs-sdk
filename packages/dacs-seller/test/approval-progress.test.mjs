import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { closedCommitmentProof, createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { address, claim, closeSource, confirmedLine, lane, pins, useNumber } from './helpers/commitment-close-world.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';
import { confirmationFor, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { WINDOW_BUILD } from './helpers/asked-line-world.mjs';

const path = import.meta.filename, stateLock = { held: () => true, path };
const closing = number => ({ number, hash: sha256Hex(String(number)), build: WINDOW_BUILD });

function slowChain(t, tx, node, latency) {
  const { timeout } = AbortSignal;
  let deadline, remaining, pending, elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms !== 30_000) return timeout(ms);
    remaining = ms;
    deadline = new AbortController();
    return deadline.signal;
  });
  const base = closeSource(pins, tx, node, () => {}, stateLock.held);
  return { source: { ...base, currentLocal: () => ({ connectionId: node.connection }), async fetchImpl(url, options) {
    if (options.body && JSON.parse(options.body).params[0].message === 'getBlockByNumber') {
      pending ??= new Promise(resolve => setImmediate(() => {
        pending = undefined;
        elapsed += latency;
        remaining -= latency;
        if (remaining <= 0) deadline.abort(new DOMException('slow chain', 'TimeoutError'));
        resolve();
      }));
      await pending;
      options.signal.throwIfAborted();
    }
    return base.fetchImpl(url, options);
  } } };
}

for (const used of [false, true]) test('a signed approval resumes after restart with its account number ' + (used ? 'used' : 'unused'), async t => {
  const request = requestFor({ walletAddress: address, writer: claim, sourceBinding: pins });
  const tx = signedTransaction({ ...confirmationFor(request).response.data.transaction.content, reference_block: 99 });
  const line = { operationId: 'confirmation-only', walletAsked: true, referenceBlock: 99, request, closingBlock: closing(1800) };
  const rows = signedHistory(tx, { lane, operationId: line.operationId, states: ['signed', 'confirm-started', 'confirm-unknown'] });
  const node = { connection: 'first', head: 1816, number: Number(used), known: true, calls: [], blocks: [] };
  if (used) useNumber(node, 105);
  const chain = slowChain(t, tx, node, 1000);
  let stored = new Map();
  function open() {
    const data = stored = new Map(JSON.parse(JSON.stringify([...stored])));
    const artifactJournal = { get: async key => data.get(key), put: async (key, value) => data.set(key, value) };
    return createNeverSignedProof({ journal: { entries: async () => rows }, artifactJournal, pins, address, stateLock, chain });
  }
  let prove = open();
  const starts = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt === 1) { node.connection = 'second'; prove = open(); }
    node.blocks = [];
    node.calls = [];
    const result = await prove(line, path, []);
    const window = node.blocks.filter(b => b.number >= 99);
    assert.ok(window.length, JSON.stringify(result));
    starts.push(window[0].number);
    if (!result.outcome) {
      assert.equal(result.reason, used ? 'number-used' : 'chain-unproven');
      assert.equal(result.numberUsed, undefined);
      continue;
    }
    assert.ok(attempt >= 2);
    assert.ok(starts.slice(1).every((n, i) => n > starts[i]), JSON.stringify(starts));
    assert.deepEqual([result.outcome, result.reason, result.numberUsed], ['released', 'never-executed', used || undefined]);
    // The last blocks from the close on, and for a used number the block of the other write.
    const last = [...Array.from({ length: 17 }, (_, i) => 1800 + i), ...(used ? [105] : [])];
    assert.deepEqual(node.blocks.slice(-last.length).map(b => b.number), last);
    for (const message of ['getTransactionStatus', 'getTxByHash']) assert.ok(node.calls.includes(message));
    return;
  }
  assert.fail('still held, first heights ' + starts.join(', '));
});

// Known limit: after the saved batches the proof reads the whole window again. On a slow node a call gets only a few blocks further.
for (const [speed, latency] of [['slow', 4000], ['fast', 100]]) test('a late commitment saves linked batches and ' + (latency === 4000
  ? 'stays held through ten tries on a slow node, where 200 blocks take longer than one deadline' : 'ends on a fast node'), async t => {
  const { tx } = confirmedLine();
  const node = { connection: 'sweep-' + speed, head: 616, number: 0, known: true, calls: [], blocks: [] };
  const chain = slowChain(t, tx, node, latency);
  let checked;
  const proof = checkpoint => closedCommitmentProof({ chain, pins, address, tx, referenceBlock: 99,
    closingBlock: closing(600), sent: false, save: assert.fail, checked, checkpoint });
  const marks = [];
  for (let i = 0; i < 10; i++) {
    const result = await proof(mark => { checked = structuredClone(mark); });
    marks.push(checked?.number);
    if (latency === 4000) {
      assert.deepEqual([result.proven, result.timedOut], [undefined, true]);
      continue;
    }
    if (!result.proven) continue;
    assert.equal(checked.number, 600);
    assert.equal((await proof()).proven, true);
    return;
  }
  // No try ends the commitment. Nothing is saved but the checked prefix (`save` fails the test), and the proof only reads.
  assert.deepEqual([latency, marks], [4000, [218, 338, 458, 578, 600, 600, 600, 600, 600, 600]]);
});
