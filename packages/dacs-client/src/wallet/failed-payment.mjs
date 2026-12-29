import { createHash } from 'node:crypto';
import { endedWrite } from './create-end.mjs';
import { failureUsesNumber, namesReferenceBlockRule, neverAppliesAgain } from './reference-block-window.mjs';
import { provenEnd } from './native-dispatch-history.mjs';
import { includedInBlock } from './storage-write-fate.mjs';

// A payment at this number needs its own durable outcome. Match the intent
// against the signed record even when the wallet lane has moved on.
export async function endedAtNumber(source, nonce, signed, record) {
  if (signed?.content?.type !== 'native') return endedWrite(source, signed, record);
  if (signed.content.nonce !== nonce || typeof signed.hash !== 'string' || !/^[a-f0-9]{64}$/.test(signed.hash)) return false;
  const { journal, pins } = source;
  if (record && (record.pinVersion !== pins.pinVersion
    || createHash('sha256').update(Buffer.from(record.bytes, 'base64')).digest('hex') !== record.artifactHash)) return false;
  const row = await journal.get('devnet/native-transfer/' + signed.hash);
  return row?.hash === signed.hash && row.nonce === nonce
    && ['network', 'chainIdentity', 'pinVersion'].every(key => row.networkBinding?.[key] === pins[key])
    && JSON.stringify(row.signedTransaction) === JSON.stringify(signed)
    && (row.stage === 'observed' || provenEnd(row, signed, pins, nonce));
}

// The confirmed block must still list each payment already read in it.
// A closing block for an execution window alone records no inclusion.
function agreesWithBlock(block, row) {
  const { hash, receipt } = row, failure = row.closing?.failure ?? row.failure;
  const listed = proof => proof.blockHash === block.hash && includedInBlock(block, hash, block.number);
  return (receipt?.blockNumber !== block.number || (receipt.hash === hash && listed(receipt)))
    && (typeof failure?.usedByFailure !== 'boolean' || failure.blockNumber !== block.number || listed(failure));
}

// A node may advance while the payment is read. The rules at the failed block
// and the connection that supplied them must still be the same.
export async function confirmedFailure(info, block, atNumber, binding, { node, context, recover }) {
  if (!atNumber.every(row => agreesWithBlock(block, row))) return null;
  const blockNumber = block.number;
  const last = await node('getNetworkInfo', {});
  if (!neverAppliesAgain(last, blockNumber) || !namesReferenceBlockRule(info) || !namesReferenceBlockRule(last)
    || info.nodeVersion.version !== last.nodeVersion.version || info.nodeVersion.commit !== last.nodeVersion.commit
    || info.chainId !== last.chainId) return null;
  for (const name of ['referenceBlockRoom10', 'nonceEnforcement', 'nonceIntegrity']) {
    const before = info.forks[name], after = last.forks[name];
    if (before?.activated !== after?.activated || before?.activationHeight !== after?.activationHeight) return null;
  }
  if (!binding.connectionId || (await context()).connectionId !== binding.connectionId
    || (await recover(binding)).connectionId !== binding.connectionId) return null;
  return { usedByFailure: failureUsesNumber(last, blockNumber) };
}
