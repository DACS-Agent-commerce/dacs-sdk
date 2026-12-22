// What a paid order keeps when a seller write is lost, cut off or repeated: one payment gives one piece of seller work. The host runs
// over the production wallet session and a scripted node, and the buyer asks over real HTTP. seller-node-wallet-world.mjs comes
// first: it installs the purchase hold before any wallet module loads.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import DatabaseSync from 'better-sqlite3';
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { ENDPOINT, jsonResponse, setPurchaseAdmission, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';

const { paymentEvidenceHostWorld } = await import('./helpers/payment-evidence-host-world.mjs');
const { PAST_LEASE_MS, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { manualApprovalFor } = await import('./helpers/seller-wallet-session-world.mjs');
const { deliverableAddress, deliveryEvidenceAddress, paymentEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
setPurchaseAdmission('held');

const ROW_TIMEOUT_MS = 120_000;
const callOf = (row) => row.body?.params?.[0];
const sentTransaction = (row) => (callOf(row)?.extra === 'broadcastTx' ? callOf(row).data.response.data.transaction : null);
const addressOf = (transaction) => transaction?.content.data[1].metadata.logicalAddress;
const sent = ({ transactionSignatures, broadcasts, resends }) => ({ transactionSignatures, broadcasts, resends });
const NOTHING = { transactionSignatures: 0, broadcasts: 0, resends: 0 };
const ONCE = { transactionSignatures: 1, broadcasts: 1, resends: 0 };

// Runs `act(row)` once, at the first node request `when` matches; an answer it gives replaces the node's own.
function onceAt(node, when, act) {
  const reply = node.reply;
  let done = false;
  node.reply = async (row) => {
    if (done || !when(row)) return reply(row);
    done = true;
    await reply(row);
    return act(row);
  };
  return () => done;
}

// The node applies the Deliverable CREATE and its answer never arrives.
const loseAnswer = (world, job) => onceAt(world.node, (row) => addressOf(sentTransaction(row)) === deliverableAddress(job.jobId), (row) => {
  const transaction = sentTransaction(row);
  world.node.applied.set(transaction.hash, structuredClone(transaction));
  world.node.nonce = transaction.content.nonce;
  throw new TypeError('TEST the connection closed before the answer');
});

// Another process takes the job's lock away while the seller prepares its Deliverable CREATE, after the payment evidence was sent.
const loseLock = (world, job) => onceAt(world.node, (row) => callOf(row)?.message === 'getAddressNonce' && world.counts(job.jobId).broadcasts === 1, () => {
  const db = new DatabaseSync(join(world.dataDirectory, 'seller', 'seller-state.sqlite'));
  try { assert.equal(db.prepare('DELETE FROM seller_locks WHERE job = ?').run(job.jobId).changes, 1, 'the running claim held the job lock'); } finally { db.close(); }
});

// Two requests at once: the seller runs one, held at its read of the transfer until the other is answered that the work is pending.
const askTwiceAtOnce = async (world, job, txHash) => {
  const held = world.holdNext((row) => callOf(row)?.message === 'getTransactionStatus' && callOf(row).data?.hash === txHash);
  const both = [job.claimOnWire(txHash), job.claimOnWire(txHash)];
  await held.reached;
  const pending = await Promise.race(both);
  assert.deepEqual([pending.status, pending.code], [503, 'seller_effect_pending'], 'the second request starts no work of its own');
  held.release();
  return (await Promise.all(both)).find((answer) => answer !== pending);
};
const askOnce = (world, job, txHash) => job.claimOnWire(txHash);

const deliveryOf = ({ body: { delivery } }) => [delivery.status, delivery.fulfilmentId, delivery.contentHash, delivery.anchorReceipt.transactionRef.value];

const LOST_DELIVERIES = [
  { title: 'the answer to its Deliverable CREATE was lost and the host restarted: two buyer requests at once', fault: loseAnswer, left: ONCE, restart: true, ask: askTwiceAtOnce },
  { title: 'the claim lost its job lock before the Deliverable CREATE was signed: the next request, without a restart', fault: loseLock, left: NOTHING, restart: false, ask: askOnce },
];
for (const { title, fault, left, restart, ask } of LOST_DELIVERIES) {
  test(`a paid order is delivered with one CREATE after ${title}`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay(), address = deliverableAddress(job.jobId);
    const happened = fault(world, job);
    const cut = await job.claimOnWire(txHash);
    assert.equal(happened(), true, 'the fault happened during the first claim');
    assert.equal(cut.status, 503, 'the cut claim reports no delivery');
    assert.deepEqual(sent(world.createCounts(address)), left, 'what the cut claim signed and sent');
    if (restart) await world.reopen();

    const answer = await ask(world, job, txHash);
    assert.deepEqual([answer.status, answer.body.status, answer.body.delivery?.status], [200, 'payment-evidenced', 'delivery-ready']);
    const again = await job.claimOnWire(txHash);
    assert.deepEqual([again.status, deliveryOf(again)], [200, deliveryOf(answer)], 'a later request gets the same delivery');
    assert.deepEqual(sent(world.createCounts(address)), ONCE, 'one Deliverable CREATE, signed once and sent once');
    assert.deepEqual(sent(world.counts(job.jobId)), ONCE, 'one payment evidence CREATE');
    assert.deepEqual(world.settlementRows().map((row) => row.job), [job.jobId], 'the payment counts for this one order');
  });
}

// The operator of manual approval: it leaves the first ask for the `artifactKind` CREATE at `address` unanswered and says yes to every
// other ask.
function waitingOperator(artifactKind, address) {
  const nonces = [], waiting = {};
  waiting.asked = new Promise((resolve) => { waiting.reach = resolve; });
  const operator = async ({ request }) => {
    const { content } = typeof request === 'string' ? JSON.parse(request) : request;
    if (content.artifactKind !== artifactKind || !JSON.stringify(content).includes(address)) return true;
    nonces.push(content.nonce);
    if (nonces.length > 1) return true;
    waiting.reach();
    return new Promise((resolve) => { waiting.answer = resolve; });
  };
  return { operator, nonces, waiting };
}

// The buyer kept its record of the job, so it drives the same job on at the restarted host.
async function keepBuyerRecord(r, jobId, record) {
  await assert.rejects(r.world.job.runTo('TEST-no-lane', { jobId }), TypeError);
  Object.assign(r.world.driver.state(jobId), record, { reached: -1 });
}

// The scripted node puts every CREATE in one block of the start time; from now on that block carries the current time, in whole
// seconds, so a payment made after the restart is not newer than its delivery.
function blockTimeFollows(r) {
  let inner = false;
  r.clock.advance(1000 - (r.clock.now() % 1000));
  r.world.addReply(async (row) => {
    if (inner || callOf(row)?.message !== 'getBlockByNumber' || callOf(row).data.blockNumber !== 1) return undefined;
    inner = true;
    try {
      const block = await (await r.node.fetch(ENDPOINT, { method: 'POST', headers: row.headers, body: JSON.stringify(row.body) })).json();
      block.response.content.timestamp = Math.floor(r.clock.now() / 1000);
      return jsonResponse(block);
    } finally { inner = false; }
  });
}

const CUT_APPROVALS = [
  { title: 'commitment', kind: 'FinalityCommitmentRecord', suffix: 81, address: finalityCommitmentAddress, start: (r, jobId) => r.commit(jobId),
    async askAgain(r, jobId, record) {
      blockTimeFollows(r);
      const committed = await r.commit(jobId);
      assert.deepEqual([committed.status, committed.body.status], [200, 'committed']);
      await keepBuyerRecord(r, jobId, record);
      return r.pay(jobId);
    } },
  { title: 'delivery', kind: 'Deliverable', suffix: 82, address: deliverableAddress, start: (r, jobId) => r.pay(jobId), askAgain: (r, jobId) => r.payment(jobId) },
  { title: 'delivery record', kind: 'SettlementEvidence', suffix: 83, address: deliveryEvidenceAddress, start: (r, jobId) => r.pay(jobId), askAgain: (r, jobId) => r.payment(jobId) },
];
for (const { title, kind, suffix, address: addressFor, start, askAgain } of CUT_APPROVALS) {
  test(`an approval of the ${title} that a shutdown cut off is asked again after the restart, and the paid order is delivered with one CREATE of each kind`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const jobId = resumeJob(suffix), address = addressFor(jobId), signed = [];
    await spyTransactionSignatures(t.mock, (transaction) => { signed.push(addressOf(transaction)); });
    const { operator, nonces, waiting } = waitingOperator(kind, address);
    // Each start gets its own shutdown signal for the approvals, as the host's lease gives one to the composition.
    let shutdown = null, r = null;
    const approval = (directory) => {
      shutdown = new AbortController();
      return { approvalMode: 'manual', approve: manualApprovalFor({ t, directory, now: () => r?.clock.now(), operator, signal: shutdown.signal }).approve };
    };
    r = await resumeHostWorld(t, { approval });
    const cut = start(r, jobId);
    await waiting.asked;
    shutdown.abort();
    const answer = await cut, record = r.world.driver.state(jobId);
    assert.notEqual(answer.body.delivery?.status, 'delivered');
    await r.restart();
    waiting.answer(true);
    assert.deepEqual([signed.filter((at) => at === address), r.confirms(jobId, address), r.broadcasts(jobId, address)], [[], [], []], 'the cut approval signed and sent nothing');

    r.clock.advance(PAST_LEASE_MS);
    const delivered = await askAgain(r, jobId, record);
    assert.deepEqual([delivered.status, delivered.body.delivery?.status, delivered.body.delivery?.evidencePublication], [200, 'delivered', 'native-read-back'], `the order is delivered: ${delivered.body.delivery?.reason}`);
    assert.equal(nonces.length, 2, 'the operator is asked once more');
    assert.equal(nonces[1], nonces[0], 'for the same transaction number');
    const [{ railId, phaseIndex }] = record.agreement.terms.payoutBindings;
    for (const at of [finalityCommitmentAddress(jobId), paymentEvidenceAddress(jobId, railId, phaseIndex), deliverableAddress(jobId), deliveryEvidenceAddress(jobId)]) {
      assert.deepEqual([signed.filter((other) => other === at).length, r.broadcasts(jobId, at).length], [1, 1], `one signature and one send at ${at}`);
    }
  });
}
