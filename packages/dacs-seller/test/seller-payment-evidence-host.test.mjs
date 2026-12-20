// The seller host over the production wallet-session port, driven by a buyer over real HTTP: the payment-evidence journal and
// consumer come from the finalized session, closing the host ends the operator's approval waits, and the optional callback after the
// production payment observation runs before the settlement claim. The scripted node's purchase hold is lifted before any seller
// source module loads, so every one of them is imported after it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPurchaseAdmission, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';

const { paymentEvidenceHostWorld, evidenceCut, within } = await import('./helpers/payment-evidence-host-world.mjs');
setPurchaseAdmission('held');

const PRODUCTION_PAIR_REFUSAL = 'with the production walletSession, the payment-evidence journal is the session\'s: do not pass nativePaymentEvidence or reconcilePaymentEvidence';
const ROW_TIMEOUT_MS = 120_000;
const CLOSE_BOUND_MS = 20_000;
// A close that waits on the operator's unanswered approval would never resolve; the row ends it here.
const bounded = (promise, what) => within(promise, CLOSE_BOUND_MS, what);
const transferStatusReads = (world, txHash) => world.trace.filter((entry) => entry.stage === 'getTransactionStatus' && entry.row.body.params[0].data.hash === txHash).length;
const deliveredClaim = (answer) => { assert.equal(answer.status, 'payment-evidenced', JSON.stringify(answer)); assert.equal(answer.delivery?.status, 'delivery-ready'); };

test('with the production wallet session the host takes the payment-evidence journal and its consumer from the finalized session and refuses operator-supplied ones with a TypeError before the lock', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const world = await paymentEvidenceHostWorld(t, { live: null });
  const [job] = world.jobs, txHash = await job.pay();
  deliveredClaim(await job.claim(txHash));
  assert.equal(world.evidenceRows(job.jobId).length, 1, 'the session\'s evidence journal keeps the job\'s one evidence CREATE');
  assert.ok(transferStatusReads(world, txHash) > 0, 'the production consumer read the transfer from the node');

  await world.host.close();
  const before = world.files();
  world.nextStartAdds({ nativePaymentEvidence: { TEST: 'an operator-supplied consumer' } });
  await assert.rejects(world.reopen(), { name: 'TypeError', message: PRODUCTION_PAIR_REFUSAL });
  assert.deepEqual(world.files(), before, 'the refused start wrote nothing to the data directory');
});

test('closing a host that uses the production wallet session ends its payment-evidence approval waits first', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual', live: null });
  const [job] = world.jobs, txHash = await job.pay();
  const asked = world.nextAsk(job.jobId);
  const claim = job.claim(txHash);
  await asked;
  assert.deepEqual(world.pending(), [job.jobId]);
  assert.equal(world.asked(job.jobId), 1);
  await bounded(world.host.close(), 'the host close');
  assert.deepEqual(world.pending(), [job.jobId], 'the close finished while the operator had not answered');
  assert.equal((await claim).status, 'held');
  assert.equal((await world.work(job)).anchorError.code, 'signer_reservation_uncertain');
  assert.equal(world.counts(job.jobId).transactionSignatures, 0);
  assert.equal(world.evidenceRows(job.jobId).length, 0);
});

test('a post-observation callback that rejects makes the claim answer indeterminate with the intake\'s observation reason and no settlement or evidence CREATE, and a later claim without the callback succeeds', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const calls = [];
  const afterPaymentObservation = async (input) => { calls.push(input); if (calls.length === 1) throw new Error('TEST-callback-rejects'); };
  const world = await paymentEvidenceHostWorld(t, { purchases: 1, afterPaymentObservation, live: null });
  const [job] = world.jobs, txHash = await job.pay();

  const rejected = await job.claimOnWire(txHash);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].jobId, calls[0].txHash, calls[0].observation.status, calls[0].observation.txHash], [job.jobId, txHash, 'included', txHash]);
  assert.deepEqual([rejected.status, rejected.code, rejected.body.status, rejected.body.reason], [200, null, 'indeterminate', 'demos-observation-unavailable']);
  assert.deepEqual(world.settlementRows(), [], 'the intake never reached its settlement claim');
  assert.deepEqual(world.counts(job.jobId), { transactionSignatures: 0, rpcSignatures: 0, rpcUncarried: 0, confirms: 0, broadcasts: 0, resends: 0, evidenceRows: 0 });
  assert.deepEqual(world.ledgerLines(job.jobId), []);
  assert.equal(world.deliveries(job.jobId), 0);

  await world.reopen({ afterPaymentObservation: null });
  deliveredClaim(await job.claim(txHash));
  assert.deepEqual(world.settlementRows().map((row) => row.job), [job.jobId], 'one settlement, bound to the job');
  const counts = world.counts(job.jobId);
  assert.deepEqual([counts.transactionSignatures, counts.evidenceRows], [1, 1]);
  assert.equal(world.deliveries(job.jobId), 1);
  assert.equal(calls.length, 1, 'the callback is not called again');
});

