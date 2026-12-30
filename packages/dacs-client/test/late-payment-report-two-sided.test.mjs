// What a real seller host does with a payment report that arrives after the session ended: it takes the payment only when the chain shows
// that it was made for this order before the approval's end, and otherwise answers one refusal and changes nothing.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { ARTIFACT_SEPARATORS } from '@kynesyslabs/dacs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

const { altered, answerOf, ask, askToEnd, assertHeldText, assertLateDelivery, assertLatePending, assertNoTrace, committedPurchase, effectsOf, loseReport, MINUTE, ONE_OF_EACH, paidReportLost, PAYMENTS, payloadOf, placeOf, protocolOf, recheck, recheckForReceipt, recordPayment, REFUSED, savedReport,
  traceOf } = await import('./helpers/paid-access-world.mjs');
const { assertReceiptHeld, entriesOn, paymentHeaders } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { REASK_GAP_MS, refusedWithoutResult, stillUndecided } = await import('../src/dacs/delegated-commands.mjs');
const { PAYMENT_ANSWER_WAIT_MS } = await import('../../dacs-seller/src/dacs/seller-payment-dispatch.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { DEFAULT_NONCE_WINDOW_MS, retainedReservationRead } = await import('../../dacs-seller/src/dacs/seller-transport-auth.mjs');
const { transportPath, withDatabase } = await import('../../dacs-seller/test/helpers/delegated-custody-fixture.mjs');

const OTHER = `0x${'ee'.repeat(32)}`;
const withPayment = (report, change) => altered(report, ({ body: { payload } }) => Object.assign(payload, change));
// One more transfer like the one purchase `p` handed to its wallet, with `change`; its hash.
const transferLike = (b, p, change = {}) => { const { from, target, amountOs } = b.coordinates(p.id); return b.native.node.pay({ from, to: target, amountOs, ...change }); };
// The same transfer made, signed and broadcast by another wallet, `payer`; its hash.
function transferFrom(b, p, payer) {
  const { target, amountOs } = b.coordinates(p.id), content = nativePaymentContent({ from: payer.address, to: target, amount: amountOs, nonce: 1, timestamp: b.now() });
  const transfer = signedTransaction(content, (text) => `0x${payer.signBytes(Buffer.from(text)).toString('hex')}`);
  assert.equal(b.native.node.receive(JSON.stringify(transfer)), true, 'the node took the transfer');
  return transfer.hash;
}
// Asserts that each case, `[label, report, during]`, gets the one refusal and leaves everything as it was.
async function assertRefused(b, p, cases) {
  for (const [label, report, during = (act) => act()] of cases) {
    const before = await traceOf(b, p), answer = await during(() => ask(b, report));
    assert.deepEqual(answer, REFUSED, label);
    assertNoTrace(before, await traceOf(b, p), label);
  }
}

// Two orders of one buyer at one price whose late reports both name the first order's payment. `names` says whose claim comes first: returns
// the world with `[claimant, other]`, each `{ p, report }`.
const ORDER_LOCKS = 'seller/seller-state.sqlite:seller_locks', PAYER_FIRST = 'the order the payment was made for claims first', OTHER_FIRST = 'the other order claims first';
async function sharedPayment(t, names, options = {}) {
  const w = await committedPurchase(t, options), { b, p } = w, second = await w.purchaseAgain();
  const txHash = await loseReport(w, p, { approved: 8, paid: 9 }), report = savedReport(b);
  await loseReport(w, second, { approved: 10, paid: 11, earlier: p });
  const orders = [{ p, report }, { p: second, report: withPayment(savedReport(b), { txHash }) }];
  w.minute(41);
  return { ...w, orders: names === PAYER_FIRST ? orders : orders.reverse() };
}
// The claimant keeps the shared payment and has its one delivery; the other order has nothing.
function assertKept({ b, orders: [claimant, other] }) {
  b.host.agent().assertSettlementCredit(claimant.p.jobId);
  assert.deepEqual([claimant, other].map(({ p }) => effectsOf(b, p).deliverable), [1, 0]);
  assert.deepEqual([claimant, other].map(({ p, report }) => b.host.agent().retainsPaymentClaim(p.jobId, payloadOf(report))), [true, false]);
}

for (const names of [PAYER_FIRST, OTHER_FIRST]) {
  test(`two orders that report one payment at once, ${names}: the first claim keeps it for one delivery, and the other report writes nothing`, async (t) => {
    // The real seconds a command waits for its payment do not end here, so each report is answered by its own work.
    const { setTimeout } = globalThis;
    t.mock.method(globalThis, 'setTimeout', (act, ms, ...rest) => (ms === PAYMENT_ANSWER_WAIT_MS ? setTimeout(act, 60 * MINUTE, ...rest).unref() : setTimeout(act, ms, ...rest)));
    const w = await sharedPayment(t, names, { hold: true }), { b, orders: [claimant, other] } = w;
    // Both reports have read the payment on the chain, and neither found it claimed.
    const arrive = async ({ report }) => { const held = w.hold(), answer = ask(b, report); await held.reached; return { answer, release: held.release }; };
    const first = await arrive(claimant), second = await arrive(other);
    try {
      first.release();
      assertLatePending(await first.answer, claimant.p.jobId);
      assertLateDelivery(await askToEnd(b, claimant.report), 'the first claim');
      // The waiting report holds its own order's lock; everything else must stay as it is.
      const trace = async () => { const seen = await traceOf(b, other.p); delete seen.files[ORDER_LOCKS]; return seen; }, before = await trace();
      second.release();
      assert.deepEqual(await second.answer, REFUSED, 'the second claim');
      assertNoTrace(before, await trace(), 'the second claim');
    } finally { second.release(); }
    assertKept(w);
    await assertRefused(b, other.p, [['the other order, asked again', other.report]]);
    assertLateDelivery(await ask(b, claimant.report), 'the first order, asked again');
    assertKept(w);
  });

  test(`two orders that report one payment, ${names}, and the seller restarts between the claims: the saved claim keeps it for one delivery`, async (t) => {
    const w = await sharedPayment(t, names), { b, orders: [claimant, other] } = w, { sellerKey } = b.native, { sign } = sellerKey;
    // The claim is saved, and the process stops before it signs the evidence.
    sellerKey.sign = (bytes) => { if (Buffer.from(bytes).toString('utf8').startsWith(ARTIFACT_SEPARATORS.SettlementEvidence)) throw new Error('TEST the process stops here'); return sign(bytes); };
    assert.deepEqual(await ask(b, claimant.report), REFUSED, 'claimed and not finished');
    sellerKey.sign = sign;
    assert.deepEqual([claimant, other].map(({ p }) => b.host.agent().durableSessionOf(p.jobId).settlementBound), [true, false]);
    await b.host.restart();
    await assertRefused(b, other.p, [['the other order after the restart', other.report]]);
    assertLateDelivery(await askToEnd(b, claimant.report), 'the claim goes on');
    await assertRefused(b, other.p, [['the other order after the delivery', other.report]]);
    assertKept(w);
  });
}

test('a late delivery with its evidence frees the ended order’s place for another buyer', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9, ownReader: true, maxJobs: 1 }), { b, p } = w;
  w.ended.add(p.jobId);
  w.minute(90);
  await w.cleanUp();
  assert.equal(placeOf(b, p.jobId).retired, 0);
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
  await b.host.restart();
  await w.cleanUp();
  assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 1, details: true });
  assert.notEqual((await w.purchaseAgain()).jobId, p.jobId);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
});

