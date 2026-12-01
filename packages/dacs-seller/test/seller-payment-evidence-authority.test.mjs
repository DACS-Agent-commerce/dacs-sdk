// Payment authority that ends while the seller host over the production wallet-session port waits on its last authority read: a
// request whose delegation lapses, a connection the authority reader no longer approves, a settlement another job claims, and an
// operator approval given after a long wait. The scripted node's purchase hold is lifted before any seller source module loads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPurchaseAdmission } from './helpers/seller-node-wallet-world.mjs';

const { paymentEvidenceHostWorld, evidenceCut } = await import('./helpers/payment-evidence-host-world.mjs');
const { jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
setPurchaseAdmission('held');

const ROW_TIMEOUT_MS = 240_000;
// The request's life and its delegation's end, past the time the request takes to reach its held read (`d`).
const LIFETIME_MARGIN_MS = 3000;
const DELEGATION_MARGIN_MS = 4000;
const MAX_SIGNED_LIFETIME_MS = 30_000;
const APPROVAL_WAIT_MS = 30_000;
const ANSWER_BOUND_MS = 10_000;
const GATE_REFUSED = 'the effect gate refused; nothing was signed or sent';
const NOTHING = { transactionSignatures: 0, rpcSignatures: 0, rpcUncarried: 0, confirms: 0, broadcasts: 0, resends: 0, evidenceRows: 0 };
// A block-0 answer naming another chain: the authority reader no longer approves the bound connection.
const otherChain = () => jsonResponse(ok({ number: 0, status: 'confirmed', hash: 'f'.repeat(64), content: {} }));
const bounded = (promise, what) => Promise.race([promise, new Promise((resolve, reject) => { setTimeout(() => reject(new Error(`${what} did not arrive`)), ANSWER_BOUND_MS).unref(); })]);

// The claim of the world's first job, with every cut of `cuts` held and released in turn; resolves the answer and, per cut, `d`:
// the host clock's move from just before the request was signed to the moment its cut is held.
async function controlClaim(world, cuts) {
  const [job] = world.jobs, txHash = await job.pay();
  const holds = cuts.map((cut) => world.holdNext(evidenceCut(cut, txHash)));
  const signedAt = world.clock(), claim = job.claimOnWire(txHash, { lapse: false }), reach = {};
  for (const [index, hold] of holds.entries()) {
    await hold.reached;
    reach[cuts[index]] = world.clock() - signedAt;
    hold.release();
  }
  for (const d of Object.values(reach)) assert.ok(d + LIFETIME_MARGIN_MS <= MAX_SIGNED_LIFETIME_MS, `the request reaches its cut ${d} ms after it was signed`);
  return { answer: await claim, reach, job, txHash };
}

// The first job's delegated claim, signed to live `d + 3000` ms with a delegation ending `d + 4000` ms after signing.
function lapsingClaim(world, job, txHash, d) {
  const endsAt = world.clock() + d + DELEGATION_MARGIN_MS;
  return { endsAt, claim: job.claimOnWire(txHash, { delegated: true, lapse: false, lifetimeMs: d + LIFETIME_MARGIN_MS, delegationEndsAt: endsAt }) };
}

// After a reopen with no request, then the case's own signed request sent again: nothing is signed or sent, and the same bytes are
// refused at admission as expired.
async function reopenAndResend(world, job, first) {
  const before = world.counts(job.jobId), { header, text } = first.request;
  await world.reopen();
  assert.deepEqual(world.counts(job.jobId), before, 'a reopen with no request signs and sends nothing');
  const again = await first.resend();
  assert.equal(again.request, first.request, 'the same signed request');
  assert.deepEqual([again.request.header, again.request.text], [header, text]);
  assert.deepEqual([again.status, again.code], [408, 'peer_expired']);
  assert.deepEqual(world.counts(job.jobId), before, 'the repeated request signs and sends nothing');
  assert.ok(world.settlementRows().length <= 1, 'the credit is recorded at most once');
}

test('withdrawn authority prevents the next wallet signature or broadcast', { timeout: 4 * ROW_TIMEOUT_MS }, async (t) => {
  let reach;
  await t.test('the authorized claim signs and sends its evidence once', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const control = await controlClaim(world, ['signature', 'broadcast']);
    reach = control.reach;
    t.diagnostic(`host clock moves from signing to the held read: ${JSON.stringify(reach)}`);
    assert.deepEqual([control.answer.status, control.answer.body.status], [200, 'payment-evidenced']);
    assert.deepEqual(world.counts(control.job.jobId), { transactionSignatures: 1, rpcSignatures: 2, rpcUncarried: 0, confirms: 1, broadcasts: 1, resends: 0, evidenceRows: 1 });
    assert.deepEqual([world.deliveries(control.job.jobId), world.settlementRows().length], [1, 1]);
  });

  await t.test('the request lapses while the signature pass holds its last authority read', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash));
    const { endsAt, claim } = lapsingClaim(world, job, txHash, reach.signature);
    await world.lapseAcross(hold, endsAt);
    const answer = await claim;
    assert.deepEqual(world.counts(job.jobId), NOTHING);
    assert.deepEqual([answer.status, answer.code], [503, 'operation_uncertain']);
    assert.equal(world.deliveries(job.jobId), 0);
    assert.deepEqual(world.ledgerLines(job.jobId).map((line) => line.outcome), ['released'], 'the approval is released once');
    const { anchorError } = await world.work(job);
    assert.deepEqual([anchorError.code, anchorError.message], ['peer_delegation_expired', GATE_REFUSED]);
    await reopenAndResend(world, job, answer);
  });

  await t.test('the signature pass\'s last authority read names another chain', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash));
    const claim = job.claim(txHash);
    await hold.reached;
    hold.release(otherChain());
    assert.equal((await claim).status, 'held');
    assert.deepEqual(world.counts(job.jobId), NOTHING);
    assert.match((await world.work(job)).anchorError.code, /^tp1_/);
  });

  await t.test('the request lapses while the send pass holds its read before broadcastTx', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('broadcast', txHash));
    const { endsAt, claim } = lapsingClaim(world, job, txHash, reach.broadcast);
    await hold.reached;
    const kept = world.evidenceRows(job.jobId), atHold = world.counts(job.jobId);
    await world.lapseAcross(hold, endsAt);
    const answer = await claim;
    assert.deepEqual(world.counts(job.jobId), { ...atHold, confirms: 1, broadcasts: 0, resends: 0 }, 'no signature of either kind after the hold, and nothing sent');
    assert.deepEqual([answer.status, answer.code], [503, 'operation_uncertain']);
    assert.deepEqual(world.evidenceRows(job.jobId), kept, 'the kept row and its hash are unchanged');
    assert.equal(world.deliveries(job.jobId), 0);
    assert.equal((await world.work(job)).anchorError.code, 'outcome_unknown');
    await reopenAndResend(world, job, answer);
  });

  await t.test('the send pass\'s read before broadcastTx names another chain', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('broadcast', txHash));
    const claim = job.claim(txHash);
    await hold.reached;
    const kept = world.evidenceRows(job.jobId), atHold = world.counts(job.jobId);
    hold.release(otherChain());
    assert.equal((await claim).status, 'held');
    assert.deepEqual(world.counts(job.jobId), { ...atHold, confirms: 1, broadcasts: 0, resends: 0 });
    assert.deepEqual(world.evidenceRows(job.jobId), kept);
    assert.equal((await world.work(job)).anchorError.code, 'outcome_unknown');
  });
});

