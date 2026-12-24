// The checks the payment-evidence journal and its pass make before a signature or a send: the pass's last synchronous run (the
// caller's check and the journal's closing check, after the final stop await), the private check every pass call needs, and the
// journal's approval options. They run over the real chain at journal and session level, with the scripted node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceInput, jsonResponse, ok, privateDataDirectory, replyTo, runWalletChild, sellerWalletWorld, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { causeCodes, holdableStop, journalOverPass, manualSellerApproval } from './helpers/payment-evidence-test-journals.mjs';

const { createSignedCreateJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { OperationError } = await import('../src/operations.mjs');

const REFUSED_BROADCAST = () => jsonResponse({ result: 400, response: 'TEST-refused' });
const transmissions = (node) => node.reads.filter((read) => read === 'confirmTx' || read === 'broadcastTx').length;
const ensure = (journal, input, authorize = () => true) => journal.ensureEvidence({ ...input, expectedJournalId: journal.journalId, authorize });
const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
// Inner transaction signatures, counted beneath the client gate.
async function innerTransactionSignatures(t) {
  const counted = { signatures: 0 };
  await spyTransactionSignatures(t.mock, () => {}, { onInnerSign: ({ inTransaction }) => { if (inTransaction) counted.signatures++; } });
  return counted;
}
// Keeps a signed, unsent CREATE for `input`: the node refuses its first broadcast.
async function keepUnsent(node, call) {
  replyTo(node, 'broadcastTx', REFUSED_BROADCAST);
  await settled(call());
  node.reply = null;
}

for (const [advance, refusal] of [[null, null], ['at approval', 'approval_mismatch'], ['after the recheck', 'payload_mismatch']]) {
  test(`a payment-evidence CREATE ${advance ? `requires fresh approval when the head moves ${advance}` : 'signs once at the approved block'}`, async t => {
    const counted = await innerTransactionSignatures(t), directory = privateDataDirectory(t), requests = [];
    let height = 41;
    const operator = request => {
      requests.push(structuredClone(request));
      if (advance === 'at approval') height = 42;
      return true;
    };
    const approve = manualSellerApproval({ directory, operator, t });
    const world = await sellerWalletWorld(t, { directory, options: { approvalMode: 'manual', approve } });
    const { journal } = journalOverPass(world), input = evidenceInput(world);
    replyTo(world.node, 'getLastBlockNumber', () => {
      const answer = jsonResponse(ok(height));
      if (advance === 'after the recheck' && requests.length) height = 42;
      return answer;
    });
    const effects = () => [counted.signatures, world.node.confirms.length, world.node.broadcasts.length];
    if (advance) {
      await assert.rejects(ensure(journal, input), error => causeCodes(error).includes(refusal));
      assert.deepEqual(requests.map(r => r.content.referenceBlock), [41]);
      assert.deepEqual(effects(), [0, 0, 0]);
      assert.equal(await journal.readSignedProjection(input), null);
    }
    const result = await ensure(journal, input);
    assert.equal(result.status, 'submitted');
    assert.deepEqual(requests.map(r => r.content.referenceBlock), advance ? [41, 42] : [41]);
    const approved = requests.at(-1).content, signed = await journal.readSignedProjection(input);
    assert.equal(approved.kind, 'payment-evidence-storage-create');
    assert.equal(approved.nonce, requests[0].content.nonce);
    assert.equal(signed.content.reference_block, approved.referenceBlock);
    assert.equal(JSON.stringify(signed.content.data[1]), approved.exactCreate);
    assert.deepEqual(world.node.confirms, [signed]);
    assert.deepEqual(world.node.broadcasts, [signed]);
    height++;
    assert.deepEqual(await ensure(journal, input), { status: 'applied', txHash: result.txHash });
    assert.equal(requests.length, advance ? 2 : 1);
    assert.deepEqual(effects(), [1, 1, 1]);
  });
}

test('the payment-evidence pass refuses a collision during a held send before transmission, and a pass call without the private check is withheld before any approval, signature or send', async (t) => {
  const counted = await innerTransactionSignatures(t);
  // A competing settlement claim during the send pass's final stop await: the pass's last synchronous check refuses.
  const world = await sellerWalletWorld(t), stop = holdableStop(), input = evidenceInput(world);
  const { journal } = journalOverPass(world, { stopped: stop.stopped });
  let collided = false;
  const authorize = () => { if (collided) throw new OperationError('settlement_collision', 'TEST-the payment is claimed by another job'); return true; };
  await keepUnsent(world.node, () => ensure(journal, input, authorize));
  const kept = await journal.readSignedProjection(input);
  assert.ok(kept, 'a signed CREATE is kept unsent');
  const before = { transmissions: transmissions(world.node), signatures: counted.signatures };
  const held = stop.holdNext();
  const send = settled(ensure(journal, input, authorize));
  const { release } = await held;
  collided = true;
  release();
  const { error } = await send;
  assert.ok(causeCodes(error).includes('settlement_collision'), `refused at the last synchronous check: ${causeCodes(error)}`);
  assert.deepEqual({ transmissions: transmissions(world.node), signatures: counted.signatures }, before, 'nothing more was signed, confirmed or broadcast');
  assert.deepEqual(await journal.readSignedProjection(input), kept, 'the kept row and hash are unchanged');
  await world.wallet.close();

  // Over the session: a call with no authorization check asks, signs and sends nothing.
  const sessionWorld = await walletSessionWorld(t);
  const { session } = await sessionWorld.finalize();
  const sessionInput = evidenceInput({ wallet: session }), ledger = sessionWorld.options.approve.retained;
  const plain = await settled(session.paymentEvidence.anchorEvidence(sessionInput));
  assert.equal(plain.error?.code, 'context_authorization_required', 'the plain anchorEvidence is refused before the ask');
  assert.deepEqual({ asked: ledger.prepared.length, transmissions: transmissions(sessionWorld.node), signatures: counted.signatures }, { asked: 0, transmissions: 0, signatures: before.signatures });
  await keepUnsent(sessionWorld.node, () => ensure(session.paymentEvidence, sessionInput));
  const sessionKept = await session.paymentEvidence.readSignedProjection(sessionInput);
  const asked = ledger.prepared.length, sent = transmissions(sessionWorld.node);
  const reconciled = await session.paymentEvidence.reconcilePaymentEvidence(sessionInput);
  assert.equal(reconciled.status, 'pending', 'the reconcile resend has no check, so it answers pending');
  assert.match(reconciled.reason, /current-authorization check/);
  assert.deepEqual({ asked: ledger.prepared.length, transmissions: transmissions(sessionWorld.node) }, { asked, transmissions: sent }, 'nothing was asked or sent');
  assert.deepEqual(await session.paymentEvidence.readSignedProjection(sessionInput), sessionKept, 'the kept row and hash are unchanged');
});

test('an approval wait that ends while the signature pass holds its final stop makes no signature and keeps nothing', async (t) => {
  const counted = await innerTransactionSignatures(t);
  for (const ends of [true, false]) {
    const world = await sellerWalletWorld(t), stop = holdableStop(), approvals = new AbortController(), input = evidenceInput(world);
    const { journal } = journalOverPass(world, { stopped: stop.stopped, approvalSignal: approvals.signal });
    const before = counted.signatures;
    const held = stop.holdNext();
    const call = settled(ensure(journal, input));
    const { release } = await held;
    // The reason the session's endApprovalWaits gives.
    if (ends) approvals.abort(new OperationError('operator_closing', 'TEST-the seller host is closing'));
    release();
    const outcome = await call;
    if (ends) {
      assert.ok(causeCodes(outcome.error).includes('operator_closing'), `refused at the pass's last check: ${causeCodes(outcome.error)}`);
      assert.equal(counted.signatures, before, 'no inner signature');
      assert.equal(await journal.readSignedProjection(input), null, 'nothing was kept');
      assert.deepEqual([...world.approval.settled.values()], ['released'], 'the reservation was retired and its approval released');
    } else {
      assert.equal(outcome.value?.status, 'submitted', 'the unchanged control signs and sends');
      assert.equal(counted.signatures - before, 1, 'the control signs once');
    }
    await world.wallet.close();
  }
});

test('the wallet journal refuses approveAhead without approveSendAhead, the reverse, and an approvalSignal that is not an AbortSignal, before it opens anything', async (t) => {
  const directory = privateDataDirectory(t), asked = { count: 0 };
  const ask = async () => { asked.count++; return {}; };
  const options = (name) => ({ table: 'evidence_creates', path: join(directory, name), signCreate: async () => {}, broadcast: async () => {}, readAccountNonce: async () => 0,
    readTransactionState: async () => 'pending' });
  const pair = 'the wallet journal takes approveAhead and approveSendAhead together, or neither';
  const refused = [
    ['only-ask.sqlite', { approveAhead: ask }, pair],
    ['only-send.sqlite', { approveSendAhead: ask }, pair],
    ['not-a-signal.sqlite', { approveAhead: ask, approveSendAhead: ask, approvalSignal: {} }, 'the wallet journal approvalSignal must be an AbortSignal'],
  ];
  for (const [name, given, message] of refused) {
    assert.throws(() => createSignedCreateJournal({ ...options(name), ...given }), (error) => error instanceof TypeError && error.message === message, name);
    assert.equal(existsSync(join(directory, name)), false, `${name}: no file was opened`);
  }
  assert.equal(asked.count, 0, 'nothing was asked');
  const control = createSignedCreateJournal({ ...options('control.sqlite'), approveAhead: ask, approveSendAhead: ask, approvalSignal: new AbortController().signal });
  assert.equal(typeof control.ensureEvidence, 'function', 'both approve options and a real AbortSignal construct');
  control.close();
});

const ANSWER_BOUND_MS = 10_000;
const STOP_CHILD = new URL('./helpers/payment-evidence-stop-child.mjs', import.meta.url);
// What a stop at each check leaves: the job's durable code and the evidence counts. The client adapter answers a gate refusal at a
// confirmation or a send `outcome_unknown`, and keeps the signed CREATE. Neither the effect history nor the evidence journal records
// the stop's own cause for those two, so the cause is read where it is made: the pass's final stop check, the one that refuses
// `seller_stopped`, answers true (`stopReads.finalStop`), and the request the gate refused was signed and never carried
// (`rpcUncarried`), which the same held read released with no stop never leaves.
const STOPPED_AT = Object.freeze({
  signature: { code: 'seller_stopped', counts: { transactionSignatures: 0, rpcUncarried: 0, confirms: 0, broadcasts: 0, evidenceRows: 0 } },
  confirm: { code: 'outcome_unknown', counts: { transactionSignatures: 1, rpcUncarried: 1, confirms: 0, broadcasts: 0, evidenceRows: 1 } },
  broadcast: { code: 'outcome_unknown', counts: { transactionSignatures: 1, rpcUncarried: 1, confirms: 1, broadcasts: 0, evidenceRows: 1 } },
});

test('the payment-evidence signature refuses a settlement contested before its final authority read, signs and sends once without it, also when another job claims the payment over real HTTP, and a stop at the signature, confirmation and broadcast checks ends each in its own state', { timeout: 600_000 }, async (t) => {
  const { paymentEvidenceHostWorld, evidenceCut, within } = await import('./helpers/payment-evidence-host-world.mjs');
  const bounded = (promise, what) => within(promise, ANSWER_BOUND_MS, what);

  await t.test('another job claims the same payment before the signature: it is refused and the first job\'s evidence is sent', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { purchases: 2, observationHolds: true, live: null });
    const [one, two] = world.jobs, txHash = await one.pay();
    // The second job's claim waits after its payment observation, its connection fence released and nothing claimed, so the first
    // job's held read does not leave it waiting behind that fence.
    const barrier = world.holdObservation(two.jobId);
    const claimTwo = two.claimOnWire(txHash);
    try {
      await barrier.reached;
      const hold = world.holdNext(evidenceCut('signature', txHash));
      const claimOne = one.claimOnWire(txHash, { lapse: false });
      await hold.reached;
      barrier.release();
      // The second job's answer is signed in a pass of its own, which waits behind the held read; the settlement stays the first job's.
      await world.keptAloneBy(one.jobId);
      assert.ok(hold.held(), 'the first job\'s read is still held');
      assert.deepEqual([world.counts(one.jobId).transactionSignatures, world.counts(one.jobId).confirms], [0, 0]);
      hold.release();
      const [answerOne, answerTwo] = await Promise.all([bounded(claimOne, 'the first job\'s answer'), bounded(claimTwo, 'the second job\'s answer')]);
      assert.equal(answerOne.body.status, 'payment-evidenced');
      const { transactionSignatures, confirms, broadcasts } = world.counts(one.jobId);
      assert.deepEqual({ transactionSignatures, confirms, broadcasts }, { transactionSignatures: 1, confirms: 1, broadcasts: 1 });
      assert.deepEqual([answerTwo.status, answerTwo.code, answerTwo.body.status, answerTwo.body.reason], [200, null, 'rejected', 'payment_belongs_to_another_order']);
      assert.deepEqual(world.ledgerLines(two.jobId), [], 'nothing was asked for the second job\'s evidence');
      assert.deepEqual([world.counts(two.jobId).transactionSignatures, world.counts(two.jobId).rpcSignatures, world.counts(two.jobId).evidenceRows], [0, 0, 0]);
    } finally { barrier.release(); }
  });

  await t.test('a settlement contested before the signature', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [one] = world.jobs, txHash = await one.pay(), hold = world.holdNext(evidenceCut('signature', txHash));
    const claimOne = one.claimOnWire(txHash, { lapse: false });
    await hold.reached;
    world.contestSettlement(one.jobId);
    assert.deepEqual([world.counts(one.jobId).transactionSignatures, world.counts(one.jobId).confirms], [0, 0]);
    hold.release();
    assert.notEqual((await bounded(claimOne, 'the job\'s answer')).body.status, 'payment-evidenced');
    assert.deepEqual([world.counts(one.jobId).transactionSignatures, world.counts(one.jobId).confirms], [0, 0]);
    assert.equal((await world.work(one)).anchorError.code, 'settlement_collision');
  });

  await t.test('the same claim with no second job signs and sends once', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { live: null });
    const [job] = world.jobs, txHash = await job.pay();
    assert.equal((await job.claim(txHash)).status, 'payment-evidenced');
    const counts = world.counts(job.jobId);
    assert.deepEqual([counts.transactionSignatures, counts.confirms, counts.broadcasts], [1, 1, 1]);
  });

  const evidenceCounts = (counts) => ({ transactionSignatures: counts.transactionSignatures, rpcUncarried: counts.rpcUncarried, confirms: counts.confirms, broadcasts: counts.broadcasts, evidenceRows: counts.evidenceRows });
  const runStopChild = async (t, mode, ...variant) => {
    const temporary = privateDataDirectory(t);
    const child = await runWalletChild(mode, temporary, temporary, { child: { url: STOP_CHILD, args: [mode, temporary, ...variant] } });
    assert.equal(child.code, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split('\n').at(-1));
  };
  for (const [mode, expected] of Object.entries(STOPPED_AT)) {
    await t.test(`a stop at the ${mode} check`, async (t) => {
      const { code, counts, stopReads } = await runStopChild(t, mode);
      assert.equal(code, expected.code);
      assert.deepEqual(evidenceCounts(counts), expected.counts, 'nothing is signed or sent past the stop');
      assert.ok(stopReads.finalStop >= 1, `the final stop check, which refuses seller_stopped, answered true: ${JSON.stringify(stopReads)}`);
    });
    // The same held read released with no stop signs and sends once and leaves no error, so the stop is what ended the stopped row.
    await t.test(`the ${mode} check held and released with no stop`, async (t) => {
      const { code, counts, stopReads } = await runStopChild(t, mode, 'control');
      assert.equal(code, null);
      assert.deepEqual(stopReads, { finalStop: 0, other: 0 }, 'no stop check answered true');
      assert.deepEqual(evidenceCounts(counts), { transactionSignatures: 1, rpcUncarried: 0, confirms: 1, broadcasts: 1, evidenceRows: 1 });
    });
  }
});
