// What a real seller host does with a payment report that arrives after the session ended: it takes the payment only when the chain shows
// that it was made for this order before the approval's end, and otherwise answers one refusal and changes nothing but
// the saved claim of a report it began to check and the operator's list of payments to check.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ARTIFACT_SEPARATORS } from '@kynesyslabs/dacs';
import { wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

const { altered, answerOf, ask, askToEnd, assertHeldText, assertLateDelivery, assertNoTrace, committedPurchase, effectsOf, loseReport, MINUTE, ONE_OF_EACH, paidReportLost, PAYMENTS, payloadOf, placeOf, protocolOf, recheck, recordPayment, REFUSED, savedReport,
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
const CLAIMS = 'transport/transport.sqlite:kit_payment_transactions', claimsIn = ({ files }) => JSON.parse(files[CLAIMS]);
const LATE = 'transport/transport.sqlite:kit_late_payment_reports', lateIn = ({ files }) => JSON.parse(files[LATE]);
const OTHER_ORDER = 'payment_belongs_to_another_order';
function lateRow(report, reason) {
  const { scope, delegation, body } = JSON.parse(report);
  return { jobId: scope.jobId, tx: body.payload.txHash, binding: wireOperationBinding({ ...scope, profile: delegation.payload.profile }), reason };
}
// Each refusal may add only the named claim, late row and review entry. An omitted late field requires no change to any late row.
async function assertRefused(b, p, cases) {
  const { jobId } = p, list = `seller/payments-to-check/${createHash('sha256').update(jobId).digest('hex')}.json`;
  const review = () => JSON.parse(readFileSync(join(b.host.native.dataDirectory, list), 'utf8'));
  const operationId = wireOperationId({ jobId, seller: b.native.sellerKey.claim, path: PAYMENTS });
  for (const [label, report, { claimed = false, listed = null, late } = {}, during = (act) => act()] of cases) {
    const before = await traceOf(b, p), payments = listed && before.files[list] ? review().payments : [], at = b.native.clock();
    const answer = await during(() => ask(b, report)), after = await traceOf(b, p), { txHash } = payloadOf(report);
    assert.deepEqual(answer, REFUSED, label);
    assertNoTrace(before, after, label, [...(claimed ? [CLAIMS] : []), ...(listed ? [list] : []), ...(late === undefined ? [] : [LATE])]);
    assert.deepEqual(lateIn(after), late === undefined ? lateIn(before) : [...lateIn(before), lateRow(report, late)], `${label}: the late reports`);
    assert.deepEqual(claimsIn(after), claimed ? [...claimsIn(before), { tx: txHash, jobId, operationId }] : claimsIn(before), `${label}: the claims`);
    if (listed) assert.deepEqual(review(), { jobId, payments: [...payments, { txHash, code: listed, firstSeenAt: at, lastSeenAt: at }] }, label);
  }
}

test('every refused late report changes only its expected records and the order\'s own payment is then delivered once', async (t) => {
  const block = { native: null }, stampedAt = (kind, now) => (kind === 'native' && block.native !== null ? block.native : now);
  const { b, p, txHash, minute } = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: { stampedAt } } }), own = savedReport(b), { script } = b.native.node;
  minute(31);
  const reads = (answer) => async (act) => { script.transferRead = answer; try { return await act(); } finally { script.transferRead = null; } };
  const { amountOs } = b.coordinates(p.id);
  // In a block of before the end, so that the payer, the amount or the recipient is what the seller refuses.
  block.native = protocolOf(b, p).transfer.includedAt;
  const foreign = transferFrom(b, p, testWallet(41)), larger = transferLike(b, p, { amountOs: String(BigInt(amountOs) + 1n) }), elsewhere = transferLike(b, p, { to: OTHER });
  block.native = Number.NaN;
  const timeless = transferLike(b, p);
  block.native = null;
  await assertRefused(b, p, [
    ['a payment of another buyer', withPayment(own, { txHash: foreign }), { claimed: true, late: null, listed: 'demos-transfer-party-or-identity-mismatch' }],
    ['a payment of another amount', withPayment(own, { txHash: larger }), { claimed: true, late: 'payment-amount-mismatch', listed: 'payment-amount-mismatch' }],
    ['a payment to another seller', withPayment(own, { txHash: elsewhere }), { claimed: true, late: 'demos-transfer-payee-mismatch' }],
    ['a payment in a block without a time', withPayment(own, { txHash: timeless }), { claimed: true, late: null }],
    ['a payment the chain does not know', withPayment(own, { txHash: 'ab'.repeat(32) }), { claimed: true, late: null }],
    ['a payment that failed on the chain', own, { claimed: true, late: null }, reads((_hash, record) => record && { ...record, status: 'failed' })],
    ['a node that does not answer', own, {}, reads(() => { throw new Error('TEST the node cannot be reached'); })],
    ['another payer', withPayment(own, { payerPayingKey: b.native.sellerKey.claim })],
    ['another job in the payment', withPayment(own, { jobId: '01J8N4YV7YVYQ4DB7M8T4C0099' })],
    ['a delegation with a later end', altered(own, ({ delegation }) => { delegation.payload.expiresAt += 60 * MINUTE; })],
  ]);
  // A chain read that ended after its report was given up claims nothing.
  const before = await traceOf(b, p);
  await assert.rejects(b.host.agent().submitLatePayment({ ...payloadOf(own), includedBefore: protocolOf(b, p).sessionDelegation.payload.expiresAt, claimable: () => false }), { code: 'late_payment_read_timeout' });
  assertNoTrace(before, await traceOf(b, p), 'a given-up read');
  const { transfers } = effectsOf(b, p);
  assertLateDelivery(await askToEnd(b, own));
  assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, transfers });
  assert.equal(b.host.agent().retainsPaymentClaim(p.jobId, { ...payloadOf(own), txHash }), true);
});

