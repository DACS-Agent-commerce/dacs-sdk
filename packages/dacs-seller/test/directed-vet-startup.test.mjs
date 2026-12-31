import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { JOB } = await import('./helpers/protocol-fixture.mjs');
const { inCodeSessionRegistry } = await import('./helpers/session-registry-fixture.mjs');
const { next, setup } = await import('./helpers/directed-vet-agreement.mjs');

test('T35 — startup waits for the bound provider and the original registry before restoring the signature', async t => {
  const { f, pins, reopen, proposal, starts } = await setup(t);
  const provider = reopen(), first = await f.open();
  const request = await proposal(first, provider, JOB);
  const answer = await first.receiveProposal(request);
  assert.equal(answer.disposition, 'complete', answer.reason);
  const signatures = () => f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN));
  const signed = signatures(), original = pins.get(JOB);
  assert.equal(signed.length, 1);
  first.close();
  const restarted = reopen({ deferred: true });
  const agent = await f.open();
  restarted.bind();
  const held = { code: 'seller_state_unverified' };
  pins.delete(JOB);
  await assert.rejects(agent.restoreDirectedSessions(), held);
  pins.set(JOB, await inCodeSessionRegistry(next));
  await assert.rejects(agent.restoreDirectedSessions(), held);
  assert.deepEqual(starts, []);
  pins.set(JOB, original);
  await agent.restoreDirectedSessions();
  assert.deepEqual((await agent.receiveProposal(request)).contribution, answer.contribution);
  assert.deepEqual(signatures(), signed);
  const second = await proposal(agent, restarted.provider, next);
  assert.equal((await agent.receiveProposal(second)).disposition, 'complete');
});
