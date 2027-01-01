// A two-sided order delivers before it records the payment evidence. What its seller and its buyer say when the record at the place of
// that evidence was created by another transaction, when the node only has trouble, and when the saved delivery lost its receipt.
import { twoSidedHostSource as hostSource } from './helpers/two-sided-own-run.mjs';
import { approved, digestOf, policy } from '../../dacs-client/test/helpers/approved-policy.mjs';
import './helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { ONE_OF_EACH, PAYMENTS, answerOf, ask, committedPurchase, effectsOf, outcomeOf, paymentEnded, placeOf, protocolOf, recheckForReceipt, savedReport, viewOf } = await import('../../dacs-client/test/helpers/paid-access-world.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../../dacs-client/src/dacs/agreement-context-consumer.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../dacs-client/src/dacs/unpaid-closing.mjs');
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { savedPaymentOutcome } = await import('../src/dacs/seller-payment-dispatch.mjs');
const { orderKindOf } = await import('../src/dacs/seller-transport-reads.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { transportPath } = await import('./helpers/delegated-custody-fixture.mjs');
const { expiryWorld, lookUp } = await import('./helpers/payment-expiry-world.mjs');

const policyDigest = digestOf(policy);
approved.push(policyDigest);
const DELIVERED_ONLY = { ...ONE_OF_EACH, deliveryEvidence: 0 };

function savedKind(directory, jobId) {
  const db = new DatabaseSync(transportPath(directory), { readOnly: true });
  try { return orderKindOf({ db, get: (sql, ...values) => db.prepare(sql).get(...values), immediate: (read) => read() }, jobId); } finally { db.close(); }
}
// What the node answers for the records at `prefix`; it answers everything else as before.
const nodeAt = (native, prefix, answer) => {
  native.node.script.programRead = answer && ((record) => (record?.metadata.logicalAddress.startsWith(prefix) ? answer(record) : record));
};
const timeout = () => { throw new Error('TEST the node does not answer'); };
// The same place and content, with the full provenance of a transaction that this seller did not sign.
const FOREIGN_TX = 'f'.repeat(64);
const foreign = (record) => ({ ...record, createdByTx: FOREIGN_TX, interactionTxs: [FOREIGN_TX] });

/** A real two-sided purchase, paid and reported while the node gives `read` for its payment evidence. */
async function paidOrder(t, read, { loseAnswer = false } = {}) {
  const { b, p, minute } = await committedPurchase(t, { agreementContext: AGREEMENT_CONTEXT_SOURCE,
    world: { checked: policy, paidHost: { hostSource, nativeOptions: { vetMode: 'counterparty', policyDigest } } } });
  b.seedProtocol(p.id, { paymentRequest: NO_PAYMENT_REQUEST });
  await b.savedAsChecked(p);
  minute(3);
  await b.handOff(p);
  nodeAt(b.native, 'dacs4:payment:', read);
  const txHash = b.buyerPays(p);
  if (loseAnswer) b.gate(PAYMENTS, 'lose-answer');
  const reported = await outcomeOf(() => p.call('reportWalletResult', { txHash }));
  if (!loseAnswer) assert.equal(reported, 'answered');
  await paymentEnded(b, p);
  assert.equal(savedKind(b.host.native.dataDirectory, p.jobId), 'two-sided');
  assert.equal(b.stored(p.id).terms.protocol.partyCheck, 'two-sided');
  return { b, p };
}
const session = ({ b, p }) => b.host.agent().durableSessionOf(p.jobId);
// Everything signed or written for the order so far, on both sides, and its place at the seller.
const done = ({ b, p }) => ({ effects: effectsOf(b, p), evidenceSignatures: b.host.counts.evidenceSignatures,
  walletSignatures: b.native.counts.walletSignatures, resends: b.native.counts.resends, written: b.native.node.applied.length,
  anchorAttempts: session({ b, p }).nativeEvidenceWork.anchorAttempts, stage: session({ b, p }).stage, place: placeOf(b, p.jobId),
  buyer: [b.signatures(), b.approvalSignatures()] });
/** The buyer program checks again as soon as it may. */
async function buyerChecks({ b, p }) {
  b.advanceBoth(Math.max(0, (protocolOf(b, p).deliveredPending?.retryAt ?? 0) - b.now()));
  const result = await p.call('protocolRecheck');
  await paymentEnded(b, p);
  return result;
}
const NO_SECOND = /(do not|never) pay again|send no second payment/gi;
const PAY_MORE = /pay(ing|ment)? (it )?(again|once more)|(second|new|another|further) (payment|transfer)|pay (now|another)|(repeat|resend|retry) (the|this|your) (payment|transfer)/i;
function assertNeverPayAgain({ b, p }, result, label) {
  const view = viewOf(b, p);
  assert.notEqual(view.next.search(NO_SECOND), -1, `${label}: ${view.next}`);
  for (const shown of [view, result]) assert.doesNotMatch((JSON.stringify(shown) ?? '').replace(NO_SECOND, ''), PAY_MORE, label);
}
/** Every way to a wallet payment refuses this order, before and after the buyer program starts again. */
async function assertNoNewPayment(order, label) {
  const { b, p } = order, before = done(order);
  for (const start of ['running', 'started again']) {
    if (start === 'started again') b.restart();
    for (const method of ['prepareHandoff', 'approve', 'issueApprovalChallenge']) {
      assert.equal(await outcomeOf(() => p.call(method, { address: b.address })), 'invalid_state', `${label}, ${start}: ${method}`);
    }
    assertNeverPayAgain(order, null, `${label}, ${start}`);
  }
  assert.deepEqual(done(order), before, label);
  assert.equal(effectsOf(b, p).transfers, 1, label);
}
async function sellerAnswer({ b }) {
  const answer = await ask(b, savedReport(b));
  assert.equal(answer.status, 200, answer.text);
  return answerOf(answer);
}
const restartSeller = async ({ b }) => { await b.host.restart(); await b.host.agent().initialPaymentPass; };

test('payment evidence that another transaction created holds a delivered two-sided order across a seller restart', async (t) => {
  const order = await paidOrder(t, foreign), { b, p } = order;
  const work = session(order).nativeEvidenceWork, before = done(order);
  const differs = { status: 'held', reason: 'payment_evidence_differs', evidenceAddress: work.address, evidenceHash: work.intake.evidenceHash };
  assert.deepEqual(before.effects, DELIVERED_ONLY, 'the delivery is written and only the payment evidence was sent');
  assert.deepEqual([before.stage, work.evidenceDiffers, work.nativeReceipt], ['delivery-ready', true, undefined]);
  assert.deepEqual(await sellerAnswer(order), differs);

  await restartSeller(order);
  assert.equal(session(order).nativeEvidenceWork.evidenceDiffers, true, 'saved');
  assert.deepEqual(await sellerAnswer(order), differs, 'the same answer after the restart');
  assert.deepEqual(done(order), before, 'nothing signed or written, and the order is still held');

  const result = await buyerChecks(order), { stage, attempts, deliveredPending } = protocolOf(b, p), last = attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, stage, deliveredPending.evidenceDiffers, last.outcome, last.reason],
    ['settled_verified', 'delivered-evidence-pending', true, 'held', 'payment_evidence_differs']);
  assert.equal(viewOf(b, p).next, 'Delivered, evidence differs. The purchase remains open. Do not pay again.');
  assertNeverPayAgain(order, result, 'the delivery was shown before');
  await assertNoNewPayment(order, 'the delivery was shown before');
  assert.deepEqual(done(order), before, 'the buyer\'s checks change nothing either');
  assert.deepEqual(await sellerAnswer(order), differs);
});

