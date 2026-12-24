// The source uses bounded JSON RPC replies, not SDK/Axios transport wrappers.
// A success code alone cannot authorize recovery of an ambiguous submission.
import { decodeDemosUnknownTransactionStatus } from '@kynesyslabs/dacs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

export const STORAGE_WRITE_SUBMISSION_PROFILE = 'hash-or-validator-relay/v3';

export function rpcEnvelope(answer, result, extra) {
  return answer!==null && typeof answer==='object' && !Array.isArray(answer)
    && Object.keys(answer).length===4
    && ['result','response','require_reply','extra'].every(key=>Object.hasOwn(answer,key))
    && answer.result===result && answer.require_reply===false
    && (typeof extra==='function'?extra(answer.extra):answer.extra===extra);
}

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

// Whether the node took the broadcast write `hash` into its pool. The client package's embedded-wallet/sdk-provider.mjs holds the
// same text and says what it is; that package has no entry this one could import it from.
function broadcastTaken(answer, hash) {
  const exactly = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  const isBlockNumber = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!exactly(answer, ['result', 'response', 'require_reply', 'extra'])) return false;
  const { extra } = answer;
  return answer.result === 200 && answer.response === null && answer.require_reply === false
    && exactly(extra, ['confirmationBlock', 'lastBlockNumber', 'published', 'hash', 'disposition'])
    && isBlockNumber(extra.confirmationBlock) && isBlockNumber(extra.lastBlockNumber) && typeof extra.published === 'boolean'
    && typeof hash === 'string' && extra.hash === hash && extra.disposition === 'mempool';
}

export function classifyStorageWriteSubmission(answer, hash) {
  // In production mode a current node that is not a staked validator refuses
  // before its mempool and publication: nothing was submitted, and this node takes no writes.
  if(rpcEnvelope(answer,400,extra=>exactFields(extra,['error']) && extra.error==='NOT_A_VALIDATOR')
    && exactFields(answer.response,['message']) && typeof answer.response.message==='string') return 'refused-not-validator';
  return broadcastTaken(answer,hash) ? 'accepted' : 'unknown';
}

const searchedThrough=(checkedThroughBlock,referenceBlock)=>blockNumber(checkedThroughBlock)
  && blockNumber(referenceBlock) && referenceBlock<=Number.MAX_SAFE_INTEGER-2 && checkedThroughBlock>=referenceBlock+2;

// `referenceBlock` is the reference block R of the write's kept confirmation. The
// node executes such a write only in block R+1 or R+2 (later it can only record
// it as failed), so a not-found answer that names a searched block proves absence
// only once it has searched through R+2. An older answer names no block. A failed
// lookup never proves absence.
export function storageWriteAbsent(status, transaction, referenceBlock) {
  const unknown=decodeDemosUnknownTransactionStatus(status);
  if(unknown===null) return false;
  if(unknown.checkedThroughBlock!==null && !searchedThrough(unknown.checkedThroughBlock,referenceBlock)) return false;
  const notFound=(rpcEnvelope(transaction,400,null) && transaction.response==='error')
    || (transaction?.response===null && rpcEnvelope(transaction,404,extra=>
      exactFields(extra,['reason','checkedThroughBlock']) && extra.reason==='not_found'
      && searchedThrough(extra.checkedThroughBlock,referenceBlock)));
  return notFound;
}

export function storageWriteAccountNonce(value) {
  return Number.isSafeInteger(value) && value>=0 ? value
    : typeof value==='string' && /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// RPC authentication signs only the timestamp-bound header message. It never
// asks the operator wallet to sign or prepare another transaction.
export function storageWriteRpcSigner(signer, writer) {
  return signer?.claim===writer && typeof signer.sign==='function'
    ? async message=>{assertKitOperationAdmitted('storageWriteRpcSigner');return `0x${Buffer.from(await signer.sign(Buffer.from(message))).toString('hex')}`;} : null;
}
