import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateWalletRelease, WALLET_RELEASE_REASONS } from '../src/dacs/wallet-release-decision.mjs';
import { readWalletRelease } from '../src/dacs/wallet-release-reader.mjs';

const hash = 'a1'.repeat(32), other = 'b2'.repeat(32), from = '0x' + 'c3'.repeat(32), to = '0x' + 'd4'.repeat(32);
const payment = { txHash: hash, from, to, amountOs: '100', nonce: 7 };
const content = { type: 'native', from, to, amount: 100, nonce: '7' };
const tx = { hash, status: 'confirmed', blockNumber: 8, content };
const block = { number: 8, status: 'confirmed', content: { ordered_transactions: [other, hash] } };
const paid = { release: 'executed', purchaseOutcome: 'paid', txHash: hash, blockNumber: 8 };
const locked = { release: 'locked', reason: 'not-proven' };
const decide = (change) => evaluateWalletRelease({ payment, executedTx: tx, executedBlock: block, ...change });

test('a locked wallet is freed as paid when its payment is confirmed in a confirmed block', () => {
  assert.deepEqual(decide(), paid);
  assert.deepEqual(decide({ executedTx: { ...tx, content: { ...content, from: to, from_ed25519_address: from, amount: '100', nonce: 7 } } }), paid);
  assert.ok(Object.isFrozen(decide()));
});

test('a locked wallet stays locked for a failed transaction or an unconfirmed block', () => {
  assert.deepEqual(decide(), paid);
  for (const change of [{ status: 'failed' }, { hash: other }, { blockNumber: 9 }]) {
    assert.deepEqual(decide({ executedTx: { ...tx, ...change } }), locked, JSON.stringify(change));
  }
  for (const change of [{ status: 'pending' }, { number: 9 }, { content: { ordered_transactions: [other] } }, { content: null }]) {
    assert.deepEqual(decide({ executedBlock: { ...block, ...change } }), locked, JSON.stringify(change));
  }
  for (const change of [{ nonce: 8 }, { nonce: '07' }, { type: 'storageProgram' }, { from: to }, { from_ed25519_address: to },
    { from_ed25519_address: null }, { to: from }, { amount: '101' }, { amount: '0100' }, { amount: 100.1 }]) {
    assert.deepEqual(decide({ executedTx: { ...tx, content: { ...content, ...change } } }), locked, JSON.stringify(change));
  }
});

test('a locked wallet stays locked for every other answer, also when the buyer resumes', () => {
  assert.deepEqual(decide(), paid);
  for (const status of ['unknown', 'pending', 'included', 'failed', 'superseded']) {
    assert.deepEqual(decide({ executedTx: { ...tx, status } }), locked);
  }
  assert.deepEqual(decide({ executedTx: null, accountNonce: 8, competingTx: { ...tx, hash: other }, headBlock: 10008 }), locked);
  assert.deepEqual(decide({ executedBlock: null }), locked);
});

test('a malformed payment has a closed refusal without a node read', async () => {
  assert.deepEqual(WALLET_RELEASE_REASONS, ['payment-malformed', 'not-proven']);
  assert.deepEqual(decide(), paid);
  let reads = 0;
  for (const change of [{ nonce: -1 }, { nonce: '7' }, { txHash: hash.toUpperCase() }, { amountOs: '01' }]) {
    const { decision } = await readWalletRelease({ ...payment, ...change }, () => reads++);
    assert.deepEqual(decision, { release: 'locked', reason: 'payment-malformed' });
  }
  assert.equal(reads, 0);
});

test('readback uses only the saved hash and its block and holds on either read error', async () => {
  for (const failAt of [0, 1, 2]) {
    const calls = [];
    const result = await readWalletRelease(payment, (method, data) => {
      calls.push([method, data]);
      if (calls.length === failAt) throw new Error('unavailable');
      return calls.length === 1 ? tx : block;
    });
    assert.deepEqual(calls, [['getTxByHash', { hash }], ['getBlockByNumber', { blockNumber: 8 }]].slice(0, failAt || 2));
    assert.deepEqual(result.decision, failAt ? locked : paid);
  }
});
