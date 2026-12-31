import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { closedCommitmentProof } from '../src/devnet-demo/never-signed-line.mjs';
import { proveCreateEnded } from '../src/devnet-demo/create-end-proof.mjs';
import { requireStillReleased } from '../src/devnet-demo/artifact-create-release.mjs';
import { isReleasedRow } from '../src/devnet-demo/wallet-lane-hold.mjs';
import { NONCE, REFERENCE_BLOCK, WINDOW_BUILD, scriptedChain } from './helpers/asked-line-world.mjs';
import { address, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

test('a commitment on a build without a last block stays held with instructions for the operator', async () => {
  const node = scriptedChain({ head: REFERENCE_BLOCK + 100 });
  delete node.forks.referenceBlockRoom10;
  node.build = { commit: QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: node.connectionId };
  const tx = { hash: 'a'.repeat(64), content: { nonce: NONCE, reference_block: REFERENCE_BLOCK, data: ['CREATE', {}] } };
  const number = REFERENCE_BLOCK + 11;
  const result = await closedCommitmentProof({ chain: node.proof, pins: sourceBinding, address, tx, sent: false,
    closingBlock: { number, hash: node.blockHash(number) }, save: () => assert.fail('keep the saved block') });
  assert.equal(result.proven, undefined);
  assert.match(result.reason, /e6af8f4.*no last block.*[Kk]eep the data directory.*hash/);
});

test('a CREATE without a known execution window waits for a qualified build and identifies the hash to inspect', async () => {
  const hash = 'b'.repeat(64), signed = { hash, content: { nonce: NONCE, reference_block: REFERENCE_BLOCK } };
  const source = {
    pins: sourceBinding,
    observeBinding: async () => ({ connectionId: 'TEST-connection' }),
    readRpc: async () => ({ result: 200, response: { forks: {} }, require_reply: false, extra: null }),
  };
  await assert.rejects(proveCreateEnded({ source, signed, address }), {
    code: 'indeterminate', message: new RegExp(`No last block.*${hash}.*Keep the data directory.*qualified build`),
  });
});

test('a seller CREATE release names a build with an execution window', () => {
  const hash = 'a'.repeat(64), nonce = 1, block = { number: 100, hash: 'b'.repeat(64) };
  const content = { nonce, type: 'storageProgram', data: ['storageProgram', { metadata: { artifactBinding: {} } }] };
  const row = { stage: 'failed', signedTransaction: { content, hash }, hash, nonce, storageWriteTries: 1,
    failure: { blockNumber: block.number, nonceFence: 0 }, closing: { block } };
  assert.equal(isReleasedRow(row), false);
  row.closing.build = '0.9.8';
  assert.equal(isReleasedRow(row), false);
  row.closing.build = '1.0.0-rc.33';
  assert.equal(isReleasedRow(row), true);
});

test('CREATE end reads follow the saved hash and closing build', async t => {
  const node = scriptedChain({ head: REFERENCE_BLOCK + 100 });
  const content = { nonce: NONCE, reference_block: REFERENCE_BLOCK }, hash = sha256Hex(JSON.stringify(content));
  const signed = { content, hash }, number = REFERENCE_BLOCK + 11, block = { number, hash: node.blockHash(number) };
  const row = { hash, closing: { build: '1.0.0-rc.33', block } };
  const source = {
    pins: sourceBinding,
    observeBinding: async () => ({ connectionId: node.connectionId }),
    async readRpc(url, request, { signal }) {
      const { message } = request.params[0], absent = { result: 404, require_reply: false };
      if (message === 'getTransactionStatus') return { ...absent, response: { state: 'unknown', checkedThroughBlock: node.head }, extra: { reason: 'not_found' } };
      if (message === 'getTxByHash') return { ...absent, response: null, extra: { reason: 'not_found', checkedThroughBlock: node.head } };
      return (await node.proof.source.fetchImpl(url, { signal, body: JSON.stringify(request) })).json();
    },
  };
  const prove = record => proveCreateEnded({ source, signed, address, row: record });
  await assert.rejects(prove({ hash, closing: { block } }), { code: 'indeterminate' });
  await assert.rejects(prove({ ...row, hash: 'a'.repeat(64) }), { code: 'indeterminate' });
  assert.equal(node.reads.length, 0);
  let expire;
  const timer = t.mock.method(globalThis, 'setTimeout', (fire, ms) => {
    assert.equal(ms, 30_000);
    expire = fire;
  }, { times: 1 });
  const blocked = t.mock.method(source, 'observeBinding', ({ signal }) => {
    expire();
    assert.equal(signal.aborted, true);
    return new Promise(() => {});
  });
  await assert.rejects(prove(row), { code: 'indeterminate', message: /resolver-timeout.*stays held/ });
  assert.equal(blocked.mock.callCount(), 1);
  blocked.mock.restore();
  timer.mock.restore();
  await prove(row);
  for (const changeAt of [1, 2]) {
    node.recount();
    node.answer = (message, data, count) => message === 'getNetworkInfo' && count === changeAt
      ? { forks: {}, nodeVersion: { version: '0.9.8' } } : undefined;
    await assert.rejects(prove(row), { code: 'indeterminate' });
  }
});

test('a seller commitment starts the window again on a clean compatible build', async () => {
  const node = scriptedChain({ head: REFERENCE_BLOCK + 40, searched: true });
  const tx = { hash: 'a'.repeat(64), content: { nonce: NONCE, reference_block: REFERENCE_BLOCK, data: ['CREATE', {}] } };
  const number = REFERENCE_BLOCK + 11, commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  const nodeVersion = { version: '1.0.0-rc.35', commit, dirty: true };
  node.answer = message => message === 'getNetworkInfo' ? { chainId: 1, forks: node.forks, nodeVersion } : undefined;
  const saved = [], closingBlock = { number, hash: node.blockHash(number), build: WINDOW_BUILD };
  const args = { chain: node.proof, pins: sourceBinding, address, tx, sent: false, closingBlock,
    save: (block, needed) => saved.push({ block, needed }) };
  assert.equal((await closedCommitmentProof(args)).proven, undefined);
  assert.deepEqual(saved, []);
  nodeVersion.dirty = false;
  const next = await closedCommitmentProof(args);
  assert.equal(next.proven, undefined);
  assert.deepEqual(saved, [{ block: { number: node.head, hash: node.blockHash(node.head),
    build: WINDOW_BUILD.replace('1.0.0-rc.33', nodeVersion.version + '@' + commit) }, needed: node.head + 16 }]);
  assert.equal(next.needed, saved[0].needed);
  node.head += 15;
  assert.equal((await closedCommitmentProof({ ...args, closingBlock: saved[0].block })).proven, undefined);
  assert.equal(saved.length, 1);
});

const reviewed = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
const reviewedBuild = reviewed.version + '@' + reviewed.commit;

function releasedCreates(earlier = false) {
  const node = scriptedChain({ head: 140, searched: true }), blocks = new Set(), journalRows = new Map();
  const world = { node, blocks, journalRows, version: reviewed };
  node.answer = (message, data) => {
    if (message === 'getNetworkInfo') return { chainId: 1, forks: node.forks, nodeVersion: world.version };
    if (message !== 'getBlockByNumber') return;
    blocks.add(data.blockNumber);
    if (data.blockNumber === world.listedAt) return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
      content: { previousHash: node.blockHash(data.blockNumber - 1), ordered_transactions: [world.first.hash] } };
  };
  const source = {
    pins: sourceBinding, observeBinding: async () => ({ connectionId: node.connectionId }),
    readRpc: async (url, request, { signal }) => (await node.proof.source.fetchImpl(url, { signal, body: JSON.stringify(request) })).json(),
    journal: {
      get: async key => structuredClone(journalRows.get(key)),
      put: async (key, value) => journalRows.set(key, structuredClone(value)),
      async compareAndPut(key, expected, value) {
        assert.deepEqual(journalRows.get(key), expected);
        journalRows.set(key, structuredClone(value));
      },
    },
  };
  const rows = new Map();
  function create(timestamp, build) {
    const content = { type: 'storageProgram', from: address, nonce: NONCE, reference_block: REFERENCE_BLOCK, timestamp,
      data: ['storageProgram', { metadata: { artifactKind: 'Deliverable', artifactBinding: { jobId: 'same-order' } } }] };
    const hash = sha256Hex(JSON.stringify(content)), signedTransaction = { content, hash };
    rows.set(hash, { stage: 'failed', hash, signedTransaction, nonce: NONCE, storageWriteReferenceBlock: REFERENCE_BLOCK,
      storageWriteTries: { count: 0, lastAt: timestamp }, failure: { blockNumber: 111, nonceFence: 0 },
      closing: { build, block: { number: 111, hash: node.blockHash(111) } } });
    assert.ok(isReleasedRow(rows.get(hash)));
    return signedTransaction;
  }
  world.first = create(1, '1.0.0-rc.33');
  const transaction = earlier ? create(2, reviewedBuild) : world.first;
  const state = { projection: hash => rows.get(hash).signedTransaction, unused: new Set(rows.keys()),
    sourceRows: [...rows].map(([hash, row]) => ['devnet/native-transfer/' + hash, row]) };
  const original = structuredClone(state.sourceRows);
  world.check = () => requireStillReleased({ transaction, hash: transaction.hash, earlier: earlier ? [world.first.hash] : [] },
    {}, async () => state, async hash => ({ disposition: 'failed', resolved: true, hash, nonce: NONCE, neverExecuted: true, noResend: true }), source, address);
  world.unchanged = () => assert.deepEqual(state.sourceRows, original);
  return world;
}

