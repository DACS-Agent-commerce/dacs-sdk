import '../../../test/wire/privateProfile.mjs';
const { assertLatePending, paymentEnded, recheckForReceipt } = await import('./helpers/paid-access-world.mjs');
const { sellerSessionEnd } = await import('../src/dacs/protocol-purchases.mjs');
// A buyer that has paid can always report the payment and read its delivery: at any minute after the seller's access or the approval
// ended, after a report that was lost, and after either side restarted. Every case runs against the real seller host.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { COMMANDS, ask, committedPurchase, effectsOf, outcomeOf, paidAndRecorded, paidReportLost, PAYMENTS, protocolOf,
  recheck, REFUSED, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');

const { assertReceiptHeld, paymentHeaders } = await import('./helpers/paid-receipt-steps.mjs');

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

test('a payment the seller withheld, whose answer was lost, is only looked up after the session, and a late report of it is refused and sends nothing', async (t) => {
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
  assert.deepEqual(await ask(b, savedReport(b)), REFUSED);
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [kept, 0]);
});

test('a late payment_evidence_pending retries the saved payment across seller and buyer session ends and restarts', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w;
  const { script } = b.native.node;
  script.programRead = (record) => { if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST evidence held'); return record; };
  w.minute(11);
  await p.call('protocolRecheck');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered-evidence-pending']);
  assert.deepEqual({ deliverable: effectsOf(b, p).deliverable, evidence: effectsOf(b, p).evidence, evidenceSigned: effectsOf(b, p).evidenceSigned, transfers: effectsOf(b, p).transfers },
    { deliverable: 1, evidence: 0, evidenceSigned: 0, transfers: 1 });
  const headersAfterFirst = paymentHeaders(b).length;
  await b.host.restart();
  w.minute(12);
  const retryAt = protocolOf(b, p).deliveredPending?.retryAt;
  if (retryAt && retryAt > b.now()) b.advanceBoth(retryAt - b.now());
  await p.call('protocolRecheck');
  const midHeaders = paymentHeaders(b).slice(headersAfterFirst);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, protocolOf(b, p).attempts.at(-1).reason],
    ['settled_verified', 'delivered-evidence-pending', 'payment_evidence_pending']);
  assert.ok(midHeaders.some((headers) => headers['x-dacs-replay-only'] !== '1'), 'the saved payment command is retried late after unsigned 408/503');
  assert.deepEqual({ deliverable: effectsOf(b, p).deliverable, transfers: effectsOf(b, p).transfers },
    { deliverable: 1, transfers: 1 });
  assert.ok(effectsOf(b, p).evidenceSigned <= 1, 'at most one payment evidence signature before buyer session end');
  b.restart();
  w.minute(31);
  script.programRead = null;
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

for (const [status, error] of [[408, 'seller_session_expired'], [503, 'seller_unavailable']]) {
  test(`inside the session a pending delivery whose lookup gets unsigned ${status} retries the saved payment late and settles`, async (t) => {
    const { b, p } = await insidePending(t);
    const saved = savedReport(b), savedId = JSON.parse(saved).requestId;
    const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
    b.changeNext(PAYMENTS, unsignedReply(status, error));
    await p.call('protocolRecheck');
    const sent = paymentSends(b).slice(before);
    assert.equal(sent.length, 2, 'lookup followed by same-command late retry');
    assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
    assert.equal(sent[1].headers['x-dacs-replay-only'], undefined);
    assert.equal(sent[0].body.toString('utf8'), saved);
    assert.equal(sent[1].body.toString('utf8'), saved);
    assert.equal(JSON.parse(sent[1].body.toString('utf8')).requestId, savedId);
    assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals], 'no new payment and no new wallet signature');
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

test('inside the session a pending delivery whose lookup gets unsigned 502 throws and sends nothing more', async (t) => {
  const { b, p } = await insidePending(t);
  const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
  b.changeNext(PAYMENTS, unsignedReply(502, 'seller_unavailable'));
  await p.call('protocolRecheck');
  const sent = paymentSends(b).slice(before);
  assert.equal(sent.length, 1, 'no retry after unsigned 502');
  assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
  const last = protocolOf(b, p).attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, last.outcome],
    ['settled_verified', 'delivered-evidence-pending', 'held']);
  assert.match(last.reason, /the seller command answer does not match the saved command/);
  assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals]);
});

test('inside the session a pending delivery whose lookup gets a signed refusal throws and sends nothing more', async (t) => {
  const { b, p } = await insidePending(t);
  const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
  b.changeNext(PAYMENTS, resignedAnswer(b, () => ({ error: 'seller_stopped', message: 'TEST refused' }), 503));
  await p.call('protocolRecheck');
  const sent = paymentSends(b).slice(before);
  assert.equal(sent.length, 1, 'no retry after signed refusal');
  assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
  const last = protocolOf(b, p).attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, last.outcome],
    ['settled_verified', 'delivered-evidence-pending', 'held']);
  assert.match(last.reason, /the seller answered 503 seller_stopped/);
  assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals]);
});
