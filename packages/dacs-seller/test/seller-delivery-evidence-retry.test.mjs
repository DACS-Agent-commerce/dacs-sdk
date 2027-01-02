import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { passThroughRunCreate, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { provableEnds } from './helpers/transport-tries.mjs';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { unsignedDeliveryEvidence } from '../src/dacs/delivery-evidence-retry.mjs';
import { deadRefusedCreate, mayPublishAgain, provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { testRunCreate } from './helpers/agent-signing.mjs';
import { createOperationSuspensions, suspensionState } from '../src/dacs/operation-suspension.mjs';
import { lateSellerCreatePass } from '../src/devnet-demo/create-pass.mjs';
import { requireReplacementNumber } from '../src/devnet-demo/artifact-create-release.mjs';
import { deliverySweep } from '../src/devnet-demo/delivery-sweep.mjs';
import { createExactOperatorApproval } from '../src/devnet-demo/operator-approval.mjs';
import { address, agreementHash, artifactAuthority, buyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';
import { attempts, expiryWorld, HELD, ONE_OF_EACH, PAST_LEASE_MS } from './helpers/payment-expiry-world.mjs';

const delivered = { ...ONE_OF_EACH, deliveryEvidence: 0 };
const refused = (code) => ({ success: false, error: { code, message: code } });

// Wait for a complete sweep attempt, including the wire answer. Two concurrent ticks share the work.
async function sweep(w, status) {
  const count = attempts(w).length;
  assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), null);
  const end = Date.now() + 120_000;
  do {
    await Promise.all([w.sweep(), w.sweep()]);
    await pause(50);
  } while ((attempts(w).length === count || !attempts(w).at(-1)) && Date.now() < end);
  assert.equal(attempts(w).length, count + 1);
  assert.equal(attempts(w).at(-1)?.status, status);
}

function policyFor(t, w, limits) {
  const start = w.native.clock();
  const policy = createExactOperatorApproval({
    maxTotalOs: '10000000000', evidencePath: join(w.native.dataDirectory, 'test-write-budget'),
    now: () => T0 + (w.native.clock() - start), sellerApproval: { mode: 'policy', ...limits },
    policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, paymentPhaseIndex: () => 2,
      deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor,
      resolvePurchase: async (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
        agreementHash, amountOs: '1000000000', paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false }) },
  });
  t.after(() => policy.stop());
  return policy;
}

for (const reason of ['hourly-write-limit', 'sign-authorization-open']) {
  test(`delivery evidence waits for ${reason} to clear and uses one wallet signature`, HELD, async (t) => {
    const hourly = reason === 'hourly-write-limit', sends = [];
    const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor, publish(input) {
      if (input.artifactKind === 'SettlementEvidence') sends.push(input.resend);
      return built.artifactAnchor.publish(input);
    } } }) });
    const policy = policyFor(t, w, hourly ? { maxWritesPerHour: 1 } : {});
    const { controls } = w.native.anchors, { request } = controls, decisions = [];
    let prior, signed = 0;
    controls.request = async (input) => {
      const { nonce, data } = input.transaction.content;
      if (data[1].metadata.logicalAddress !== `dacs4:evidence:${w.s.jobId}`) return request(input);
      if (!prior) {
        prior = requestFor({ job: JOBS.find((job) => job !== w.s.jobId), nonce: hourly ? nonce - 1 : nonce });
        assert.equal(await policy.prepare(prior), true);
        if (hourly) await policy.settle(prior, 'spent');
      }
      const write = requestFor({ job: w.s.jobId, artifactKind: 'SettlementEvidence', nonce });
      const decision = await policy.decide(write, { attempt: false });
      decisions.push(decision.reason ?? decision.outcome);
      if (decision.outcome !== 'approved') return refused(hourly ? 'approval_refused' : reason);
      const answer = await request(input);
      signed++;
      if (!hourly) throw new Error('TEST stop after the signed CREATE entered its block');
      return answer;
    };
    await w.pay('first');
    assert.deepEqual(decisions, [reason]);
    assert.deepEqual(w.effects(), delivered);
    assert.equal(w.agent().durableSessionOf(w.s.jobId).deliveryEvidenceWork.receipt, undefined);
    w.advance(PAST_LEASE_MS);
    await sweep(w, null);
    assert.deepEqual(decisions, [reason, reason]);
    assert.deepEqual([w.effects(), signed], [delivered, 0]);
    if (!hourly) await policy.settle(prior, 'released');
    w.advance(3_600_001);
    await sweep(w, hourly ? 200 : null);
    if (!hourly) {
      assert.equal(w.effects().deliveryEvidence, 1);
      w.advance(PAST_LEASE_MS);
      await sweep(w, 200);
    }
    assert.deepEqual(decisions, [reason, reason, 'approved']);
    assert.deepEqual(sends, [undefined, false, false]);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    assert.deepEqual([signed, w.counts.evidenceSignatures, w.native.counts.resends], [1, 2, 0]);
  });
}

