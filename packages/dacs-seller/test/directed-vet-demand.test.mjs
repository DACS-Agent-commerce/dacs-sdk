import test from 'node:test';
import assert from 'node:assert/strict';
import { JOB } from './helpers/protocol-fixture.mjs';
import { setup, next } from './helpers/directed-vet-agreement.mjs';

test('T35 — an unknown demand cannot borrow the previous signed request or its registry', async t => {
  const { f, p, reopen, proposal } = await setup(t);
  const provider = reopen(), agent = await f.open();
  const request = await proposal(agent, provider, JOB);
  const first = await agent.receiveProposal(request);
  assert.equal(first.disposition, 'complete', first.reason);
  const evaluate = p.counterparty.evaluate;
  p.counterparty.evaluate = input => evaluate({ ...input, requirement: { ...input.requirement, required: [] } });
  const signatures = f.signed.length;
  await assert.rejects(proposal(agent, provider, next), { code: 'record-other-requirement' });
  assert.equal(f.signed.length, signatures);
  assert.deepEqual((await agent.receiveProposal(request)).contribution, first.contribution);
});