for (const mistake of ['another payer', 'a short hash']) test(`after a late report with ${mistake} and a restart the right payment delivers once`, async t => {
  const { b, p, txHash, minute } = await paidReportLost(t, { approved: 8, paid: 9 }), own = savedReport(b);
  const foreign = mistake === 'another payer';
  const wrong = withPayment(own, { txHash: foreign ? transferFrom(b, p, testWallet(41)) : txHash.slice(1) });
  minute(31);
  await assertRefused(b, p, [[mistake, wrong, foreign ? { claimed: true, late: null, listed: 'demos-transfer-party-or-identity-mismatch' } : {}]]);
  await b.host.restart();
  const pending = foreign ? [lateRow(wrong, null)] : [];
  assert.deepEqual(lateIn(await traceOf(b, p)), pending);
  assertLateDelivery(await askToEnd(b, own));
  assertLateDelivery(await askToEnd(b, own));
  assert.deepEqual(lateIn(await traceOf(b, p)), [...pending, lateRow(own, null)]);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assert.equal(b.host.counts.evidenceSignatures, 2);
});

test('a late payment already among eight unresolved hashes delivers once after a restart', async t => {
  const { b, p, txHash, minute } = await paidReportLost(t), own = savedReport(b), { script } = b.native.node;
  minute(31);
  const unknown = Array.from({ length: 7 }, (_, i) => withPayment(own, { txHash: String(i + 1).repeat(64) }));
  await assertRefused(b, p, unknown.map(report => ['unknown transfer', report, { claimed: true, late: null }]));
  let read = false;
  script.transferRead = (hash, record) => {
    if (hash !== txHash) return record;
    read = true;
    throw new Error('TEST the node cannot be reached for this payment');
  };
  try { await assertRefused(b, p, [['the right transfer is temporarily unavailable', own, { claimed: true, late: null }]]); }
  finally { script.transferRead = null; }
  assert.equal(read, true, 'the eighth report reached the payment read');
  await b.host.restart();
  const pending = [...unknown, own].map(report => lateRow(report, null));
  assert.deepEqual(lateIn(await traceOf(b, p)), pending);
  await assertRefused(b, p, [['a ninth hash', withPayment(own, { txHash: 'ff'.repeat(32) })]]);
  assertLateDelivery(await askToEnd(b, own));
  assertLateDelivery(await askToEnd(b, own));
  assert.deepEqual(lateIn(await traceOf(b, p)), pending);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assert.equal(b.host.counts.evidenceSignatures, 2);
});