test('a saved delivery evidence checkpoint needs unsigned proof to ask once and a decline ends sweep requests', HELD, async (t) => {
  let stopped = false, proofAvailable = false, asks = 0;
  const w = await expiryWorld(t, { capabilities: (built) => {
    const anchor = built.artifactAnchor;
    return { ...built, artifactAnchor: { ...anchor, publish(input) {
      if (!stopped && input.artifactKind === 'SettlementEvidence') {
        stopped = true;
        throw new Error('TEST stop at the saved evidence checkpoint');
      }
      return anchor.publish(input);
    }, unsignedProof(input) {
      if (!proofAvailable && input.artifactKind === 'SettlementEvidence') return null;
      return anchor.unsignedProof(input);
    } } };
  } });
  const { controls } = w.native.anchors, { request } = controls;
  controls.request = (input) => {
    if (input.transaction.content.data[1].metadata.artifactKind !== 'SettlementEvidence') return request(input);
    asks++;
    return refused('user_rejected');
  };
  await w.pay('first');
  assert.equal(stopped, true);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).deliveryEvidenceWork.receipt, undefined);
  w.advance(PAST_LEASE_MS);
  assert.ok(await w.agent().openDeliveryProblem(w.s.jobId));
  assert.equal(asks, 0);
  proofAvailable = true;
  await sweep(w, null);
  assert.equal(asks, 1);
  w.advance(3_600_001);
  assert.ok(await w.agent().openDeliveryProblem(w.s.jobId));
  const before = attempts(w);
  await w.sweep();
  assert.deepEqual(attempts(w), before);
  assert.deepEqual([asks, w.effects(), w.counts.evidenceSignatures], [1, delivered, 2]);
});

test('automatic delivery evidence waits for both the retained read and the journal to confirm an unsigned write', async () => {
  const address = 'dacs4:evidence:TEST', evidence = { ok: true }, evidenceHash = contentHash(evidence);
  const session = { deliveryEvidenceWork: { address, evidenceHash }, deliveryReady: { evidence, evidenceHash } };
  const work = { deliveryEvidenceRecord: 1 };
  let unsignedCalls = 0;
  const unsigned = async () => { unsignedCalls++; return false; };
  const prior = deadRefusedCreate('nonce used', address);
  assert.equal(mayPublishAgain(prior, address), true, 'the buyer can still request a replacement');
  assert.equal(await unsignedDeliveryEvidence(session, work, address, prior, unsigned), false);
  assert.equal(unsignedCalls, 0, 'only a retained unsigned read starts the journal check');
  assert.equal(await unsignedDeliveryEvidence(session, work, address, deadRefusedCreate('nonce used'), async () => true), false);
  assert.equal(await unsignedDeliveryEvidence(session, work, address, { status: 'rejected', reason: 'nonce used', noResend: true }, unsigned), false);
  assert.equal(await unsignedDeliveryEvidence(session, work, address, provenUnsignedAbsence('empty'), async () => true), true);
  assert.equal(await unsignedDeliveryEvidence(session, work, address, provenUnsignedAbsence('empty'), unsigned), false);
});

