import { BUYER_RECORD, signedBuyerRecord } from '../wallet/buyer-record-create.mjs';
import {
  canonicalize,
  contentHash,
  isPayeeBoundAgreementDocument,
  isSettlementEvidence,
  createFixedPriceAgreementSigningPlan,
  fixedPriceAgreementSignedBytes,
  paymentEvidenceAddress,
} from '@kynesyslabs/dacs';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { addressForClaim, verifyDemosSignature } from '../signatures.mjs';
import { DEVNET_DELIVERY_POLICY } from '../wallet/devnet-native-transport.mjs';

export const clone = (v) => structuredClone(v);
export const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const settlementRail = 'demos-native:DEM';
const settlementPhaseIndex = 2;
export const exactKeys = (value, keys) => object(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

// The seller-side SDK producer for this profile emits one exact pay-dem
// success variant. SettlementEvidence has no artifactType, so its kind is
// carried separately in CREATE metadata. Keep the accepted surface narrower
// than the SDK's forward-readable validator: this bridge binds the seller
// writer, phase, rail, phase index, job, address and original component
// signature, but never rewrites the signed artifact.
function settlementEvidenceMatches(input, evidence) {
  if (!evidence) return false;
  const { record: value, bytes } = evidence.value;
  if (Object.hasOwn(value, 'artifactType')
    || !exactKeys(value, ['evidenceVersion', 'jobId', 'phase', 'outcome', 'paymentTxRefs', 'paymentAmount', 'settlementFinality', 'observedAt', 'signature'])
    || value.phase !== 'pay-dem' || value.outcome !== 'success'
    || input.logicalAddress !== paymentEvidenceAddress(value.jobId, settlementRail, settlementPhaseIndex)
    || !Array.isArray(value.paymentTxRefs) || value.paymentTxRefs.length !== 1
    || !exactKeys(value.paymentTxRefs[0], ['kind', 'txHash', 'blockNumber']) || value.paymentTxRefs[0].kind !== 'demos'
    || !/^[0-9a-f]{64}$/.test(value.paymentTxRefs[0].txHash) || !Number.isSafeInteger(value.paymentTxRefs[0].blockNumber) || value.paymentTxRefs[0].blockNumber < 0
    || !exactKeys(value.paymentAmount, ['amount', 'currency']) || value.paymentAmount.currency !== 'DEM'
    || !exactKeys(value.settlementFinality, ['model', 'finalityObservedAt']) || value.settlementFinality.model !== 'bft-final'
    || !Number.isSafeInteger(value.observedAt) || value.observedAt < 0 || value.settlementFinality.finalityObservedAt !== value.observedAt
    || !exactKeys(value.signature, ['algorithm', 'signer', 'value']) || value.signature.algorithm !== 'ed25519' || value.signature.signer !== input.writer) return false;
  const message = Buffer.from(bytes).toString('utf8');
  return verifyDemosSignature({ address: addressForClaim(input.writer), message, signature: value.signature.value });
}

function deliverableMatches(input, value, hash) {
  const binding=input.deliveryBinding;
  return input.artifactKind==='Deliverable' && !Object.hasOwn(value,'artifactType')
    && exactKeys(value,['reportVersion','kind','jobId','agreementHash','listing','title','settlementId','body'])
    && value.reportVersion==='1' && value.kind==='dacs-chatgpt-plugin/fixture-test-report' && value.jobId===input.jobId
    && /^[0-9a-f]{64}$/.test(value.agreementHash ?? '') && Array.isArray(value.body) && value.body.every((line)=>typeof line==='string')
    && exactKeys(binding,['version','profile','jobId','phase','phaseIndex','listing','agreementHash','fulfilmentId','purchaseAmount','payloadHash'])
    && binding.version==='1' && binding.profile===DEVNET_DELIVERY_POLICY && binding.jobId===value.jobId
    && binding.phase==='deliver-storage-program' && Number.isSafeInteger(binding.phaseIndex) && binding.phaseIndex>=0
    && canonicalize(binding.listing)===canonicalize(value.listing) && binding.agreementHash===value.agreementHash
    && typeof binding.fulfilmentId==='string' && binding.fulfilmentId.length>0 && binding.fulfilmentId.length<=128
    && exactKeys(binding.purchaseAmount,['amount','currency']) && binding.purchaseAmount.currency==='DEM' && typeof binding.purchaseAmount.amount==='string'
    && binding.payloadHash===hash && input.logicalAddress===`dacs4:deliverable:${value.jobId}`;
}

export function snapshot(input, fail) {
  // Capture evidence before canonicalization can discard undefined or turn -0 into 0.
  const evidence = input.artifactKind === 'SettlementEvidence'
    ? signingBytesFor(input.artifact, 'SettlementEvidence', isSettlementEvidence) : null;
  if (evidence && !evidence.ok) fail('invalid', 'SettlementEvidence must be a stable signed record');
  const value = evidence ? evidence.value.record : JSON.parse(canonicalize(input.artifact));
  if (value?.derivedFromPattern === 'rfq') fail('invalid', 'This record is marked as part of a price discussion. This attempt did not write it to the public network. Check the purchase status.');
  const bytes = canonicalize(value);
  if (!object(value) || typeof value.jobId !== 'string' || !value.jobId || (input.jobId !== undefined && input.jobId !== value.jobId)) fail('invalid', 'artifact kind and matching job are required');
  if (Buffer.byteLength(bytes) > 24 * 1024) fail('artifact-bound', 'the unchanged wallet relay supports at most 24 KiB of anchor data');
  if (/[^\x00-\x7f]/.test(bytes)) fail('non-ascii-held', 'the pinned SDK non-ASCII signing-hash mismatch remains held');
  const hash = evidence?.value.recordHash ?? contentHash(value);
  if (input.receiptContentHash !== undefined && input.receiptContentHash !== hash) fail('hash-profile-held', 'this frozen wallet supports only SDK contentHash signed scope');
  if (input.artifactKind === BUYER_RECORD) {
    if (input.deliveryBinding !== undefined || !signedBuyerRecord(value, input.writer, input.logicalAddress))
      fail('invalid', 'the buyer record, subject address or signature differs');
  } else if (Object.hasOwn(value, 'artifactType')) {
    if (value.artifactType === BUYER_RECORD) fail('invalid', 'the buyer record requires an explicit out-of-band kind');
    if (['Agreement', 'PayeeBoundAgreementDocument'].includes(value.artifactType) && Object.hasOwn(value, 'derivedFromPattern') && value.derivedFromPattern !== 'fixed-price') fail('invalid', 'only fixed-price artifacts are supported');
    if (input.artifactKind === 'SettlementEvidence') fail('invalid', 'SettlementEvidence kind is out-of-band and must not be injected into its signed artifact');
    if (typeof value.artifactType !== 'string' || !value.artifactType || (input.artifactKind !== undefined && input.artifactKind !== value.artifactType)) fail('invalid', 'artifact kind differs from its declared type');
  } else {
    // No inference/default: these normative documents have no artifactType.
    // The separate discriminator is bound in CREATE metadata, never injected.
    if (input.artifactKind === 'Agreement') {
      if (!isPayeeBoundAgreementDocument(value) || value.derivedFromPattern !== 'fixed-price'
        || input.logicalAddress !== `dacs3:agreement:${value.jobId}`) fail('invalid', 'explicit Agreement kind and exact normative job address are required');
      const buyer = value.parties.find((p) => p.role === 'buyer');
      const seller = value.parties.find((p) => p.role === 'seller');
      if (buyer.primaryClaim !== input.writer || canonicalize(value.terms.rail) !== canonicalize({ railId: settlementRail, railVersion: 1 })
        || value.terms.price.currency !== 'DEM' || canonicalize(value.terms.payoutBindings) !== canonicalize([{ railId: settlementRail, phaseIndex: settlementPhaseIndex, payeeAddress: addressForClaim(seller.primaryClaim) }])) fail('invalid', 'Agreement buyer, DEM rail or payee binding differs from the supported profile');
      const { signatures, ...draft } = value;
      const message = Buffer.from(fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft))).toString('utf8');
      if (signatures.some((s) => s.algorithm !== 'ed25519' || !verifyDemosSignature({ address: addressForClaim(s.party), message, signature: s.value }))) fail('invalid', 'Agreement signatures do not authorize these exact signed bytes');
    } else if (!settlementEvidenceMatches(input, evidence) && !deliverableMatches(input,value,hash)) {
      fail('invalid', 'explicit SettlementEvidence/Deliverable kind or bound bytes differ');
    }
  }
  return { logicalAddress: input.logicalAddress, artifact: value, writer: input.writer, receiptContentHash: hash,
    ...(input.artifactKind !== undefined ? { artifactKind: input.artifactKind } : {}),
    ...(input.deliveryBinding !== undefined ? { deliveryBinding:clone(input.deliveryBinding) } : {}) };
}
