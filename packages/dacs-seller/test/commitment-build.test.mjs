import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { closedCommitmentProof } from '../src/devnet-demo/never-signed-line.mjs';
import { proveCreateEnded } from '../src/devnet-demo/create-end-proof.mjs';
import { isReleasedRow } from '../src/devnet-demo/wallet-lane-hold.mjs';
import { NONCE, REFERENCE_BLOCK, scriptedChain } from './helpers/asked-line-world.mjs';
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
