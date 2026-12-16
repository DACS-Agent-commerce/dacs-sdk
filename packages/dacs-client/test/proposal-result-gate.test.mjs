import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { retainedWorld, realProposal } from './helpers/retained-continuation-world.mjs';
import { createSourceDemoSellerTransport } from '../src/dacs/source-demo-seller-transport.mjs';

// Exercise the service's gate independently of the delegated host's transport. The integration tests exercise the
// authenticated command writes; these cases start at the gate with the row those writes leave behind.
async function savedGate(t, change = () => {}) {
  const world = await retainedWorld(t), { contribution } = await realProposal(world);
  const row = world.row(), p = row.state.protocol, requestId = 'TEST-saved-proposal';
  const scope = { jobId: row.terms.protocol.jobId, buyer: row.terms.buyer.claim, seller: row.terms.seller.claim };
  const text = JSON.stringify({ requestId, body: { route: PATHS.proposals, payload: { proposal: p.planned.draft } } });
  const entry = { ...scope, route: PATHS.proposals, revision: 1, stage: 'answered', bodyB64: Buffer.from(text).toString('base64url'),
    answer: { request: {}, result: { answer: { disposition: 'complete', contribution } } } };
  const patch = { sessionBegin: { scope }, sessionCommandCapability: 'TEST-saved-capability',
    sellerRequests: { [`session:${requestId}`]: { path: DACS_SELLER_SESSION_PATHS.commands, bodyB64: entry.bodyB64,
      bodyHash: sha256Hex(text), attemptId: 'TEST-saved-attempt', attempts: 1, clearAttempts: 0 } },
    delegatedCommandHandoffs: { [requestId]: entry } };
  change({ entry, patch, contribution });
  world.s.patch(patch);
  const sellerTransport = createSourceDemoSellerTransport({ ...world.s.p.config.sellerTransport,
    authority: world.s.p.config.sellerTransport.declaration.authority,
    delegatedCommandsFor: (operation) => ({ endpoint: operation.terms.protocol.sellerAgent }) });
  const service = world.flow.rebuild({ sellerTransport });
  let gate;
  world.coordinate((input) => { gate = input.proposalResultGate; throw new Error('TEST stop at the gate'); });
  await service.submitAgreement(world.row()).catch(() => {});
  assert.ok(gate, 'the delegated exchange reached its gate');
  return { world, gate, contribution, text, answer: entry.answer.result.answer };
}

test('a delegated gate verifies and saves its authenticated proposal answer when publication was already reconciled', async (t) => {
  const { world, gate, contribution, text } = await savedGate(t);
  const verified = await gate.verify({ answer: null, stateContribution: contribution });
  assert.equal(verified.refusal, undefined);
  assert.equal(verified.result.acceptedRequestHash, sha256Hex(text));
  assert.ok((await gate.save(verified)).saved);
  assert.deepEqual((await gate.revalidate({})).result, verified.result);
  assert.deepEqual(world.row().state.protocol.proposalResult.sellerContribution, contribution);
});

test('a delegated gate refuses incomplete or invalid saved proposal answers', async (t) => {
  const cases = {
    pending: ({ entry }) => { entry.stage = 'pending'; },
    refused: ({ entry }) => { entry.refusal = { error: 'seller_not_ready', status: 503 }; },
    waiting: ({ entry }) => { entry.answer.result.answer = { disposition: 'waiting' }; },
    forged: ({ entry, contribution }) => { entry.answer.result.answer.contribution = { ...contribution, signature: { ...contribution.signature, value: 'A'.repeat(86) } }; },
    mismatch: ({ entry, contribution }) => { entry.answer.result.answer.contribution = { ...contribution, party: 'TEST-another-seller' }; },
    extra: ({ entry }) => { entry.answer.result.answer.extra = true; },
    foreign: ({ entry }) => { entry.jobId = 'TEST-another-job'; },
    corrupt: ({ patch }) => { Object.values(patch.sellerRequests)[0].bodyHash = 'f'.repeat(64); },
    superseded: ({ entry, patch }) => { patch.delegatedCommandHandoffs['TEST-newer-proposal'] = { ...entry, revision: 2, stage: 'pending' }; },
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async (t) => {
    const { world, gate, contribution, answer } = await savedGate(t, change);
    const verified = await gate.verify({ answer: null, stateContribution: name === 'forged' ? answer.contribution : contribution });
    assert.ok(verified.refusal);
    assert.equal(world.row().state.protocol.proposalResult, undefined);
    assert.equal(world.row().state.protocol.walletAnchor, undefined);
  });
});
