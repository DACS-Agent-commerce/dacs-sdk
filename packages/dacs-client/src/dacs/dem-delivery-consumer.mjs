// Buyer-side readback for the SDK delivery-ready boundary.  The authenticated
// seller HTTP response is only a pointer: the report is read independently
// from its canonical SR-2 address and its seller-written receipt is verified.
import { canonicalSellerSettlementId, canonicalize, contentHash, sha256Hex, verifySettlementEvidence } from '@kynesyslabs/dacs';
import { agreementTerms, paymentEvidenceAddress, deliveryEvidenceAddress, ed25519Deps, deliverableAddress, listingPin, protocolSupport } from './purchase-protocol.mjs';
import { nativeDemDeliveryConfig, readNativeDemDelivery } from './native-dem-delivery-consumer.mjs';
import { isDevnetPurchasedReport } from '../devnet-demo/deliverable.mjs';
import { isDemosSr2Contradiction } from './demos-sr2-adapter.mjs';
import { signedCreateFor } from './buyer-chain-readback.mjs';
import { deliverableAccessModel } from './listing.mjs';
import { FIXTURE_DELIVERY_SUBSTRATE, RECEIPT_LABEL_KEYS, fixtureReceiptLabels, readsFixtureReceipts } from './receipt-label-read-profile.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
// skip: keys left out of the comparison.
// Ordinary orders read the chain even when the seller reports a hold.
export function heldPaymentEvidence(operation, answer) {
  return operation.terms.protocol?.partyCheck === 'two-sided' && !operation.state.protocol.paymentEvidence &&
    answer?.status === 'held' && (answer.reason === 'payment_evidence_pending' || answer.reason === 'payment_evidence_differs');
}

const sameNativeReceipt = (left, right, skip = []) => object(left) && object(right) &&
  ['receiptVersion','substrate','finalityProfile','logicalAddress','nativeAddress','contentHash','writer','nonce','state','observationDisposition']
    .filter((key)=>!skip.includes(key)).every((key)=>same(left[key],right[key])) && same(left.transactionRef,right.transactionRef) && same(left.blockRef,right.blockRef);

