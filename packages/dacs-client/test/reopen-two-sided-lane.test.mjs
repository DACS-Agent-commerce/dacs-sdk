import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

test('a different completed lane cannot stand in for the two-sided pair at dispatch', async t => {
  let swapped = false;
  const { w, lane, seed, restart, next } = await paymentWorld(t, (key, row) => {
    if (swapped && key === lane) return other;
    if (swapped && key === order.intent) return undefined;
    return row;
  });
  const order = await seed(1);
  const other = { ...order.row, hash: 'b'.repeat(64), stage: 'failed' };
  const retry = () => order.reopen(message => {
    swapped = true;
    return w.signRpc(message);
  });
  await assert.rejects(retry(), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, []);
  await assert.rejects(retry(), { code: 'outcome_unknown' });
  await restart();
  await next();
});
