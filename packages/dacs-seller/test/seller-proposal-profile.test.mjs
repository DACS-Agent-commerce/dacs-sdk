import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { JOB } = await import('./helpers/protocol-fixture.mjs');

test('a counterparty seller marks only the order whose own saved profile has modules', async t => {
  for (const profile of [PUBLIC_PROFILE, FIXTURE_PROFILE]) {
    const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: profile });
    f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
    const { agent, request } = await f.prepare();
    const first = await agent.receiveProposal(request);
    assert.equal(first.disposition, 'complete');
    await agent.close();

    const again = await f.open();
    assert.deepEqual(await again.receiveProposal(request), first);
    const saved = again.durableSessionOf(JOB);
    if (profile === PUBLIC_PROFILE) assert.equal(Object.hasOwn(saved, 'twoSidedProfile'), false);
    else assert.equal(saved.twoSidedProfile, true);
    assert.equal((await again.commit({ jobId: JOB })).status, 'committed');
    await again.close();
  }
});
