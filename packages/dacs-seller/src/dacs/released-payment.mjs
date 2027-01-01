import { ARTIFACT_SEPARATORS, canonicalize, contentHash, isValidSellerReceiptClaim, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { isNativeDeliveryEvidence } from './delivery-evidence.mjs';
import { addressForClaim, verifyDemosSignature } from './demos-claims.mjs';
import { storedCreateMatches } from './demos-sr2-adapter.mjs';
import { agreementTerms, deliverableAddress, deliveryEvidenceAddress, paymentEvidenceAddress } from './purchase-protocol.mjs';

const same = (left, right) => canonicalize(left) === canonicalize(right);
const reference = (locator, contentHash, signer) => ({ anchor: { kind: 'storage-program', locator }, contentHash, signer });
const evidenceBytes = hash => signedBytes(ARTIFACT_SEPARATORS.SettlementEvidence, hash);
const workFields = new Set([
  'txHash', 'payerPayingKey', 'agreementHash', 'commitmentHash', 'listingPin', 'intake', 'evidence', 'address',
  'walletJournal', 'journalVersion', 'anchorAttempts', 'anchorOutcome', 'anchorAnswer', 'anchorError',
  'deliveryEvidenceRecord', 'nativeReceipt', 'publicSignedProjectionJson',
]);

// The release's signed effects bound the signing bytes and signature without
// a jobId. New effects also sign the jobId, so erasing two flags in a new
// session cannot establish origin.
function releasedPayment(session, settlement, answer, { seller, listingPin, signatures }) {
  const { jobId, nativeEvidenceWork: work } = session;
  const { intake, evidence, address, nativeReceipt } = work;
  const { paymentPhaseIndex: index, rail, buyer, seller: payee, jobId: agreed } = agreementTerms(session.agreement);
  const authorization = { ...intake };
  for (const name of ['disposition', 'fulfilment', 'reason', 'permitId']) delete authorization[name];
  const [{ phaseIndex, claim }] = settlement.claims;
  if (!Object.keys(work).every(key => workFields.has(key)) || work.deliveryEvidenceRecord !== 1 ||
      work.journalVersion !== 1 || typeof work.walletJournal !== 'string' || !/^[0-9a-f]{32}$/.test(work.walletJournal) ||
      !Number.isSafeInteger(work.anchorAttempts) || work.anchorAttempts < 0 || answer.anchorAttempts !== work.anchorAttempts ||
      (work.anchorOutcome === 'sent' && typeof work.anchorAnswer?.status !== 'string') ||
      !['sent', 'unknown', 'not-sent'].includes(work.anchorOutcome) || Object.hasOwn(session, 'settlementCredit') ||
      agreed !== jobId || seller !== payee || work.payerPayingKey !== buyer || session.buyerBundle.presentedBy !== buyer ||
      index !== 2 || rail !== 'demos-native:DEM' || evidence.phase !== 'pay-dem' || evidence.outcome !== 'success' ||
      !same(work.listingPin, listingPin) || address !== paymentEvidenceAddress(jobId, rail, index) ||
      phaseIndex !== index || intake.phaseIndex !== index || intake.railId !== rail || intake.agreementHash !== work.agreementHash ||
      intake.commitment.contentHash !== work.commitmentHash || intake.commitment.signer !== seller ||
      Object.hasOwn(settlement, 'contested') || !isValidSellerReceiptClaim(claim) || !same(claim.authorization, authorization)) return false;

  const { signature, ...input } = evidence;
  const bytes = evidenceBytes(intake.evidenceHash);
  if (!same(input, intake.evidenceInput) || contentHash(evidence) !== intake.evidenceHash ||
      signature.algorithm !== 'ed25519' || signature.signer !== seller || signatures.get(signature.value) !== sha256Hex(bytes) ||
      !verifyDemosSignature({ address: addressForClaim(seller), message: Buffer.from(bytes).toString('utf8'), signature: signature.value }) ||
      !storedCreateMatches(nativeReceipt, seller, address, intake.evidenceHash, evidence) ||
      !same(nativeReceipt, answer.anchorReceipt)) return false;

  const projection = JSON.parse(work.publicSignedProjectionJson);
  if (JSON.stringify(projection) !== work.publicSignedProjectionJson || projection.hash !== nativeReceipt.transactionRef.value ||
      JSON.stringify(projection.content) !== JSON.stringify(answer.signedProjection.content) ||
      !same(projection, answer.signedProjection)) return false;
  if (!Array.isArray(session.phaseResults)) return false;
  const phase = session.phaseResults[index];
  return phase !== undefined && phase !== null && phase.index === index && phase.invokedAt === evidence.observedAt &&
    same(phase.contextDelta, {}) &&
    same(phase.step, { kind: 'pay-dem', parameters: { rail } }) &&
    same(phase.result, { ok: true, txRefs: evidence.paymentTxRefs, attestationRef: reference(address, intake.evidenceHash, seller),
      anchorReceipt: nativeReceipt, contextDelta: {} });
}

// After saving deliveryReady the release could answer with a fresh read of
// the same CREATE. Both receipts have passed storedCreateMatches, which binds
// each observation time to its own canonical proof. Keep every other field.
function deliveryReceiptIdentity({ evidence, ...receipt }) {
  delete receipt.observedAt;
  const proof = JSON.parse(Buffer.from(evidence.value, 'base64url').toString('utf8'));
  delete proof.nativeRead.observedAt;
  return { ...receipt, evidence: { ...evidence, value: proof } };
}

// The release returned a positive publication decision in the completed wire
// answer even when publication was deferred. A missing receipt is never such a decision.
export function releasedDelivery(session, settlement, answer, proof) {
  if (!releasedPayment(session, settlement, answer, proof)) return false;
  const { seller, signatures } = proof, { delivery } = answer;
  const { jobId, deliveryReady: ready, deliveryEvidenceWork: publication, deliverySentReport: report } = session;
  const { evidenceHash, evidence, deliveryBinding: binding } = ready;
  const address = deliveryEvidenceAddress(jobId), deliverable = deliverableAddress(jobId);
  const bytesHash = sha256Hex(evidenceBytes(evidenceHash));
  const artifact = JSON.parse(report.canonical);
  if (ready.substrate !== 'source-native-one-node-delivery' || ready.logicalAddress !== deliverable ||
      delivery.logicalAddress !== deliverable || delivery.evidenceHash !== evidenceHash ||
      report.settlementId !== answer.settlementId || sha256Hex(report.canonical) !== ready.contentHash ||
      binding.jobId !== jobId || binding.fulfilmentId !== ready.fulfilmentId || binding.payloadHash !== ready.contentHash ||
      binding.agreementHash !== session.nativeEvidenceWork.agreementHash || !same(binding, delivery.deliveryBinding) ||
      !storedCreateMatches(ready.anchorReceipt, seller, deliverable, ready.contentHash, artifact) ||
      !storedCreateMatches(delivery.anchorReceipt, seller, deliverable, ready.contentHash, artifact) ||
      !same(deliveryReceiptIdentity(ready.anchorReceipt), deliveryReceiptIdentity(delivery.anchorReceipt)) ||
      !isNativeDeliveryEvidence(evidence, seller, address) ||
      contentHash(evidence) !== evidenceHash || evidence.deliverableContentHash !== ready.contentHash ||
      session.deliveryEvidenceSigning.bytesHash !== bytesHash || signatures.get(evidence.signature.value) !== bytesHash) return false;

  if (session.stage === 'delivery-ready') {
    return delivery.evidencePublication === 'deferred-to-explicit-sdk-finaliser' &&
      !Object.hasOwn(session, 'deliveryEvidenceWork') && !Object.hasOwn(delivery, 'evidenceReceipt') && !Object.hasOwn(delivery, 'evidenceRef');
  }
  return session.stage === 'delivered' && delivery.evidencePublication === 'native-read-back' &&
    Object.keys(publication).sort().join() === 'address,evidenceHash,receipt' &&
    same(delivery.evidenceRef, reference(address, evidenceHash, seller)) &&
    storedCreateMatches(publication.receipt, seller, address, evidenceHash, evidence) &&
    same(publication.receipt, delivery.evidenceReceipt);
}