for (const earlier of [false, true]) test('a released CREATE needs its full new window, earlier=' + earlier, async () => {
  const w = releasedCreates(earlier);
  await assert.rejects(w.check(), { code: 'indeterminate', message: /whole window/ });
  const key = 'dacs/create-closing/v1/' + w.first.hash, saved = w.journalRows.get(key);
  assert.equal(w.journalRows.size, 1);
  assert.equal(saved.build, reviewedBuild);
  assert.deepEqual(saved.block, { number: 140, hash: w.node.blockHash(140) });
  w.unchanged();
  w.node.head = 155;
  await assert.rejects(w.check(), { code: 'indeterminate' });
  assert.deepEqual(w.journalRows.get(key), saved);
  w.blocks.clear();
  w.node.head++;
  await w.check();
  for (let i = REFERENCE_BLOCK; i <= 156; i++) assert.ok(w.blocks.has(i), 'missing block ' + i);
  w.unchanged();
});

for (const result of ['listed', 'executed']) test('a ' + result + ' CREATE in the renewed window holds replacement', async () => {
  const w = releasedCreates();
  await assert.rejects(w.check(), { code: 'indeterminate', message: /whole window/ });
  if (result === 'executed') w.node.include(w.first, 108);
  else w.listedAt = 108;
  w.node.head = 156;
  await assert.rejects(w.check(), { code: 'indeterminate' });
  w.unchanged();
});

test('a tag build and a lower head cannot renew a released CREATE, and rc.33 still proves it directly', async () => {
  const w = releasedCreates();
  w.version = { ...reviewed, commit: 'a'.repeat(40) };
  await assert.rejects(w.check(), { code: 'indeterminate' });
  w.version = reviewed;
  w.node.head = 110;
  await assert.rejects(w.check(), { code: 'indeterminate' });
  assert.equal(w.journalRows.size, 0);
  w.node.head = 140;
  w.version = { version: '1.0.0-rc.33' };
  await w.check();
  assert.ok(!w.journalRows.has('dacs/create-closing/v1/' + w.first.hash));
  w.unchanged();
});
