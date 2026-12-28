// Retained proposal answers and purchase state over the real delegated seller path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { sellerFlow } from './helpers/stored-request-flows.mjs';
import { presentReadBack } from './helpers/dem-delivery-readback-stub.mjs';
import { admitTp1Authority } from '../src/wallet/node-wallet-session.mjs';
import { createDemDeliveryContext, createDemDeliveryContextRouteCaller, demDeliveryContextReadBackSupplied, readBackDemDeliveryContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { MAX_DISPATCH_ATTEMPTS, MAX_DISPATCH_ROWS, readSellerWireDispatch } from '../src/dacs/seller-wire-dispatch-history.mjs';
import { verifyProposalResult } from '../src/dacs/purchase-protocol.mjs';
const MODES = [false, true];

async function routeWorld(t, commitOnSignature = false) {
  let state;
  const flow = await sellerFlow(t, 'route', (_s, controls) => { state = controls; }, { commitOnSignature });
  return { ...flow, state, submit: () => flow.s.purchase.call('agreementSubmit', { agreementSignature: flow.s.agreementSignature }) };
}
// Stop after the host authenticates the proposal answer, before the result save. The existing
// coordinator seam exposes the gate on re-entry without substituting a command or a seller answer.
async function answeredProposal(t, mode = false) {
  const world = await routeWorld(t, mode), { s } = world;
  s.w.failWrites(({ event }) => event === 'protocol_proposal_result_saved');
  await world.submit();
  s.w.failWrites(null);
  assert.equal(s.p.get().state.protocol.proposalResult, undefined);
  assert.equal(s.p.get().state.protocol.walletAnchor, undefined);
  const entry = Object.values(s.p.get().state.protocol.delegatedCommandHandoffs).find((row) => row.route === PATHS.proposals);
  assert.equal(entry.stage, 'answered');
  assert.ok(entry.answer.result.answer.contribution);
  assert.equal(s.w.host.counts.baseCalls.receiveProposal, 1);
  return { ...world, contribution: entry.answer.result.answer.contribution, text: Buffer.from(entry.bodyB64, 'base64url').toString('utf8') };
}
async function captureGate(world) {
  let gate;
  world.state.exchange = (input) => { gate = input.proposalResultGate; throw new Error('TEST stop at proposal gate'); };
  await assert.rejects(world.rebuild().submitAgreement(world.s.p.get()), /TEST stop at proposal gate/);
  delete world.state.exchange;
  assert.deepEqual(Object.keys(gate).sort(), ['revalidate', 'save', 'verify']);
  return gate;
}
const verified = (gate, world) => gate.verify({ answer: null, stateContribution: world.contribution });
function noAnchor(s) {
  assert.equal(s.p.get().state.protocol.walletAnchor, undefined);
  assert.equal(s.commandSends(PATHS.commitments).length, 0);
  assert.equal(s.commandSends(PATHS.commitmentSignature).length, 0);
}

test('the route flow prepares a real delegated purchase without sending its proposal', async (t) => {
  const { s, path } = await routeWorld(t);
  assert.equal(path, PATHS.proposals);
  assert.ok(s.p.get().state.protocol.sessionBegin);
  assert.ok(s.w.commandSends(PATHS.context).length > 0);
  assert.equal(s.commandSends(PATHS.proposals).length, 0);
});
test('a failed proposal result save starts no wallet intent or commitment request in either mode', async (t) => {
  for (const mode of MODES) {
    const { s } = await answeredProposal(t, mode);
    assert.equal(s.p.get().status, 'agreement_pending');
    noAnchor(s);
  }
});
test('a restart after the proposal result save fails recovers the authenticated answer before anchoring in both modes', async (t) => {
  for (const mode of MODES) {
    const world = await answeredProposal(t, mode), { s } = world;
    s.restart();
    const gate = await captureGate(world), checked = await verified(gate, world);
    assert.equal(checked.refusal, undefined);
    assert.deepEqual(checked.result.sellerContribution, world.contribution);
    assert.ok((await gate.save(checked)).saved);
    assert.deepEqual((await gate.revalidate({})).result, checked.result);
    assert.equal(s.commandSends(PATHS.proposals).length, 1, 're-entry reuses the saved authenticated answer');
  }
});
test('a saved proposal result that fails revalidation after restart grants no wallet intent', async (t) => {
  const world = await answeredProposal(t), { s } = world;
  let gate = await captureGate(world);
  const checked = await verified(gate, world);
  assert.ok((await gate.save(checked)).saved);
  const invalid = { ...checked.result, sellerContribution: { ...world.contribution, signature: { ...world.contribution.signature, value: 'A'.repeat(86) } } };
  s.patch({ proposalResult: invalid });
  s.restart();
  gate = await captureGate(world);
  assert.ok((await gate.revalidate({})).refusal);
  assert.deepEqual(s.p.get().state.protocol.proposalResult, invalid);
  noAnchor(s);
});
test('the in-call leg of a lost complete answer without a saved result stays pending with no wallet intent or commitment', async (t) => {
  for (const mode of MODES) {
    const world = await routeWorld(t, mode), { s } = world;
    s.w.gate(PATHS.proposals, 'lose-answer');
    await world.submit();
    assert.equal(s.w.host.counts.baseCalls.receiveProposal, 1);
    assert.equal(s.p.get().status, 'agreement_pending');
    assert.equal(s.p.get().state.protocol.proposalResult, undefined);
    noAnchor(s);
  }
});
test('a complete proposal answer an earlier delegated exchange saved is verified when the next exchange publishes nothing', async (t) => {
  const world = await answeredProposal(t), { s } = world;
  s.restart();
  const before = s.w.commandSends().length, gate = await captureGate(world), checked = await verified(gate, world);
  assert.equal(checked.refusal, undefined);
  assert.equal(checked.result.acceptedRequestHash, sha256Hex(world.text));
  assert.ok((await gate.save(checked)).saved);
  assert.equal(s.w.commandSends().length, before);
});
test('createProtocolPurchases refuses a DEM delivery context that has no readback, whether its authority is a token or a TEST label', async (t) => {
  const flow = await routeWorld(t), { binding, currentLocal } = flow.s.options().admission;
  const token = await admitTp1Authority({ binding, currentLocal });
  for (const authority of [token, 'TEST-hookless-context']) {
    const context = { authority, binding, resolveBuyer: async () => null, resolveSeller: async () => null };
    assert.throws(() => flow.rebuild({ demDeliveryContext: createDemDeliveryContext(context) }), { name: 'TypeError', message: 'demDeliveryContext requires readBack' });
    assert.doesNotThrow(() => flow.rebuild({ demDeliveryContext: createDemDeliveryContext({ ...context, readBack: presentReadBack }) }));
  }
});
test('a route-caller DEM delivery context constructs with its own readback and answers indeterminate', async (t) => {
  const routeCaller = createDemDeliveryContextRouteCaller({ authority: 'TEST-route-context' });
  assert.equal(demDeliveryContextReadBackSupplied(routeCaller), true);
  assert.deepEqual(await readBackDemDeliveryContext(routeCaller, { jobId: 'TEST-job', buyer: 'TEST-buyer' }), { disposition: 'indeterminate', reason: 'DEM delivery context has no readback' });
  const flow = await routeWorld(t);
  assert.doesNotThrow(() => flow.rebuild({ demDeliveryContext: routeCaller }));
});
test('a purchase row with every history log full and a saved proposal result saves and reads back whole', async (t) => {
  const world = await answeredProposal(t), { s } = world;
  const fullLog = (bodyHash) => ({ bodyHash, registered: MAX_DISPATCH_ATTEMPTS, nextSeq: MAX_DISPATCH_ROWS, rows: Array.from({ length: MAX_DISPATCH_ROWS }, (_, seq) => {
    const attemptId = randomUUID();
    return { seq, passId: `${attemptId}#0`, attemptId, state: seq % 2 ? 'dispatch-unknown' : 'dispatch-started' };
  }) });
  const retained = [PATHS.context, PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature];
  const history = Object.fromEntries(retained.map((path) => [path, fullLog(sha256Hex(path))]));
  const gate = await captureGate(world), { result: proposalResult } = await verified(gate, world);
  assert.ok(proposalResult);
  s.patch({ sellerDispatchHistory: history, proposalResult });
  s.restart();
  const operation = s.p.get();
  assert.deepEqual({ history: operation.state.protocol.sellerDispatchHistory, proposalResult: operation.state.protocol.proposalResult }, { history, proposalResult });
  for (const path of retained) assert.equal(readSellerWireDispatch({ operation, path, storedRequest: { bodyHash: sha256Hex(path), attempts: MAX_DISPATCH_ATTEMPTS } }).full, true, path);
});
test('a verified proposal replaces an invalid saved result by CAS naming the old value and revision', async (t) => {
  const world = await answeredProposal(t), { s } = world;
  s.patch({ proposalResult: { acceptedRequestHash: 'a'.repeat(64), answerBodyHash: 'b'.repeat(64), sellerContribution: {} } });
  const revision = s.p.get().state.protocol.revision, gate = await captureGate(world);
  assert.ok((await gate.save(await verified(gate, world))).saved);
  assert.deepEqual(s.p.get().state.protocol.proposalResult.sellerContribution, world.contribution);
  assert.ok(s.p.get().state.protocol.revision > revision);
});
test('a competing save refuses a proposal result without a wallet intent or commitment', async (t) => {
  const world = await answeredProposal(t), { s } = world, gate = await captureGate(world), checked = await verified(gate, world);
  s.patch({ revision: s.p.get().state.protocol.revision + 1 });
  assert.ok((await gate.save(checked)).refusal);
  assert.equal(s.p.get().state.protocol.proposalResult, undefined);
  noAnchor(s);
});
test('a proposal answer is checked against the seller state contribution the coordinator supplies, and a replay that supplies none still needs a seller signature that finalizes the plan', async (t) => {
  const world = await answeredProposal(t), { s, contribution, text } = world, protocol = s.p.get().state.protocol;
  const check = (answerContribution, stateContribution) => verifyProposalResult({ plan: protocol.planned.plan, buyerSignature: protocol.signatures.agreement,
    storedProposalText: text, answer: { disposition: 'complete', contribution: answerContribution }, stateContribution });
  const forged = { ...contribution, signature: { ...contribution.signature, value: 'A'.repeat(86) } };
  assert.deepEqual((await check(contribution, undefined)).result?.sellerContribution, contribution);
  assert.deepEqual((await check(contribution, contribution)).result?.sellerContribution, contribution);
  assert.match((await check(contribution, null)).refusal, /not the seller's complete contribution/);
  assert.match((await check(contribution, forged)).refusal, /not the seller's complete contribution/);
  assert.match((await check(forged, undefined)).refusal, /does not finalize the planned Agreement/);
});