const KEPT_UNSENT = 'payment-evidence approvals have ended because the seller host or this journal is closing: this call did not send the signed, kept evidence CREATE; '
  + 'it keeps the seller wallet reserved until it executes, and an authorized claim can send it';
const evidenceIsAt = (world, job) => (row) => world.evidenceAddress(job.jobId) === row.body?.params?.[0]?.data?.response?.data?.transaction?.content?.data?.[1]?.metadata?.logicalAddress;
// The claim of `job` started, once the operator holds its next evidence ask.
const claimUntilAsked = async (world, job, txHash) => {
  const asked = world.nextAsk(job.jobId), claim = job.claim(txHash);
  return { claim, ask: await asked };
};

test('a host closed while the journal waits for the operator\'s payment-evidence approval finishes without the operator\'s answer and holds no journal lock: a wait for a new signature signs and keeps nothing, and a wait to send a kept CREATE sends nothing and leaves that CREATE kept; an answer given after the close is not used, and after reopening the same evidence is approved again and signed or sent once', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  await t.test('a wait for a new signature', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
    const [job] = world.jobs, txHash = await job.pay();
    const { claim, ask } = await claimUntilAsked(world, job, txHash);
    await bounded(world.host.close(), 'the host close');
    assert.deepEqual(world.pending(), [job.jobId], 'the close finished before the operator answered');
    assert.equal((await claim).status, 'held');
    assert.deepEqual([world.counts(job.jobId).transactionSignatures, world.evidenceRows(job.jobId).length], [0, 0]);
    assert.ok(world.lockFree(), 'no journal lock is held');
    world.answer(job.jobId, true);
    assert.equal((await world.work(job)).anchorError.code, 'signer_reservation_uncertain', 'the reservation keeps its intent with no id');
    assert.equal(world.counts(job.jobId).transactionSignatures, 0, 'the answer given after the close signed nothing');

    await world.reopen();
    const again = await claimUntilAsked(world, job, txHash);
    assert.equal(world.asked(job.jobId), 2, 'the same evidence is asked for once more');
    world.answer(job.jobId, true);
    assert.equal((await again.claim).status, 'payment-evidenced');
    assert.deepEqual(world.signedNonces(world.evidenceAddress(job.jobId)), [ask.content.nonce], 'signed once, at the nonce the first ask named');
    assert.equal(again.ask.content.nonce, ask.content.nonce);
  });

  await t.test('a wait to send a kept CREATE', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
    const [job] = world.jobs, txHash = await job.pay();
    world.refuseNext(evidenceIsAt(world, job));
    const first = await claimUntilAsked(world, job, txHash);
    world.answer(job.jobId, true);
    assert.equal((await first.claim).status, 'held', 'the refused send leaves the signed CREATE kept and unsent');
    const kept = world.evidenceRows(job.jobId);
    assert.equal(kept.length, 1);

    await world.reopen();
    const second = await claimUntilAsked(world, job, txHash);
    const before = world.counts(job.jobId);
    await bounded(world.host.close(), 'the host close');
    await second.claim;
    assert.ok(world.lockFree(), 'no journal lock is held');
    world.answer(job.jobId, true);
    assert.deepEqual(world.counts(job.jobId), before, 'nothing was confirmed or sent after the close, and the late answer sent nothing');
    const { anchorError } = await world.work(job);
    assert.deepEqual([anchorError.code, anchorError.message], ['operator_closing', KEPT_UNSENT]);
    assert.deepEqual(world.evidenceRows(job.jobId), kept, 'the kept row and its hash are unchanged');

    await world.reopen();
    const third = await claimUntilAsked(world, job, txHash);
    world.answer(job.jobId, true);
    assert.equal((await third.claim).status, 'payment-evidenced');
    const after = world.counts(job.jobId);
    assert.deepEqual([after.transactionSignatures, after.broadcasts, after.resends], [1, 1, 1], 'the kept bytes are sent once more, with no second signature');
    assert.equal(world.asked(job.jobId), 3);
  });
});