for (const [host, session] of [['the approval\'s end', {}], ['24 hours', { sessionLifetimeMs: 24 * 60 * MINUTE }]]) for (const restart of [false, true]) test(`with a host that asks for a session until ${host}, a payment included one second before the approval ends is delivered ${restart ? 'after' : 'without'} a restart, one at the end or after it is refused, and a request cannot move the end`, async (t) => {
  const w = await committedPurchase(t, { world: { ...session, paidHost: { stampedAt: (_kind, now) => now } } }), { b, p } = w, end = protocolOf(b, p).sessionDelegation.payload.expiresAt;
  assert.equal(end, Date.parse(b.stored(p.id).terms.approvalExpiresAt), 'the wallet signed the approval\'s end');
  await loseReport(w, p, { approved: 20, paid: (end - w.start) / MINUTE - 1 / 60 });
  assert.equal(protocolOf(b, p).transfer.includedAt, end - 1000);
  const own = savedReport(b);
  b.advanceBoth(end - b.now());
  const atEnd = transferLike(b, p);
  b.advanceBoth(1000);
  const after = transferLike(b, p);
  w.minute(31);
  await assertRefused(b, p, [
    ['at the end', withPayment(own, { txHash: atEnd }), { claimed: true, late: null, listed: 'late_payment_after_end' }],
    ['one second after the end', withPayment(own, { txHash: after }), { claimed: true, late: null, listed: 'late_payment_after_end' }],
    ['after the end, with another end in the request', withPayment(own, { txHash: after, includedBefore: end + 60 * MINUTE })],
  ]);
  if (restart) await b.host.restart();
  assert.deepEqual(lateIn(await traceOf(b, p)), [atEnd, after].map(txHash => lateRow(withPayment(own, { txHash }), null)));
  assertLateDelivery(await askToEnd(b, withPayment(own, { includedBefore: 0 })), 'the request\'s own end is not read');
  assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, transfers: 3 });
});

for (const restart of [false, true]) test(`an in-time payment first reported late gets one signed payment evidence and one delivery${restart ? ' after a stop between binding and report save' : ''}`, async (t) => {
  const { b, p, minute } = await paidReportLost(t);
  const report = savedReport(b), order = protocolOf(b, p), includedBefore = order.sessionDelegation.payload.expiresAt;
  assert.ok(order.transfer.includedAt < includedBefore);
  minute(31);
  assert.ok(b.now() > includedBefore);
  if (restart) {
    // Interrupt only the report save. The settlement has its own transaction.
    const path = join(b.native.dataDirectory, 'seller', 'seller-state.sqlite');
    withDatabase(path, db => db.exec(`CREATE TRIGGER stop_report BEFORE UPDATE ON seller_jobs
      WHEN json_type(NEW.value, '$.payload.body.session.latePaymentReport') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'TEST stop before report save'); END`));
    try {
      await assert.rejects(b.host.agent().submitLatePayment({ ...payloadOf(report), includedBefore, claimable: () => true }), { code: 'late_payment_unproven' });
    } finally {
      withDatabase(path, db => db.exec('DROP TRIGGER stop_report'));
    }
    const session = b.host.agent().durableSessionOf(p.jobId);
    assert.equal(session.settlementBound, true);
    assert.equal(session.latePaymentReport, undefined);
    assert.equal(session.nativeEvidenceWork, undefined);
    assert.equal(b.host.counts.evidenceSignatures, 0);
    await b.host.restart();
  }
  assertLateDelivery(await askToEnd(b, report));
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assert.equal(b.host.counts.evidenceSignatures, 2, 'one payment signature and one delivery evidence signature');
});

