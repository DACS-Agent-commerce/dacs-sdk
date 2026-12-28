import test from 'node:test';
import assert from 'node:assert/strict';
import { composeSellerApproval } from '../src/devnet-demo/operator-approval.mjs';

for (const artifactKind of ['Deliverable', 'SettlementEvidence']) {
  test(`a paid ${artifactKind} waits for the operator fee budget before approval`, async () => {
    let full = true;
    const policy = { decide: async () => full ? { outcome: 'refused', reason: 'operator-fee-budget' } : { outcome: 'approved' } };
    const approve = composeSellerApproval({ mode: 'policy', policy, manual: () => assert.fail('the budget has no waiver') });
    const request = { content: { artifactKind } };
    assert.equal(await approve({ content: { artifactKind: 'CompositeVerificationRecord' } }), false);
    await assert.rejects(approve(request), { code: 'operator_closing', detail: 'operator-fee-budget' });
    full = false;
    assert.equal(await approve(request), true);
  });
}