// Keep the signed storage write in the seller journal until the fixture supplies its closing block.
async function pendingDelivery(t, kind, pending = 1, stopAfterSigning = false) {
  let runCreate;
  const w = await expiryWorld(t, stopAfterSigning ? {
    onAgent: (agent, effectBoundary) => { ({ runCreate } = testRunCreate({ effectBoundary })); },
    nativeOptions: { runCreate: lateSellerCreatePass(() => runCreate) },
  } : {});
  const { anchors, sellerKey } = w.native, { controls, sourceJournal } = anchors;
  const { request } = controls, writes = [], approvals = [], signed = [];
  const matches = input => kind === input.artifactKind || (kind === 'both' && ['Deliverable', 'SettlementEvidence'].includes(input.artifactKind));
  controls.approval = input => { if (matches(input)) approvals.push(input.transaction.content.nonce); };
  controls.request = async input => {
    if (!matches(input)) return request(input);
    writes.push(input.transaction.content.nonce);
    if (kind === 'both' ? input.artifactKind === 'Deliverable' && writes.length === 3 : writes.length > pending) return request(input);
    const signedTransaction = await signSdkCreate(input.transaction, { writer: sellerKey, referenceBlock: 1 });
    signed.push(signedTransaction);
    const { hash } = signedTransaction;
    await sourceJournal.put(`source/${hash}`, { stage: 'signed', hash, signedTransaction });
    if (stopAfterSigning) {
      writeFileSync(join(w.native.dataDirectory, 'KILL'), '');
      throw Object.assign(new Error('the seller is stopping'), { code: 'seller_stopped' });
    }
    return refused('broadcast_rejected');
  };
  await w.pay('first');
  assert.equal(writes.length, 1);
  w.advance(PAST_LEASE_MS);
  const db = new Database(join(w.native.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  t.after(() => db.close());
  const room = () => db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(w.s.jobId).state;
  const pass = () => w.agent().newPaymentPass()();
  return { w, writes, approvals, signed, room, pass, controls, ...provableEnds(anchors, { identifyUsed: true }) };
}

for (const kind of ['Deliverable', 'SettlementEvidence']) {
  test(`the seller waits for the full window of the paid ${kind} and returns the place after verified delivery`, HELD, async t => {
    const { w, writes, approvals, room, pass, controls, over } = await pendingDelivery(t, kind);
    const [number] = writes, before = w.effects();
    w.advance(3_600_001);
    await pass();
    assert.deepEqual([writes, approvals, room()], [[number], [number], 'live']);
    await over();
    for (const missing of ['getNetworkInfo', 'getLastBlockNumber', 'getBlockByNumber', 'getTransactionStatus', 'getTxByHash']) {
      controls.proofRead = message => message === missing ? null : undefined;
      await pass();
      assert.deepEqual([w.effects(), writes, approvals, room()], [before, [number], [number], 'live'], missing);
    }
    controls.proofRead = message => message === 'getNetworkInfo'
      ? { result: 200, response: { forks: {} }, extra: null, require_reply: false } : undefined;
    await pass();
    assert.deepEqual([writes, approvals], [[number], [number]]);
    controls.proofRead = message => message === 'getAddressNonce'
      ? { result: 200, response: number, extra: null, require_reply: false } : undefined;
    await pass();
    assert.deepEqual([writes, approvals, room()], [[number], [number], 'live'], 'a used number without its transaction proves nothing');
    controls.proofRead = undefined;
    assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), null);
    await pass();
    assert.deepEqual([writes, approvals], [[number, number], [number, number]]);
    assert.equal(attempts(w).at(-1)?.status, 200);
    assert.equal(w.agent().stageOf(w.s.jobId), 'delivered');
    w.advance(3_600_001);
    await w.sweep();
    assert.equal(room(), 'released');
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    assert.deepEqual([w.counts.evidenceSignatures, w.native.counts.resends], [2, 0]);
  });
}

