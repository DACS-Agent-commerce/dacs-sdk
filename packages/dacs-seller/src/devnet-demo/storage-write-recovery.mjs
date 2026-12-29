// The source uses bounded JSON RPC replies, not SDK/Axios transport wrappers.
// A success code alone cannot authorize recovery of an ambiguous submission.
import { EXECUTION_WINDOW_BLOCKS, rpcEnvelope, storageWriteAbsentThrough, storageWriteAccountNonce } from '@kynesyslabs/dacs/substrate';
import { broadcastTaken } from '@kynesyslabs/dacs-client/node-wallet';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { executionWindow } from './write-exclusion.mjs';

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
  // In production mode a current node that is not a staked validator refuses
  // before its mempool and publication: nothing was submitted, and this node takes no writes.
  if(rpcEnvelope(answer,400,extra=>exactFields(extra,['error']) && extra.error==='NOT_A_VALIDATOR')
    && exactFields(answer.response,['message']) && typeof answer.response.message==='string') return 'refused-not-validator';
  // Only a complete reply envelope can name a taken write here.
  return rpcEnvelope(answer,200,()=>true) && broadcastTaken(answer,hash) ? 'accepted' : 'unknown';
}

// A retry sends the same signed bytes. Even on a build without a last block,
// a reply that names a search height must cover the full search window.
// Releasing a reservation requires the separate saved proof.
export function storageWriteAbsent(status, transaction, referenceBlock, signedReference = referenceBlock) {
  const window = executionWindow() ?? EXECUTION_WINDOW_BLOCKS;
  const reference = blockNumber(referenceBlock) && blockNumber(signedReference) ? Math.max(referenceBlock, signedReference) : null;
  const through = reference !== null && reference <= Number.MAX_SAFE_INTEGER - window ? reference + window : undefined;
  return storageWriteAbsentThrough(status, transaction, through);
}

// RPC authentication signs only the timestamp-bound header message. It never
// asks the operator wallet to sign or prepare another transaction.
export function storageWriteRpcSigner(signer, writer) {
  return signer?.claim===writer && typeof signer.sign==='function'
    ? async message=>{assertKitOperationAdmitted('storageWriteRpcSigner');return `0x${Buffer.from(await signer.sign(Buffer.from(message))).toString('hex')}`;} : null;
}
