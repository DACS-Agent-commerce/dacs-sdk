import test from 'node:test';
import assert from 'node:assert/strict';
import { buyer, hash, proof, wallet, payee } from './helpers/buyer-payment-reader.mjs';

test('a delivered payment frees the buyer wallet once and admits the next purchase', async t => {
  const { open, calls, asks, height, block } = await buyer(t);
  const { prepare, w, id } = await open();
  assert.equal((await prepare()).created, true);
  assert.deepEqual(calls, [['/', 'nodeCall', 'getTxByHash', { hash }], ['/', 'nodeCall', 'getBlockByNumber', { blockNumber: height }]]);
  assert.ok(asks.includes('result'));
  assert.deepEqual(w.event(id, proof).map(e => e.data), [{ txHash: hash, height, hash: block.hash }]);
  assert.equal(w.writes(), 2);
  assert.equal((await prepare()).created, false);
  const again = await open();
  assert.equal((await again.prepare()).created, false);
  assert.equal(again.w.writes(), 2);
  assert.equal(again.w.event(id, proof).length, 1);
  assert.equal(calls.length, 2);
});

for (const fault of ['unavailable', 'hash', 'payee', 'amount', 'fork', 'unsigned', 'shallow', 'other result', 'damaged row']) {
  test('held until a fresh checked result after ' + fault, async t => {
    const node = await buyer(t, fault);
    const { prepare, w, id } = await node.open();
    await assert.rejects(prepare(), { code: 'unresolved_payment' });
    assert.equal(w.writes(), 1);
    assert.equal(w.event(id, proof).length, 0);
    assert.equal(w.stats.nonce, 0);
    assert.equal(node.calls.length, ['unavailable', 'hash'].includes(fault) ? 1 : 2);
    if (['unsigned', 'shallow', 'other result'].includes(fault)) assert.ok(node.asks.includes('blocks'));
    if (fault === 'damaged row') assert.equal(w.get(id).terms.protocol.partyCheck, 'broken');
    node.recover();
    const retry = fault === 'shallow' ? await node.open() : { w, prepare };
    assert.equal((await retry.prepare()).created, true);
    assert.equal(retry.w.writes(), 2);
    assert.equal(retry.w.event(id, proof).length, 1);
  });
}

test('only the saved two-sided row and its own checked proof can authorize release', async t => {
  const { open, calls, block, height } = await buyer(t);
  const { read, w, id } = await open();
  const operation = w.get(id);
  const payment = { txHash: hash, from: wallet, to: payee, amountOs: '100', nonce: 6 };
  const input = { operation, history: w.ops.history(id), payment };
  for (const protocol of [{}, { partyCheck: 'broken' }, null]) {
    const terms = { ...operation.terms, protocol };
    assert.equal(await read({ ...input, operation: { ...operation, terms } }), null);
  }
  assert.equal(await read({ ...input, history: [] }), null);
  assert.equal(calls.length, 0);
  const observation = await read(input);
  assert.equal(observation.seen, true);
  assert.equal(observation.release, 'locked');
  const forged = { state: 'listed', txHash: hash, block: { height, hash: block.hash } };
  assert.equal(observation.decide(forged).release, 'locked');
  assert.equal(w.writes(), 1);
  assert.equal(w.event(id, proof).length, 0);
});

test('no network release still refuses buyer composition before a wallet read', async t => {
  const { open, calls } = await buyer(t);
  globalThis.buyerReleases.length = 0;
  await assert.rejects(open(), { code: 'two_sided_checkpoint_required' });
  assert.equal(calls.length, 0);
});
