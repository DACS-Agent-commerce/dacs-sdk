// The delivery-evidence gate (DACS-4 §9.6.1 DV-1, consumer side) is the only
// path from delivery-ready to delivered. Delivery evidence is signed by a test
// Ed25519 key generated here and checked by the real SDK
// verifySettlementEvidence; each clause of the gate is broken once and must
// hold the purchase at delivery-ready with the evidence rejected.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { canonicalSellerSettlementId, ARTIFACT_SEPARATORS, canonicalize, contentHash, sha256Hex, signComponentArtifact, verifySettlementEvidence } from '@kynesyslabs/dacs';
import { protocolView } from '../src/dacs/protocol-purchases.mjs';
import { answeredHandoffEntry, savedAnswer } from '../src/dacs/delegated-commands.mjs';
import { matchesPendingDelivery, readPendingDelivery, readDemDeliveryReady } from '../src/dacs/dem-delivery-consumer.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { pendingDeliveryPatch, deliveryIsFinal, paymentEvidenceAddress, deliverableAddress, deliveryEvidenceAddress, ed25519Deps, listingPin, SUPPORTED_PIPELINE } from '../src/dacs/purchase-protocol.mjs';
import { DEVNET_PURCHASED_REPORT_KIND } from '../src/devnet-demo/deliverable.mjs';

const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV', otherJobId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const keyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { claim: 'did:demos:agent:' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'), privateKey };
};
const sellerKey = keyPair(), otherKey = keyPair();
const seller = sellerKey.claim, buyer = 'did:demos:agent:' + 'b'.repeat(64);
const listing = { listingId: 'TEST-listing', listingVersion: 1, offering: { deliverable: { kind: 'storage-program', accessModel: 'public' } },
  pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'DEM' } },
  pipeline: SUPPORTED_PIPELINE.map((kind) => kind === 'pay-dem' ? { kind, parameters: { rail: 'demos-native:DEM' } } : { kind }) };
const agreement = { jobId, listingRef: listingPin(listing), parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
  terms: { price: { amount: '2.5', currency: 'DEM' }, payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: '0x' + 'a'.repeat(64) }], deadline: 1 } };
const report = { reportVersion: '1', kind: DEVNET_PURCHASED_REPORT_KIND, jobId, agreementHash: contentHash(agreement), listing: listingPin(listing), producer: seller,
  settlementId: 'TEST-settlement', title: 'TEST report', content: { mediaType: 'text/plain; charset=utf-8', text: 'TEST' } };
const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'TEST', logicalAddress: deliverableAddress(jobId), nativeAddress: 'stor-' + '0'.repeat(40),
  contentHash: contentHash(report), writer: seller, nonce: '1', state: 'finalized', observationDisposition: 'established', transactionRef: { kind: 'demos-storage-program', value: '1'.repeat(64) },
  blockRef: { id: 'c'.repeat(64), height: '1', timestamp: 1 } };

// Seller-signed delivery evidence, built as seller-agent.mjs builds it.
async function signedEvidence({ key = sellerKey, ...change } = {}) {
  const unsigned = { evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success', deliverableContentHash: sha256Hex(canonicalize(report)),
    deliverableAnchor: { kind: 'storage-program', locator: deliverableAddress(jobId) }, observedAt: 2, ...change };
  return signComponentArtifact(unsigned, ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: key.claim, sign: (bytes) => new Uint8Array(sign(null, Buffer.from(bytes), key.privateKey)) });
}

function check(evidence, { writer = seller, evidenceHash = contentHash(evidence) } = {}) {
  const answer = { settlementId: 'TEST-settlement', delivery: { status: 'delivery-ready', logicalAddress: deliverableAddress(jobId), contentHash: contentHash(report), evidenceHash,
    fulfilmentId: 'TEST-fulfilment', anchorReceipt: receipt } };
  const unused = async () => { throw new Error('not used'); };
  const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-dv1', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused });
  const chainReadback = {
    readDeliverable: async () => ({ status: 'present', artifact: structuredClone(report), receipt: structuredClone(receipt), signedProjection: {} }),
    readDeliveryEvidence: async () => ({ status: 'present', artifact: structuredClone(evidence), receipt: { ...structuredClone(receipt), logicalAddress: deliveryEvidenceAddress(jobId), contentHash: contentHash(evidence), writer }, signedProjection: {} }),
  };
  return readDemDeliveryReady({ anchors: null, nativeDemDelivery, agreement, listing, seller, answer, chainReadback });
}

