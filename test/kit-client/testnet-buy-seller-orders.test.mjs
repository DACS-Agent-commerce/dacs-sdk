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
  const selection = { ...world.selection(buyer) };
  delete selection.publicEndpoint;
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

test('the 0.9.8 seller keeps the late evidence of a paid purchase without sending on the expired call', async t => {
  // Fire the journal deadline while the actual transaction signature is still
  // with the key. Stop the buyer before it can request another attempt.
  let deadline, original;
  const world = await createPaidWorld(t, { seams, async onSigned(tx) {
    if (tx.content.data[1]?.metadata?.artifactKind !== 'SettlementEvidence') return;
    original = structuredClone({ hash: tx.hash, content: tx.content, signature: { type: tx.signature.type, data: tx.signature.data } });
    deadline();
    world.options.latch.stop('deadline');
    await new Promise(setImmediate);
  } });
  assert.equal(world.node.version, '0.9.8');
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const timer = schedule(callback, ms, ...args);
    if (ms === 45_000) deadline = () => { clearTimeout(timer); callback(...args); };
    return timer;
  });
  const { record } = await world.run();
  assert.equal(record.success, false);
  assert.ok(original);
  await new Promise(setImmediate);
  const { journal } = sessionOf(world).transport;
  const entries = await journal.entries();
  const active = entries.find(([key, row]) => key.startsWith('devnet/signer-reservation/') && row.signer === original.content.from)?.[1].active;
  assert.equal(active?.keyCall?.answer?.txHash, original.hash, 'the seller saved the late answer against the live key call');
  assert.deepEqual(JSON.parse(active.keyCall.answer.projectionText), original);
  assert.equal(active.nonce, original.content.nonce);
  assert.equal(active.signed, null);
  const evidence = tx => tx.content.data[1]?.metadata?.artifactKind === 'SettlementEvidence';
  assert.deepEqual(world.signedTransactions.filter(evidence).map(tx => tx.hash), [original.hash]);
  assert.deepEqual(world.node.confirms.filter(evidence), []);
  assert.deepEqual(world.node.broadcasts.filter(evidence), []);
  assert.deepEqual(world.node.broadcasts.filter(tx => tx.content.type === 'native').map(tx => tx.hash), world.nativeSignatures);
  assert.equal(world.nativeSignatures.length, 1);
});

