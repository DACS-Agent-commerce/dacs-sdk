import assert from 'node:assert/strict';
import test from 'node:test';
import * as evidence from '@kynesyslabs/dacs/evidence';

test('the evidence entry exposes the node source alongside the proof readers', () => {
  assert.deepEqual(Object.keys(evidence).sort(), [
    'EVIDENCE_CONTRACT_VERSION', 'EVIDENCE_HARD_LIMITS', 'MAX_WRITE_PROOF_AGE_MS', 'RELEASE_BLOCKS',
    'STATE_COMMIT_OFFSET_BLOCKS', 'catchUp', 'checkedBlocks', 'createDemosSource', 'evaluateWriteCapacity',
    'expectedOwnWrite', 'expectedPeerWrite', 'isRecordGone', 'isValidStorageAddress', 'measureAndCheckWriteCapacity',
    'nodeCanonicalJson', 'nodeJcs', 'paymentInCheckedBlock', 'paymentProgressStatus', 'provePayment',
    'provenOtherRecord', 'readRecordReceipt', 'readStoredWrite', 'startFor', 'stateFactsFromRaw', 'storageLimits', 'stored',
    'trustFrom', 'verifyStateEvidence',
    'verifyStorageEntry', 'whatWriteDid',
  ].sort());
  assert.equal(typeof evidence.createDemosSource, 'function');
});
