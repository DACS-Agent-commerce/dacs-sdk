import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, contentHash, isSellerFulfilmentHandoff, isValidSellerReceiptClaim,
  sellerFulfilmentAuditSourceHash, sellerFulfilmentCandidateHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { deliveryEvidenceAddress } from '../../../dacs-seller/src/dacs/purchase-protocol.mjs';
import { buyer, fixtureRecord, seller } from '../../../dacs-seller/test/helpers/protocol-fixture.mjs';

const hash = input => sha256Hex(canonicalize(input));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));

function handoff({ jobId, settlementId, observedAt, evidenceHash, authorization }) {
  const { agreementHash, commitment, listingRef, railId, railRegistryVersion, evidenceInput } = authorization;
  const phase = 'deliver-storage-program', payload = { example: true };
  const artifact = { kind: phase, cleartextPayload: payload, anchoredValue: payload, access: { model: 'public' } };
  const candidate = { status: 'prepared', validatedAt: observedAt, artifactHash: hash(artifact), delivery: { artifact } };
  const pipeline = [{ kind: 'negotiate-fixed-price' }, { kind: 'pay-dem', parameters: { rail: railId } }, { kind: phase }];
  const ref = (locator, contentHash) => ({ anchor: { kind: 'storage-program', locator }, contentHash });
  const payment = ref('dacs4:payment:' + jobId + ':1', evidenceHash);
  const parties = ['buyer', 'seller', 'orchestrator'].map(role => {
    const primaryClaim = role === 'buyer' ? buyer.claim : seller.claim;
    return { role, primaryClaim, bundleHash: sha256Hex(primaryClaim) };
  });
  const phaseResults = pipeline.slice(0, 2).map((step, index) => ({
    index, step, invokedAt: observedAt - 1 + index, contextDelta: {},
    result: { ok: true, contextDelta: {}, ...(index ? { txRefs: evidenceInput.paymentTxRefs, attestationRef: payment } : {}) },
  }));
  const auditSource = { sourceVersion: '1', provenanceProfile: 'dacs-sdk-operational-v1',
    session: { recordVersion: '1', jobId, state: 'settle-pending', listingRef, parties, pipeline, phaseResults,
      startedAt: observedAt - 2, lastUpdatedAt: observedAt, recipeRegistryVersion: 1, railRegistryVersion },
    artifacts: { agreementCommitment: ref(commitment.ref, commitment.contentHash), vetRecords: [], vetRequirements: [], settlementEvidence: [payment] } };
  const binding = { jobId, agreementHash, agreementRef: 'agreement:' + jobId, commitmentRef: commitment.ref,
    fulfilmentId: 'fulfilment:' + jobId + ':2', authorizationHash: hash(authorization), deliveryInvokedAt: observedAt,
    logicalAddress: 'dacs4:deliverable:' + jobId, deliverableSpecHash: hash(payload), phase, paymentPhaseIndex: 1,
    deliveryPhaseIndex: 2, auditSourceHash: sellerFulfilmentAuditSourceHash(auditSource) };
  return { ...binding, handoffVersion: '2', settlementId, paymentEvidenceHash: evidenceHash, agreementViewHash: agreementHash,
    validationFloorAt: observedAt, evidenceAuthority: { primaryClaim: seller.claim, algorithm: 'ed25519' }, candidate, auditSource,
    auditSourceCommitment: { ...binding, commitmentVersion: '1', candidateHash: sellerFulfilmentCandidateHash(candidate),
      signature: { algorithm: 'ed25519', signer: seller.claim, value: Buffer.from('TEST').toString('base64url') } } };
}

