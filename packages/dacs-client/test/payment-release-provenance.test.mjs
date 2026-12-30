import test from 'node:test';
import assert from 'node:assert/strict';
import { buyer, hash, wallet, payee } from './helpers/buyer-payment-reader.mjs';

test('a pre-activation proof cannot be reused by a buyer requiring the signed result', async t => {
  const { open, height, block, asks, errors } = await buyer(t);
  const old = await open('not-active');
  const history = old.w.ops.history(old.id);
  const proofStart = history.find(e => e.type === 'payment_handoff').data.proofStart;
  const query = { txHash: hash, blockNumber: height, proofStart, signal: new AbortController().signal };
  const earlier = await old.checks.provePayment(query);
  const before = asks.slice();
  const active = await open();
  const observed = await active.read({
    operation: active.w.get(active.id), history, signal: query.signal,
    payment: { txHash: hash, from: wallet, to: payee, amountOs: '100', nonce: 6 },
  });
  const checked = await active.checks.provePayment(query);
  const expected = { state: 'listed', txHash: hash, block: { height, hash: block.hash } };
  assert.deepEqual({ earlier, checked, before, asks, errors }, {
    earlier: expected, checked: expected, before: ['blocks', 'validators'],
    asks: ['blocks', 'validators', 'blocks', 'validators', 'result'], errors: [],
  });
  assert.equal(observed.decide(earlier).release, 'locked');
  assert.equal(observed.decide(structuredClone(checked)).release, 'locked');
  assert.equal(observed.decide(checked).basis, 'signed-block');
  assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.block));
});
