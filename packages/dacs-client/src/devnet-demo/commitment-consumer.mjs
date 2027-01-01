import { CounterpartyError, DacsError, faultCategory, FINALITY_COMMITMENT_SEPARATOR, signedBytes, isReadableFinalityCommitmentRecord, NotImplementedError, UnsupportedCapabilityError, contentHash } from '@kynesyslabs/dacs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { commitmentVerifier, listingPin } from '../dacs/purchase-protocol.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../dacs/seller-sr2-agreement-consumer.mjs';
import { authorityLabel } from '../dacs/tp1-authority-token.mjs';

export const DEVNET_NATIVE_COMMITMENT_MARKER='dacs-chatgpt-plugin/devnet-native-seller-commitment/v1';
const capabilities=new WeakSet();
const isFixtureLabel=(value)=>typeof value==='string'&&/^TEST-RUN-[A-Za-z0-9._-]{8,80}$/.test(value);
// A buyer builds this from its own authority and binding. The buyer reads the seller commitment from the chain,
// not through a seller reader, so the capability takes no seller artifact anchor and refuses one.
export function createDevnetNativeCommitmentCapability({authority,binding,anchor}) {
  const label=authorityLabel(authority,binding,isFixtureLabel,'native commitment requires a TEST-RUN- authority or an authority token');
  if(anchor!==undefined) throw new TypeError('native commitment takes no seller artifact anchor');
  const value=Object.freeze({source:DEVNET_NATIVE_COMMITMENT_MARKER,authority:label,publicProjection:SELLER_SR2_PUBLIC_PROJECTION});capabilities.add(value);return value;
}
export function devnetNativeCommitmentConfig(value){if(value==null)return null;if(!capabilities.has(value))throw new TypeError('native seller commitment requires a constructed capability');return value;}


// The caller must first verify the local Agreement and Listing binding and
// reach the SDK's record lookup. Only then can a CounterpartyError describe
// the commitment signature. Another basis for rejection is a permanent SDK
// fault together with a contradiction the plugin authenticated itself: its
// anchor answered the receipt proof invalid, which it answers only for a
// seller-signed record that contradicts the commitment (receiptContradicted),
// or the commitment's own signature verifies and it binds another job,
// Agreement, Listing pin, parties or pattern (recordContradicted, CA-3/CA-7).
// Everything else is indeterminate: substrate
// and transient faults, foreign or non-Error throws, the SDK's local capability
// boundaries, and its other permanent DacsErrors, which it raises on local
// input or before the record is authenticated.
export function commitmentContradicted(error,{receiptContradicted=false,recordContradicted=false}={}) {
  if(error instanceof CounterpartyError)return true;
  return (receiptContradicted===true||recordContradicted===true)&&error instanceof DacsError&&faultCategory(error)==='permanent'&&!(error instanceof UnsupportedCapabilityError)&&!(error instanceof NotImplementedError);
}
// The SDK checks the session binding (CA-3/CA-7) before the record's signature,
// so its fault alone proves nothing. Authenticated here: the record is a
// readable finality record, its own signature verifies under the session
// orchestrator, and it differs from the SDK's binding (recordMatchesBinding)
// derived from this purchase's Agreement and Listing: the job, Agreement hash,
// Listing pin, ordered buyer and seller claims, or fixed-price pattern. Any
// doubt (shape, signer, a verifier fault, an Agreement that does not bind its
// own Listing pin) is no contradiction.
export function commitmentRecordContradicts(record,{agreement,listing,session,twoSided=TP1_PROFILE_REVISION !== 'TP-1'}) {
  try{
    const input=!twoSided ? null : signingBytesFor(record,'FinalityCommitmentRecord',isReadableFinalityCommitmentRecord);
    if(input ? !input.ok : !isReadableFinalityCommitmentRecord(record))return false;
    if(input)record=input.value.record;
    if(record.signature.algorithm!=='ed25519'||record.signature.signer!==session.orchestrator)return false;
    if(commitmentVerifier({signer:record.signature.signer,algorithm:'ed25519',value:record.signature.value,signedBytes:input ? input.value.bytes : signedBytes(FINALITY_COMMITMENT_SEPARATOR,contentHash(record))})!=='valid')return false;
    const pin=listingPin(listing),samePin=(ref)=>ref?.listingId===pin.listingId&&ref.version===pin.version&&ref.contentHash===pin.contentHash;
    const parties=['buyer','seller'].map((role)=>agreement.parties.find((p)=>p.role===role)?.primaryClaim);
    if(!samePin(agreement.listingRef)||parties.some((claim)=>typeof claim!=='string'))return false;
    return record.jobId!==agreement.jobId||record.agreementHash!==contentHash(agreement)||!samePin(record.listingRef)
      ||record.parties.length!==parties.length||parties.some((claim,i)=>record.parties[i]!==claim)||record.pattern!=='fixed-price';
  }catch{return false;}
}