test('work saved for a payment included after the end stays for a person, and once a person finished it the buyer reads the delivery', async (t) => {
  const block = { native: null }, w = await committedPurchase(t, { world: { paidHost: { stampedAt: (kind, now) => (kind === 'native' && block.native !== null ? block.native : now) } } }), { b, p } = w;
  block.native = protocolOf(b, p).sessionDelegation.payload.expiresAt;
  const { nodeAnswers, minute } = await recordPayment(w);
  minute(31);
  nodeAnswers();
  const own = savedReport(b);
  await assertRefused(b, p, [['saved work', own, { late: null }]]);
  await b.host.restart();
  await assertRefused(b, p, [['saved work after a restart', own]]);
  await recheck(b, p);
  assertHeldText(b, p, 'included after the end');
  // The seller's operator takes the payment through the seller's own entry, which has no such limit.
  const settled = await b.host.agent().submitPayment(payloadOf(own));
  assert.equal(settled.delivery.status, 'delivered');
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

test('a late report with another order\'s payment is refused, and that order keeps its credit and its one delivery', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p: first } = w, firstReport = savedReport(b);
  // The next order gets no Agreement to sign before the buyer acknowledged the open one.
  await assert.rejects(w.purchaseAgain(), (error) => { assert.deepEqual([error.code, error.details.openPaidOrders.map(({ operationId }) => operationId)], ['open_paid_order', [first.id]]); return true; });
  const second = await w.purchaseAgain({ earlier: first });
  await loseReport(w, second, { approved: 10, paid: 11 });
  const secondReport = savedReport(b), deliverables = () => [first, second].map((p) => effectsOf(b, p).deliverable);
  w.minute(41);
  assertLateDelivery(await askToEnd(b, firstReport), 'the first order');
  const foreign = withPayment(secondReport, { txHash: w.txHash }), before = await traceOf(b, second);
  await assertRefused(b, second, [['the first order\'s payment', foreign, { late: OTHER_ORDER }]]);
  const refused = await traceOf(b, second);
  await assert.rejects(b.host.agent().submitLatePayment({ ...payloadOf(foreign), includedBefore: protocolOf(b, second).sessionDelegation.payload.expiresAt, claimable: () => true }), { code: 'late_payment_other_order' });
  const after = await traceOf(b, second);
  assertNoTrace(refused, after, 'the direct agent call');
  assertNoTrace(before, after, 'the first order\'s payment', [LATE]);
  assert.deepEqual(lateIn(after), [...lateIn(before), lateRow(foreign, OTHER_ORDER)]);
  b.host.agent().assertSettlementCredit(first.jobId);
  assert.deepEqual(deliverables(), [1, 0]);
  assertLateDelivery(await askToEnd(b, firstReport), 'the first order, asked again');
  assertLateDelivery(await askToEnd(b, secondReport), 'the second order, with its own payment');
  assert.deepEqual([deliverables(), effectsOf(b, second).evidenceSent], [[1, 1], 2]);
});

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
  test(`two orders report one payment at once, ${names}, and only the other order's refusal changes after delivery`, async (t) => {
    // The real seconds a command waits for its payment do not end here, so each report is answered by its own work.
    const { setTimeout } = globalThis;
    t.mock.method(globalThis, 'setTimeout', (act, ms, ...rest) => (ms === PAYMENT_ANSWER_WAIT_MS ? setTimeout(act, 60 * MINUTE, ...rest).unref() : setTimeout(act, ms, ...rest)));
    const w = await sharedPayment(t, names, { hold: true }), { b, orders: [claimant, other] } = w;
    // Both reports have read the payment on the chain, and neither found it claimed.
    const arrive = async ({ report }) => { const held = w.hold(), answer = ask(b, report); await held.reached; return { answer, release: held.release }; };
    const first = await arrive(claimant), second = await arrive(other);
    try {
      first.release();
      assertLateDelivery(await first.answer, 'the first claim');
      // The waiting report holds its own order's lock; everything else must stay as it is.
      const trace = async () => { const seen = await traceOf(b, other.p); delete seen.files[ORDER_LOCKS]; return seen; }, before = await trace();
      second.release();
      assert.deepEqual(await second.answer, REFUSED, 'the second claim');
      const after = await trace();
      assertNoTrace(before, after, 'the second claim', [LATE]);
      assert.deepEqual(lateIn(before), [lateRow(claimant.report, null), lateRow(other.report, null)]);
      assert.deepEqual(lateIn(after), [lateRow(claimant.report, null), lateRow(other.report, OTHER_ORDER)]);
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
    await assertRefused(b, other.p, [['the other order after the restart', other.report, { late: OTHER_ORDER }]]);
    assertLateDelivery(await askToEnd(b, claimant.report), 'the claim goes on');
    await assertRefused(b, other.p, [['the other order after the delivery', other.report]]);
    assertKept(w);
  });
}

test('a prepared Deliverable goes out once with its own bytes after the seller verifies the payment again', async (t) => {
  // The host checks its open payments at startup. Take the file snapshot after it records the hold.
  let review;
  const onAgent = agent => {
    review = Promise.withResolvers();
    const record = agent.firstDiagnostic;
    agent.firstDiagnostic = (jobId, reason) => {
      const saved = record(jobId, reason);
      review.resolve(jobId);
      return saved;
    };
  };
  const w = await committedPurchase(t, { world: { sendControl: true, paidHost: { onAgent } } }), { b, p } = w, sent = () => b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Deliverable').map(({ hash }) => hash);
  w.minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const own = savedReport(b), kept = await b.withheldScope(p.jobId);
  assert.deepEqual([typeof kept?.hash, sent()], ['string', []], 'signed, kept and not sent');
  w.minute(31);
  await b.host.restart();
  assert.equal(await review.promise, p.jobId);
  const { script } = b.native.node;
  script.transferRead = () => null;
  try { await assertRefused(b, p, [['a withheld CREATE awaiting payment readback', own, { late: null }]]); }
  finally { script.transferRead = null; }
  assert.deepEqual(await b.withheldScope(p.jobId), kept);
  b.markKilledBeforeSend(p.jobId);
  const answer = await askToEnd(b, own);
  assert.deepEqual([answer.status, answerOf(answer).delivery?.status], [200, 'held'], 'sent, and read back by the next report');
  assert.deepEqual([sent(), await b.withheldScope(p.jobId)], [[kept.hash], null]);
  for (let turn = 0; turn < 2; turn++) assert.equal(answerOf(await askToEnd(b, own)).delivery.status, 'delivery-ready');
  assert.deepEqual(sent(), [kept.hash], 'sent once');
});