/** @param {{ publish?: (outcome: { status: number, text: string }) => void, txHash?: string }} [options] */
export function finish(root, durable, jobId, agreementSignatureKey, step = 'finish', part, options = {}) {
  const { publish, txHash = hash({ jobId }) } = options;
  const value = durable.signature(agreementSignatureKey).value;
  assert.ok(value);
  const signed = name => {
    if (part !== name && !publish) return {};
    const bytes = Buffer.from([name, jobId].join('-'));
    const signature = durable.signOnce('signature:' + sha256Hex(bytes), bytes, seller.signBytes);
    return { signature: { algorithm: 'ed25519', signer: seller.claim, value: signature.toString('base64url') } };
  };
  const sellerContribution = { signature: { algorithm: 'ed25519', signer: seller.claim, value } };
  const agreement = { jobId, sellerContribution }, record = { jobId, agreementHash: contentHash(agreement), ...signed('commitment') };
  const observedAt = 5000, phaseIndex = 1, settlementId = 'demos:' + txHash;
  const evidenceInput = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt,
    paymentTxRefs: [{ kind: 'demos', txHash, blockNumber: 1 }], paymentAmount: { amount: '1', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: observedAt } };
  const evidenceHash = hash(evidenceInput), permitId = 'TEST-permit', address = 'TEST-payment-' + jobId;
  const authorization = { jobId, phaseIndex, agreementHash: contentHash(agreement), settlementId, evidenceHash, evidenceInput,
    listingRef: { listingId: 'TEST', version: 1, contentHash: hash({ test: 'listing' }) }, railId: 'demos-native:DEM', railRegistryVersion: 7,
    commitment: { ref: 'dacs3:commitment:' + jobId, contentHash: contentHash(record), finalizedAt: 0, signer: seller.claim },
    settlementIdentity: { kind: 'demos', txHash, blockNumber: 1, includedAt: observedAt }, payoutBindingTier: 1 };
  const claim = { settlementId, jobId, phaseIndex, observedAt, evidenceHash, authorization };
  const consumed = { permitId, claim, handoff: handoff(claim) };
  Object.assign(consumed.handoff.auditSourceCommitment, signed('handoff'));
  assert.ok(isValidSellerReceiptClaim(claim));
  assert.ok(isSellerFulfilmentHandoff(consumed.handoff));
  const bound = durable.bindSettlement(settlementId, jobId, claim);
  if (publish) assert.equal(bound, true);
  if (step === 'bound') process.kill(process.pid, 'SIGKILL');
  const session = { jobId, agreement, agreementSignatureKey, sellerContribution, commitment: { record },
    nativeEvidenceWork: { address, txHash, agreementHash: contentHash(agreement), commitmentHash: contentHash(record),
      deliveryFirst: false, deliveryEvidenceRequired: step === 'delivered',
      intake: { ...authorization, permitId, disposition: 'verified', fulfilment: 'claim', reason: 'payment-verified' } } };
  if (part === 'payment') session.nativeEvidenceWork.evidence = signed(part);
  if (step === 'paid') return durable.saveSession({ ...session, stage: 'native-payment-evidence-held' });
  const id = sha256Hex('dacs-seller-receipt-record:v1:' + settlementId);
  const receipts = join(root, 'seller/sdk-receipts'), wire = join(root, 'wire-journal');
  mkdirSync(receipts, { recursive: true });
  write(join(receipts, 'seller-receipts.initialized'), { markerVersion: 1, stateFile: 'seller-receipts.json' });
  write(join(receipts, 'seller-receipts.json'), { storeVersion: 1, records: { [id]: { selected: claim, consumed } },
    permits: { [sha256Hex('dacs-seller-receipt-permit:v1:' + permitId)]: id } });
  const status = step === 'finish' ? 'delivery-ready' : 'delivered';
  const delivery = { status, fulfilmentId: consumed.handoff.fulfilmentId, contentHash: hash({ delivered: jobId }) };
  const answer = { status: 'payment-evidenced', settlementId, evidenceAddress: address, evidenceHash, delivery };
  if (publish || options.recordPayment) {
    const nativeReceipt = fixtureRecord(address, evidenceInput, seller, evidenceHash).receipt;
    Object.assign(session.nativeEvidenceWork, { deliveryEvidenceRecord: 1, nativeReceipt });
  }
  if (!publish) {
    mkdirSync(wire);
    const outcome = { status: 200, textBytes: Buffer.from(JSON.stringify(answer)).toString('base64url') };
    const operationId = wireOperationId({ seller: seller.claim, jobId, path: DACS_SELLER_HTTP_PATHS.payments });
    for (const suffix of ['-0', '-0.end', '.done']) write(join(wire, 'o-' + operationId + suffix), { operationId, outcome, attempt: 0 });
  }
  session.deliveryReady = { ...delivery, paymentPermitId: permitId, anchorReceipt: { writer: seller.claim, contentHash: delivery.contentHash } };
  if (status === 'delivered') {
    const evidence = { jobId, ...signed('delivery') }, evidenceHash = contentHash(evidence);
    Object.assign(session.deliveryReady, { evidence, evidenceHash });
    session.deliveryEvidenceWork = { address: deliveryEvidenceAddress(jobId), evidenceHash, receipt: { contentHash: evidenceHash } };
  }
  durable.saveSession({ ...session, stage: status });
  publish?.({ status: 200, text: JSON.stringify(answer) });
  return claim;
}
