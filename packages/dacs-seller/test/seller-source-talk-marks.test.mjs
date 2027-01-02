// Seller purchase source without negotiation readers: negotiated sessions stay held; fixed-price answers are unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { buyer, JOBS, PAYMENT_TX_REF, pin, seller, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

const { sellerRecordsPurchaseResolver } = await import('../src/devnet-demo/seller-purchase-source.mjs');
const jobId = JOBS[0], NOW = 1_800_000_000_000;

function order(pattern) {
  const agreement = { jobId, derivedFromPattern: pattern, listingRef: pin, terms: { price: { currency: 'DEM', amount: '2.3' } },
    parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] };
  return { agreement, session: { jobId, buyerBundle: { presentedBy: buyer }, agreementHash: contentHash(agreement) } };
}
async function answerFor(session) {
  const reads = { count: 0 };
  const answer = await sellerRecordsPurchaseResolver({ sessionOf: () => session, buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW,
    observePayment: (query) => { reads.count += 1; return { ...query, disposition: 'verified', paymentTxRef: PAYMENT_TX_REF }; } })(jobId);
  return { answer, reads: reads.count };
}

test('a session that names a price talk, or only a payment, stays held without the readers of a talk', async () => {
  const { agreement, session } = order('rfq'), payment = { txHash: 'a'.repeat(64) };
  const held = { jobId, seller: null, buyer: null, listingPin: null, sourceBinding: null, verifiedAgreementBinding: null,
    agreementHash: session.agreementHash, amountOs: null, paymentObserved: null, paymentTxRef: null, prePaymentOpen: null };
  for (const [name, marks] of Object.entries({
    agreement: { agreement }, draft: { proposal: { plan: { draft: agreement } } }, commitment: { commitment: { record: { pattern: 'rfq' } } },
    paid: { agreement, payment }, payment: { payment }, work: { paymentWork: {} }, evidence: { nativeEvidenceWork: {} },
    bound: { settlementBound: true }, credit: { settlementCredit: 'indeterminate' },
  })) assert.deepEqual(await answerFor({ ...session, ...marks }), { answer: held, reads: 0 }, name);
});

test('a fixed price without the readers of a talk keeps its answers, with and without a payment mark', async () => {
  const { agreement, session } = order('fixed-price'), { network, chainIdentity } = sourceBinding;
  const agreementSignedProjection = { content: { network, chainIdentity, data: ['storageProgram', { metadata: { networkBinding: sourceBinding } }] } };
  const projection = { jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
    agreementHash: session.agreementHash, amountOs: '2300000000', paymentObserved: false, paymentTxRef: null, prePaymentOpen: null };
  const marks = { payment: {}, paymentWork: {}, settlementBound: true, settlementCredit: 'indeterminate' };
  const draft = { ...session, proposal: { plan: { draft: agreement } }, agreementSignedProjection };
  for (const saved of [draft, { ...draft, ...marks }]) assert.deepEqual(await answerFor(saved), { answer: projection, reads: 0 });
  const committed = { ...session, agreement, commitment: { record: { pattern: 'fixed-price' } }, agreementSignedProjection };
  for (const saved of [committed, { ...committed, ...marks }]) {
    assert.deepEqual(await answerFor(saved), { answer: { ...projection, paymentObserved: true, paymentTxRef: PAYMENT_TX_REF }, reads: 1 });
  }
  // No record of this job.
  for (const saved of [undefined, null, { jobId, stage: 'proposed' }]) assert.deepEqual(await answerFor(saved), { answer: null, reads: 0 });
});
