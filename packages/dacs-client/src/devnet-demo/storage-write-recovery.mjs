// The source uses bounded JSON RPC replies, not SDK/Axios transport wrappers.
// A success code alone cannot authorize recovery of an ambiguous submission.
import { rpcEnvelope, storageWriteAbsentThrough, storageWriteAccountNonce } from '@kynesyslabs/dacs/substrate';

export { rpcEnvelope, storageWriteAccountNonce };
export const STORAGE_WRITE_SUBMISSION_PROFILE = 'hash-or-validator-relay/v3';

function exactFields(value, keys) {
  return value!==null && typeof value==='object' && !Array.isArray(value)
    && Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}

export function storageWriteConfirmationMatches(response) {
  const signedField=(value,length)=>exactFields(value,['type','data']) && value.type==='ed25519'
    && typeof value.data==='string' && value.data.length===length && /^0x[0-9a-f]+$/.test(value.data);
  const data=response?.data;
  return exactFields(response,['data','signature','rpc_public_key'])
    && exactFields(data,['valid','reference_block','message','gas_operation','transaction'])
    && data.valid===true && Number.isSafeInteger(data.reference_block) && data.reference_block>=0
    && typeof data.message==='string' && data.gas_operation===null
    && data.transaction!==null && typeof data.transaction==='object' && !Array.isArray(data.transaction)
    && signedField(response.signature,130) && signedField(response.rpc_public_key,66);
}

export function storageWriteIdentityMatches(block) {
  // Retain the block-zero projection alongside the node's Blocks columns.
  return exactFields(block,['number','status','hash'])
    || exactFields(block,['id','number','hash','content','status','proposer','next_proposer','validation_data','attrs']);
}

const blockNumber=value=>Number.isSafeInteger(value) && value>=0;

export function classifyStorageWriteSubmission(answer, hash) {
  const response=answer?.response;
  const hashes=['hash','txHash'].filter(key=>Object.hasOwn(response ?? {},key));
  const hashBound=rpcEnvelope(answer,200,null) && response!==null && typeof response==='object' && !Array.isArray(response)
    && hashes.length>0 && Object.keys(response).length===hashes.length && hashes.every(key=>response[key]===hash);
  // An older node that relays writes echoes no storage hash. Only its positively
  // accepted relay reply qualifies without one; direct null replies and parked relays do not.
  const relayAccepted=response?.message==='Transaction relayed to validators'
    && Object.keys(response).length===1 && rpcEnvelope(answer,200,extra=>
      extra!==null && typeof extra==='object' && !Array.isArray(extra)
      && Object.keys(extra).length===1 && Object.hasOwn(extra,'confirmationBlock')
      && Number.isSafeInteger(extra.confirmationBlock) && extra.confirmationBlock>=0);
  // A current node admits the write to its own mempool and names the hash it took.
  const mempoolAccepted=response===null && rpcEnvelope(answer,200,extra=>
    exactFields(extra,['confirmationBlock','lastBlockNumber','published','hash','disposition'])
    && extra.disposition==='mempool' && typeof hash==='string' && extra.hash===hash
    && blockNumber(extra.confirmationBlock) && blockNumber(extra.lastBlockNumber) && typeof extra.published==='boolean');
  // In production mode a current node that is not a staked validator refuses
  // before its mempool and publication: nothing was submitted, and this node takes no writes.
  if(rpcEnvelope(answer,400,extra=>exactFields(extra,['error']) && extra.error==='NOT_A_VALIDATOR')
    && exactFields(response,['message']) && typeof response.message==='string') return 'refused-not-validator';
  return response?.success!==false
    && !Object.hasOwn(response ?? {},'error') && (hashBound || relayAccepted || mempoolAccepted) ? 'accepted' : 'unknown';
}

// Resend gate for retrying the same signed bytes: `referenceBlock` is the kept
// confirmation's reference block R. A not-found answer that names a searched
// block gates a resend once it has searched through R+2; an answer without a
// block keeps its legacy reading. This does not prove a write can never run:
// that proof closes the signed bytes under the signer lock, records the last
// confirmed closing block `{number, hash}`, and requires 11 + 5 confirmed
// blocks after it on a known build (`forks.referenceBlockRoom10`, or verified
// deployment evidence for commit `e6af8f4023fa4e77f482503dae97f1ca00834bf9`).
export function storageWriteAbsent(status, transaction, referenceBlock) {
  const through = blockNumber(referenceBlock) && referenceBlock <= Number.MAX_SAFE_INTEGER - 2 ? referenceBlock + 2 : undefined;
  return storageWriteAbsentThrough(status, transaction, through);
}

// RPC authentication signs only the timestamp-bound header message. It never
// asks the operator wallet to sign or prepare another transaction.
export function storageWriteRpcSigner(signer, writer) {
  return signer?.claim===writer && typeof signer.sign==='function'
    ? async message=>`0x${Buffer.from(await signer.sign(Buffer.from(message))).toString('hex')}` : null;
}
