import { canonicalize, compositeVerificationAddress, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { NOW } from './protocol-fixture.mjs';

const hash = value => sha256Hex(canonicalize(value));

export function receiptFor(record, observedAt = NOW) {
  const logicalAddress = compositeVerificationAddress(record.jobId, record.evaluatedParty);
  const writer = record.signature.signer;
  const proof = {
    proofVersion: '1', chainIdentity: hash('chain'), operation: 'create',
    writer: '0x' + writer.split(':').at(-1),
    signedTransactionHash: hash(['signed', record]), finalityProofHash: hash('finality'),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash: hash(record) },
  };
  return {
    receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', observedAt, logicalAddress,
    nativeAddress: 'stor-' + hash(logicalAddress).slice(0, 40), nonce: '3', contentHash: contentHash(record),
    transactionRef: { kind: 'demos-storage-program', value: hash(['transaction', record]) },
    blockRef: { id: hash('block'), height: '3', timestamp: NOW - 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
}