test('a payment-evidence approval withdrawn at the ledger while the signature pass awaits its final authority read or its final stop makes no inner signature, and neither does a release of another binding started at its final stop: the gate\'s last synchronous run refuses it, nothing is kept, and the next authorized call asks the ledger once more and signs once', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  let innerSignatures = 0;
  await spyTransactionSignatures(t.mock, () => {}, { onInnerSign: ({ inTransaction }) => { if (inTransaction) innerSignatures += 1; } });
  const world = await paymentEvidenceHostWorld(t, { live: null });
  const [job] = world.jobs, txHash = await job.pay();
  const read = world.holdNext(evidenceCut('signature', txHash));
  const claim = job.claim(txHash);
  await read.reached;
  const signedBefore = innerSignatures;
  const [line] = world.ledgerLines(job.jobId);
  // The refresh compares the ledger's revision before the binding's await, and the final stop runs after the refresh, so only the
  // gate's last synchronous run can see a release made while this read is held.
  await world.ledger.settle(world.ledger.bindingOf(line.ledgerId), 'released', 'TEST-operator');
  read.release();
  assert.equal((await claim).status, 'held');
  assert.equal(innerSignatures, signedBefore, 'no inner signature');
  assert.deepEqual(world.counts(job.jobId), { transactionSignatures: 0, rpcSignatures: 0, rpcUncarried: 0, confirms: 0, broadcasts: 0, resends: 0, evidenceRows: 0 });
  assert.equal(world.deliveries(job.jobId), 0);
  assert.equal((await world.work(job)).anchorError.code, 'write-fee-cap', 'the kit tail, the first check of the last synchronous run');

  assert.equal((await job.claim(txHash)).status, 'payment-evidenced');
  const lines = world.ledgerLines(job.jobId);
  assert.equal(lines.length, 2, 'the ledger is asked once more');
  const [asked] = lines.map((entry) => JSON.parse(world.ledger.entries.find((row) => row.ledgerId === entry.ledgerId).requestText).content.nonce);
  assert.deepEqual(world.signedNonces(world.evidenceAddress(job.jobId)), [asked], 'signed once, at the same nonce');
  assert.equal(world.counts(job.jobId).broadcasts, 1);
});

test('the optional host callback waits after the production payment observation and before its settlement claim; omitting it preserves the ordinary claim', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  await t.test('the callback holds a claim before its settlement claim', async (t) => {
    let world, txHash, reachedB, releaseB;
    const calls = [], heldB = new Promise((resolve) => { releaseB = resolve; }), entered = new Promise((resolve) => { reachedB = resolve; });
    const afterPaymentObservation = async (input) => {
      calls.push({ ...input, statusReads: transferStatusReads(world, txHash) });
      if (input.jobId === world.jobs[1].jobId) { reachedB(); await heldB; }
    };
    world = await paymentEvidenceHostWorld(t, { purchases: 2, afterPaymentObservation });
    const [a, b] = world.jobs;
    txHash = await b.pay();
    const claimB = b.claim(txHash);
    try {
      await entered;
      assert.ok(calls[0].statusReads > 0, 'B\'s callback starts after the node answered the consumer\'s transfer read');
      assert.deepEqual([calls[0].jobId, calls[0].txHash, calls[0].observation.status, calls[0].observation.txHash], [b.jobId, txHash, 'included', txHash]);
      // A claim that first ended the open attempt's lease would move the clock B's own claim is timed on.
      const answerA = await a.claimOnWire(txHash, { lapse: false });
      assert.deepEqual([answerA.status, answerA.body.status], [200, 'payment-evidenced'], 'A reaches settlement and wins the bound credit');
    } finally { releaseB(); }
    assert.deepEqual(await claimB, { status: 'indeterminate', reason: 'settlement-collision' }, 'B gets the collision outcome');
    assert.deepEqual(world.settlementRows().map((row) => row.job), [a.jobId]);
    assert.deepEqual([world.counts(b.jobId).transactionSignatures, world.counts(b.jobId).broadcasts], [0, 0], 'no evidence CREATE for B');
  });

  let controlReads;
  await t.test('without the callback', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs, txHash = await job.pay();
    deliveredClaim(await job.claim(txHash));
    controlReads = transferStatusReads(world, txHash);
    t.diagnostic(`transfer status reads of one ordinary claim: ${controlReads}`);
    assert.deepEqual([world.settlementRows().length, world.counts(job.jobId).evidenceRows, world.deliveries(job.jobId)], [1, 1, 1]);
  });
  await t.test('with a callback that returns at once', async (t) => {
    const calls = [];
    const world = await paymentEvidenceHostWorld(t, { afterPaymentObservation: async (input) => { calls.push(input); } });
    const [job] = world.jobs, txHash = await job.pay();
    deliveredClaim(await job.claim(txHash));
    assert.equal(transferStatusReads(world, txHash), controlReads, 'the callback adds no read of the transfer');
    assert.deepEqual(calls.map((call) => [call.txHash, call.observation.status]), [[txHash, 'included']]);
    assert.deepEqual([world.settlementRows().length, world.counts(job.jobId).evidenceRows, world.deliveries(job.jobId)], [1, 1, 1]);
  });
});

