import { activeRig } from '@kynesyslabs/dacs/rig';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { rpcEnvelope, storageWriteAccountNonce } from './storage-write-recovery.mjs';
import { checkReleasedApproval } from './job-create-continuation.mjs';
import { MAX_LISTING_CREATES, RELEASE_NOT_ALLOWED } from './retained-create-recovery.mjs';
import { deliverySweep } from './delivery-sweep.mjs';
import { proveCreateEnded } from './create-end-proof.mjs';

export const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
export const HASH=/^[0-9a-f]{64}$/;

// The nonce reply has a byte cap before decoding in the source, and a
// deadline and strict decoded JSON budgets enforced at this boundary.
export const NONCE_READ_LIMITS=Object.freeze({maxBytes:4096,timeoutMs:10_000});
// The node answers a bare nonce, or exactly {nonce, blockHeight}: the nonce with the block height it was read at.
export const nonceAnswer=(value)=>{
  if(value===null || typeof value!=='object' || Array.isArray(value)) return {nonce:storageWriteAccountNonce(value),blockHeight:null};
  // The nonce with a block height is a safe integer, as the wallet journal's fate() requires; a numeric string is not accepted here.
  const exact=Object.keys(value).length===2 && Number.isSafeInteger(value.nonce) && value.nonce>=0 && Number.isSafeInteger(value.blockHeight) && value.blockHeight>=0;
  return {nonce:exact?value.nonce:null,blockHeight:exact?value.blockHeight:null};
};
/** The account nonce of `owner`, read through `source` as { nonce, blockHeight }. Rejects `indeterminate` when it cannot be read. */
export async function readAccountNonce(source,owner) {
  let response;
  try {
    response=boundedResolutionValue(await resolveWithDeadline(limits=>source.readRpc('/',{method:'nodeCall',params:[{message:'getAddressNonce',data:{address:owner}}]},limits),NONCE_READ_LIMITS),
      {...NONCE_READ_LIMITS,maxValues:64,maxDepth:8,maxListEntries:16});
  } catch(cause) {
    throw Object.assign(new Error(`seller nonce read failed or exceeded its deadline: ${cause.message}`,{cause}),{code:'indeterminate'});
  }
  const snapshot=nonceAnswer(response?.response);
  if(!rpcEnvelope(response,200,activeRig()?extra=>extra===null || extra==='':null) || snapshot.nonce===null) fail('indeterminate','seller nonce is unavailable');
  return snapshot;
}
// The search of the wallet's history for the transaction that used a lost CREATE's nonce: rows of a page, pages, and the time for all.
export const RELEASE_SEARCH=Object.freeze({limit:20,pages:25,timeoutMs:60_000});
// Only the CREATE's own proof can release it. A record naming another transaction keeps it held.
export const released=(answer)=>answer?.disposition==='failed' && answer.resolved===true && answer.neverExecuted===true
  && answer.noResend===true && answer.consumedByHash===undefined && typeof answer.hash==='string' && HASH.test(answer.hash) && Number.isSafeInteger(answer.nonce);
export const endedByNumber=(answer)=>answer?.disposition==='failed' && answer.resolved===true && HASH.test(answer.consumedByHash ?? '');

  // Holds the lost CREATE `hash` once its nonce is used: its bytes are never sent again. Answers null while that nonce is free, else
  // `observed` once the reason of the hold is kept. The history only names the transaction that used the nonce, for the operator: it
  // proves nothing about `hash`, which ends only by the source's proof for that hash. A journal error is thrown.
  export async function holdIfNonceUsed(hash,projection,observed,accountNonce,keepReason,transactionAt) {
    const {type,nonce}=projection?.content ?? {};
    if(observed.disposition==='failed' && observed.resolved===false && projection) { await keepReason(hash,projection,Number.isSafeInteger(observed.failure?.blockNumber)?'failed_in_block':'withheld_before_send'); return observed; }
    if(observed.disposition!=='pending' || type!=='storageProgram' || !Number.isSafeInteger(nonce)) return null;
    let reason='number_used_read_failed';
    try {
      if(await accountNonce()<nonce) return null;
      if(!Number.isSafeInteger(observed.tries?.count)) reason=RELEASE_NOT_ALLOWED;
      else {
        const found=await transactionAt(nonce);
        reason=found.status!=='found'?'number_used_other_not_found':found.hash===hash?'write_seen_in_history':'number_used_proof_refused';
      }
    } catch(error) {
      for(let cause=error;cause;cause=cause.cause) if(String(cause.code).startsWith('journal')) throw error;
    }
    await keepReason(hash,projection,reason);
    return observed;
  }

  // Whether the replacement of `supersedes`, whose full proof was read just before, may take the number after `current`. It takes the
  // original number while that is next. A used number proves nothing by itself: after the proof the replacement takes the next number
  // only when the wallet's history names a transaction other than the ended CREATEs at the original one.
  export async function requireReplacementNumber(supersedes,current,transactionAt) {
    const priorNonce=supersedes?.transaction.content.nonce;
    if(!supersedes || current+1===priorNonce) return;
    if(deliverySweep.needsOriginalNumber()) fail('indeterminate','the delivery write needs its original account number');
    const user=current<priorNonce?null:await transactionAt(priorNonce).catch(cause=>{throw Object.assign(new Error('the wallet history does not show which transaction used the released account number',{cause}),{code:'indeterminate'});});
    if(user?.status!=='found'||[...(supersedes.earlier??[]),supersedes.hash].includes(user.hash)) fail('indeterminate','the released account number is no longer next');
  }

  // Proves for every CREATE a replacement supersedes, by its own hash, that it can never run: right before the replacement is prepared
  // and again right before it is signed. Otherwise nothing is asked or signed, and the intent stays askable.
  export async function requireStillReleased(supersedes,resumeParts,snapshot,observeSource,sourceCapability,owner) {
    if(!supersedes) return;
    if(deliverySweep.active()&&supersedes.approvalHash) fail('indeterminate','the delivery write needs its closing block');
    if(supersedes.approvalHash) return checkReleasedApproval(resumeParts,supersedes);
    const {hash,earlier,transaction}=supersedes;
    if(earlier===undefined) fail('indeterminate',`the CREATE ${hash} this write replaces was ended by an earlier version because its account number was used, which does not prove that it never runs; it stays held and nothing was signed`);
    if(!Array.isArray(earlier)||earlier.length+2>MAX_LISTING_CREATES) fail('indeterminate','invalid CREATE history');
    for(const prior of [...earlier,hash]) {
      const state=await snapshot(),projection=state.projection(prior);
      const row=state.unused.has(prior)&&state.sourceRows.find(([key])=>key===`devnet/native-transfer/${prior}`)?.[1];
      if(!projection||!row) fail('indeterminate','the retained CREATE proof is unavailable');
      deliverySweep.checkSigned(resumeParts,supersedes,prior,projection);
      const seen=await observeSource(prior,projection,undefined,{release:!deliverySweep.active()});
      if(!released(seen)||seen.hash!==prior||seen.nonce!==projection.content.nonce||(prior===hash&&seen.nonce!==transaction.content.nonce))
        fail('indeterminate',`the CREATE ${prior} this write replaces requires readback (${seen.disposition}); nothing was signed`);
      await proveCreateEnded({source:sourceCapability,row,signed:projection,address:owner});
    }
  }
