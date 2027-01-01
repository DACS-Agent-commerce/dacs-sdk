import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';
import { createWorld } from './helpers/native-create-world.mjs';
import { PINS } from './helpers/native-effect-world.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';

test('a saved two-sided payment can reopen inside its own demo nonce lane', async t => {
  const { w, seed, extra, store, restart, next } = await paymentWorld(t);
  const order = await seed(1);
  const { capability, sent } = createWorld({ journal: w.journal(), pins: PINS, now: Date.now, ...extra });
  bindPaymentLane({}, capability, store());
  const scope = { owner: w.address, network: PINS.network, chainIdentity: PINS.chainIdentity };
  const retry = () => capability.withWalletNonceLock(scope, () => order.reopen(w.signRpc, capability));
  try {
    await retry();
    await assert.rejects(retry(), { code: 'outcome_unknown' });
    assert.deepEqual(sent.broadcasts, [order.tx.hash]);
  } finally { await capability.close(); }
  await restart();
  await assert.rejects(order.reopen(), { code: 'outcome_unknown' });
  await next();
});
