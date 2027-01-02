import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalSellerSettlementId, contentHash } from '@kynesyslabs/dacs';
import { ORDINARY, paidOrder } from './helpers/fixed-start-matrix.mjs';

const { id, terms, transfer, now, database, finished } = paidOrder;
const RFQ = 'source-pinned-native-rfq', { jobId } = terms.protocol, seller = terms.seller.claim, agreementHash = 'a'.repeat(64);
const address = 'dacs4:deliverable:' + jobId, evidenceAddress = 'dacs4:evidence:' + jobId, evidenceHash = 'e'.repeat(64);
const ref = (locator, hash) => ({ anchor: { kind: 'storage-program', locator }, contentHash: hash });
const report = { jobId, agreementHash, producer: seller, settlementId: canonicalSellerSettlementId({ kind: 'demos', txHash: transfer.txHash }) };
const payloadHash = contentHash(report), fulfilmentId = 'one';
const evidence = { evidenceHash, evidencePublication: 'native-read-back', evidenceRef: ref(evidenceAddress, evidenceHash),
  evidenceReceipt: { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress: evidenceAddress,
    nativeAddress: 'storage', contentHash: evidenceHash, writer: seller, nonce: '1', state: 'finalized', observationDisposition: 'established',
    transactionRef: { kind: 'demos-storage-program', value: 'f'.repeat(64) }, blockRef: { id: 'b'.repeat(64), height: '101', timestamp: now } } };
const delivery = { status: 'delivered', report, payloadHash, fulfilmentId, deliverableRef: ref(address, payloadHash),
  anchorReceipt: { logicalAddress: address, contentHash: payloadHash, writer: seller }, ...evidence };
// A paid and delivered order. Only the listing and the saved kind differ between an ordinary one and one from a price talk.
const delivered = { stage: 'delivered', transfer, paymentEvidence: transfer, delivery, agreement: { hash: agreementHash, terms: { jobId, seller } },
  sellerAnswer: { delivery: { status: 'delivered', logicalAddress: address, contentHash: payloadHash, fulfilmentId, ...evidence } } };
const fixed = { ...delivered, listing: { pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } } } };
const talked = { ...delivered, listing: { pricing: { kind: 'negotiable' } } };
const held = { ...delivery, evidenceHold: { status: 'pending' } };
const undelivered = { stage: 'payment-evidenced', transfer, paymentEvidence: transfer };
// The seller's answer is missing, so nothing proves this delivery for a price talk.
const unproven = { ...talked, sellerAnswer: undefined };

const kind = substrate => ({ ...terms.protocol, substrate });
const withoutKind = { ...terms.protocol };
delete withoutKind.substrate;
// name, saved terms.protocol, saved state, baseline fixed-price answer, current answer.
// Recorded from the prior fixed-price implementation without price talks. Its answer for the other kinds is only shown.
const cases = [
  // Without a saved protocol there is no view of the order in baseline either.
  ['no saved protocol', undefined, fixed, false, false],
  ['no saved protocol, not delivered', undefined, { ...fixed, ...undelivered, delivery: undefined }, false, false],
  ['ordinary', kind(ORDINARY), fixed, true, true],
  ['ordinary, not delivered', kind(ORDINARY), { ...fixed, ...undelivered, delivery: undefined }, false, false],
  ['ordinary with a held receipt', kind(ORDINARY), { ...fixed, delivery: held }, false, false],
  ['price talk, delivered', kind(RFQ), talked, true, true],
  ['price talk, not delivered', kind(RFQ), { ...talked, ...undelivered, delivery: undefined }, false, false],
  ['price talk, delivery not proven', kind(RFQ), unproven, true, false],
  ['price talk, listing lost, delivery not proven', kind(RFQ), { ...unproven, listing: undefined }, true, false],
  ['unknown kind', kind('source-pinned-native'), fixed, true, false],
  ['kind missing', withoutKind, fixed, true, false],
  ['kind null', kind(null), fixed, true, false],
  ['kind a number', kind(1), fixed, true, false],
  ['kind a list with the ordinary text', kind([ORDINARY]), fixed, true, false],
];

for (const [name, protocol, state, phase1, expected] of cases) {
  test(`finished(): ${name} is ${expected ? 'finished' : 'not finished'}`, t => {
    const db = database();
    t.after(() => db.close());
    const saved = { ...terms, agreementHash, ...(protocol === undefined ? { protocol: undefined } : { protocol }) };
    const row = JSON.parse(JSON.stringify({ id, status: 'settled_verified', state: { protocol: state }, terms: saved }));
    const answer = finished(db, row, now);
    t.diagnostic(`answer=${answer} phase1=${phase1}`);
    assert.equal(answer, expected);
    // An ordinary order, and an order without a saved protocol, keep the baseline answer.
    if (protocol === undefined || protocol.substrate === ORDINARY) assert.equal(answer, phase1);
  });
}
