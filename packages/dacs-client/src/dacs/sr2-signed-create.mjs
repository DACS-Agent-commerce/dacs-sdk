import { sha256Hex } from '@kynesyslabs/dacs';
import { signedFeesOs } from '../wallet/signed-write-fees.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo, verifyTransactionSignature } from './transaction-signature-domain.mjs';
import { deriveStorageAddress } from './wallet-transactions.mjs';

// Only a complete CREATE for a different target can be set aside.
function matchesOrIncomplete(signed, plan, record, source) {
  const bytes = Buffer.from(JSON.stringify(signed));
  if (typeof record.operationId !== 'string' || !record.operationId
    || bytes.toString('base64') !== record.bytes || sha256Hex(bytes) !== record.artifactHash) return true;
  const { content, hash, signature } = signed, create = content?.data?.[1], logical = create?.metadata?.logicalAddress;
  if (content?.to === plan.nativeAddress || logical === plan.logicalAddress) return true;
  if (content?.type !== 'storageProgram' || content.from !== plan.owner || content.from_ed25519_address !== plan.owner
    || (content.network !== undefined && content.network !== source.pins.network)
    || (content.chainIdentity !== undefined && content.chainIdentity !== source.pins.chainIdentity)
    || !Number.isSafeInteger(content.nonce) || content.nonce < 1 || !Number.isSafeInteger(content.timestamp) || content.timestamp < 0
    || ![0, '0'].includes(content.amount) || signedFeesOs(content.transaction_fee) === null
    || !Array.isArray(content.data) || content.data.length !== 2 || content.data[0] !== 'storageProgram'
    || create?.operation !== 'CREATE_STORAGE_PROGRAM' || !create.data || typeof logical !== 'string' || !logical
    || typeof create.programName !== 'string' || !create.programName || create.salt !== ''
    || content.to !== create.storageAddress || content.to !== deriveStorageAddress(plan.owner, create.programName, content.nonce, '')
    || !Array.isArray(content.gcr_edits) || content.gcr_edits.length !== 4 || content.gcr_edits[1]?.target !== content.to
    || !['balance', 'storageProgram', 'balance', 'nonce'].every((type, i) => content.gcr_edits[i]?.type === type)
    || sha256Hex(JSON.stringify(content)) !== hash || signature?.type !== 'ed25519') return true;
  return false;
}

// One verifier per journal pass. Older records can use the bare hash. Read the domain only for a signature that needs it.
export function holdsSignedCreate(source) {
  let domain;
  return async (signed, plan, record) => {
    try { if (matchesOrIncomplete(signed, plan, record, source)) return true; } catch { return true; }
    const verifies = form => verifyTransactionSignature({ address: plan.owner, hash: signed.hash, signature: signed.signature.data, domain: form });
    if (verifies(BARE_HASH_DOMAIN)) return false;
    if (!domain) {
      const reply = await source.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
      if (reply?.result !== 200) throw new Error('the signature domain is unavailable');
      domain = signatureDomainFromNetworkInfo(reply.response);
    }
    return !verifies(domain);
  };
}
