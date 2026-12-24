// Payment authority that ends while the seller host over the production wallet-session port waits on its last authority read: a
// connection the authority reader no longer approves, a settlement another job claims, and an operator approval given after a long
// wait. A request that lapses there with its delegation ends none: the payment it brought is accepted and finishes once. The scripted
// node's purchase hold is lifted before any seller source module loads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPurchaseAdmission } from './helpers/seller-node-wallet-world.mjs';

const { paymentEvidenceHostWorld, evidenceCut, otherChainAnswer: otherChain, within } = await import('./helpers/payment-evidence-host-world.mjs');
setPurchaseAdmission('held');

const ROW_TIMEOUT_MS = 240_000;
// The request's life and its delegation's end, past the time the request takes to reach its held read (`d`).
const LIFETIME_MARGIN_MS = 3000;
const DELEGATION_MARGIN_MS = 4000;
const MAX_SIGNED_LIFETIME_MS = 30_000;
const APPROVAL_WAIT_MS = 30_000;
const ANSWER_BOUND_MS = 10_000;
const NOTHING = { transactionSignatures: 0, rpcSignatures: 0, rpcUncarried: 0, confirms: 0, broadcasts: 0, resends: 0, evidenceRows: 0 };
const SENT_ONCE = { transactionSignatures: 1, rpcSignatures: 2, rpcUncarried: 0, confirms: 1, broadcasts: 1, resends: 0, evidenceRows: 1 };
const bounded = (promise, what) => within(promise, ANSWER_BOUND_MS, what);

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

// The first job's delegated claim, signed to live `d + 3000` ms with a delegation ending `d + 4000` ms after signing. `claim` is the
// host's answer to it as it came, whether or not it is signed.
function lapsingClaim(world, job, txHash, d) {
  const endsAt = world.clock() + d + DELEGATION_MARGIN_MS;
  const signed = job.sign(txHash, { delegated: true, lapse: false, lifetimeMs: d + LIFETIME_MARGIN_MS, delegationEndsAt: endsAt });
  return { endsAt, signed, claim: signed.then((request) => job.post(request)) };
}

// The accepted payment whose request `lapsed` ran out in the middle of its work finished once: its evidence was signed and sent once,
// its Deliverable once, with one credit. No answer was signed for the lapsed request. The buyer's next request reads the stored
// result; after a reopen the lapsed request's exact bytes are refused at admission as expired. Neither signs or sends anything.
async function assertFinishedOnce(world, job, txHash, lapsed) {
  const answer = await lapsed.claim, effects = () => [world.counts(job.jobId), world.deliveries(job.jobId), world.settlementRows().length];
  assert.deepEqual([answer.status, answer.body.error, answer.header], [408, 'peer_expired', null], 'nothing is signed for the lapsed request');
  assert.deepEqual(effects(), [SENT_ONCE, 1, 1]);
  assert.equal((await job.claim(txHash)).status, 'payment-evidenced', 'a new short request reads the stored result');
  await world.reopen();
  const request = await lapsed.signed, again = await job.post(request);
  await request.verify({ header: again.header, status: again.status, responseBytes: Buffer.from(again.text) });
  assert.deepEqual([again.status, again.body.error], [408, 'peer_expired'], 'the same signed request again');
  assert.deepEqual(effects(), [SENT_ONCE, 1, 1]);
  assert.equal((await world.work(job)).anchorError ?? null, null);
}