test('a buyer whose first answer is that the payment evidence differs is not told to pay again', async (t) => {
  const order = await paidOrder(t, foreign, { loseAnswer: true }), { b, p } = order, before = done(order);
  assert.equal(protocolOf(b, p).deliveredPending, undefined, 'the buyer has seen no delivery');
  const result = await buyerChecks(order), { stage, attempts, nativeEvidence } = protocolOf(b, p), last = attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, stage, nativeEvidence, last.outcome, last.reason],
    ['settled_verified', 'native-payment-evidence-held', { status: 'held', reason: 'payment_evidence_differs' }, 'held', 'payment_evidence_differs']);
  t.diagnostic(`next: ${viewOf(b, p).next}`);
  assertNeverPayAgain(order, result, 'no delivery was shown');
  await assertNoNewPayment(order, 'no delivery was shown');
  assert.deepEqual(done(order), before);
});

for (const [name, read] of [['a timeout', timeout], ['a missing record', () => null]]) {
  test(`${name} of the node is never answered as evidence that differs, and the order completes afterwards`, async (t) => {
    const order = await paidOrder(t, read), { b, p } = order, before = done(order);
    const pending = async (label) => {
      const answer = await sellerAnswer(order);
      assert.deepEqual([answer.status, answer.reason], ['held', 'payment_evidence_pending'], label);
      assert.equal(session(order).nativeEvidenceWork.evidenceDiffers, undefined, label);
    };
    assert.deepEqual(before.effects, DELIVERED_ONLY);
    await pending('first');
    await restartSeller(order);
    await pending('after the restart');
    const result = await buyerChecks(order), { attempts, deliveredPending } = protocolOf(b, p);
    assert.deepEqual([attempts.at(-1).reason, deliveredPending.evidenceDiffers], ['payment_evidence_pending', false]);
    assertNeverPayAgain(order, result, name);
    await assertNoNewPayment(order, name);
    assert.deepEqual(done(order), before, 'nothing signed or written while the node has trouble');

    nodeAt(b.native, 'dacs4:payment:', null);
    await recheckForReceipt(b, p);
    assert.deepEqual([protocolOf(b, p).stage, effectsOf(b, p)], ['delivered', ONE_OF_EACH]);
    assert.equal(b.host.counts.evidenceSignatures, before.evidenceSignatures, 'the payment evidence was not signed again');
  });
}