for (const state of ['none', 'ended']) test(`the default seller returns a verified late delivery's place and charges with payment state ${state}`, async t => {
  const w = await paidReportLost(t, { approved: 8, paid: 9, maxJobs: 1 }), { b, p, txHash } = w;
  const report = savedReport(b);
  const charges = () => withDatabase(transportPath(b.native.dataDirectory), db => {
    const { where, cutoff } = retainedReservationRead({ nonceWindowMs: DEFAULT_NONCE_WINDOW_MS, nowMs: b.native.clock() });
    return db.prepare('SELECT count(*) FROM kit_reservations WHERE jobId = ? AND ' + where).pluck().get(p.jobId, cutoff);
  });
  if (state === 'ended') {
    b.native.node.script.transferRead = (hash, record) => hash === txHash ? null : record;
    await askToEnd(b, report);
    b.native.node.script.transferRead = null;
  }
  w.minute(90);
  await w.cleanUp();
  assert.equal(b.native.wireState(p).state, state);
  assert.equal(placeOf(b, p.jobId).retired, 0);
  assert.ok(charges() > 0);
  assertLateDelivery(await askToEnd(b, report));
  assert.ok(b.host.agent().durableSessionOf(p.jobId).deliveryEvidenceWork.receipt);
  if (state === 'ended') await b.host.restart();
  await w.cleanUp();
  assert.equal(b.native.wireState(p).state, state);
  assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 1, details: true });
  assert.equal(charges(), 0);
  assertLateDelivery(await askToEnd(b, report));
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assert.equal(charges(), 0);
});

test('a Deliverable first signed after the order deadline continues from its withheld bytes after restart', async (t) => {
  const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9, world: { sendControl: true } });
  const report = savedReport(b);
  minute(90);
  b.approval.script.push('refuse');
  assert.deepEqual(await askToEnd(b, report), REFUSED);
  const kept = await b.withheldScope(p.jobId);
  assert.equal(typeof kept?.hash, 'string');
  assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
  await b.host.restart();
  assert.deepEqual(await b.withheldScope(p.jobId), kept);
  const sent = await askToEnd(b, report);
  assert.deepEqual([sent.status, answerOf(sent).delivery.status], [200, 'held']);
  assert.equal(await b.withheldScope(p.jobId), null);
  for (let turn = 0; turn < 2; turn++) assert.equal(answerOf(await askToEnd(b, report)).delivery.status, 'delivery-ready');
  assert.deepEqual(b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Deliverable').map(({ hash }) => hash), [kept.hash]);
  assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, deliveryEvidence: 0 });
  b.host.agent().assertSettlementCredit(p.jobId);
});

test('a first late reply awaiting delivery evidence starts a full pause when it arrives', async () => {
  const { reportLate, assertLatePaymentDue } = await import('../src/dacs/late-payment.mjs');
  const payload = { jobId: 'job', txHash: 'ab'.repeat(32) }, requestId = 'report';
  const scope = { jobId: payload.jobId, buyer: 'buyer', seller: 'seller' };
  const bodyB64 = Buffer.from(JSON.stringify({ requestId, scope, body: { route: PAYMENTS, payload } })).toString('base64url');
  const sentAt = 10_000, received = sentAt + REASK_GAP_MS + 1;
  const answer = { delivery: { status: 'delivery-ready', evidencePublication: 'held-readback-only' } };
  const p = { sessionBegin: { scope }, sessionCommandCapability: { generation: 1 }, delegatedCommandHandoffs: {}, sellerRequests: {} };
  let time = sentAt;
  const pipe = {
    holder: { get: () => ({ state: { protocol: p } }) }, failures: { send: send => send() },
    client: { command: async ({ late }) => {
      assert.equal(late, true);
      p.sellerRequests['session:report'] = { sentAt };
      time = received;
      return { status: 200, request: { listingPin: {} }, bodyBytes: Buffer.from(JSON.stringify({ request: {}, result: { answer } })) };
    } },
  };
  const result = await reportLate(pipe, payload, 10_000, null, {
    now: () => time, minimum: 1_000, remember: progress => { p.paymentProgress = progress; },
    admit: () => {
      p.delegatedCommandHandoffs[requestId] = { ...scope, route: PAYMENTS, bodyB64, revision: 1, stage: 'pending' };
      return requestId;
    },
  });
  assert.deepEqual(result, answer);
  assert.equal(p.delegatedCommandHandoffs[requestId].stage, 'pending');
  assert.deepEqual(p.paymentProgress, { requestId, received, pause: 5_000, lookup: false });
  const saved = structuredClone(p);
  assert.throws(() => assertLatePaymentDue(saved, payload, received + 4_999), { code: 'seller_command_answer_invalid' });
  assert.doesNotThrow(() => assertLatePaymentDue(saved, payload, received + 5_000));
});