// chainReadback (chain readback) replaces the seller-journal
// readers of the devnet purchased report and its evidence with chain reads.
export async function readDemDeliveryReady({ anchors, nativeDemDelivery = null, agreement, listing, seller, answer, chainReadback = null, retainedSignedCreates = null }) {
  const delivery = answer?.delivery;
  const address = deliverableAddress(agreement.jobId);
  if (!object(delivery) || !['delivery-ready','delivered'].includes(delivery.status) || delivery.logicalAddress !== address
      || !/^[0-9a-f]{64}$/.test(delivery.contentHash ?? '') || !/^[0-9a-f]{64}$/.test(delivery.evidenceHash ?? '')
      || typeof delivery.fulfilmentId !== 'string' || !delivery.fulfilmentId) {
    return { disposition: 'indeterminate', reason: 'seller returned no exact SDK delivery-ready pointer' };
  }
  const native=nativeDemDeliveryConfig(nativeDemDelivery);
  if (!native || !chainReadback) throw new TypeError('buyer delivery requires chain readback');
  const chain=chainReadback,signedCreate=(at)=>signedCreateFor(at,{retained:retainedSignedCreates,answer});
  let record;
  try {
    if(native){
      const price=agreementTerms(agreement).price;
      const deliveryBinding={version:'1',profile:'dacs-native-delivery-publication/v1',jobId:agreement.jobId,phase:'deliver-storage-program',
        phaseIndex:protocolSupport(listing).phases.delivery,listing:listingPin(listing),agreementHash:contentHash(agreement),fulfilmentId:delivery.fulfilmentId,
        purchaseAmount:{amount:price.amount,currency:price.currency},payloadHash:delivery.contentHash};
      record=await chain.readDeliverable({jobId:agreement.jobId,agreementHash:contentHash(agreement),listing,seller,deliveryBinding,receiptContentHash:delivery.contentHash,settlementId:answer.settlementId,signedProjection:signedCreate(address)});
    }
  }
  catch (error) { return { disposition: 'indeterminate', reason: `deliverable read failed: ${error?.message ?? error}` };
  }
  // pointer: chain readback had no signed CREATE bytes to authenticate.
  // authenticated (chain readback only): the bytes authenticated on chain and
  // what read back differs; every check below a present chain record is of
  // that kind. code (chain readback only): an indeterminate read's adapter
  // `invalid`, offered bytes or node data that did not authenticate (the source change).
  if (record.status !== 'present') return { disposition: record.status==='rejected'&&record.authenticated===true?'rejected':'indeterminate', reason: record.reason ?? 'canonical deliverable is not present', ...(chain&&record.pointer?{pointer:record.pointer}:{}), ...(chain&&record.authenticated?{authenticated:true}:{}), ...(chain&&record.code?{code:record.code}:{}) };
  const report = record.artifact;
  const reportShape=isDevnetPurchasedReport(report,{jobId:agreement.jobId,agreementHash:contentHash(agreement),producer:seller}) && record.receipt?.writer===seller
    && report.settlementId===answer.settlementId && same(report.listing,listingPin(listing));
  // A reader that test code marked (receipt-label-read-profile.mjs) also takes a
  // seller fixture receipt for its own live read when every other field is equal.
  const fixtureRead = readsFixtureReceipts(chain) && fixtureReceiptLabels(record.receipt, delivery.anchorReceipt)
    && sameNativeReceipt(record.receipt, delivery.anchorReceipt, RECEIPT_LABEL_KEYS);
  if (contentHash(report) !== delivery.contentHash || !(native?sameNativeReceipt(record.receipt,delivery.anchorReceipt)||fixtureRead:same(record.receipt, delivery.anchorReceipt)) || !reportShape) {
    return { disposition: 'rejected', reason: 'canonical deliverable bytes differ from the bound SDK delivery-ready result', ...(chain?{authenticated:true}:{}) };
  }
  // DACS-4 §9.6.1 DV-2: this readback resolves the Deliverable as public. A
  // Listing that declares any other access model (or an unknown one) is a
  // confidentiality downgrade: indeterminate, never delivery-ready or delivered.
  const declaredAccess = deliverableAccessModel(listing);
  if (declaredAccess !== 'public') {
    return { disposition: 'indeterminate', flag: 'confidentiality-downgrade',
      reason: `declared ${typeof declaredAccess === 'string' ? declaredAccess.slice(0, 64) : 'non-public'} deliverable resolved as public (DACS-4 §9.6.1 DV-2 confidentiality downgrade)` };
  }
  // The Deliverable above is verified on its own fresh readback. Delivery
  // evidence is a separate, later seller write: until it reads back and
  // verifies, the buyer keeps the verified report at delivery-ready and sees
  // why evidence is pending or held. Only verified evidence reaches delivered.
  let evidenceRead=null,evidenceHold=null,evidencePointer=null,evidenceAuthenticated=false,evidenceCode=null;
  if(native){
    const evidenceAddress=deliveryEvidenceAddress(agreement.jobId);
    let read;
    try{read=await chain.readDeliveryEvidence({agreement,listing,seller,signedProjection:signedCreate(evidenceAddress)});}catch(error){read={status:isDemosSr2Contradiction(error)?'rejected':'indeterminate',...(isDemosSr2Contradiction(error)?{authenticated:true}:{}),...(error?.code?{code:error.code}:{}),reason:`delivery evidence read failed: ${error?.message??error}`};}
    if(read?.status!=='present'){evidenceHold={status:read?.status==='rejected'&&read.authenticated===true?'rejected':'pending',logicalAddress:evidenceAddress,reason:String(read?.reason??'delivery evidence readback is unavailable').slice(0,240)};if(chain&&read?.pointer)evidencePointer=read.pointer;evidenceAuthenticated=Boolean(chain&&read?.authenticated);if(chain&&read?.code)evidenceCode=read.code;}
    else{
      const evidence=read.artifact,ref={anchor:{kind:'storage-program',locator:evidenceAddress},contentHash:contentHash(evidence)},price=agreementTerms(agreement).price;
      const check=await verifySettlementEvidence(evidence,{orchestrator:seller,agreement:{amount:price.amount,currency:price.currency},attestationRef:ref,result:{ok:true},expectedAnchorLocator:address},ed25519Deps);
      if(check.decision!=='pass'||read.receipt?.writer!==seller||evidence.jobId!==agreement.jobId||evidence.outcome!=='success'||evidence.phase!=='deliver-storage-program'
        ||contentHash(evidence)!==delivery.evidenceHash||evidence.deliverableContentHash!==sha256Hex(canonicalize(report))){evidenceHold={status:'rejected',logicalAddress:evidenceAddress,reason:'delivery evidence differs from the verified Deliverable'};evidenceAuthenticated=Boolean(chain);}
      // The signed time is the block time that the report's own verified receipt names. A receipt without a time is read again later.
      else if(!Number.isSafeInteger(record.receipt.blockRef?.timestamp))evidenceHold={status:'pending',logicalAddress:evidenceAddress,reason:'the block time of the verified Deliverable is not readable yet'};
      else if(evidence.observedAt!==record.receipt.blockRef.timestamp){evidenceHold={status:'rejected',logicalAddress:evidenceAddress,reason:'delivery evidence names another time than the block of the verified Deliverable'};evidenceAuthenticated=Boolean(chain);}
      else evidenceRead=read;
    }
  }
  return {
    disposition: 'present',
    delivery: {
      status: evidenceRead?'delivered':'delivery-ready',
      fulfilmentId: delivery.fulfilmentId,
      deliverableRef: { anchor: { kind: 'storage-program', locator: address }, contentHash: delivery.contentHash },
      anchorReceipt: structuredClone(record.receipt),
      payloadHash: delivery.contentHash,
      evidenceHash: delivery.evidenceHash,
      evidencePublication: evidenceRead?'native-read-back':evidenceHold?(evidenceHold.status==='rejected'?'held-evidence-rejected':'pending-readback'):'deferred-to-explicit-sdk-finaliser',
      ...(evidenceRead?{evidenceRef:{anchor:{kind:'storage-program',locator:deliveryEvidenceAddress(agreement.jobId)},contentHash:delivery.evidenceHash},evidenceReceipt:structuredClone(evidenceRead.receipt)}:{}),
      ...(evidenceHold?{evidenceHold}:{}),
      deliveredAt: record.receipt.blockRef?.timestamp,
      substrate: native?(fixtureRead?FIXTURE_DELIVERY_SUBSTRATE:'source-native-one-node-delivery'):'loopback-sr2-fixture',
      report: structuredClone(report),
    },
    ...(chain ? { chainSignedCreates: { [address]: record.signedProjection, ...(evidenceRead ? { [deliveryEvidenceAddress(agreement.jobId)]: evidenceRead.signedProjection } : {}) } } : {}),
    ...(evidencePointer ? { evidencePointer } : {}),
    // Not part of the delivery record: a rejected evidence read whose bytes
    // authenticated on chain, or an indeterminate one's code (chain readback only).
    ...(evidenceAuthenticated ? { evidenceAuthenticated } : {}),
    ...(evidenceCode ? { evidenceCode } : {}),
  };
}