for (const [error, offset] of [['context_session_terminal', 1], ['context_job_closed', -1]]) {
  test(`a saved payment 409 ${error} permits one ask after the gap and a late report one millisecond ${offset > 0 ? 'after' : 'before'} approval ends`, async (t) => {
    const { b, p, minute, ended, cleanUp } = await committedPurchase(t, { ownReader: true, world: { paidHost: { stampedAt: (_kind, now) => now } } });
    minute(7);
    await b.handOff(p);
    minute(8);
    const txHash = b.buyerPays(p), signatures = b.signatures(), answers = [];
    const refuse = resignedAnswer(b, () => ({ error, message: error }), 409);
    const store = async (answer) => { const signed = await refuse(answer); answers.push(signed); return signed; };
    // The buyer verifies the transfer. Only the seller's in-flight report sees an inconclusive read.
    b.native.node.script.transferRead = (hash, record) => (hash === txHash && b.commandSends(PAYMENTS).length > answers.length ? null : record);
    b.changeNext(PAYMENTS, store);
    await p.call('reportWalletResult', { txHash });
    const [[first, { refusal }]] = entriesOn(b, p);
    assert.deepEqual(refusal, { status: 409, error, message: error });
    assert.equal(refusedWithoutResult('/dacs/v1/commitments', refusal), false);
    assert.equal(refusedWithoutResult(PAYMENTS, { ...refusal, status: 403 }), false);
    await b.restart();
    b.advanceBoth(REASK_GAP_MS - 1);
    await p.call('protocolRecheck');
    assert.equal(paymentHeaders(b).length, 1);
    b.advanceBoth(1);
    b.changeNext(PAYMENTS, store);
    await p.call('protocolRecheck');
    assert.equal(paymentHeaders(b).length, 2);
    assert.equal(entriesOn(b, p)[1][1].reaskOf, first);
    assert.equal(effectsOf(b, p).evidenceSigned, 0);
    b.native.node.script.transferRead = null;
    minute(9);
    ended.add(p.jobId);
    await cleanUp();
    assert.deepEqual(placeOf(b, p.jobId), { units: 'live', retired: 0, details: true });
    await b.restart();
    b.advanceBoth(protocolOf(b, p).sessionDelegation.payload.expiresAt + offset - b.now());
    b.changeNext(PAYMENTS, () => { b.changeNext(PAYMENTS, () => refuse(answers[0])); return refuse(answers[1]); });
    await recheckForReceipt(b, p);
    assertReceiptHeld(b, p);
    assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 0, details: true });
    assert.deepEqual(paymentHeaders(b).slice(2, 5).map((headers) => headers['x-dacs-replay-only']), ['1', '1', undefined]);
    assert.equal(entriesOn(b, p).length, 2);
    assert.equal(b.signatures(), signatures);
  });
}

