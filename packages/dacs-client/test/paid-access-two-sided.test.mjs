import { twoSidedHostSource as hostSource } from '../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import { approved, digestOf, policy } from './helpers/approved-policy.mjs';
const { assertLatePending, paymentEnded, recheckForReceipt } = await import('./helpers/paid-access-world.mjs');
const { sellerSessionEnd } = await import('../src/dacs/protocol-purchases.mjs');
// A buyer that has paid can always report the payment and read its delivery: at any minute after the seller's access or the approval
// ended, after a report that was lost, and after either side restarted. Every case runs against the real seller host.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { COMMANDS, answerOf, ask, committedPurchase: commit, effectsOf, outcomeOf, recordPayment, loseReport, PAYMENTS, protocolOf,
  recheck, REFUSED, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');

const { assertReceiptHeld, paymentHeaders } = await import('./helpers/paid-receipt-steps.mjs');

const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const policyDigest = digestOf(policy);
approved.push(policyDigest);

// The operator context accepts the buyer's Vet signature about the seller. Keep the buyer's
// own-list admission and Agreement CREATE before the first payment action.
async function committedPurchase(t, { world: { sendControl } = {} } = {}) {
  const world = await commit(t, { agreementContext: AGREEMENT_CONTEXT_SOURCE, world: { checked: policy,
    sendControl: sendControl && { capabilities: withOwnKeyObject },
    paidHost: { hostSource, nativeOptions: { vetMode: 'counterparty', policyDigest } } } });
  const { b, p } = world;
  b.seedProtocol(p.id, { paymentRequest: NO_PAYMENT_REQUEST });
  await b.savedAsChecked(p);
  assert.equal(b.stored(p.id).terms.protocol.partyCheck, 'two-sided');
  assert.ok(protocolOf(b, p).versionAdmission);
  return world;
}

async function paidAndRecorded(t, { at } = {}) {
  return recordPayment(await committedPurchase(t), at);
}

async function paidReportLost(t, times) {
  const world = await committedPurchase(t);
  const txHash = await loseReport(world, world.p, times);
  return { ...world, txHash };
}

// The seller session of these purchases ends with its challenge, before their approval does.

// Runs `act` while the seller waits at `held` and lets it go on afterwards; `running`, the work that brings it there, must not end first.
async function whileHeld(held, running, act) {
  try {
    await Promise.race([held.reached, Promise.resolve(running).then((answer) => assert.fail(`it ended before the hold: ${answer?.text ?? answer}`))]);
    await act();
  } finally { held.release(); }
}

// The buyer keeps the command bytes under the same ID as the seller's signed request.

const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');

const paymentSends = (b) => b.sent(COMMANDS).filter((request) => JSON.parse(request.body.toString('utf8')).body.route === PAYMENTS);
const unsignedReply = (status, error) => () => ({ status, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ error, message: `TEST-${error}` })) });
async function insidePending(t) {
  const w = await paidAndRecorded(t, { at: 3 }), { b, p } = w;
  assert.ok(b.now() < sellerSessionEnd(protocolOf(b, p)), 'inside the buyer session');
  const pending = protocolOf(b, p).deliveredPending;
  assert.ok(pending, 'delivery is already pending');
  if (pending.retryAt > b.now()) b.advanceBoth(pending.retryAt - b.now());
  assert.ok(b.now() < sellerSessionEnd(protocolOf(b, p)), 'still inside the buyer session at retry');
  w.nodeAnswers();
  return w;
}

for (const at of [31, 90]) {
  test(`a seller restarted after delivery finishes the payment evidence once on a late report at minute ${at}`, async (t) => {
    const w = await paidAndRecorded(t), { b, p } = w;
    const delivered = effectsOf(b, p);
    assert.deepEqual([delivered.deliverable, delivered.deliveryEvidence], [1, 0]);
    await b.host.restart();
    w.minute(at);
    w.nodeAnswers();
    assert.deepEqual(effectsOf(b, p), delivered, 'nothing resumes by itself');
    await w.cleanUp();
    await paymentEnded(b, p);
    await recheckForReceipt(b, p);
    assertReceiptHeld(b, p);
  });
}

test('a late report receives the delivery while the payment evidence is pending, also across a seller restart', async (t) => {
  const w = await committedPurchase(t), { b, p } = w;
  w.minute(9);
  await b.handOff(p);
  // The in-time payment waits after its evidence is signed and before it is sent.
  const sending = b.native.hold('walletBroadcast'), txHash = b.buyerPays(p), reported = p.call('reportWalletResult', { txHash });
  const finished = reported.then(() => paymentEnded(b, p));
  await whileHeld(sending, finished, async () => {
    w.minute(31);
    const late = await ask(b, savedReport(b));
    assertLatePending(late, p.jobId);
  });
  await finished;
  await b.host.restart();
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
});

