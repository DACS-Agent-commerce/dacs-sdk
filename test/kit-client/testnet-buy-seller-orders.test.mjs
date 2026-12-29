import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import Database from 'better-sqlite3';
import { sellerAgentCalls, sessionBuilds } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { requestChainCheck } = await import('../../packages/dacs-seller/src/dacs/request-chain-check.mjs');
const { assertPaidResult, createPaidWorld } = await import('./paid-world.mjs');

function sessionOf(world) {
  return sessionBuilds.findLast(({ args }) => args[0].walletSession === world.started.walletSession).args[0].session;
}

test('the seller reuses a binding without the wallet lock inside each delegated purchase request', async t => {
  const world = await createPaidWorld(t, { seams });
  const agent = await sellerAgentCalls().at(-1).result;
  const { transport } = sessionOf(world);
  const lock = t.mock.method(transport.journal, 'withWalletLock');
  const observations = [];
  const heights = from => world.node.calls.slice(from).map(({ body }) => body?.params?.[0])
    .filter(call => call?.message === 'getBlockByNumber').map(call => call.data.blockNumber);

  // Observe twice while the actual command owns the request. Keep the measurements
  // outside the route's error handling so a refusal cannot hide a failed check.
  for (const name of ['receiveProposal', 'submitDelegatedPayment']) {
    const run = agent[name];
    t.mock.method(agent, name, async function (...args) {
      const chainCheck = requestChainCheck();
      const first = await transport.observeBinding({ chainCheck });
      const start = world.node.calls.length, locks = lock.mock.callCount();
      const second = await transport.observeBinding({ chainCheck });
      observations.push({ name, chainCheck, first, second, reads: heights(start), locks: lock.mock.callCount() - locks });
      return run.apply(this, args);
    });
  }
  const { record } = await world.run();
  assertPaidResult(world, record);
  assert.deepEqual(observations.map(row => row.name), ['receiveProposal', 'submitDelegatedPayment']);
  assert.notEqual(observations[0].chainCheck, observations[1].chainCheck);
  for (const { name, chainCheck, first, second, reads, locks } of observations) {
    assert.ok(chainCheck, name);
    assert.deepEqual(second, first);
    assert.deepEqual({ reads, locks }, { reads: [], locks: 0 }, name);
  }
  const start = world.node.calls.length;
  await transport.observeBinding();
  // This node serves a confirmed numeric zero. A call outside the handler must read it again.
  assert.deepEqual(heights(start), [0]);
  assert.equal(world.nativeSignatures.length, 1);
});

async function startOrder(world, key) {
  const buyer = await world.open(), { service, wallet, walletAddress: address } = buyer;
  const sign = async message => {
    const result = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(result.success, true);
    return result.data.signature ?? result.data;
  };
  const { publicEndpoint, ...selection } = world.selection(buyer);
  if (key) selection.idempotencyKey = key;
  await service.prepare(selection);
  const { operationId, token } = buyer.soleRetainedPurchase(), request = { operationId, token };
  const begin = await service.agreementBeginRequest({ ...request, address });
  await service.agreementBeginAccept({ ...request, buyerProofSignature: await sign(begin.message) });
  const identity = await service.agreementIdentity({ ...request, address });
  const presentation = await service.agreementDelegation({ ...request, delegationSignature: await sign(identity.delegation.message) });
  const presentationSignature = await sign(presentation.message);
  await service.agreementIdentityAccept({ ...request, presentationSignature });
  return { buyer, service, request, presentationSignature, sign };
}

test('a refused first Vet keeps the order allocated while payment is recorded or unreadable', async t => {
  const world = await createPaidWorld(t, { seams, sellerApproval: { mode: 'policy', maxWriteTotalOs: '2999999999' } });
  const agent = await sellerAgentCalls().at(-1).result, original = agent.holdsRecordedPayment;
  // A normal buyer has not yet been invited to pay. Supply only the seller's
  // payment observation for this order, leaving the Vet and cleanup paths intact.
  let recorded = true;
  const reads = [];
  t.mock.method(agent, 'holdsRecordedPayment', function (jobId) {
    if (jobId !== world.prepared[0]?.terms.protocol.jobId) return original.call(this, jobId);
    reads.push(recorded);
    return recorded;
  });
  const { service, request } = await startOrder(world);
  await assert.rejects(service.agreementContextAccept(request), error => {
    assert.equal(error.code, 'seller_command_answer_invalid');
    assert.equal(error.details.unsignedStatus, 503);
    assert.equal(world.sellerCalls.at(-1).status, 503);
    return true;
  });
  const { jobId } = world.prepared[0].terms.protocol;
  const refusal = world.ledger().lines.find(line => line.policyReason === 'operator-fee-budget');
  assert.equal(refusal?.decision, 'rejected');
  assert.equal(refusal.attemptId, undefined);
  const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  t.after(() => db.close());
  function checkHeld() {
    assert.equal(db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').pluck().get(jobId), 'live');
    const saved = db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').pluck().get(jobId);
    assert.equal(JSON.parse(saved).state, 'compensating');
    assert.deepEqual([world.signatures.length, world.node.confirms.length, world.node.broadcasts.length], [0, 0, 0]);
  }
  checkHeld();
  assert.ok(reads.includes(true));
  recorded = null;
  assert.deepEqual(await world.started.abortJob(jobId), { code: 'compensating' });
  assert.equal(reads.at(-1), null);
  checkHeld();
});