const { reportLate } = await import('../src/dacs/late-payment.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { StaleProtocolCheck } = await import('../src/dacs/protocol-purchases.mjs');
const { SellerHttpsConnectorError } = await import('../src/dacs/seller-https-connector.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');

function commandReply(status, answer) {
  return { status, request: { listingPin: {} }, bodyBytes: Buffer.from(JSON.stringify({ request: {}, result: { answer } })) };
}

const ready = { status: 'delivery-ready', evidencePublication: 'held-readback-only' };
function afterReadyLookup(report, { delivery, remember = () => {} } = {}) {
  const payload = { jobId: 'job', txHash: 'ab'.repeat(32) }, requestId = 'report';
  const scope = { jobId: payload.jobId, buyer: 'buyer', seller: 'seller' };
  const bodyB64 = Buffer.from(JSON.stringify({ requestId, scope, body: { route: PAYMENTS, payload } })).toString('base64url');
  const entry = { ...scope, route: PAYMENTS, bodyB64, revision: 1, stage: 'pending' };
  const protocol = { delivery, sessionBegin: { scope }, sessionCommandCapability: { generation: 1 },
    delegatedCommandHandoffs: { [requestId]: entry }, sellerRequests: {} };
  const pipe = {
    holder: { get: () => ({ state: { protocol } }) }, failures: { send: send => send() },
    client: { command: async (options) => options.replayOnly
      ? commandReply(200, { delivery: ready, signedProjection: '{"hash":"test"}' }) : report(options) },
  };
  return reportLate(pipe, payload, 10_000, requestId, { now: () => 20_000, minimum: 1_000, remember, paymentOpen: () => true });
}

const unsigned = details => new OperationError('seller_command_answer_invalid', 'TEST', details);

function unsignedReport(status, text) {
  return createSellerSessionCommandClient({
    endpoint: 'https://seller.invalid', seller: 'seller', now: () => 20_000, assertNotStopped() {},
    admission: { binding: {}, currentLocal: () => ({}) },
    requestRecords: { start: (path, body) => ({ text: JSON.stringify(body) }) },
    connector: { send: async () => ({ status, headers: {}, body: Buffer.from(text) }) },
  }).command;
}
