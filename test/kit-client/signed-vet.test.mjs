import test from 'node:test';
import assert from 'node:assert/strict';
import { signedPurchase } from './signed-purchase-process.mjs';

test('a simulated purchase passes both signed Vet reads at 20d', async t => {
  const steps = await signedPurchase(t, 'signed-vet');
  assert.equal(steps.at(-1), 'checks on both sides');
});
