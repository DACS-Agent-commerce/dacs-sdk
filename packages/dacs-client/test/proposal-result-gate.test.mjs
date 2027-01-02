import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { register } from 'node:module';
register('./helpers/proposal-gate-loader.mjs', import.meta.url);
// The delegated world starts its seller on the practice deployment, which needs this registration.
await import('./helpers/practice-deployment.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');

// Exercise the service's gate independently of the delegated host's transport. The integration tests exercise the
// authenticated command writes; these cases start at the gate with the row those writes leave behind.
async function savedGate(t, change = () => {}) {
  const w = await delegatedBuyerWorld(t), { p } = await plannedPurchase(w);
  w.failWrites(({ event }) => event === 'protocol_proposal_result_saved');
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  w.failWrites(null);
  const protocol = w.stored(p.id).state.protocol;
  const [requestId, entry] = Object.entries(protocol.delegatedCommandHandoffs).find(([, value]) => value.route === PATHS.proposals);
  const contribution = entry.answer.result.answer.contribution;
  assert.ok(contribution, 'the real host returned an authenticated proposal contribution');
  const text = Buffer.from(entry.bodyB64, 'base64url').toString('utf8');
  const patch = { delegatedCommandHandoffs: { [requestId]: entry }, sellerRequests: { [`session:${requestId}`]: protocol.sellerRequests[`session:${requestId}`] } };
  change({ entry, patch, contribution });
  w.seedProtocol(p.id, patch);
  let gate;
  globalThis[Symbol.for('TEST-proposal-gate')] = (input) => { gate = input.proposalResultGate; throw new Error('TEST stop at the gate'); };
  t.after(() => { delete globalThis[Symbol.for('TEST-proposal-gate')]; });
  await assert.rejects(p.call('agreementSubmit'), /TEST stop at the gate/);
  assert.ok(gate, 'the delegated exchange reached its gate');
  const world = { row: () => w.stored(p.id) };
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
    superseded: ({ entry, patch }) => { patch.delegatedCommandHandoffs['TEST-newer-proposal'] = { ...entry, revision: entry.revision + 1, stage: 'pending' }; },
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async (t) => {
    const { world, gate, contribution, answer } = await savedGate(t, change);
    const verified = await gate.verify({ answer: null, stateContribution: name === 'forged' ? answer.contribution : contribution });
    assert.ok(verified.refusal);
    assert.equal(world.row().state.protocol.proposalResult, undefined);
    assert.equal(world.row().state.protocol.walletAnchor, undefined);
  });
});
