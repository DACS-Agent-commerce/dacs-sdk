// What a paid order keeps when a seller write is lost, cut off or repeated: one payment gives one piece of seller work. The host runs
// over the production wallet session and a scripted node, and the buyer asks over real HTTP. seller-node-wallet-world.mjs comes
// first: it installs the purchase hold before any wallet module loads.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import DatabaseSync from 'better-sqlite3';
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { ENDPOINT, jsonResponse, ok, replayNode, setPurchaseAdmission, spyTransactionSignatures, T0 } from './helpers/seller-node-wallet-world.mjs';
import { dueDrop, showDrop } from './helpers/dropped-create.mjs';
import { listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { seedPendingCreate } from './helpers/seller-publish-seeder.mjs';

const { fixtureListing } = await import('./fixtures/listings.mjs');
const { paymentEvidenceHostWorld } = await import('./helpers/payment-evidence-host-world.mjs');
const { PAST_LEASE_MS, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { manualApprovalFor } = await import('./helpers/seller-wallet-session-world.mjs');
const { deliverableAddress, deliveryEvidenceAddress, paymentEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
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

// What the node answers about a lost CREATE `tx`, in place of its clear "I do not have it, and its number is unused".
const lookupOf = (call, tx, message) => call?.message === message && call.data?.hash === tx.hash;
// A confirmation that names a fee; the node's usual one names none.
const namesFee = (call) => {
  if (call?.extra !== 'confirmTx') return undefined;
  const { network_fee, rpc_fee, additional_fee } = call.data.content.transaction_fee;
  return ok({ data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: { fees: { network_fee, rpc_fee, additional_fee } }, transaction: call.data },
    signature: { type: 'ed25519', data: `0x${'5'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } });
};
const numberUsed = (call, tx) => (call?.message === 'getAddressNonce' ? ok(tx.content.nonce) : undefined);
const emptyLookup = (call, tx) => (lookupOf(call, tx, 'getTxByHash') ? { result: 200, response: null, require_reply: false, extra: null } : undefined);
const foundButUnknown = (call, tx) => (lookupOf(call, tx, 'getTxByHash') ? ok({ ...tx, status: 'confirmed', blockNumber: 1 }) : undefined);
// The node takes the resend: it applies the CREATE and shows it from then on.
const takesResend = (node) => (call, tx) => {
  if (call?.extra === 'broadcastTx' && call.data.response.data.transaction.hash === tx.hash) {
    node.applied.set(tx.hash, structuredClone(tx));
    node.nonce = tx.content.nonce;
    return { result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } };
  }
  if (!node.applied.has(tx.hash)) return undefined;
  return lookupOf(call, tx, 'getTransactionStatus') ? ok({ state: 'included', blockNumber: 1 }) : foundButUnknown(call, tx);
};
// Puts `answer(call, tx)` in front of the node's reply about the lost `tx`; the returned function takes it away again.
function answerAbout(node, tx, answer) {
  const reply = node.reply;
  let on = true;
  node.reply = async (row) => {
    const given = on ? answer(callOf(row), tx) : undefined;
    return given === undefined ? reply?.(row) : jsonResponse(given);
  };
  return () => { on = false; };
}
// The kept record of the lost CREATE as an earlier version wrote it: with no count of tries, and with the submission profile
// `profile` or none.
const oldRecord = (profile) => async (session, hash) => {
  for (const [key, row] of await session.transport.journal.entries()) {
    if (row?.hash !== hash) continue;
    const { storageWriteSubmissionProfile, storageWriteTries, ...rest } = row;
    assert.deepEqual([typeof storageWriteSubmissionProfile, typeof storageWriteTries], ['string', 'object']);
    await session.transport.journal.put(key, profile === undefined ? rest : { ...rest, storageWriteSubmissionProfile: profile });
  }
};

// The rows record what the seller does today.
const LOST_LISTINGS = [
  { title: 'the node reports it dropped and takes the resend', sends: 2, landed: true },
  { title: 'the node reports it dropped and loses the resend too', sends: 2 },
  { title: 'the new confirmation names a fee and the first named none', sends: 1, answer: namesFee },
  { title: 'the first confirmation named a fee and the new one names none', sends: 1, first: namesFee },
  { title: 'its transaction number was used meanwhile', sends: 1, answer: numberUsed },
  { title: 'the lookup of its hash is empty', sends: 1, answer: emptyLookup },
  { title: 'the status is unknown but the lookup finds it', sends: 1,
    answer: (call, tx) => lookupOf(call, tx, 'getTransactionStatus') ? ok({ state: 'unknown' }) : foundButUnknown(call, tx) },
  { title: 'the kept record names no submission format', sends: 1, record: oldRecord(undefined) },
  { title: 'the kept record names an older submission format', sends: 1, record: oldRecord('hash-or-validator-relay/v2') },
];
for (const { title, sends, landed = false, first = () => undefined, answer = () => undefined, record = async () => {} } of LOST_LISTINGS) {
  test(`a lost Listing CREATE is ${sends === 2 ? 'sent again once, unchanged,' : 'not sent again'} and never signed again when ${title}`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
    const { world, session, listing } = await listingWorld(t, { node, options: windowDeployment(t) });
    const endFirst = answerAbout(node, null, first);
    const { hash } = await seedPendingCreate(world, listing), [lost] = structuredClone(node.broadcasts);
    endFirst();
    const signatures = () => world.trace.events().filter((event) => event === 'sign').length;
    await dueDrop(world, hash);
    await record(session, hash);
    answerAbout(node, lost, landed ? takesResend(node) : answer);
    const expected = landed ? 'present' : 'indeterminate';
    for (const restart of [false, true, false]) {
      if (restart) await world.restart();
      const published = await publishListing(world, listing, () => true);
      assert.equal(published.status, expected, published.reason);
      assert.deepEqual(node.broadcasts, Array(sends).fill(lost), 'every send is the same signed CREATE');
    }
    assert.equal(signatures(), 1, 'the seller signed it once');

    const artifact = fixtureListing(world.signer, { now: T0, listingId: 'fixture-next' });
    const next = publishListing(world, { logicalAddress: 'dacs1:listing:fixture-next:1', artifact, artifactKind: 'Listing' }, () => true);
    if (landed) assert.equal((await next).status, 'present', 'the wallet is free for the next write');
    else await assert.rejects(next, { code: 'indeterminate', message: /requires readback/ }, 'the wallet stays held');
    assert.deepEqual([signatures(), node.broadcasts.length], landed ? [2, 3] : [1, sends], 'only a free wallet signs and sends the next write');
  });
}

// Saves the order's payment work as an earlier version did, without `fields`, while the host is down.
async function saveWithout(world, jobId, fields) {
  const { listingPin } = world.host;
  await world.host.close();
  const state = await createSellerDurableState({ dir: join(world.dataDirectory, 'seller'), integritySigner: world.roles.integritySigner, listingPin });
  try {
    await state.withJob(jobId, (session) => {
      for (const field of fields) {
        assert.ok(Object.hasOwn(session.nativeEvidenceWork, field), `the order names its ${field}`);
        delete session.nativeEvidenceWork[field];
      }
      state.saveSession(session);
    });
  } finally { state.close(); }
  await world.reopen();
}

// The rows record what the seller does today.
const LOST_PAYMENT_RECORDS = [
  { title: 'the node reports it dropped through the head' },
  { title: 'the new confirmation names a fee, until one names none again', held: namesFee },
  { title: 'an older version saved the order without a journal version', missing: ['journalVersion'] },
  { title: 'an older version saved the order without naming its wallet journal', missing: ['journalVersion', 'walletJournal'], resent: false },
];
for (const { title, held = null, missing = null, resent = true } of LOST_PAYMENT_RECORDS) {
  const outcome = resent ? 'sent again, unchanged, and the paid order is delivered once it lands,' : 'not sent again and the paid order stays held';
  test(`a lost payment record is ${outcome} when ${title}`, { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null }), { node } = world;
    const [job] = world.jobs, txHash = await job.pay(), address = world.evidenceAddress(job.jobId);
    const recordSends = () => node.broadcasts.filter((transaction) => addressOf(transaction) === address);
    // The node takes the first send, names its hash and never applies it. Its answer: src/libs/network/endpointExecution.ts of node build b4f11efe2.
    const dropped = onceAt(node, (row) => addressOf(sentTransaction(row)) === address, (row) => jsonResponse({ result: 200, response: null, require_reply: false,
      extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: sentTransaction(row).hash, disposition: 'mempool' } }));
    assert.equal((await job.claimOnWire(txHash)).body.status, 'held', 'the payment is not recorded yet');
    assert.equal(dropped(), true);
    const [lost] = structuredClone(recordSends());
    // Even a positive drop cannot bypass the saved ten-minute confirmation wait.
    showDrop(node, lost.hash);
    const gap = 10 * 60_000;
    assert.equal((await job.claimOnWire(txHash)).body.status, 'held');
    assert.deepEqual(recordSends(), [lost]);
    world.advanceSession(gap);
    if (held !== null) {
      const confirmations = () => node.confirms.filter(tx => tx.hash === lost.hash).length;
      const before = confirmations();
      const clear = answerAbout(node, lost, held);
      for (const restart of [false, true]) {
        if (restart) await world.reopen();
        assert.equal((await job.claimOnWire(txHash)).body.status, 'held');
        assert.deepEqual(recordSends(), [lost], 'nothing is sent under the changed fee');
      }
      assert.equal(confirmations(), before + 1, 'one changed confirmation, then the saved wait survives restart');
      clear();
      world.advanceSession(gap);
    }
    if (missing !== null) await saveWithout(world, job.jobId, missing);
    for (const restart of [false, true]) {
      if (restart) await world.reopen();
      const { body } = await job.claimOnWire(txHash);
      assert.deepEqual([body.status, body.delivery?.status], resent ? ['payment-evidenced', 'delivery-ready'] : ['held', undefined]);
      assert.deepEqual(recordSends(), resent ? [lost, lost] : [lost], 'only the same signed record');
    }
    assert.equal(world.signedNonces(address).length, 1, 'the seller signed the record once');
    assert.equal(world.deliveries(job.jobId), resent ? 1 : 0, 'one delivery, and only for a recorded payment');
  });
}