// The SDK verdict on each broken record, given the gate's own context. Where
// it is `pass`, only the client's clause stands between the record and delivered.
const sdkVerdict = async (evidence) => (await verifySettlementEvidence(evidence, { orchestrator: seller, agreement: { amount: '2.5', currency: 'DEM' },
  attestationRef: { anchor: { kind: 'storage-program', locator: deliveryEvidenceAddress(jobId) }, contentHash: contentHash(evidence) }, result: { ok: true },
  expectedAnchorLocator: deliverableAddress(jobId) }, ed25519Deps)).decision;

const broken = [
  ['deliverableContentHash binds other bytes', 'pass', async () => [await signedEvidence({ deliverableContentHash: sha256Hex(canonicalize({ ...report, title: 'TEST other report' })) })]],
  ['evidence receipt writer is not the seller', 'pass', async () => [await signedEvidence(), { writer: buyer }]],
  ['evidence names another jobId', 'pass', async () => [await signedEvidence({ jobId: otherJobId })]],
  ['evidence hash differs from the seller pointer', 'pass', async () => [await signedEvidence(), { evidenceHash: 'e'.repeat(64) }]],
  ['evidence outcome is not success', 'fail', async () => [await signedEvidence({ outcome: 'failure' })]],
  ['evidence phase is not deliver-storage-program', 'error', async () => [await signedEvidence({ phase: 'pay-dem' })]],
  ['evidence is signed by another key (SDK verifier fails)', 'fail', async () => {
    const forged = await signedEvidence({ key: otherKey });
    return [{ ...forged, signature: { ...forged.signature, signer: seller } }];
  }],
];

function pendingWorld(changeReport = {}) {
  const txHash = 'f'.repeat(64), settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
  const goods = { ...report, settlementId, ...changeReport }, logicalAddress = deliverableAddress(jobId);
  const anchorReceipt = { ...receipt, contentHash: contentHash(goods) };
  const signed = { hash: '1'.repeat(64), content: { z: 1, a: 2 }, signature: { data: 'test' } };
  const delivery = { status: 'delivery-ready', logicalAddress, contentHash: contentHash(goods), anchorReceipt,
    fulfilmentId: 'one', evidenceHash: 'b'.repeat(64) };
  const answer = { status: 'held', reason: 'payment_evidence_pending', evidenceAddress: paymentEvidenceAddress(jobId, 'demos-native:DEM', 2),
    evidenceHash: 'a'.repeat(64), deliveredEvidencePending: { settlementId, delivery }, publicSignedCreates: { [logicalAddress]: signed } };
  const unused = () => assert.fail('only chain readback is used');
  const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-delivery', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused });
  const reads = [];
  const chainReadback = { readDeliverable: async (input) => {
    reads.push(input);
    return { status: 'present', artifact: goods, receipt: anchorReceipt, signedProjection: signed };
  }, readDeliveryEvidence: async () => ({ status: 'absent' }) };
  const read = (patch) => readPendingDelivery({ txHash, agreement, listing, seller, nativeDemDelivery, chainReadback, answer: { ...answer, ...patch } });
  return { answer, read, reads, settlementId, signed, logicalAddress };
}

test('the buyer checks the settlement from its transfer, the evidence address and the signed delivery', async () => {
  const w = pendingWorld(), { answer } = w;
  for (const patch of [{ reason: 'payment_in_progress' }, { publicSignedCreates: undefined }, { evidenceAddress: 'another' },
    { signedProjection: {} }, { deliveredEvidencePending: { ...answer.deliveredEvidencePending, settlementId: 'another' } }]) {
    assert.equal(await w.read(patch), null);
  }
  assert.equal(w.reads.length, 0);
  assert.equal(await pendingWorld({ settlementId: 'another' }).read(), null);
  const pending = await w.read();
  assert.equal(pending.delivery.report.settlementId, w.settlementId);
  assert.equal(pending.signedCreateText, JSON.stringify(w.signed));
  assert.equal(w.reads[0].signedProjection, w.signed);
});

