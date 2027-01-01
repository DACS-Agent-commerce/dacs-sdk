import assert from 'node:assert/strict';
import test from 'node:test';
import { SELLER_FULFILMENT_VET_MODES } from '@kynesyslabs/dacs';
import { privateModule } from './helpers/private-module.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('a missing profile limits the thirteenth paid write according to the reader and host mode', async () => {
  const { budgetProfile, budgetRefusal, sellerApprovalSettings } = await privateModule(
    new URL('../src/devnet-demo/operator-approval.mjs', import.meta.url), ['budgetProfile', 'budgetRefusal']);
  const { counterparty, tp1G3Orchestrator } = SELLER_FULFILMENT_VET_MODES;
  const limits = sellerApprovalSettings();
  const paid = { artifactKind: 'Deliverable' };
  const rows = Array.from({ length: 12 }, () => ({
    ...paid, jobId: 'earlier', policy: true, decision: 'approved', outcome: 'spent', completedAt: 100, totalOs: '1',
  }));
  const decide = (policy, mode) => budgetRefusal({
    jobId: 'next', totalOs: '1', at: 101, limits, writes: 1, snapshot: { rows, attempts: new Map() },
    converting: paid, profile: budgetProfile(policy, 'next', mode),
  });

  assert.equal(decide({}, tp1G3Orchestrator), null);
  assert.equal(decide({ purchaseProfile: () => PUBLIC_PROFILE }, counterparty), null);
  assert.equal(decide({}, counterparty), 'hourly-write-limit');
  for (const mode of [tp1G3Orchestrator, counterparty]) {
    assert.equal(decide({ purchaseProfile: () => null }, mode), 'hourly-write-limit');
  }
});