// The operator answers the job's held evidence ask after a 30 s wait on the session clocks; the host clock does not move.
async function approveAfterWait(world, job, asked) {
  await asked;
  world.advanceSession(APPROVAL_WAIT_MS);
  world.answer(job.jobId, true);
}

test('a closed payment authority cannot authorize a later wallet effect', { timeout: 4 * ROW_TIMEOUT_MS }, async (t) => {
  let d;
  await t.test('an approval given after a 30 s wait signs and sends once', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual', live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash)), asked = world.nextAsk(job.jobId);
    const signedAt = world.clock(), claim = job.claimOnWire(txHash, { lapse: false });
    await approveAfterWait(world, job, asked);
    await hold.reached;
    d = world.clock() - signedAt;
    assert.ok(d + LIFETIME_MARGIN_MS <= MAX_SIGNED_LIFETIME_MS);
    hold.release();
    assert.equal((await claim).body.status, 'payment-evidenced');
    const counts = world.counts(job.jobId);
    assert.deepEqual([counts.transactionSignatures, counts.broadcasts], [1, 1]);
  });

  await t.test('a second job\'s claim of the same payment before the signature', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual', purchases: 2, observationHolds: true, live: null });
    const [one, two] = world.jobs, txHash = await one.pay();
    // The second job's claim is held after its payment observation, with its connection fence released and nothing claimed, so it
    // is not left waiting behind the first job's held read.
    const barrier = world.holdObservation(two.jobId);
    const claimTwo = two.claimOnWire(txHash);
    try {
      await barrier.reached;
      const hold = world.holdNext(evidenceCut('signature', txHash)), asked = world.nextAsk(one.jobId);
      const claimOne = one.claimOnWire(txHash, { lapse: false });
      await approveAfterWait(world, one, asked);
      await hold.reached;
      barrier.release();
      // The second job's answer is signed in a pass of its own, which waits behind the held read, so the row reads its claim from
      // the settlement row instead.
      await world.untilClaimedBy(`demos:${txHash}`, two.jobId);
      assert.ok(hold.held(), 'the first job\'s read is still held');
      assert.equal(world.counts(one.jobId).transactionSignatures, 0);
      hold.release();
      const [, answerTwo] = await Promise.all([bounded(claimOne, 'the first job\'s answer'), bounded(claimTwo, 'the second job\'s answer')]);
      assert.deepEqual([answerTwo.status, answerTwo.code, answerTwo.body.status], [200, null, 'indeterminate']);
      assert.equal(world.counts(one.jobId).transactionSignatures, 0);
      assert.deepEqual([world.asked(one.jobId), world.asked(two.jobId)], [1, 0], 'the first job\'s approval was asked for; nothing was asked for the second');
      assert.deepEqual(world.counts(two.jobId), NOTHING);
      assert.equal((await world.work(one)).anchorError.code, 'settlement_collision');
    } finally { barrier.release(); }
  });

  await t.test('the request lapses after the approval, while the signature pass holds its last authority read', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual', live: null });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash)), asked = world.nextAsk(job.jobId);
    const { endsAt, claim } = lapsingClaim(world, job, txHash, d);
    await approveAfterWait(world, job, asked);
    await world.lapseAcross(hold, endsAt);
    const answer = await claim;
    assert.deepEqual(world.counts(job.jobId), NOTHING);
    assert.deepEqual([answer.status, answer.code], [503, 'operation_uncertain']);
    assert.equal((await world.work(job)).anchorError.code, 'peer_delegation_expired');
  });
});
