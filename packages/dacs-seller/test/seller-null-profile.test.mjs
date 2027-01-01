import test from 'node:test';
import assert from 'node:assert/strict';
import { twoSidedProfile } from '../src/dacs/session-admission.mjs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { ORCHESTRATOR_MODE } from './helpers/proposal-admission-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('a null profile read refuses while an absent row and a readable ordinary purchase still work', async t => {
  const f = await commitmentFixture(t, { vetMode: ORCHESTRATOR_MODE, recoveryProfile: PUBLIC_PROFILE });
  assert.equal(twoSidedProfile(undefined), false);
  assert.throws(() => twoSidedProfile(null), TypeError);
  const open = () => f.open({ purchaseProfile: id => id === JOB ? null : PUBLIC_PROFILE });
  const initial = await f.open();
  const request = await f.proposal(initial, JOB);
  await initial.close();
  let agent = await open();
  for (let turn = 0; turn < 2; turn++) {
    await assert.rejects(agent.receiveProposal(request), { code: 'PROFILE-JOB-HELD' });
    assert.equal(agent.durableSessionOf(JOB), null);
    await agent.close();
    agent = await open();
  }
  const next = JOB.slice(0, -1) + 'C';
  assert.equal((await agent.receiveProposal(await f.proposal(agent, next))).disposition, 'complete');
  await agent.close();
  const restored = await f.open({ purchaseProfile: () => PUBLIC_PROFILE });
  assert.equal((await restored.receiveProposal(request)).disposition, 'complete');
});
