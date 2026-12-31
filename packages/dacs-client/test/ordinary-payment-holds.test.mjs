import assert from 'node:assert/strict';
import test from 'node:test';
import { heldPaymentEvidence } from '../src/dacs/dem-delivery-consumer.mjs';
import { paymentLaneRequest, bindIssuanceLane } from '../src/dacs/purchase-issuance.mjs';
import { needsPaidReadback, protocolStageHelp, agreementWriteLate } from '../src/dacs/protocol-purchases.mjs';
import { PAYMENT_UNCERTAIN_REASON } from '../src/dacs/purchase-display.mjs';
import { readFees } from '../src/wallet/paid-approval.mjs';
import { BUYER_RECORD_KIND } from '../src/wallet/buyer-record-create.mjs';
import { createDemDeliveryContext, resolveDemDeliveryBuyerContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { listingResultFields } from '../src/dacs/verification.mjs';
const order = (checked, protocol = {}) => ({
  terms: { protocol: checked ? { partyCheck: 'two-sided' } : {} }, state: { protocol },
});

test('a seller evidence hold defers chain readback only for a two-sided order without evidence', () => {
  for (const reason of ['payment_evidence_pending', 'payment_evidence_differs']) {
    const answer = { status: 'held', reason };
    assert.equal(heldPaymentEvidence(order(false), answer), false);
    assert.equal(heldPaymentEvidence(order(true), answer), true);
    assert.equal(heldPaymentEvidence(order(true, { paymentEvidence: {} }), answer), false);
  }
});

test('ordinary guard uses handoff status, two-sided guard also checks the live request', async () => {
  const ordinary = { ...order(false), status: 'payment_handoff' };
  const checked = { ...order(true), status: 'payment_handoff' };
  checked.terms.buyer = { wallet: 'buyer' };
  const held = { code: 'native_payment_lane_held' };
  assert.equal(paymentLaneRequest(ordinary), null);
  assert.throws(() => paymentLaneRequest(order(false)), held);
  await assert.rejects(paymentLaneRequest(checked, { get: () => null }), held);
  const coords = { payload: {} }, store = { get: () => coords };
  await assert.rejects(paymentLaneRequest(checked, store, { nativeTransferCancelled: () => true }), held);
  assert.equal(await paymentLaneRequest(checked, store, { nativeTransferCancelled: () => false }), coords);
  for (const row of [ordinary, checked]) {
    row.state.protocol.nativePaymentLaneIssued = true;
    assert.throws(() => paymentLaneRequest(row), { code: 'native_payment_already_issued' });
  }
});

test('a different or missing delegation revision needs no new ordinary read outside alpha2 recovery', () => {
  const binding = { profile: { revision: 'new' } };
  const p = { sessionBegin: { approvalSnapshot: { bindingDigest: 'old' } } };
  for (const revision of [undefined, 'old', 'new']) {
    if (revision) p.sessionDelegation = { payload: { profile: { revision } } };
    assert.equal(needsPaidReadback(order(false, p), binding), false);
    assert.equal(needsPaidReadback(order(true, p), binding), revision !== 'new');
  }
});

test('a custom ordinary transport can start without a payment lane writer', () => {
  const bind = checked => bindIssuanceLane({}, {}, {}, false, checked);
  assert.doesNotThrow(() => bind(false));
  assert.throws(() => bind(true), /requires a payment lane writer/);
});

test('an unmarked TP-1 approval with another chain keeps ordinary stage help', () => {
  const ordinary = { ...order(false, { stage: 'identity' }), status: 'awaiting_approval' };
  const expected = protocolStageHelp(ordinary);
  ordinary.terms.protocol.wireProfile = { revision: 'TP-1', chainIdentity: 'different' };
  assert.notEqual(expected, PAYMENT_UNCERTAIN_REASON);
  assert.equal(protocolStageHelp(ordinary), expected);
  ordinary.terms.protocol.partyCheck = 'two-sided';
  assert.equal(protocolStageHelp(ordinary), PAYMENT_UNCERTAIN_REASON);
});

test('ordinary write time uses the original comparison and still checks delegation expiry', () => {
  const ordinary = order(false);
  assert.equal(agreementWriteLate(ordinary, NaN), false);
  assert.equal(agreementWriteLate(order(true), NaN), true);
  ordinary.terms.protocol.sellerTransport = { delegation: true };
  assert.equal(agreementWriteLate(ordinary, NaN), true);
});

test('ordinary numeric fees reach the debit check, buyer record fees must be finite at read time', async () => {
  const fee = { networkFee: Infinity, rpcFee: 0 };
  const transport = { readRpc: async () => ({ result: 200, response: fee }) };
  const read = tx => readFees(transport, { copy: { params: [tx] } });
  assert.equal(await read({}), fee);
  await assert.rejects(read({ kind: BUYER_RECORD_KIND }), { code: 'upstream_unavailable' });
  fee.networkFee = '1';
  await assert.rejects(read({}), { code: 'upstream_unavailable' });
});

test('legacy party values keep the resolver answer, a damaged two-sided check remains held', async () => {
  const capability = createDemDeliveryContext({ authority: 'TEST-context-readback', resolveSeller: assert.fail,
    resolveBuyer: () => ({ disposition: 'rejected', reason: 'job closed' }) });
  const operation = { ...order(false), accountId: 'test', id: 'test' };
  const presentedBy = 'did:demos:agent:' + 'a'.repeat(64);
  Object.assign(operation.terms, { buyer: { wallet: '0x' + 'a'.repeat(64) }, seller: { claim: 'seller', payee: 'seller' },
    listing: { listingId: 'listing', version: 1, contentHash: 'b'.repeat(64) }, price: { currency: 'DEM' } });
  const read = () => resolveDemDeliveryBuyerContext(capability, { operation, listing: null, generatedAt: 1,
    buyerBundle: { bundleVersion: '1', presentedBy } });
  operation.terms.protocol = { jobId: 'job', partyCheck: 'old' };
  assert.equal((await read()).reason, 'job closed');
  operation.state.protocol.vet = {};
  assert.equal((await read()).disposition, 'indeterminate');
  operation.terms.protocol.partyCheck = 'two-sided';
  assert.equal((await read()).reason, 'job closed');
});

test('a failed anchor preserves ordinary Listing fields and only a two-sided recheck reports the reader reason', () => {
  const listing = { validity: { notAfter: 'later' } }, support = { price: { amountOs: '1' }, payee: 'seller' };
  const fields = query => listingResultFields(query, false, listing, support, { reason: 'listing-signature-invalid' });
  assert.deepEqual(fields({ purchaseId: 'old' }), { ...listing, ...support });
  assert.deepEqual(fields({ partyCheck: 'two-sided', purchaseId: 'new' }), {
    validity: null, price: null, payee: null, standardReaderReason: 'listing-signature-invalid',
  });
});