for (const kind of ['Deliverable', 'SettlementEvidence']) {
  test(`the ordinary pass holds a proven lost ${kind} after its number was used`, HELD, async t => {
    const { w, writes, approvals, room, pass, controls, over } = await pendingDelivery(t, kind);
    const [number] = writes;
    controls.usedBy.set(number, 'e'.repeat(64));
    controls.proofRead = message => message === 'getAddressNonce'
      ? { result: 200, response: number + writes.length - 1, extra: null, require_reply: false } : undefined;
    w.advance(3_600_001);
    await pass();
    assert.deepEqual([writes, approvals, room()], [[number], [number], 'live'], 'the used number alone frees nothing');
    await over();
    for (let turn = 0; turn < 2; turn++) await pass();
    assert.deepEqual([writes, approvals, room()], [[number], [number], 'live']);
    assert.notEqual(w.agent().stageOf(w.s.jobId), 'delivered');
  });
}

test('the window proof belongs to an open paid order and its delivery address', HELD, async t => {
  const { w, writes, over } = await pendingDelivery(t, 'SettlementEvidence');
  await over();
  const session = w.agent().durableSessionOf(w.s.jobId);
  const { address: logicalAddress, evidenceHash } = session.deliveryEvidenceWork;
  const check = (order, released) => deliverySweep.run(order, () => released, async () => {
    const read = await w.native.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'SettlementEvidence' });
    assert.equal(deliverySweep.proven(read, order.nativeEvidenceWork.address, evidenceHash), false);
    assert.equal(deliverySweep.proven(read, logicalAddress, session.deliveryReady.contentHash), false);
    return deliverySweep.proven(read, logicalAddress, evidenceHash);
  });
  assert.equal(await check(session, true), false);
  assert.equal(await check({ ...session, nativeEvidenceWork: { ...session.nativeEvidenceWork, nativeReceipt: undefined } }, false), false);
  assert.equal(await check({ ...session, stage: 'delivered' }, false), false);
  assert.equal(await check(session, false), true);
  assert.equal(writes.length, 1);
});

test('the automatic pass waits when a confirmed block lists the delivery write', HELD, async t => {
  const { signed, writes, approvals, controls, over, pass, room } = await pendingDelivery(t, 'SettlementEvidence');
  await over();
  const [{ hash, content, signature }] = signed;
  const reply = response => ({ result: 200, response, require_reply: false, extra: null });
  const active = { activated: true, activationHeight: 0 };
  controls.proofRead = (message, data) => {
    if (message === 'getNetworkInfo') return reply({ nodeVersion: { version: '1.0.0-rc.33' }, forks: { l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: active, nonceEnforcement: active } });
    if (message === 'getTransactionStatus' && data.hash === hash) return reply({ state: 'failed', blockNumber: 5 });
    if (message === 'getTxByHash' && data.hash === hash) return reply({ hash, content, signature, status: 'failed', blockNumber: 5 });
    if (message === 'getBlockByNumber' && data.blockNumber === 5) return reply({ number: 5, status: 'confirmed', hash: '5'.padStart(64, 'b'),
      content: { previousHash: '4'.padStart(64, 'b'), ordered_transactions: [hash] } });
  };
  await pass();
  assert.deepEqual([writes, approvals, room()], [[content.nonce], [content.nonce], 'live']);
});

// The host starts its own pass as it returns. Do not expire its lease or change the
// chain response under it while setting up the next independent payment claim.
async function restartAndSettle(w) {
  await w.restart();
  const startup = w.agent().initialPaymentPass;
  assert.equal(typeof startup?.then, 'function');
  await startup;
}

// The fixture is one lease (300,001 ms) past a refused write. Its own full window
// proof is necessary but does not shorten the ten-minute confirmation interval.
async function reachConfirmation(w, pass, writes, approvals) {
  const before = [writes.slice(), approvals.slice()];
  await pass();
  assert.deepEqual([writes, approvals], before, 'a lease alone does not make the next approval due');
  w.advance(PAST_LEASE_MS);
}

