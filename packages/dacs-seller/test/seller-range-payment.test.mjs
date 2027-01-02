// The payment of a talked price at the real seller agent: its real stores and wallet journal over a scripted node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { NEXT } from './helpers/delivery-ready-seller.mjs';
import { rangeSeller, signedAgreement } from './helpers/range-paid-seller.mjs';

// Nothing of a payment was accepted: no evidence signed or sent, no payment work kept.
function untouched(w, jobId) {
  w.checkCreates();
  assert.equal(w.session(jobId).nativeEvidenceWork, undefined);
  assert.equal(w.agent.retainsPaymentWork(jobId), false);
}
const held = (answer, step) => {
  assert.equal(answer.status, 'indeterminate', JSON.stringify(answer));
  assert.equal(answer.reason, 'seller_native_evidence_not_started');
  assert.equal(answer.step, step);
  assert.equal(answer.cause, 'payment_readback_required');
};

// The saved talk cannot be read any more once the payment is proven.
const talkLost = w => Object.defineProperty(w.host, 'dealAbsent', { configurable: true, get: () => w.session().nativeEvidenceWork !== undefined });
// Holds the delivery alone: the payment is evidenced and no Deliverable is signed or sent.
async function deliveryHeld(w, claim, reason) {
  const answer = await w.agent.submitPayment(claim);
  assert.equal(answer.status, 'payment-evidenced', JSON.stringify(answer));
  assert.deepEqual(answer.delivery, { status: 'held', reason });
  w.checkCreates('SettlementEvidence');
}

test('the exact agreed amount is accepted once, with the same answer on a repeat and after a restart', async t => {
  const w = await rangeSeller(t), order = await w.order(), claim = w.pay(order);
  talkLost(w);
  await deliveryHeld(w, claim, 'range_agreement_unavailable');
  const answer = await w.agent.submitPayment(claim);
  const { nativeEvidenceWork: work } = w.session();
  assert.deepEqual(work.evidence.paymentAmount, { amount: '2.3', currency: 'DEM' });
  assert.equal(work.agreementHash, order.agreementHash);
  assert.equal(work.deliveryFirst, false);
  assert.ok(work.nativeReceipt);
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    const again = await w.agent.submitPayment(claim);
    assert.equal(again.status, 'payment-evidenced', JSON.stringify(again));
    assert.equal(again.evidenceHash, answer.evidenceHash);
    assert.deepEqual(again.anchorReceipt, answer.anchorReceipt);
    w.checkCreates('SettlementEvidence');
  }
  assert.ok(w.seen.verified > 0);
});

test('a stop between the saved proof and the evidence resumes to one evidence after a restart', async t => {
  const w = await rangeSeller(t), claim = w.pay(await w.order());
  let calls = 0;
  const { verifyCommitment } = w.host;
  // The two readings before the proof is saved succeed; from the next one on the commitment cannot be read.
  w.host.verifyCommitment = async session => { if (++calls > 2) throw new Error('TEST unreadable'); return verifyCommitment(session); };
  const first = await w.agent.submitPayment(claim);
  assert.equal(first.status, 'held', JSON.stringify(first));
  w.checkCreates();
  assert.equal(w.session().nativeEvidenceWork.anchorOutcome, 'not-sent');
  await w.restart();
  const stillHeld = await w.agent.submitPayment(claim);
  assert.equal(stillHeld.status, 'held');
  w.checkCreates();
  w.host.verifyCommitment = verifyCommitment;
  const answer = await w.agent.submitPayment(claim);
  assert.equal(answer.status, 'payment-evidenced', JSON.stringify(answer));
  w.checkCreates('SettlementEvidence', 'Deliverable');
});

test('more, less and the payment of another order are refused as for a fixed price', async t => {
  const w = await rangeSeller(t), order = await w.order();
  // The middle of the published range is not the agreed price either.
  for (const amountOs of ['2300000001', '2299999999', '2500000000']) {
    const answer = await w.agent.submitPayment(w.pay(order, amountOs));
    assert.deepEqual(answer, { status: 'rejected', reason: 'payment-amount-mismatch' });
    untouched(w);
  }
  const other = await w.order({ jobId: NEXT }), paid = w.pay(order);
  assert.equal((await w.agent.submitPayment(paid)).status, 'payment-evidenced');
  const answer = await w.agent.submitPayment({ ...paid, jobId: other.jobId });
  assert.equal(answer.status, 'rejected', JSON.stringify(answer));
  assert.equal(answer.reason, 'payment_belongs_to_another_order');
  assert.equal(w.session(NEXT).nativeEvidenceWork, undefined);
  w.checkCreates('SettlementEvidence', 'Deliverable');
});

