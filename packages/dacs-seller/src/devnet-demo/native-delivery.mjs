import { canonicalize, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { isTp1AuthorityToken } from '@kynesyslabs/dacs-client/node-wallet';
import { admitKitCapabilityAuthority } from '../dacs/capability-authority.mjs';
import { createNativeDemDeliveryCapability, isDeadRefusedCreate, PASSIVE_RETAINED_READ } from '../dacs/native-dem-delivery-consumer.mjs';
import { canContinueCreate } from './job-create-continuation.mjs';
import { isDevnetPurchasedReport } from './deliverable.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { printable } from '../util/printable.mjs';
import { cutText } from '../util/text.mjs';

const purchasedReaders=new WeakMap(),evidenceReaders=new WeakMap();
const DIGEST=/^[0-9a-f]{64}$/,WRITER=/^did:demos:agent:[0-9a-f]{64}$/;
const nonEmptyString=value=>typeof value==='string'&&value.length>0;
const sameCanonical=(a,b)=>{try{return canonicalize(a)===canonicalize(b);}catch{return false;}};
// The fulfilment binding must name exactly the report it travels with: its job,
// Agreement, Listing and payload hash, plus a fulfilment id. A missing or partial
// binding is refused, never matched through undefined values.
const bindsReport=(binding,report,payloadHash)=>binding!==null&&typeof binding==='object'&&binding.jobId===report.jobId&&
  binding.payloadHash===payloadHash&&binding.agreementHash===report.agreementHash&&nonEmptyString(binding.fulfilmentId)&&sameCanonical(binding.listing,report.listing);
const requireJobId=jobId=>{if(!isCanonicalJobId(jobId))throw new TypeError('jobId must be a canonical uppercase ULID');};
/** True when this capability was built with a delivery-evidence reader. */
export const hasDevnetDeliveryEvidenceReader=(capability)=>evidenceReaders.has(capability);
// Returns the retained SettlementEvidence for jobId; rejects a malformed job
// and refuses a seller other than the anchor writer.
export async function readDevnetDeliveryEvidence(capability,{jobId,seller}){
  requireJobId(jobId);
  const reader=evidenceReaders.get(capability);if(!reader)throw new TypeError('native delivery evidence reader is unavailable');
  return reader({jobId,seller});
}

/** True when this capability has an explicit purchased-report reader. */
export function hasDevnetPurchasedReportReader(capability){return purchasedReaders.has(capability);}
// Returns the retained deliverable only when its fulfilment binding, seller,
// Listing, settlement and content hash all match the supplied scope; rejects a
// malformed job and answers rejected/absent status otherwise, or indeterminate
// when the anchor read fails.
export async function readDevnetPurchasedReport(capability,input){
  requireJobId(input?.jobId);
  const reader=purchasedReaders.get(capability);
  if(!reader)throw new TypeError('the explicit native purchased-report reader is unavailable');
  return reader(structuredClone(input));
}

// Public contract: requires the seller's exact native artifact anchor (same
// authority; publish/read/readRetained/verifyReceipt), so no copied descriptor
// grants a write. Every callback first re-checks the job, seller, Listing and
// receipt hash against the report; failures return rejected/indeterminate, never
// throw. deliveryEvidenceEnabled adds the optional evidence reader. `authority` is a TEST-
// label or a TP-1 token admitted for `binding`; both go to the inner capability.
export function createDevnetDemoDeliveryCapability({authority,binding,anchor,deliveryEvidenceEnabled=false}) {
  if(isTp1AuthorityToken(authority))assertKitOperationAdmitted('createDevnetDemoDeliveryCapability');
  const refuse=()=>{throw new TypeError('the exact seller native artifact anchor is required');};
  const label=admitKitCapabilityAuthority(authority,{binding,refuse});
  if(typeof anchor?.writer!=='string' || !WRITER.test(anchor.writer)) refuse();
  if(anchor?.authority!==label || typeof anchor.publish!=='function' || typeof anchor.read!=='function' || typeof anchor.readRetained!=='function' || typeof anchor.verifyReceipt!=='function') refuse();
  const expected=(input)=>input!==null&&typeof input==='object'&&isDevnetPurchasedReport(input.report,{jobId:input.jobId ?? input.report?.jobId,agreementHash:input.deliveryBinding?.agreementHash,producer:anchor.writer})
    && input.logicalAddress===`dacs4:deliverable:${input.report.jobId}` && input.receiptContentHash===contentHash(input.report)
    && bindsReport(input.deliveryBinding,input.report,input.receiptContentHash);
  // Passive unless the seller's restart path passes resendOptions: the anchor then sends a pending retained CREATE once, after its authorizeResend check.
  const read=async(input,resendOptions)=>{
    if(!expected(input)) return {status:'rejected',reason:'native purchased report scope differs'};
    const value=await anchor.read({logicalAddress:input.logicalAddress,artifact:input.report,artifactKind:'Deliverable',deliveryBinding:input.deliveryBinding},resendOptions);
    return value.status==='present' ? {...value,status:'present'} : value;
  };
  // Guarded: authorize is asked before the intent is stored, by the wallet after its approval, and, as the CREATE pass's
  // current-authorization check, right before it signs and before each transmission. Without authorize the anchor refuses.
  const submit=async(input,authorize)=>{
    assertKitOperationAdmitted('createDevnetDemoDeliveryCapability.submit');
    if(!expected(input)) return {status:'rejected',reason:'native purchased report scope differs'};
    const value=await anchor.publish({logicalAddress:input.logicalAddress,artifact:input.report,artifactKind:'Deliverable',deliveryBinding:input.deliveryBinding,operationClass:'job-create',
      ...(authorize?{authorize:()=>authorize('intent'),authorizeSigning:()=>authorize('signing'),currentAuthorization:()=>authorize('signing')}:{})});
    return value.status==='present' ? {status:'accepted',reconciliationId:value.receipt.transactionRef.value} : {status:value.status==='rejected'?'rejected':'indeterminate',reason:value.reason};
  };
  const capability=createNativeDemDeliveryCapability({authority,binding,submit:(input)=>submit(input),submitAuthorized:submit,
    reconcile:async(input)=>{
      const value=await read(input);
      // A refused CREATE that can no longer be included is as absent as one that was never signed; every other refusal stays indeterminate.
      // The block's number goes with its time: the runner orders the delivery by it, not by the seller's clock.
      const height=value.receipt?.blockRef?.height;
      return value.status==='present' ? {status:'complete',reconciliationId:value.receipt.transactionRef.value,observedAt:value.receipt.blockRef.timestamp,contentHash:value.receipt.contentHash,...(height===undefined?{}:{blockNumber:Number(height)})} : {status:value.status==='absent'||isDeadRefusedCreate(value)||canContinueCreate(value)?'absent':'indeterminate',reason:value.reason};
    },
    read,
    verifyReceipt:async(input)=>{
      if(!expected(input)) return 'invalid';
      return anchor.verifyReceipt({logicalAddress:input.logicalAddress,artifact:input.report,artifactKind:'Deliverable',receipt:input.receipt,signedProjection:input.signedProjection,deliveryBinding:input.deliveryBinding});
    },
  });
  purchasedReaders.set(capability,async(input)=>{
    // An incomplete or malformed scope is answered, not thrown: sameCanonical
    // is false for a Listing or binding that has no canonical bytes.
    if(!input || typeof input!=='object' || !input.deliveryBinding?.listing || !input.listing ||
        !isCanonicalJobId(input.jobId) || input.jobId!==input?.deliveryBinding?.jobId || input.logicalAddress!==`dacs4:deliverable:${input.jobId}` ||
        input.receiptContentHash!==input.deliveryBinding?.payloadHash || !DIGEST.test(input.agreementHash) || input.deliveryBinding?.agreementHash!==input.agreementHash ||
        !sameCanonical(input.deliveryBinding,input.deliveryBinding) || !sameCanonical(input.deliveryBinding.listing,input.listing) || !nonEmptyString(input.fulfilmentId) || input.deliveryBinding?.fulfilmentId!==input.fulfilmentId ||
        input.seller!==anchor.writer) return {status:'rejected',reason:'native purchased-report reader scope differs'};
    let value;
    try{value=await anchor.readRetained({logicalAddress:input.logicalAddress,artifactKind:'Deliverable'},PASSIVE_RETAINED_READ);}
    catch(error){return {status:'indeterminate',reason:`native purchased-report read failed: ${cutText(printable(error?.code??'unknown'),64)}: ${cutText(printable(error?.message??error),180)}`};}
    if(value.status!=='present')return value;
    const retainedBinding=value.deliveryBinding??value.signedProjection?.content?.data?.[1]?.metadata?.deliveryBinding;
    if(!retainedBinding || !sameCanonical(retainedBinding,input.deliveryBinding)) return {status:'rejected',reason:'native purchased-report fulfilment binding differs'};
    if(!isDevnetPurchasedReport(value.artifact,{jobId:input.jobId,agreementHash:input.agreementHash,producer:input.seller}) ||
        !sameCanonical(value.artifact.listing,input.listing) || value.artifact.settlementId!==input.settlementId ||
        contentHash(value.artifact)!==input.receiptContentHash || value.receipt?.writer!==input.seller) return {status:'rejected',reason:'native purchased-report bytes or seller binding differ'};
    return value;
  });
  if(deliveryEvidenceEnabled)evidenceReaders.set(capability,({jobId,seller})=>{
    requireJobId(jobId);
    return seller===anchor.writer?anchor.readRetained({logicalAddress:`dacs4:evidence:${jobId}`,artifactKind:'SettlementEvidence'},PASSIVE_RETAINED_READ):{status:'rejected',reason:'delivery evidence writer differs'};
  });
  return capability;
}
