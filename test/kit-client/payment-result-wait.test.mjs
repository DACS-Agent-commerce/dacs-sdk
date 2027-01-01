import test from 'node:test';
import assert from 'node:assert/strict';
import { signedPurchase } from './signed-purchase-process.mjs';

test('two-sided purchase waits at the buyer on 409 then accepts one payment and one delivery', async t => {
  const steps = await signedPurchase(t, 'pending-payment-result');
  assert.deepEqual(steps.slice(-4), ['one payment', 'wait for the payment result', 'seller payment evidence', 'one delivery']);
});