// The payment pointer is only an announcement. Authenticate the Deliverable independently, including its link to our transfer.
export async function readPendingDelivery({ txHash, answer, agreement, ...readers }) {
  const pointer = answer?.deliveredEvidencePending;
  if (answer?.status !== 'held' || answer.reason !== 'payment_evidence_pending' || pointer?.delivery?.status !== 'delivery-ready' ||
      ['delivery', 'signedProjection', 'anchorReceipt'].some((key) => Object.hasOwn(answer, key)) ||
      typeof answer.evidenceHash !== 'string' || !/^[0-9a-f]{64}$/.test(answer.evidenceHash)) return null;
  const { jobId, rail, paymentPhaseIndex } = agreementTerms(agreement);
  const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
  const evidenceAddress = paymentEvidenceAddress(jobId, rail, paymentPhaseIndex), address = deliverableAddress(jobId);
  if (settlementId !== pointer.settlementId || evidenceAddress !== answer.evidenceAddress || !signedCreateFor(address, { answer })) return null;
  const found = await readDemDeliveryReady({ ...readers, agreement, answer: { ...pointer, publicSignedCreates: answer.publicSignedCreates } });
  if (found.disposition !== 'present' || found.delivery.report.settlementId !== settlementId || !found.chainSignedCreates?.[address]) return null;
  return { settlementId, evidenceAddress, evidenceHash: answer.evidenceHash, delivery: found.delivery,
    signedCreateText: JSON.stringify(found.chainSignedCreates[address]) };
}

// The two reads can have different observer times. Their block, transaction and authenticated content must agree.
export function matchesPendingDelivery(pending, answer, evidence, delivery) {
  const saved = pending.delivery;
  return answer.status === 'payment-evidenced' && answer.settlementId === pending.settlementId &&
    answer.evidenceAddress === pending.evidenceAddress && answer.evidenceHash === pending.evidenceHash &&
    evidence.ref?.anchor?.locator === pending.evidenceAddress && evidence.ref?.contentHash === pending.evidenceHash &&
    delivery?.fulfilmentId === saved.fulfilmentId && delivery.payloadHash === saved.payloadHash &&
    delivery.evidenceHash === saved.evidenceHash && same(delivery.report, saved.report) &&
    same(delivery.deliverableRef, saved.deliverableRef) && sameNativeReceipt(delivery.anchorReceipt, saved.anchorReceipt);
}