// The delivery of an answer in either place that can carry one.
const deliveryOf = (answer) => answer?.delivery ?? answer?.deliveredEvidencePending?.delivery;
const read = (response) => ({ http: response.status, error: response.json.error, answer: response.json.result?.answer });
function assertNoEmptyReceipt(response, label) {
  const delivery = deliveryOf(read(response).answer);
  if (delivery) assert.ok(delivery.anchorReceipt, `${label}: the answer says ${delivery.status} without a receipt: ${response.text.slice(-1200)}`);
}
function assertHeldReadably(response, label) {
  const { http, error, answer } = read(response);
  assert.deepEqual([http, error, answer?.status], [200, undefined, 'held'], label);
  assert.match(answer.reason ?? '', /^[a-z][\w ,-]{7,}$/i, label);
}
// The lookup and the same report again are answered from the saved delivery. Without its receipt the seller cannot confirm it: exactly this refusal.
const ASKS_SAVED_DELIVERY = new Set(['lookup', 'the same report']);
function assertSourceUnavailable(response, label) {
  assert.deepEqual([response.status, response.json], [503, { error: 'seller_source_unavailable', message: 'seller_source_unavailable' }],`${label}: ${response.text.slice(-1200)}`);
  assert.equal(deliveryOf(read(response).answer), undefined, label);
}
// Where the order stands when its saved delivery loses its receipt: what the node withholds, and whether delivery evidence is asked for.
const PLACES = {
  'the payment evidence is not read back': { withheld: 'dacs4:payment:', control: 'payment_evidence_pending' },
  'the delivery evidence is not read back': { withheld: 'dacs4:evidence:', control: 'payment_evidence_pending' },
  'no delivery evidence is asked for': { withheld: null, control: undefined },
};
for (const [place, { withheld, control }] of Object.entries(PLACES)) {
  test(`a saved delivery without its receipt, while ${place}`, async (t) => {
    let integritySigner;
    const w = await expiryWorld(t, { hostSource, nativeOptions: { vetMode: 'counterparty', policyDigest: sha256Hex('TEST policy') }, capabilities: (built) => {
      ({ integritySigner } = built.signer);
      return withheld === null ? { ...built, deliveryEvidenceEnabled: false } : built;
    } });
    const { jobId } = w.s, directory = join(w.native.dataDirectory, 'seller'), untouched = `${w.native.dataDirectory}-untouched`;
    const state = () => ({ effects: w.effects(), evidenceSignatures: w.counts.evidenceSignatures, resends: w.native.counts.resends,
      written: w.native.node.applied.length, stage: w.agent().durableSessionOf(jobId).stage });
    if (withheld) nodeAt(w.native, withheld, timeout);
    const first = await w.pay('first');
    assertHeldReadably(first, 'the first answer');
    assertNoEmptyReceipt(first, 'the first answer');
    await w.restart();
    await w.agent().initialPaymentPass;
    assert.equal(savedKind(w.native.dataDirectory, jobId), 'two-sided');
    // The same questions after a restart with the state as it was saved: the receipt is there.
    const whole = read(await lookUp(w, 'first'));
    assert.deepEqual([whole.http, whole.answer.reason, deliveryOf(whole.answer).status], [200, control, 'delivery-ready']);
    assert.ok(deliveryOf(whole.answer).anchorReceipt);
    if (withheld === null) assert.ok(JSON.parse(savedPaymentOutcome(w.agent(), jobId).text).delivery.anchorReceipt, 'this order is answered through savedPaymentOutcome');
    const before = state();
    assert.equal(before.stage, 'delivery-ready');

    await w.native.host().close();
    t.after(() => rmSync(untouched, { recursive: true, force: true }));
    renameSync(directory, untouched);
    cpSync(untouched, directory, { recursive: true, preserveTimestamps: true });
    // Node 22.24 gives the copied folder the default mode. The seller only opens one that is closed to others.
    chmodSync(directory, 0o700);
    const store = await createSellerDurableState({ dir: directory, integritySigner, listingPin: listingPin(w.native.listing) });
    try {
      await store.withJob(jobId, (saved) => {
        assert.ok(saved.deliveryReady.anchorReceipt);
        delete saved.deliveryReady.anchorReceipt;
        store.saveSession(saved);
      });
    } finally { store.close(); }
    await w.restart();
    await w.agent().initialPaymentPass;
    assert.equal(w.agent().durableSessionOf(jobId).deliveryReady.anchorReceipt, undefined);

    const answers = { lookup: await lookUp(w, 'first'), 'the same report': await w.pay('first'), 'a new report': await w.pay('second'), 'the lookup of the new report': await lookUp(w, 'second') };
    for (const [label, response] of Object.entries(answers)) {
      const { http, error, answer } = read(response);
      t.diagnostic(`${label}: ${JSON.stringify({ http, error, status: answer?.status, reason: answer?.reason, delivery: deliveryOf(answer)?.status, receipt: Boolean(deliveryOf(answer)?.anchorReceipt) })}`);
    }
    await t.test('changes nothing on the chain and leaves the order unfinished', () => assert.deepEqual(state(), before));
    for (const [label, response] of Object.entries(answers)) {
      await t.test(`${label}: no delivery without its receipt`, () => assertNoEmptyReceipt(response, label));
      if (ASKS_SAVED_DELIVERY.has(label)) await t.test(`${label}: 503 seller_source_unavailable without an answer`, () => assertSourceUnavailable(response, label));
      else await t.test(`${label}: held with a readable reason`, () => assertHeldReadably(response, label));
    }
  });
}