test('every missing port and every other answer of a port is a refusal, and the payment stays claimable', async t => {
  const w = await rangeSeller(t), claim = w.pay(await w.order()), ports = { ...w.host };
  const answers = {
    liveBinding: [() => 'b'.repeat(64), () => undefined], boundAgreementHashOf: [() => null, () => 'e'.repeat(64)],
    readTalk: [async () => null, async id => ({ ...await ports.readTalk(id), closedAt: undefined }), async id => ({ ...await ports.readTalk(id), purchase: undefined })],
    readKill: [() => true, () => undefined],
    verifyCommitment: [async () => ({ valid: false }), async session => ({ ...await ports.verifyCommitment(session), chainIdentity: undefined }), async () => true],
  };
  for (const [name, others] of Object.entries(answers)) {
    for (const value of [undefined, () => { throw new Error('TEST'); }, ...others]) {
      w.host[name] = value;
      held(await w.agent.submitPayment(claim), 'commitment-readback');
      untouched(w);
    }
    w.host[name] = ports[name];
  }
  w.host.absent = true;
  held(await w.agent.submitPayment(claim), 'commitment-readback');
  delete w.host.absent;
  untouched(w);
  assert.equal((await w.agent.submitPayment(claim)).status, 'payment-evidenced');
  w.checkCreates('SettlementEvidence', 'Deliverable');
});

test('a KILL after the proof was started stops the signature', async t => {
  const w = await rangeSeller(t), claim = w.pay(await w.order());
  // KILL is read as set once the payment itself has been read from the node.
  w.host.readKill = () => w.node.counts.transactionReads > 0;
  held(await w.agent.submitPayment(claim), 'evidence-signing');
  untouched(w);
  w.host.readKill = () => false;
  assert.equal((await w.agent.submitPayment(claim)).status, 'payment-evidenced');
});

test('another, unsigned, unhashed or absent Agreement in the saved order holds the payment', async t => {
  const w = await rangeSeller(t), order = await w.order(), claim = w.pay(order);
  const saved = w.session(), { agreement } = saved;
  const cheaper = signedAgreement({ ...agreement, terms: { ...agreement.terms, price: { amount: '2.1', currency: 'DEM' } } });
  const cases = {
    other: session => { session.agreement = cheaper; },
    'other with its own hash': session => { session.agreement = cheaper; session.agreementHash = contentHash({ ...cheaper }); },
    hash: session => { delete session.agreementHash; },
    'one signature': session => { session.agreement.signatures.pop(); },
    'signature of another key': session => { session.agreement.signatures[0].value = agreement.signatures[1].value; },
  };
  for (const [name, edit] of Object.entries(cases)) {
    await w.change(order.jobId, edit);
    const answer = await w.agent.submitPayment(claim);
    assert.equal(answer.status, 'indeterminate', name);
    held(answer, 'commitment-readback');
    untouched(w);
    await w.change(order.jobId, session => { Object.assign(session, structuredClone({ agreement, agreementHash: saved.agreementHash })); });
  }
  await w.change(order.jobId, session => { delete session.agreement; });
  await assert.rejects(w.agent.submitPayment(claim), { code: 'not_committed' });
  untouched(w);
  await w.change(order.jobId, session => { session.agreement = structuredClone(agreement); });
  assert.equal((await w.agent.submitPayment(claim)).status, 'payment-evidenced');
  w.checkCreates('SettlementEvidence', 'Deliverable');
});

test('the paid order of a talk is delivered once, and the published report shows neither the talk nor the price', async t => {
  const w = await rangeSeller(t), order = await w.order(), claim = w.pay(order), deal = structuredClone(w.deals.get(order.jobId));
  const { contexts } = w.f, context = contexts.get(order.jobId);
  // The payment check needs the two identity bundles of the Agreement, so without the Vet context nothing is signed.
  contexts.set(order.jobId, { ...context, input: { ...context.input, seller: context.input.buyer } });
  const early = await w.agent.submitPayment(claim);
  assert.deepEqual([early.status, early.reason], ['indeterminate', 'agreement-talk-context-required'], JSON.stringify(early));
  untouched(w);
  assert.equal(w.session().demDeliveryContext, undefined);
  contexts.set(order.jobId, context);
  // Without the saved Agreement and with another one the delivery waits.
  talkLost(w);
  await deliveryHeld(w, claim, 'range_agreement_unavailable');
  delete w.host.dealAbsent;
  w.deals.set(order.jobId, { ...deal, agreement: signedAgreement({ ...deal.agreement, terms: { ...deal.agreement.terms, price: { amount: '2.1', currency: 'DEM' } } }) });
  await deliveryHeld(w, claim, 'range_agreement_unavailable');
  w.deals.set(order.jobId, deal);
  const answer = await w.agent.submitPayment(claim);
  assert.equal(answer.delivery.status, 'delivered', JSON.stringify(answer.delivery));
  const [, deliverable] = w.node.applied;
  assert.deepEqual(w.node.applied.slice(0, 2).map(row => row.artifactKind), ['SettlementEvidence', 'Deliverable']);
  const kinds = w.node.applied.length, report = JSON.stringify(JSON.parse(w.session().deliverySentReport.canonical));
  assert.ok(deliverable.hash);
  for (const secret of [deal.rfqSession.channelId, deal.rfqSession.lastMessageHash, ...deal.agreement.signatures.map(one => one.value), '"price"', '"amount"']) assert.equal(report.includes(secret), false, secret);
  await w.restart();
  const again = await w.agent.submitPayment(claim);
  assert.equal(again.delivery.fulfilmentId, answer.delivery.fulfilmentId);
  assert.equal(w.node.applied.length, kinds, 'nothing is sent twice');
});
