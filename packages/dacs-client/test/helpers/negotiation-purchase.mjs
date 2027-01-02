import { contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { valuesDigest } from '../../src/dacs/rfq-approval.mjs';
import { database, digest, feeLimits, generatedAt, snapshot } from './rfq-buyer.mjs';

import { wireProfile } from './rfq-buyer.mjs';
export const chain = wireProfile.chainIdentity;
export function prepared(t, options) {
  const w = database(t, options), row = w.read();
  row.terms.domain = { network: row.terms.network, rail: row.terms.rail, chainIdentity: chain };
  row.termsHash = contentHash(row.terms);
  Object.assign(snapshot(row), { termsHash: row.termsHash, valuesDigest: valuesDigest(row, feeLimits) });
  w.replace(row);
  return w;
}

export function sellerAnswer(row, committedAt = generatedAt + 1000) {
  const { hash: agreementHash, terms: { jobId, listing, buyer, seller, price } } = row.state.protocol.agreement;
  const record = { finalityCommitmentVersion: '1', jobId, agreementHash, pattern: 'rfq', listingRef: listing, parties: [buyer, seller], createdAt: committedAt,
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 3).toString('base64url') } };
  const nativeAddress = 'storage', writeTxHash = digest('commit');
  const receipt = { logicalAddress: finalityCommitmentAddress(jobId), nativeAddress, writer: seller, substrate: 'demos',
    state: 'finalized', observationDisposition: 'established', contentHash: contentHash(record),
    transactionRef: { kind: 'demos-storage-program', value: writeTxHash }, blockRef: { timestamp: committedAt } };
  const commitment = { record, nativeAddress, anchorTxRef: { kind: 'storage-program', address: nativeAddress, writeTxHash },
    anchorReceipt: structuredClone(receipt), logicalAddress: receipt.logicalAddress, agreementHash, recordKind: 'finality', resumed: true, committedAt };
  return { commitment, receipt, sellerReceipt: { agreementHash, reservedMaximumOs: String(BigInt(price.amountOs) + 10n) } };
}