// Keep every non-report request on the ordinary production-session fixture.
const rpcStatus = (state, fields = {}, result = 200, extra = '') => Response.json({
  result, response: { state, ...fields }, require_reply: false, extra,
});
const missing = () => rpcStatus('unknown', { checkedThroughBlock: 0 }, 404, { reason: 'not_found' });
const unavailable = () => rpcStatus('unknown', { checkedThroughBlock: 1 }, 503, { reason: 'node_not_synced' });
const scriptReport = (world, job, answer) => {
  const ordinary = world.node.reply, hashes = [];
  world.node.reply = async row => {
    const reply = await ordinary(row), call = row.body?.params?.[0];
    if (call?.message !== 'getTransactionStatus') return reply;
    const tx = world.node.applied.get(call.data.hash);
    if (tx?.content.data?.[1]?.metadata?.logicalAddress !== `dacs4:deliverable:${job.jobId}`) return reply;
    hashes.push(tx.hash);
    return answer(hashes.length) ?? reply;
  };
  return hashes;
};
function oneReport(world, job, hashes) {
  const counts = world.createCounts(`dacs4:deliverable:${job.jobId}`);
  assert.equal(world.evidenceRows(job.jobId).length, 1);
  assert.deepEqual([counts.transactionSignatures, counts.broadcasts, counts.resends], [1, 1, 0]);
  assert.equal(new Set(hashes).size, 1);
}

test('early report misses, queued, pending and uncommitted reads followed by a post-proof miss still deliver once', { timeout: ROW_TIMEOUT_MS }, async t => {
  const world = await paymentEvidenceHostWorld(t, { live: null });
  const [job] = world.jobs, payment = await job.pay();
  const hashes = scriptReport(world, job, n => {
    if (n <= 2 || n === 7) return missing();
    if (n <= 4) return rpcStatus(n === 3 ? 'queued' : 'pending', { checkedThroughBlock: 0 });
    return rpcStatus('included', { blockNumber: 1, checkedThroughBlock: n === 5 ? 1 : 2, resultCommittedInBlock: n === 5 ? null : 2 });
  });
  deliveredClaim(await job.claim(payment));
  assert.ok(hashes.length >= 8);
  oneReport(world, job, hashes);
});

test('a report read outage keeps the original hash across passive restart, a live lease and a fresh signed claim', { timeout: ROW_TIMEOUT_MS }, async t => {
  const world = await paymentEvidenceHostWorld(t, { live: null });
  const [job] = world.jobs, payment = await job.pay();
  let outage = true;
  const hashes = scriptReport(world, job, () => outage ? unavailable() : undefined);
  const initial = await job.claimOnWire(payment, { delegated: true, lifetimeMs: 30000, delegationEndsAt: world.clock() + 45000 });
  assert.equal(initial.status, 503);
  const { result } = world.deliveryHold(job);
  assert.equal(result.code, 'delivery-submission-ambiguous');
  assert.equal(result.safeToRetryDelivery, false);
  assert.deepEqual(result.recovery, { action: 'reconcile-delivery', reconciliationId: hashes[0] });
  assert.deepEqual(result.reasons, ['delivery_readback_unavailable']);
  const before = hashes.length;
  outage = false;
  await world.reopen();
  assert.equal(hashes.length, before, 'startup is passive');
  const held = await job.send(payment, { lapse: false });
  assert.notEqual(held.status, 200);
  assert.equal(hashes.length, before);
  world.advanceHost(300001);
  const expired = await initial.resend();
  assert.deepEqual([expired.status, expired.code], [408, 'peer_expired']);
  assert.equal(hashes.length, before, 'the expired delegation and request never read or write the report');
  assert.deepEqual(world.deliveryHold(job).result.recovery, result.recovery);
  const recovered = await job.send(payment);
  assert.equal(recovered.status, 200);
  deliveredClaim(recovered.body);
  oneReport(world, job, hashes);
});

test('an unavailable report nonce leaves no signature or invented reference', { timeout: ROW_TIMEOUT_MS }, async t => {
  const world = await paymentEvidenceHostWorld(t, { live: null });
  const [job] = world.jobs, payment = await job.pay(), ordinary = world.node.reply;
  world.node.reply = async row => {
    const reply = await ordinary(row);
    if (row.body?.params?.[0]?.message === 'getAddressNonce' && world.counts(job.jobId).broadcasts > 0) return unavailable();
    return reply;
  };
  assert.equal((await job.send(payment)).status, 503);
  const { result } = world.deliveryHold(job);
  assert.equal(result.safeToRetryDelivery, false);
  assert.deepEqual(result.recovery, { action: 'reconcile-delivery' });
  assert.deepEqual(result.reasons, ['delivery_nonce_unavailable']);
  assert.equal(world.createCounts(`dacs4:deliverable:${job.jobId}`).transactionSignatures, 0);
});