test('a late delivery with its evidence frees the ended order’s place for another buyer', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9, ownReader: true, maxJobs: 1 }), { b, p } = w;
  w.ended.add(p.jobId);
  w.minute(90);
  await w.cleanUp();
  assert.equal(placeOf(b, p.jobId).retired, 0);
  await recheck(b, p);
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
    await recheck(b, p);
    // The seller's wait is real time. It can still be delivering when it answers, so ask again, at most 30 times.
    for (let asks = 0, wait; protocolOf(b, p).stage !== 'delivered' && (wait = protocolOf(b, p).paymentProgress?.pause) !== undefined; asks += 1) {
      assert.ok(asks < 30, `the seller still works after ${asks} asks, its last answer: ${b.relayed(PAYMENTS).at(-1).host.body}`);
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      b.advanceBoth(wait);
      await recheck(b, p);
    }
    assertReceiptHeld(b, p);
    assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 0, details: true });
    assert.deepEqual(paymentHeaders(b).slice(2, 5).map((headers) => headers['x-dacs-replay-only']), ['1', '1', undefined]);
    assert.equal(entriesOn(b, p).length, 2);
    assert.equal(b.signatures(), signatures);
  });
}

for (const late of [false, true]) {
  test(`a paid buyer rechecks held delivery evidence ${late ? 'after the session ends' : 'during the session'}`, async t => {
    let ready = false;
    const capabilities = built => {
      const anchor = built.artifactAnchor;
      return { ...built, artifactAnchor: { ...anchor, publish(input) {
        if (!ready && input.artifactKind === 'SettlementEvidence') throw new Error('TEST waiting for evidence publication');
        return anchor.publish(input);
      } } };
    };
    const { b, p, minute } = await committedPurchase(t, { world: { paidHost: { capabilities } } });
    minute(3);
    await b.handOff(p);
    const txHash = b.buyerPays(p);
    await p.call('reportWalletResult', { txHash });
    const first = entriesOn(b, p).at(-1)[1];
    assert.equal(first.answer.result.answer.delivery.evidencePublication, 'held-readback-only');
    assert.equal(protocolOf(b, p).stage, 'delivery-ready');
    assert.ok(protocolOf(b, p).delivery.evidenceHold);
    assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, deliveryEvidence: 0 });
    const signatures = b.signatures(), before = paymentHeaders(b).length;
    ready = true;
    minute(late ? 31 : 9);
    await recheck(b, p);
    assert.ok(paymentHeaders(b).length > before);
    assert.equal(payloadOf(savedReport(b)).txHash, txHash);
    assertReceiptHeld(b, p);
    assert.equal(b.signatures(), signatures);
    const complete = paymentHeaders(b).length;
    await recheck(b, p);
    assert.equal(paymentHeaders(b).length, complete);
    assertReceiptHeld(b, p);
  });
}

for (const late of [false, true]) {
  test(`held evidence keeps the saved report gap ${late ? 'after expiry' : 'in a live session'} across restarts`, async t => {
    let ready = false;
    const capabilities = built => ({ ...built, artifactAnchor: { ...built.artifactAnchor, publish(input) {
      if (!ready && input.artifactKind === 'SettlementEvidence') throw new Error('TEST awaiting publication');
      return built.artifactAnchor.publish(input);
    } } });
    // The live gap starts at the saved report send. Mining the seller's test blocks
    // must not advance the buyer's clock before we measure the last millisecond.
    const { b, p, minute } = await committedPurchase(t, { world: { ownClocks: !late, paidHost: { capabilities, stampedAt: (_kind, now) => now } } });
    minute(3);
    await b.handOff(p);
    const txHash = b.buyerPays(p);
    await p.call('reportWalletResult', { txHash });
    const [[first]] = entriesOn(b, p), signatures = b.signatures();
    if (late) {
      minute(31);
      await p.call('protocolRecheck');
    }
    for (let round = 0; round < 3; round++) {
      const sent = paymentHeaders(b).length, entries = entriesOn(b, p);
      assert.equal(entries[0][0], first);
      assert.ok(entries.length <= (late ? 1 : 2));
      assert.ok(protocolOf(b, p).delivery.evidenceHold);
      await b.restart();
      await p.call('protocolRecheck');
      b.advanceBoth(REASK_GAP_MS - 1);
      await p.call('protocolRecheck');
      assert.equal(paymentHeaders(b).length, sent);
      assert.deepEqual(entriesOn(b, p), entries);
      ready = round === 2;
      b.advanceBoth(1);
      await p.call('protocolRecheck');
      assert.ok(paymentHeaders(b).length > sent);
      assert.equal(payloadOf(savedReport(b)).txHash, txHash);
    }
    assertReceiptHeld(b, p);
    assert.equal(b.signatures(), signatures);
  });
}

