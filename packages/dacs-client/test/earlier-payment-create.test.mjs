import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { earlierPayment } from '../src/devnet-demo/payment-attribution.mjs';

test('only a storage CREATE can stand for an earlier storage write before the verified Agreement', () => {
  const from = '0x' + 'a'.repeat(64), pins = { network: 'test', chainIdentity: 'chain', pinVersion: 'one' };
  const data = ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM' }];
  const signed = (nonce, data) => {
    const content = { from, nonce, type: 'storageProgram', data };
    return { content, hash: sha256Hex(JSON.stringify(content)), signature: { type: 'ed25519', data: 'fixture' } };
  };
  const signedProjection = signed(2, data);
  const proof = { proofVersion: '1', chainIdentity: pins.chainIdentity, writer: from, operation: 'create',
    signedTransactionHash: signedProjection.hash, finalityProofHash: 'proof',
    nativeRead: { programName: 'agreement', valueHash: 'value', observedAt: 1 } };
  const anchorReceipt = {
    receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    state: 'finalized', observationDisposition: 'established', logicalAddress: 'agreement',
    nativeAddress: 'program', contentHash: 'value', writer: 'did:demos:agent:' + from.slice(2), nonce: '2',
    transactionRef: { kind: 'demos-storage-program', value: signedProjection.hash },
    observedAt: 1, blockRef: { id: 'block', height: '1', timestamp: 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
  const operation = { state: { protocol: { agreement: { signedProjection, anchorReceipt, hash: 'value' } } } };
  const accepts = payload => {
    const tx = signed(1, payload);
    const lane = { signedTransaction: tx, hash: tx.hash, nonce: 1, networkBinding: pins };
    return earlierPayment([['devnet/native-transfer/' + tx.hash, structuredClone(lane)]], lane,
      { from, expectedNonce: 3 }, pins, 'current', operation);
  };
  assert.equal(accepts(data), true);
  assert.equal(accepts(['storageProgram', { operation: 'UPDATE_STORAGE_PROGRAM' }]), false);
  assert.equal(accepts([]), false);
  assert.equal(accepts(['native', data[1]]), false);
});
