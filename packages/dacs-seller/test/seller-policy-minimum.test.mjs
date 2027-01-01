import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerApprovalSettings as ordinary } from '../src/devnet-demo/operator-approval.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';

// The settings are read in approval-settings.mjs, so that module is the one loaded with the later revision.
const { sellerApprovalSettings: policy, sellerStartsPerHour } = await phaseOneReader('../../src/devnet-demo/approval-settings.mjs');
const limits = { mode: 'policy', maxWritesPerHour: 6, maxWriteTotalOs: '50', maxTotalOsPerHour: '300' };

test('Phase 1 requires room for one full purchase in both hourly limits', () => {
  for (const change of [{ maxWritesPerHour: 2 }, { maxWritesPerHour: 5 }, { maxTotalOsPerHour: '299' }]) {
    assert.throws(() => policy({ ...limits, ...change }), /six writes per hour/);
  }
  assert.equal(sellerStartsPerHour(policy(limits)), 1);
});

test('defaults and documented examples agree across revisions, including manual mode', () => {
  for (const input of [undefined, { mode: 'policy' }, { mode: 'policy', maxWritesPerHour: 24 }, { mode: 'manual' }])
    assert.deepEqual(policy(input), ordinary(input));
});

test('TP-1 preserves smaller configured budgets', () => {
  const limited = { ...limits, maxWritesPerHour: 2, maxTotalOsPerHour: '100' };
  assert.deepEqual(ordinary(limited), limited);
});
