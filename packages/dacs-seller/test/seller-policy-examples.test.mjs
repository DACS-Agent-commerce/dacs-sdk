import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerApprovalFromConfig } from '../src/cli/config.mjs';
import { sellerApprovalSettings, sellerStartsPerHour } from '../src/devnet-demo/operator-approval.mjs';

test('the seller approval examples admit a full purchase and keep the documented limits', () => {
  const expected = { mode: 'policy', maxWriteTotalOs: '50000000000', maxWritesPerHour: 24, maxTotalOsPerHour: '1200000000000' };
  for (const setting of [null, { mode: 'policy' }, { mode: 'policy', maxWritesPerHour: 24 }]) {
    const limits = sellerApprovalFromConfig({ sellerApproval: setting && sellerApprovalSettings(setting) });
    assert.deepEqual(limits, expected);
    assert.equal(sellerStartsPerHour(limits), 4);
  }
  assert.deepEqual(sellerApprovalSettings({ mode: 'manual' }), { mode: 'manual' });
});
