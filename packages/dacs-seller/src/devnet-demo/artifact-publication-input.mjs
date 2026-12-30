import { verifyComponent } from '../dacs/listing.mjs';
import { isDevnetPurchasedReport } from './deliverable.mjs';
import { signedListingValid } from './listing.mjs';
import { isNativeDeliveryEvidence } from '../dacs/delivery-evidence.mjs';
import { ARTIFACT_SEPARATORS, FINALITY_COMMITMENT_SEPARATOR, signedBytes, canonicalize, sameCanonicalClaimIdentity, contentHash,
  isCompositeVerificationRecord, isFinalityCommitmentRecord, isCanonicalJobId, SELLER_FULFILMENT_VET_MODES } from '@kynesyslabs/dacs';

// A retained intent names one publication target. A retry that provably signed
// nothing may re-stamp the artifact's provisional time, but the address, kind,
// writer, verifier and delivery binding stay immutable.
export const publicationScope=(input)=>canonicalize({logicalAddress:input?.logicalAddress??null,artifactKind:input?.artifactKind??null,writer:input?.writer??null,verifier:input?.verifier??null,deliveryBinding:input?.deliveryBinding??null});
// The fields the seller stamps again on each attempt, with the signature over them. Only these may differ when a released
// CREATE is replaced; every other artifact field, and every other kind, must match the released intent exactly.
export const RESTAMPED_FIELDS=Object.freeze({FinalityCommitmentRecord:Object.freeze(['createdAt','signature'])});
export const restampedOnly=(retainedInput,input)=>{
  const fields=RESTAMPED_FIELDS[input?.artifactKind];
  if(!fields || retainedInput?.artifactKind!==input.artifactKind) return false;
  const stable=(value)=>{const kept={...value,artifact:{...value.artifact}};delete kept.receiptContentHash;for(const field of fields)delete kept.artifact[field];return canonicalize(kept);};
  return stable(retainedInput)===stable(input);
};

// The caller authenticates expectedSigner: the Vet verifier or commitment
// orchestrator, which may differ from the native storage owner. In the
// counterparty Vet mode the seller's own record is signed by the buyer; in the
// orchestrator mode the writer signs both records, so only the writer is
// accepted as signer. The anchor's own mode is passed, never a caller's.
export function artifactValid(kind,value,writer,expectedSigner=writer,vetMode=SELLER_FULFILMENT_VET_MODES.counterparty) {
  if(kind!=='Listing' && !isCanonicalJobId(value?.jobId)) return false;
  const signed=(separator,signer)=>sameCanonicalClaimIdentity(value?.signature?.signer,signer)
    && verifyComponent({signedBytes:signedBytes(separator,contentHash(value)),signature:value.signature});
  if(kind==='Listing') return signedListingValid(value,writer);
  if(kind==='CompositeVerificationRecord') return isCompositeVerificationRecord(value)
    && (vetMode===SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator||!sameCanonicalClaimIdentity(value.evaluatedParty,writer)
      ? sameCanonicalClaimIdentity(expectedSigner,writer) : !sameCanonicalClaimIdentity(expectedSigner,writer))
    && signed(ARTIFACT_SEPARATORS.CompositeVerificationRecord,expectedSigner);
  if(kind==='FinalityCommitmentRecord') return isFinalityCommitmentRecord(value) && signed(FINALITY_COMMITMENT_SEPARATOR,expectedSigner);
  if(kind==='SettlementEvidence')return isNativeDeliveryEvidence(value,writer,`dacs4:evidence:${value.jobId}`);
  return kind==='Deliverable' && isDevnetPurchasedReport(value,{producer:writer});
}

const exactKeys=(value,keys)=>value!==null && typeof value==='object' && !Array.isArray(value)
  && Object.keys(value).length===keys.length && keys.every((key)=>Object.hasOwn(value,key));
const BINDING_KEYS=['version','profile','jobId','phase','phaseIndex','listing','agreementHash','fulfilmentId','purchaseAmount','payloadHash'];
// A canonical positive DEM amount: at most 9 decimals, no leading or trailing zeros.
const DEM_AMOUNT=/^(?!0$)(?:0|[1-9][0-9]*)(?:\.[0-9]{0,8}[1-9])?$/;

// True only for a binding of exactly the known members, with a canonical DEM amount, that names this Deliverable.
export function deliveryBindingValid(value,artifact,logicalAddress,hash) {
  return exactKeys(value,BINDING_KEYS) && exactKeys(value.listing,['listingId','version','contentHash'])
    && exactKeys(value.purchaseAmount,['amount','currency']) && value.version==='1' && value.profile==='dacs-native-delivery-publication/v1' && value.jobId===artifact.jobId
    && value.phase==='deliver-storage-program' && Number.isSafeInteger(value.phaseIndex) && value.phaseIndex>=0
    && value.listing.listingId===artifact.listing?.listingId && value.listing.version===artifact.listing?.version
    && value.listing.contentHash===artifact.listing?.contentHash && value.agreementHash===artifact.agreementHash
    && typeof value.fulfilmentId==='string' && value.fulfilmentId.length>0 && value.fulfilmentId.length<=128
    && value.purchaseAmount.currency==='DEM' && typeof value.purchaseAmount.amount==='string' && DEM_AMOUNT.test(value.purchaseAmount.amount)
    && value.payloadHash===hash && logicalAddress===`dacs4:deliverable:${artifact.jobId}`;
}