test('a late buyer sees the host save error after a ready lookup and can recheck without paying again', async t => {
  let publish = false;
  const capabilities = built => ({ ...built, artifactAnchor: { ...built.artifactAnchor, publish(input) {
    if (!publish && input.artifactKind === 'SettlementEvidence') throw new Error('TEST awaiting publication');
    return built.artifactAnchor.publish(input);
  } } });
  const { b, p, minute } = await committedPurchase(t, { world: { paidHost: { capabilities } } });
  minute(3);
  await b.handOff(p);
  const txHash = b.buyerPays(p);
  b.gate(PAYMENTS, 'lose-answer');
  await p.call('reportWalletResult', { txHash });
  const held = { ...ONE_OF_EACH, deliveryEvidence: 0 };
  assert.deepEqual(effectsOf(b, p), held);
  assert.ok(!protocolOf(b, p).delivery);

  minute(31);
  const signatures = b.signatures(), before = paymentHeaders(b).length;
  const cause = Object.assign(new Error('TEST host refused the save'), { name: 'SellerHttpsConnectorError', causeCode: 'network' });
  b.failWrites(({ event }) => { if (event === 'protocol_payment_progress') throw cause; });
  try { await p.call('protocolRecheck'); } finally { b.failWrites(null); }
  assert.deepEqual(paymentHeaders(b).slice(before).map(headers => headers['x-dacs-replay-only']), ['1', undefined]);
  const lookup = b.relayed(PAYMENTS).at(-2).answer;
  assert.equal(JSON.parse(lookup.body).result.answer.delivery.evidencePublication, 'held-readback-only');
  assert.match(protocolOf(b, p).attempts.at(-1).reason, /TEST host refused the save/);
  assert.ok(!protocolOf(b, p).delivery);
  assert.deepEqual(effectsOf(b, p), held);

  publish = true;
  b.advanceBoth(REASK_GAP_MS);
  await recheck(b, p);
  assertReceiptHeld(b, p);
  assert.equal(payloadOf(savedReport(b)).txHash, txHash);
  assert.equal(b.signatures(), signatures);
});

test('a late lookup supplies the ready delivery for readback when the report is refused', async () => {
  const { reportLate } = await import('../src/dacs/late-payment.mjs');
  const payload = { jobId: 'job', txHash: 'ab'.repeat(32) }, requestId = 'report', calls = [];
  const scope = { jobId: payload.jobId, buyer: 'buyer', seller: 'seller' };
  const bodyB64 = Buffer.from(JSON.stringify({ requestId, scope, body: { route: PAYMENTS, payload } })).toString('base64url');
  const entry = { ...scope, route: PAYMENTS, bodyB64, revision: 1, stage: 'pending' };
  const protocol = { sessionBegin: { scope }, sessionCommandCapability: { generation: 1 },
    delegatedCommandHandoffs: { [requestId]: entry }, sellerRequests: {} };
  const delivery = { status: 'delivery-ready', evidencePublication: 'held-readback-only' };
  const pipe = {
    holder: { get: () => ({ state: { protocol } }) }, failures: { send: send => send() },
    client: { command: async ({ replayOnly }) => {
      calls.push(replayOnly ? 'lookup' : 'report');
      const answer = replayOnly ? { delivery, signedProjection: '{"hash":"test"}' } : { error: 'operation_uncertain', message: 'TEST' };
      return { status: replayOnly ? 200 : 503, request: { listingPin: {} }, bodyBytes: Buffer.from(JSON.stringify({ request: {}, result: { answer } })) };
    } },
  };
  const result = await reportLate(pipe, payload, 10_000, requestId, { now: () => 20_000, minimum: 1_000,
    paymentOpen: answer => answer.delivery.evidencePublication === 'held-readback-only' });
  assert.deepEqual(result, { delivery, signedProjection: { hash: 'test' } });
  assert.deepEqual(calls, ['lookup', 'report']);
  assert.equal(entry.stage, 'pending');
});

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