test('checked goods survive a restart and repeated holds without a final receipt', async () => {
  const w = pendingWorld(), goods = await w.read();
  let time = 0, pending = goods;
  for (const delay of [5000, 10000, 20000, 40000, 60000, 60000]) {
    const protocol = JSON.parse(JSON.stringify(pendingDeliveryPatch(pending, time, time >= 75000)));
    assert.equal(protocol.stage, 'delivered-evidence-pending');
    assert.equal(deliveryIsFinal(protocol), false);
    assert.deepEqual([protocol.sellerAnswer, protocol.paymentEvidence, protocol.delivery], [undefined, undefined, undefined]);
    const view = protocolView({ status: 'settled_verified', terms: { protocol: { jobId } }, state: { protocol } });
    assert.equal(view.delivery, null);
    assert.equal(view.layers.dacsPurchase, 'not-evidenced');
    assert.deepEqual(view.deliveredPending.delivery.report, goods.delivery.report);
    assert.equal(view.deliveredPending.retryAt, time + delay);
    assert.match(view.next, time >= 75000 ? /Delivered, evidence differs/ : /being written/);
    pending = protocol.deliveredPending;
    time += delay;
  }
});

test('two-sided guidance distinguishes a checked report from final payment evidence', async () => {
  const goods = await pendingWorld().read();
  const view = protocol => protocolView({ status: 'settled_verified', terms: { protocol: { jobId, partyCheck: 'two-sided' } }, state: { protocol } });
  let pending = goods;
  for (const differs of [false, true, false]) {
    const protocol = JSON.parse(JSON.stringify(pendingDeliveryPatch(pending, 0, differs)));
    const result = view(protocol);
    assert.match(result.next, differs || pending.evidenceDiffers ? /Delivered, evidence differs/ : /payment record is pending/);
    assert.match(result.next, /Do not pay again/);
    assert.deepEqual([result.delivery, result.paymentEvidence, result.layers.dacsPurchase], [null, null, 'not-evidenced']);
    pending = protocol.deliveredPending;
  }
  for (const deliveredPending of [undefined, { ...pending, settlementId: 'another' }]) {
    assert.doesNotMatch(view({ stage: 'delivered-evidence-pending', deliveredPending }).next, /Delivered|evidence differs/);
  }
});

test('final readback must match the announced payment evidence and the saved delivery', async () => {
  const w = pendingWorld(), pending = await w.read();
  const answer = { ...w.answer, ...w.answer.deliveredEvidencePending, status: 'payment-evidenced' };
  const ref = { anchor: { locator: w.answer.evidenceAddress }, contentHash: w.answer.evidenceHash };
  const check = (payment, delivery) => matchesPendingDelivery(pending, answer, { ref: { ...ref, ...payment } }, { ...pending.delivery, ...delivery });
  assert.equal(check(), true);
  assert.equal(matchesPendingDelivery(pending, { ...answer, settlementId: 'another' }, { ref }, pending.delivery), false);
  assert.equal(check({ contentHash: 'another' }), false);
  assert.equal(check({}, { fulfilmentId: 'another' }), false);
  assert.equal(check({}, { report: { ...pending.delivery.report, title: 'another' } }), false);
  assert.equal(check({}, { anchorReceipt: { ...pending.delivery.anchorReceipt, nonce: '2' } }), false);
});

test('a delegated held answer keeps the signed bytes at the top level across restart', async () => {
  const w = pendingWorld(), answer = { ...w.answer, publicSignedCreates: { [w.logicalAddress]: JSON.stringify(w.signed) } };
  const body = Buffer.from(canonicalize({ request: {}, result: { answer } }));
  const entry = answeredHandoffEntry({ route: '/dacs/v1/payments' }, { listingPin: {} }, body, 200);
  const saved = savedAnswer(JSON.parse(JSON.stringify(entry)));
  assert.equal(saved.status, 'held');
  assert.equal(saved.delivery, undefined);
  assert.equal(saved.signedProjection, undefined);
  assert.equal((await w.read(saved)).signedCreateText, JSON.stringify(w.signed));
});

test('checked pending goods count as delivered service alone in both views', async () => {
  const protocol = pendingDeliveryPatch(await pendingWorld().read(), 0, false);
  for (const terms of [{ jobId }, { jobId, partyCheck: 'two-sided' }]) {
    const view = protocolView({ status: 'settled_verified', terms: { protocol: terms }, state: { protocol } });
    assert.equal(view.layers.service, 'test-report-delivered-and-verified');
    assert.equal(view.layers.dacsPurchase, 'not-evidenced');
    assert.equal(view.delivery, null);
    const mismatched = { ...protocol, deliveredPending: { ...protocol.deliveredPending, settlementId: 'another' } };
    assert.equal(protocolView({ status: 'settled_verified', terms: { protocol: terms }, state: { protocol: mismatched } }).layers.service, 'not-confirmed');
    assert.equal(deliveryIsFinal(protocol), false);
  }
});
