import test from 'node:test';
import assert from 'node:assert/strict';
import { readableFees } from '../src/wallet/paid-approval.mjs';

test('both fees in a signing read must be finite numbers', () => {
  const valid = { networkFee: 1, rpcFee: 0 };
  assert.ok(readableFees(valid));
  for (const field of Object.keys(valid)) {
    for (const value of [NaN, Infinity, -Infinity, '1', null, undefined]) {
      assert.equal(readableFees({ ...valid, [field]: value }), false);
    }
  }
});