test('an interrupted delivery evidence approval needs fresh window proof after restart and leaves one live write', HELD, async t => {
  const { w, writes, approvals, controls, over, pass } = await pendingDelivery(t, 'SettlementEvidence');
  const [number] = writes;
  let checked = 0;
  controls.runCreate = Object.assign((operation, work) => {
    controls.proofRead = message => {
      if (message === 'getTxByHash') { checked++; return null; }
    };
    return passThroughRunCreate(operation, work);
  }, { recordStoppedBeforePass: () => {} });
  await restartAndSettle(w);
  await over();
  await reachConfirmation(w, pass, writes, approvals);
  await pass();
  assert.ok(checked > 0);
  assert.deepEqual(writes, [number]);
  controls.runCreate = undefined;
  await restartAndSettle(w);
  assert.ok(await w.agent().openDeliveryProblem(w.s.jobId));
  assert.deepEqual(writes, [number]);
  controls.proofRead = undefined;
  w.advance(PAST_LEASE_MS);
  await pass();
  await pass();
  assert.deepEqual(writes, [number, number]);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.equal(w.agent().stageOf(w.s.jobId), 'delivered');
});

test('the seller counts approved delivery writes from the retained history across restarts', HELD, async t => {
  const { w, writes, approvals, signed, pass, over, room } = await pendingDelivery(t, 'SettlementEvidence', 3);
  const [number] = writes;
  for (const count of [2, 3]) {
    await over();
    await reachConfirmation(w, pass, writes, approvals);
    await pass();
    assert.equal(writes.length, count);
    await restartAndSettle(w);
    w.advance(PAST_LEASE_MS);
  }
  await over();
  await pass();
  const [, kept] = (await w.native.anchors.journal.entries()).find(([, row]) => row.input?.artifactKind === 'SettlementEvidence');
  assert.deepEqual([...kept.supersedes.earlier, kept.supersedes.hash], signed.slice(0, 2).map(tx => tx.hash));
  assert.deepEqual([writes, approvals], [Array(3).fill(number), Array(3).fill(number)]);
  assert.deepEqual([room(), w.effects()], ['live', delivered]);
});

test('both delivery records share the paid order replacement limit across restarts', HELD, async t => {
  const { w, writes, approvals, pass, over, room } = await pendingDelivery(t, 'both');
  const [number] = writes;
  for (const count of [2, 4, 5]) {
    await over();
    await reachConfirmation(w, pass, writes, approvals);
    await pass();
    assert.equal(writes.length, count);
    await restartAndSettle(w);
    w.advance(PAST_LEASE_MS);
  }
  await over();
  await reachConfirmation(w, pass, writes, approvals);
  await pass();
  assert.deepEqual(writes, [number, number, number, number + 1, number + 1]);
  assert.deepEqual(approvals, writes);
  assert.deepEqual([room(), w.effects()], ['live', delivered]);
});

