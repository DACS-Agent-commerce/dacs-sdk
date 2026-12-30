// Private to the joined buyer. The record writer has already claimed the durable writing row.
// Bind that exact envelope to this invocation and its paid journal view, never to the session at large.
import { canonicalize, contentHash, isCompositeVerificationRecord, partyVetCompositeAddress } from '@kynesyslabs/dacs';
import { addressForClaim, canonicalSignature, claimForAddress, verifyDemosSignature } from '../signatures.mjs';

export const BUYER_RECORD = 'CompositeVerificationRecord';
export const BUYER_RECORD_KIND = 'devnet-buyer-composite-storage-create';
// Only the wallet that entered this permit can attest to the request it took.
// The bridge must still find its exact durable row under the wallet lock.
export const uncalledBuyerRequests = new WeakMap();
const claims = new WeakMap(), active = new WeakMap();

export function signedBuyerRecord(record, writer, logicalAddress) {
  try {
    const sig = record.signature;
    return isCompositeVerificationRecord(record) && record.evaluatedParty !== writer
      && sig.signer === writer && sig.algorithm === 'ed25519' && canonicalSignature(sig.value) === sig.value
      && claimForAddress(addressForClaim(writer)) === writer
      && logicalAddress === partyVetCompositeAddress(record.jobId, record.evaluatedParty)
      && verifyDemosSignature({ address: addressForClaim(writer), message: 'dacs-composite:v1:' + contentHash(record), signature: sig.value });
  } catch { return false; }
}

// A storage closing mark belongs to this path only for the buyer's own
// signed record. Seller demo publications carry their own artifact binding.
export function signedBuyerCreate(content) {
  const op = content.data?.[1];
  return op?.metadata?.artifactKind === BUYER_RECORD && !Object.hasOwn(op.metadata, 'artifactBinding')
    && signedBuyerRecord(op.data, claimForAddress(content.from), op.metadata.logicalAddress)
    && op.metadata.contentHash === contentHash(op.data);
}

export function buyerRecordClaim(operation, record, guard, feeCeilingOs) {
  const { buyer, seller, protocol } = operation.terms;
  const writer = claimForAddress(buyer.wallet), logicalAddress = partyVetCompositeAddress(protocol.jobId, seller.claim);
  if (protocol.partyCheck !== 'two-sided' || record.jobId !== protocol.jobId || record.evaluatedParty !== seller.claim
    || !signedBuyerRecord(record, writer, logicalAddress) || typeof guard !== 'function'
    || typeof feeCeilingOs !== 'string' || !/^[1-9][0-9]*$/.test(feeCeilingOs)) throw new TypeError('invalid buyer record claim');
  const claim = () => guard();
  claims.set(claim, { writer, logicalAddress, feeCeilingOs, bytes: canonicalize(record) });
  return claim;
}

export const hasBuyerRecord = journal => active.has(journal);
export const isBuyerClaim = claim => claims.has(claim);

export async function withBuyerRecord(journal, claim, input, limit, fail, run) {
  const order = claims.get(claim);
  if (!order || active.has(journal) || input.artifactKind !== BUYER_RECORD || limit !== order.feeCeilingOs
    || input.writer !== order.writer || input.logicalAddress !== order.logicalAddress
    || canonicalize(input.artifact) !== order.bytes) fail('invalid', 'a bound buyer record claim is required');
  claims.delete(claim);
  claim();
  active.set(journal, order);
  try { return await run(); }
  finally { active.delete(journal); }
}

// Rechecked by the paid preview, wallet planner and relay against their own copy of the CREATE.
export function matchesBuyerRecord(journal, content) {
  const order = active.get(journal), op = content?.data?.[1];
  return !!order && content.from === addressForClaim(order.writer) && op?.metadata?.artifactKind === BUYER_RECORD
    && op.metadata.logicalAddress === order.logicalAddress && op.metadata.contentHash === contentHash(op.data)
    && canonicalize(op.data) === order.bytes;
}
