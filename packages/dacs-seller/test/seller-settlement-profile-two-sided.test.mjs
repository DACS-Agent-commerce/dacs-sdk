import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');

// Restores the Phase 0 included-only hold from seller-settlement-profile.test.mjs for a two-sided order:
// ordinary orders accept `included` (covered in seller-settlement-profile.test.mjs), while a two-sided
// order relies only on a `finalized` SR-2 receipt and stays indeterminate with no contribution on `included`.
test('a two-sided order relies on a Demos Vet record only with a finalized SR-2 receipt', async (t) => {
  for (const state of ['included', 'finalized']) {
    const f = await commitmentFixture(t, { recoveryProfile: RECOVERY_PROFILE, vetMode: 'counterparty' });
    const agent = await f.open();
    const request = await f.proposal(agent, undefined, { buyerRecord: { receipt: { state } } });
    f.signed.length = 0;
    const answer = await agent.receiveProposal(request);
    assert.equal(answer.disposition, state === 'finalized' ? 'complete' : 'indeterminate', state);
    if (state !== 'finalized') {
      assert.equal(answer.contribution, undefined, `${state}: no seller contribution is issued`);
      assert.match(answer.reason, /^VET_RECORD_UNVERIFIED: both Vet checks have not passed$/, state);
      assert.equal(f.signed.some(text => /^dacs-[a-z-]*agreement:v1:/.test(text)), false, `${state}: no Agreement is signed`);
    }
    agent.close();
  }
});