test('a payment the seller withheld, whose answer was lost, is only looked up after the session, and a verified late report sends it once', async (t) => {
  const w = await committedPurchase(t, { world: { sendControl: true } }), { b, p } = w;
  w.minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  b.gate(PAYMENTS, 'lose-answer');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  const kept = await b.withheldScope(p.jobId);
  assert.deepEqual([typeof kept?.hash, protocolOf(b, p).sellerSuspension], ['string', undefined]);
  const before = paymentHeaders(b).length;
  w.minute(31);
  await recheck(b, p);
  // The lookup returns the seller's stored signed 503, so the buyer reports nothing again.
  assert.deepEqual([b.relayed(PAYMENTS).at(-1).host.status, paymentHeaders(b).slice(before).map((headers) => headers['x-dacs-replay-only'])], [503, ['1']]);
  assert.match(viewOf(b, p).next, /^paid, delivery not confirmed yet; do not pay again \(/);
  const report = savedReport(b);
  const { script } = b.native.node;
  script.transferRead = () => null;
  try { assert.deepEqual(await ask(b, report), REFUSED); } finally { script.transferRead = null; }
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [kept, 0]);
  // As for an ordinary order: once the payment is verified again, the seller's approver is asked again for the same bytes.
  let sent;
  for (let turn = 0; turn < 60; turn++) {
    sent = await ask(b, report);
    if (sent.status !== 200 || answerOf(sent).delivery?.status === 'delivery-ready') break;
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
  }
  assert.deepEqual([sent.status, sent.peer, typeof sent.proof], [200, null, 'string']);
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [null, 1]);
  assert.equal(answerOf(sent).delivery.status, 'delivery-ready');
  assert.deepEqual(b.approval.prepared, [{ txHash: kept.hash }, { txHash: kept.hash }]);
  assert.deepEqual([effectsOf(b, p).transfers, effectsOf(b, p).deliverable], [1, 1]);
});

test('a late payment_evidence_pending retries the saved payment across seller and buyer session ends and restarts', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w;
  const { script } = b.native.node;
  script.programRead = (record) => { if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST evidence held'); return record; };
  const saved = savedReport(b), before = b.sent(COMMANDS).length;
  w.minute(11);
  await p.call('protocolRecheck');
  const lookup = b.sent(COMMANDS).slice(before);
  assert.equal(lookup.length, 1);
  assert.equal(lookup[0].headers['x-dacs-replay-only'], '1');
  assert.equal(lookup[0].body.toString('utf8'), saved);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed']);
  assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });

  await b.host.restart();
  w.minute(31);
  const sent = paymentSends(b).length;
  await p.call('protocolRecheck');
  await paymentEnded(b, p);
  // A slow seller can answer payment_in_progress before the delivery is ready.
  if (!protocolOf(b, p).deliveredPending) {
    w.minute(32);
    await p.call('protocolRecheck');
    await paymentEnded(b, p);
  }
  const late = paymentSends(b).slice(sent).filter(request => request.headers['x-dacs-replay-only'] !== '1');
  assert.ok(late.length > 0);
  for (const request of late) assert.equal(request.body.toString('utf8'), saved);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, protocolOf(b, p).attempts.at(-1).reason],
    ['settled_verified', 'delivered-evidence-pending', 'payment_evidence_pending']);
  const effects = effectsOf(b, p);
  assert.deepEqual([effects.deliverable, effects.transfers], [1, 1]);
  assert.ok(effects.evidenceSigned <= 1);
  b.restart();
  w.minute(33);
  script.programRead = null;
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
});

const invalidAnswer = /the seller command answer does not match the saved command/;
for (const [reply, change, reason] of [
  ['unsigned 408', () => unsignedReply(408, 'seller_session_expired'), invalidAnswer],
  ['unsigned 503', () => unsignedReply(503, 'seller_unavailable'), invalidAnswer],
  ['unsigned 502', () => unsignedReply(502, 'seller_unavailable'), invalidAnswer],
  ['a signed refusal', b => resignedAnswer(b, () => ({ error: 'seller_stopped', message: 'TEST refused' }), 503), /the seller answered 503 seller_stopped/],
]) {
  test(`inside the session a pending delivery whose linked ask gets ${reply} keeps the delivery and later gets the receipt`, async (t) => {
    const { b, p } = await insidePending(t);
    const first = JSON.parse(savedReport(b)), before = b.sent(COMMANDS).length;
    const wallet = () => [effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()];
    const paid = wallet();
    b.changeNext(PAYMENTS, change(b));
    await p.call('protocolRecheck');
    const sent = b.sent(COMMANDS).slice(before);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers['x-dacs-replay-only'], undefined);
    const linked = JSON.parse(sent[0].body.toString('utf8')), protocol = protocolOf(b, p);
    assert.notEqual(linked.requestId, first.requestId);
    assert.equal(protocol.delegatedCommandHandoffs[linked.requestId].reaskOf, first.requestId);
    assert.deepEqual(linked.body, first.body);
    assert.deepEqual(wallet(), paid, 'no new payment and no new wallet signature');
    const last = protocol.attempts.at(-1);
    assert.deepEqual([b.stored(p.id).status, protocol.stage, last.outcome], ['settled_verified', 'delivered-evidence-pending', 'held']);
    assert.match(last.reason, reason);

    await paymentEnded(b, p);
    b.advanceBoth(Math.max(0, protocol.deliveredPending.retryAt - b.now()));
    await recheckForReceipt(b, p);
    assertReceiptHeld(b, p);
    assert.deepEqual(wallet(), paid);
  });
}