test('one transfer settles only its own purchase and the seller retires the other same-price order after proof', async t => {
  const { nodeTransactionAnswer } = await import('../helpers/node-transaction-answer.mjs');
  const { jsonResponse, ok, T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
  const { recordedReads } = await import('../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs');
  const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const { agreementTerms } = await import('../../packages/dacs-seller/src/dacs/purchase-protocol.mjs');
  const every = globalThis.setInterval;
  let sweep;
  t.mock.method(globalThis, 'setInterval', (work, ms, ...args) => {
    if (ms === 60_000) sweep = work;
    return every(work, ms, ...args);
  });
  const world = await createPaidWorld(t, { seams }), { node } = world;
  const agent = await sellerAgentCalls().at(-1).result;
  const { buyer, service, request, presentationSignature, sign } = await startOrder(world, 'TEST-leave-unpaid');
  await service.agreementContextAccept(request);
  const plan = await service.agreementPlan({ ...request, signature: presentationSignature });
  const agreementSignature = await sign(plan.request.agreementMessage);
  const anchor = plan.request.anchorMessage == null ? {} : { anchorSignature: await sign(plan.request.anchorMessage) };
  let accepted = await service.agreementSubmit({ ...request, agreementSignature, ...anchor });
  for (let i = 0; i < 3 && accepted.operation.status === 'agreement_pending'; i++) {
    accepted = await service.protocolRecheck(request);
  }
  assert.equal(accepted.operation.status, 'awaiting_approval');
  await buyer.close();

  // A second purchase store lets the same wallet buy again without resuming
  // the first operation. Both Agreement CREATEs and the one send are real.
  world.options.stateDir = join(world.root, 'second-buyer');
  world.manual.answer = shown => world.prepared.some(order => order.terms.protocol.jobId === shown.request.content.jobId);
  const { record } = await world.run();
  assert.equal(record.success, true, JSON.stringify(record.steps));
  const [unpaid, paid] = world.prepared.map(op => op.terms.protocol.jobId);
  assert.notEqual(unpaid, paid);
  const terms = id => agreementTerms(agent.durableSessionOf(id).agreement);
  assert.equal(terms(unpaid).buyer, terms(paid).buyer);
  assert.equal(terms(unpaid).price.amountOs, terms(paid).price.amountOs);
  const transfers = node.broadcasts.filter(tx => tx.content.type === 'native');
  assert.equal(transfers.length, 1);
  assert.equal(agent.settlementJob('demos:' + transfers[0].hash), paid);
  const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  t.after(() => db.close());
  const live = () => db.prepare("SELECT count(*) FROM kit_allocations WHERE jobId = ? AND state = 'live'").pluck().get(unpaid);
  const retired = () => db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').pluck().get(unpaid) ?? 0;
  assert.deepEqual([live(), retired()], [1, 0]);
  const effects = () => [world.signatures.length, node.confirms.length, node.broadcasts.length];
  const before = effects();

  // The default history lists storage writes only. Serve this account's full
  // confirmed history and empty blocks after the deadline on a windowed build.
  const address = transfers[0].content.from;
  const history = [...node.applied.values()].filter(tx => tx.content.from === address).reverse()
    .map(tx => nodeTransactionAnswer(tx, { blockNumber: node.blockOf(tx) }));
  assert.equal(history[0].hash, transfers[0].hash);
  assert.equal(history.length, 3);
  const prior = node.intercept;
  const closedAt = Math.ceil(Math.max(terms(unpaid).deadline, Date.now() + 3_600_000) / 1000) * 1000;
  world.wall.offsetMs += closedAt - Date.now();
  Object.assign(node, { version: '1.0.0-rc.35', room10: true, head: 1100, reportedHeight: 1100 });
  node.intercept = async row => {
    const { message, data } = row.body?.params?.[0] ?? {};
    if (message === 'getTransactionHistory' && data.address === address) {
      return jsonResponse(ok(history.slice(data.start, data.start + data.limit)));
    }
    if (message === 'getBlockByNumber' && data.blockNumber >= 1100) {
      const number = data.blockNumber;
      return jsonResponse(ok({ number, status: 'confirmed', hash: node.blockHash(number), validation_data: { simulated: true },
        content: { timestamp: Math.floor(closedAt / 1000), previousHash: node.blockHash(number - 1), ordered_transactions: [] } }));
    }
    const answer = await prior(row);
    // The seller reads every block since the Agreement. The default blocks each list every transaction; these list only their own.
    if (answer || message !== 'getBlockByNumber' || data.blockNumber === 0) return answer;
    const number = data.blockNumber, { response } = JSON.parse(recordedReads.reads.find(read => read.message === message).rawAnswer);
    Object.assign(response, { number, hash: node.blockHash(number) });
    Object.assign(response.content, { timestamp: Math.floor((node.blockAt ?? T0) / 1000),
      previousHash: number === 1 ? TP1_APPROVED_IDENTITY_RECORD.chainIdentity : node.blockHash(number - 1),
      ordered_transactions: [...node.applied.values()].filter(tx => node.blockOf(tx) === number).map(tx => tx.hash) });
    return jsonResponse(ok(response));
  };
  const proof = async () => {
    const entries = await sessionOf(world).artifactJournal.entries();
    return entries.find(([key, row]) => key.startsWith('demo/artifact/')
      && row.input?.artifactKind === 'FinalityCommitmentRecord' && row.input.artifact.jobId === unpaid)[1].unpaidClose;
  };
  await sweep();
  assert.equal((await proof()).closingBlock.number, node.head);
  assert.equal((await proof()).digest, undefined);
  assert.deepEqual([live(), retired()], [1, 0], 'the closing block alone cannot return a place');
  node.head += 16;
  node.reportedHeight = node.head;
  // One sweep reads at most 200 blocks, and the next one goes on from there.
  for (let read = 0; read < node.head; read += 200) await sweep();
  await sweep();
  assert.match((await proof()).digest, /^[0-9a-f]{64}$/);
  assert.deepEqual([live(), retired()], [0, 1], 'the other order owns this exact settlement');
  assert.equal(agent.settlementJob('demos:' + transfers[0].hash), paid);
  assert.deepEqual(effects(), before);
});