for (const [status, answer] of [
  [403, { error: 'session_scope_refused', message: 'TEST' }],
  [429, { error: 'rate_limited', message: 'TEST' }],
  [408, { error: 'peer_expired', message: 'TEST' }],
  [409, { error: 'peer_request_replayed', message: 'TEST' }],
  [503, { error: 'seller_stopped', message: 'TEST' }],
  [503, { error: 'seller_stopped', cause: 'explicit_resume_required', message: 'TEST' }],
  [409, { error: 'operation_uncertain', message: 'TEST' }],
]) test(`a late report after a ready lookup keeps the signed ${status} ${answer.error} decision${answer.cause ? ' requiring resume' : ''}`, async () => {
  await assert.rejects(afterReadyLookup(() => commandReply(status, answer)), { code: answer.error, details: { status } });
});

test('a late report after a ready lookup respects the host stop before transmission', async () => {
  const stop = createHostStop(() => true);
  await assert.rejects(afterReadyLookup(() => stop.assert()), { code: 'writes_stopped' });
});

const unsigned = details => new OperationError('seller_command_answer_invalid', 'TEST', details);
test('a host error named like a connector error reaches the caller after a ready lookup', async () => {
  const cause = Object.assign(new Error('TEST host refused the save'), { name: 'SellerHttpsConnectorError', causeCode: 'network' });
  await assert.rejects(afterReadyLookup(() => { throw unsigned({ unsignedStatus: 503, undecided: true }); },
    { remember: () => { throw cause; } }), error => error === cause);
});

test('a stale save of the late report pause reaches the caller after a ready lookup', async () => {
  const stale = new StaleProtocolCheck({});
  await assert.rejects(afterReadyLookup(() => { throw unsigned({ unsignedStatus: 503, undecided: true }); },
    { remember: () => { throw stale; } }), error => error === stale);
});

test('a late report with a verified delivery passes a lost response to the retained readback', async () => {
  const lost = new SellerHttpsConnectorError('response-body', 'network', 'TEST');
  await assert.rejects(afterReadyLookup(() => { throw lost; }, { delivery: { status: 'delivery-ready' } }), error => error === lost);
});

test('a ready lookup remains available after transport loss or an unsigned undecided answer', async () => {
  for (const error of [new SellerHttpsConnectorError('connect', 'network', 'TEST'),
    new SellerHttpsConnectorError('response-body', 'timeout', 'TEST'), new SellerHttpsConnectorError('tls', 'tls', 'TEST'),
    ...[500, 502, 504].map(unsignedStatus => unsigned({ unsignedStatus })), unsigned({ unsignedStatus: 503, undecided: true })]) {
    const found = await afterReadyLookup(() => { throw error; });
    assert.deepEqual(found.delivery, ready);
  }
});

function unsignedReport(status, text) {
  return createSellerSessionCommandClient({
    endpoint: 'https://seller.invalid', seller: 'seller', now: () => 20_000, assertNotStopped() {},
    admission: { binding: {}, currentLocal: () => ({}) },
    requestRecords: { start: (path, body) => ({ text: JSON.stringify(body) }) },
    connector: { send: async () => ({ status, headers: {}, body: Buffer.from(text) }) },
  }).command;
}

for (const [status, text] of [
  [REFUSED.status, REFUSED.text],
  [503, '<html>Service unavailable</html>'],
  [429, 'Too many requests'],
]) test(`a ready lookup remains available after an unsigned ${status} late report response`, async () => {
  const found = await afterReadyLookup(unsignedReport(status, text));
  assert.deepEqual(found.delivery, ready);
});

test('a late report with a verified delivery passes on an unsigned 408', async () => {
  await assert.rejects(afterReadyLookup(unsignedReport(REFUSED.status, REFUSED.text), { delivery: ready }),
    { code: 'seller_command_answer_invalid', details: { unsignedStatus: 408 } });
});

test('a late report keeps local and invalid answer errors after a ready lookup', async () => {
  for (const error of [stillUndecided(), unsigned({ unsignedStatus: 503, withheldLookup: true }),
    unsigned(), new OperationError('approval_withdrawn', 'TEST'), new OperationError('stored_request_mismatch', 'TEST'),
    Object.assign(new Error('TEST'), new SellerHttpsConnectorError('connect', 'network', 'TEST')),
    new OperationError('seller_session_retired', 'TEST'), new SellerHttpsConnectorError('response-body', 'oversized', 'TEST')]) {
    await assert.rejects(afterReadyLookup(() => { throw error; }), thrown => thrown === error);
  }
});