test('withdrawn authority prevents the next wallet signature or broadcast', { timeout: 5 * ROW_TIMEOUT_MS }, async (t) => {
  let reach;
  await t.test('the authorized claim signs and sends its evidence once', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const control = await controlClaim(world, ['signature', 'broadcast']);
    reach = control.reach;
    t.diagnostic(`host clock moves from signing to the held read: ${JSON.stringify(reach)}`);
    assert.deepEqual([control.answer.status, control.answer.body.status], [200, 'payment-evidenced']);
    assert.deepEqual(world.counts(control.job.jobId), { transactionSignatures: 1, rpcSignatures: 2, rpcUncarried: 0, confirms: 1, broadcasts: 1, resends: 0, evidenceRows: 1 });
    assert.deepEqual([world.deliveries(control.job.jobId), world.settlementRows().length], [1, 1]);
  });

  await t.test('a request that lapses while the signature pass holds its last authority read does not stop its accepted payment', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash)), lapsed = lapsingClaim(world, job, txHash, reach.signature);
    await hold.reached;
    assert.deepEqual(world.counts(job.jobId), NOTHING, 'nothing is signed while the read is held');
    await world.lapseAcross(hold, lapsed.endsAt);
    await assertFinishedOnce(world, job, txHash, lapsed);
  });

  await t.test('the signature pass\'s last authority read names another chain', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash));
    const claim = job.claim(txHash);
    await hold.reached;
    hold.release(otherChain());
    assert.equal((await claim).status, 'held');
    assert.deepEqual(world.counts(job.jobId), NOTHING);
    assert.match((await world.work(job)).anchorError.code, /^tp1_/);
  });

  await t.test('a request that lapses while the send pass holds its read before broadcastTx does not stop its accepted payment', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('broadcast', txHash)), lapsed = lapsingClaim(world, job, txHash, reach.broadcast);
    await hold.reached;
    const kept = world.evidenceRows(job.jobId), atHold = world.counts(job.jobId);
    assert.deepEqual([atHold.transactionSignatures, atHold.broadcasts], [1, 0], 'the kept CREATE is not sent while the read is held');
    await world.lapseAcross(hold, lapsed.endsAt);
    await assertFinishedOnce(world, job, txHash, lapsed);
    assert.deepEqual(world.evidenceRows(job.jobId), kept, 'the kept row and its hash are unchanged');
  });

  await t.test('the send pass\'s read before broadcastTx names another chain', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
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

  await t.test('a contest of the settlement while the send pass holds its read before broadcastTx', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('broadcast', txHash)), claim = job.claimOnWire(txHash, { lapse: false });
    await hold.reached;
    const kept = world.evidenceRows(job.jobId), atHold = world.counts(job.jobId);
    world.contestSettlement(job.jobId);
    hold.release();
    const answer = await bounded(claim, 'the job\'s answer');
    assert.deepEqual(world.counts(job.jobId), { ...atHold, confirms: 1, broadcasts: 0, resends: 0 }, 'no signature of either kind after the hold, and nothing sent');
    assert.notEqual(answer.body.status, 'payment-evidenced');
    assert.deepEqual(world.evidenceRows(job.jobId), kept, 'the kept row and its hash are unchanged');
    assert.equal(world.deliveries(job.jobId), 0);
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
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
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

  await t.test('another job\'s claim of the same payment before the signature is refused and the first job\'s evidence is sent', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual', purchases: 2, observationHolds: true });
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
      // The second job's answer is signed in a pass of its own, which waits behind the held read, so the row reads the settlement
      // row instead.
      await world.keptAloneBy(one.jobId);
      assert.ok(hold.held(), 'the first job\'s read is still held');
      assert.equal(world.counts(one.jobId).transactionSignatures, 0);
      hold.release();
      const [answerOne, answerTwo] = await Promise.all([bounded(claimOne, 'the first job\'s answer'), bounded(claimTwo, 'the second job\'s answer')]);
      assert.deepEqual([answerOne.status, answerOne.body.status], [200, 'payment-evidenced']);
      assert.deepEqual([answerTwo.status, answerTwo.code, answerTwo.body.status, answerTwo.body.reason], [200, null, 'rejected', 'payment_belongs_to_another_order']);
      const counts = world.counts(one.jobId);
      assert.deepEqual([counts.transactionSignatures, counts.broadcasts], [1, 1], 'the first job\'s evidence is signed and sent once');
      assert.deepEqual([world.asked(one.jobId), world.asked(two.jobId)], [1, 0], 'the first job\'s approval was asked for; nothing was asked for the second');
      assert.deepEqual(world.counts(two.jobId), NOTHING);
    } finally { barrier.release(); }
  });

  await t.test('a contest of the settlement before the signature', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
    const [one] = world.jobs, txHash = await one.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash)), asked = world.nextAsk(one.jobId);
    const claimOne = one.claimOnWire(txHash, { lapse: false });
    await approveAfterWait(world, one, asked);
    await hold.reached;
    world.contestSettlement(one.jobId);
    hold.release();
    assert.notEqual((await bounded(claimOne, 'the job\'s answer')).body.status, 'payment-evidenced');
    assert.equal(world.counts(one.jobId).transactionSignatures, 0);
    assert.equal(world.asked(one.jobId), 1, 'the approval was asked for once');
    assert.equal((await world.work(one)).anchorError.code, 'settlement_collision');
  });

  await t.test('a request that lapses after the approval, while the signature pass holds its last authority read, does not stop its accepted payment', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
    const [job] = world.jobs, txHash = await job.pay();
    const hold = world.holdNext(evidenceCut('signature', txHash)), asked = world.nextAsk(job.jobId);
    const lapsed = lapsingClaim(world, job, txHash, d);
    await approveAfterWait(world, job, asked);
    await hold.reached;
    assert.deepEqual(world.counts(job.jobId), NOTHING, 'nothing is signed while the read is held');
    await world.lapseAcross(hold, lapsed.endsAt);
    await assertFinishedOnce(world, job, txHash, lapsed);
    assert.equal(world.asked(job.jobId), 1, 'the operator was asked once');
  });
});