for (const restart of [false, true]) {
  test(`a paid delivery resumes its signed operation after a stop and full proof ${restart ? 'on restart' : 'in place'}`, HELD, async t => {
    const { w, writes, approvals, pass, over, room } = await pendingDelivery(t, 'SettlementEvidence', 1, true);
    const [number] = writes, directory = w.native.dataDirectory;
    const [key] = (await w.native.anchors.journal.entries()).find(([, row]) => row.input?.artifactKind === 'SettlementEvidence');
    const state = async (id = key) => (await suspensionState(directory)).find(row => row.operationId === id)?.state;
    const store = createOperationSuspensions({ dataDirectory: directory, now: w.native.clock });
    const other = [`payment-evidence-send-${'e'.repeat(64)}`, `demo/artifact/${'d'.repeat(64)}`];
    for (const operationId of other) await store.suspend({ operationId, cause: 'seller_stopped', boundary: 'EB5r' });
    assert.equal(await state(), 'suspended');
    await over();
    await pass();
    assert.deepEqual([await state(), approvals, room()], ['suspended', [number], 'live']);
    rmSync(join(directory, 'KILL'));
    if (restart) await restartAndSettle(w);
    w.advance(PAST_LEASE_MS);
    await pass();
    w.advance(3_600_001);
    await pass();
    assert.deepEqual([await state(), approvals, writes], ['resumed', [number, number], [number, number]]);
    for (const id of other) assert.equal(await state(id), 'suspended');
    assert.equal(w.agent().stageOf(w.s.jobId), 'delivered');
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('the original suspension ends on full proof while a replacement still waits for authorization', HELD, async t => {
  const { w, writes, approvals, room, over } = await pendingDelivery(t, 'SettlementEvidence', 1, true);
  const { artifactAnchor, anchors, dataDirectory } = w.native, [number] = writes;
  const [key, { input }] = (await anchors.journal.entries()).find(([, row]) => row.input?.artifactKind === 'SettlementEvidence');
  const state = async () => (await suspensionState(dataDirectory)).find(row => row.operationId === key).state;
  const session = w.agent().durableSessionOf(w.s.jobId);
  rmSync(join(dataDirectory, 'KILL'));
  await over();
  await deliverySweep.run(session, () => false, async () => {
    const read = await artifactAnchor.readRetained({ logicalAddress: input.logicalAddress, artifactKind: input.artifactKind });
    assert.ok(deliverySweep.proven(read, input.logicalAddress, session.deliveryEvidenceWork.evidenceHash));
    assert.equal(await state(), 'suspended');
    let atAuthorization;
    await assert.rejects(artifactAnchor.publish({ ...input, operationClass: 'job-create', currentAuthorization: () => true,
      authorize: async () => { atAuthorization = await state(); return false; } }), { code: 'not-authorized' });
    assert.equal(atAuthorization, 'resumed');
  });
  assert.equal((await anchors.journal.get(key)).supersedes, undefined);
  assert.deepEqual([approvals, writes, room()], [[number], [number], 'live']);
});

test('the automatic pass waits for the signed predecessor’s window or a complete publication history', async () => {
  const jobId = JOBS[0], logicalAddress = `dacs4:deliverable:${jobId}`;
  const session = { jobId, stage: 'native-payment-evidenced', nativeEvidenceWork: { nativeReceipt: {} } };
  const input = { logicalAddress, artifactKind: 'Deliverable', artifact: { jobId } };
  const transaction = { content: { nonce: 1, data: [null, { data: input.artifact }] } };
  const anchor = { retainedHash: async () => 'b'.repeat(64) };
  await deliverySweep.run(session, () => false, async () => {
    for (const [history, reason] of [
      [{ approvalHash: 'c'.repeat(64) }, /signed delivery predecessor needs its closing block/],
      [{}, /delivery signature history is unavailable/],
    ]) {
      const row = { input, transaction, supersedes: { hash: 'a'.repeat(64), transaction, ...history } };
      for (const answer of [deadRefusedCreate('window closed'), provenUnsignedAbsence('unsigned'), { status: 'rejected' }]) {
        const read = await deliverySweep.review(anchor, row, answer, assert.fail);
        assert.equal(read.status, 'indeterminate');
        assert.match(read.reason, reason);
        assert.equal(mayPublishAgain(read), false);
      }
    }
  });
});

test('a submitted Deliverable waits for readback before the automatic pass takes a fulfilment attempt', HELD, async t => {
  const { w, writes, approvals, pass, room } = await pendingDelivery(t, 'Deliverable', 1, true);
  rmSync(join(w.native.dataDirectory, 'KILL'));
  await w.restart();
  const before = attempts(w).length;
  assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), 'the Deliverable is not read back');
  await pass();
  assert.deepEqual([attempts(w).length, writes.length, approvals.length, room()], [before, 1, 1, 'live']);
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
});

test('the ordinary delivery review requires the original number even after the number check returns', async () => {
  const jobId = JOBS[0], logicalAddress = `dacs4:deliverable:${jobId}`, artifact = { jobId };
  const input = { logicalAddress, artifactKind: 'Deliverable', artifact };
  const session = { jobId, stage: 'native-payment-evidenced', nativeEvidenceWork: { nativeReceipt: {} } };
  const transaction = { content: { nonce: 5, data: [null, { data: artifact }] } };
  const retained = { input, inputHash: sha256Hex(canonicalize(input)), transaction };
  const anchor = { retainedHash: async () => 'a'.repeat(64) };
  await deliverySweep.run(session, () => false, async () => {
    const review = nextNumber => deliverySweep.review(anchor, retained, deadRefusedCreate('window closed'), nextNumber);
    const held = await review(async () => { throw new Error('the released account number is no longer next'); });
    assert.equal(held.status, 'indeterminate');
    assert.match(held.reason, /no longer next/);
    assert.equal(deliverySweep.proven(held, logicalAddress, contentHash(artifact)), false);
    const changed = await review(async () => 6);
    assert.deepEqual(changed, { status: 'indeterminate', reason: 'the delivery write needs its original account number', noResend: true });
    assert.equal(deliverySweep.proven(changed, logicalAddress, contentHash(artifact)), false);
    assert.equal(deliverySweep.proven(await review(async () => 5), logicalAddress, contentHash(artifact)), true);
  });
});

test('the two-sided delivery review requires proof from requireReplacementNumber when the original number was used', async () => {
  const jobId = JOBS[0], logicalAddress = `dacs4:deliverable:${jobId}`, artifact = { jobId };
  const input = { logicalAddress, artifactKind: 'Deliverable', artifact };
  const session = { jobId, stage: 'native-payment-evidenced', nativeEvidenceWork: { nativeReceipt: {} } };
  const hash = 'a'.repeat(64), earlier = 'b'.repeat(64), other = 'c'.repeat(64);
  const transaction = { content: { nonce: 5, data: [null, { data: artifact }] } };
  const retained = { input, inputHash: sha256Hex(canonicalize(input)), transaction, supersedes: { hash: earlier, earlier: [], transaction } };
  let signed = 0, sent = 0;
  const anchor = {
    retainedHash: async () => hash,
    sign: () => { signed++; assert.fail('must not sign'); },
    send: () => { sent++; assert.fail('must not send'); },
  };
  await deliverySweep.run(session, () => false, async () => {
    const review = async (current, transactionAt) => {
      let assigned = null;
      const answer = await deliverySweep.review(anchor, retained, deadRefusedCreate('window closed'), async prior => {
        await requireReplacementNumber(prior, current, transactionAt);
        assigned = current + 1;
        return assigned;
      });
      return { answer, assigned };
    };
    const refusals = [
      ['no transaction named', 5, async () => ({ status: 'unknown' }), /no longer next/],
      ['null history answer', 5, async () => null, /no longer next/],
      ['account number behind prior', 3, async () => { assert.fail('must not read history below the prior nonce'); }, /no longer next/],
      ['history read fails', 5, async () => { throw new Error('history unavailable'); }, /does not show which transaction used the released account number/],
      ['current ended write used the number', 5, async () => ({ status: 'found', hash }), /no longer next/],
      ['earlier ended write used the number', 5, async () => ({ status: 'found', hash: earlier }), /no longer next/],
    ];
    for (const [label, current, transactionAt, reason] of refusals) {
      const { answer, assigned } = await review(current, transactionAt);
      assert.equal(answer.status, 'indeterminate', label);
      assert.equal(answer.noResend, true, label);
      assert.match(answer.reason, reason, label);
      assert.equal(assigned, null, label);
      assert.equal(deliverySweep.proven(answer, logicalAddress, contentHash(artifact)), false, label);
      assert.equal(mayPublishAgain(answer), false, label);
    }
    assert.deepEqual([signed, sent], [0, 0]);
    const original = await review(4, async () => { assert.fail('original number needs no history read'); });
    assert.deepEqual([original.answer.status, original.answer.noResend, original.assigned], ['rejected', true, 5]);
    assert.equal(deliverySweep.proven(original.answer, logicalAddress, contentHash(artifact)), true);
    const accepted = await review(5, async nonce => {
      assert.equal(nonce, 5);
      return { status: 'found', hash: other };
    });
    assert.deepEqual([accepted.answer.status, accepted.answer.noResend, accepted.assigned], ['rejected', true, 6]);
    assert.equal(deliverySweep.proven(accepted.answer, logicalAddress, contentHash(artifact)), true);
    assert.equal(mayPublishAgain(accepted.answer, logicalAddress), true);
  }, () => true);
});

test('the ordinary pass checks signed delivery content and refuses a used number before account history', HELD, async t => {
  const { w, writes, approvals, controls, over } = await pendingDelivery(t, 'Deliverable');
  await over();
  const { journal } = w.native.anchors;
  const [key, kept] = (await journal.entries()).find(([, row]) => row.input?.artifactKind === 'Deliverable');
  const session = w.agent().durableSessionOf(w.s.jobId);
  const read = () => deliverySweep.run(session, () => false, () => w.native.artifactAnchor.readRetained(kept.input));
  const changed = structuredClone(kept);
  changed.transaction.content.data[1].metadata.contentHash = 'f'.repeat(64);
  await journal.put(key, changed);
  const history = t.mock.method(controls.usedBy, 'has');
  assert.equal((await read()).reason, 'the saved delivery writes need the same account number and content');
  assert.equal(history.mock.callCount(), 0);
  await journal.put(key, kept);
  const [number] = writes;
  controls.usedBy.set(number, 'e'.repeat(64));
  controls.proofRead = message => message === 'getAddressNonce'
    ? { result: 200, response: number, extra: null, require_reply: false } : undefined;
  assert.deepEqual(await read(), { status: 'indeterminate', reason: 'the delivery write needs its original account number', noResend: true });
  assert.equal(history.mock.callCount(), 0);
  assert.deepEqual([writes, approvals], [[number], [number]]);
});

test('each signed delivery predecessor authenticates for this job, number and content', async () => {
  const jobId = JOBS[0], logicalAddress = `dacs4:deliverable:${jobId}`, hash = 'a'.repeat(64);
  const content = { nonce: 3, data: [null, { data: { jobId }, metadata: { logicalAddress, artifactKind: 'Deliverable' } }] };
  const prior = { transaction: { content } };
  const anchor = { projectionAuthentic: (signed, receipt) => signed.hash === receipt.transactionRef.value };
  for (const twoSided of [false, true]) await deliverySweep.run({ jobId }, () => false, () => {
    const check = (signed, history = prior) => deliverySweep.checkSigned(anchor, history, hash, signed);
    check({ hash, content });
    const waiting = twoSided ? /account number and content of their order/ : /same account number and content/;
    assert.throws(() => check({ hash: 'b'.repeat(64), content }), waiting);
    assert.throws(() => check({ hash, content: { ...content, nonce: 4 } }), waiting);
    // An earlier write can have a lower number, and with it another storage address. The last one can't.
    const at = (nonce, storageAddress) => ({ nonce, data: [null, { ...content.data[1], storageAddress }] });
    const last = { hash: 'c'.repeat(64), transaction: { content: at(3, 'stor-3') } };
    const earlier = () => check({ hash, content: at(2, 'stor-2') }, last);
    if (twoSided) earlier();
    else assert.throws(earlier, waiting);
    assert.throws(() => check({ hash, content: at(2, 'stor-2') }, { ...last, hash }), waiting);
    assert.throws(() => check({ hash, content: at(3, 'stor-2') }, last), waiting);
    const other = structuredClone(content);
    other.data[1].metadata.logicalAddress = `dacs4:deliverable:${JOBS[1]}`;
    assert.throws(() => check({ hash, content: other }, { transaction: { content: other } }), waiting);
    const changed = structuredClone(content);
    changed.data[1].data.jobId = JOBS[1];
    assert.throws(() => check({ hash, content: changed }), waiting);
  }, () => twoSided);
});
