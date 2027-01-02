import { savedWindowBuild } from '@kynesyslabs/dacs/substrate';

// The host answers synchronously in the purchase transaction. Only the exact request
// entrusted exclusively to this journal's wallet can use its key-call proof.
function exact(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Reflect.ownKeys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

export function ownWalletDelivery(read, { accountId, id }, requestHash) {
  const record = read({ accountId, operationId: id });
  if (typeof record?.then === 'function') {
    Promise.resolve(record).catch(() => {});
    return false;
  }
  if (!exact(record, ['operationId', 'complete', 'delivery']) || record.operationId !== id || record.complete !== true) return false;
  const { delivery } = record;
  return exact(delivery, ['state', 'requestHash']) && delivery.state === 'own-wallet' && delivery.requestHash === requestHash;
}

// The members of a key-call row that the signed bytes named by its hash also hold.
export const SIGNED_MEMBERS = Object.freeze(['nonce', 'referenceBlock']);

// The wallet checks the content and its hash, number and reference block under the
// number lock. Accept only the fields it writes at each step of that proof.
export function ownWalletCall(row, fields, contentOptional = false, signed = false) {
  const closing = Object.hasOwn(row, 'closing');
  const content = Object.hasOwn(row, 'contentJson');
  const required = signed ? fields.filter(name => !SIGNED_MEMBERS.includes(name) || Object.hasOwn(row, name)) : fields;
  if ((!content && !contentOptional) || typeof row.requestId !== 'string'
    || !exact(row, [...required, ...(content ? ['contentJson'] : []), ...(closing ? ['closing'] : [])])) return false;
  if (!closing) return true;
  const { build, block, proof, forks } = row.closing ?? {};
  return savedWindowBuild(build) && exact(block, ['number', 'hash']) && (exact(row.closing, ['build', 'block'])
    || (exact(row.closing, ['build', 'block', 'proof', ...(forks ? ['forks'] : [])]) && exact(proof, ['numberUsedBy', 'sameLogicalAddress'])
      && (!forks || exact(forks, ['l2psSettlement', 'referenceBlockRoom10']))));
}
