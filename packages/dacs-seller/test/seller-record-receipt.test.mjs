import test from 'node:test';
import { READ_PEER_CREATE } from '../src/dacs/demos-sr2-adapter.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, compositeVerificationAddress, contentHash, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { account, buyer, genesisHash, jobId, seller, txHash, world } from './helpers/seller-checks-world.mjs';

function open(t, reader) {
  const dir = mkdtempSync(join(tmpdir(), 'record-receipt-'));
  const to = 'stor-' + 'a'.repeat(40);
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to,
    programName: logicalToStorageProgramName(compositeVerificationAddress(jobId, seller)) };
  const row = { hash: txHash, status: 'confirmed', content: { type: 'storageProgram', to, data: ['storageProgram', op] } };
  const provider = { reader, node: 'https://node.example.invalid/', recordProof: { finalResultFrom: 'not-active', readTransaction: async () => ({ row }) },
    fetchImpl: async (_, init) => Response.json({ result: 200, response: JSON.parse(init.body).params[0].data.start ? [] : [row] }) };
  const w = world(dir, { provider, parts: { stored: async () => true } });
  t.after(async () => { await w.close(); rmSync(dir, { recursive: true, force: true }); });
  return { receiptOf: w.state.provider.receiptOf, stop: w.stop };
}

test('a buyer record with no signer is held before the passive read', async t => {
  const { receiptOf } = open(t, { read: assert.fail });
  assert.equal(await receiptOf({ jobId, evaluatedParty: seller }), null);
});

test('the buyer verifier receives the lifetime signal and a late valid answer is held', async t => {
  const artifact = { jobId, evaluatedParty: seller, signature: { signer: buyer } };
  const logicalAddress = compositeVerificationAddress(jobId, seller);
  const proof = { proofVersion: '1', chainIdentity: genesisHash, writer: '0x' + account, operation: 'create',
    signedTransactionHash: txHash, finalityProofHash: txHash,
    nativeRead: { observedAt: 1, programName: logicalToStorageProgramName(logicalAddress), valueHash: txHash } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer: buyer, state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress: 'stor-' + 'a'.repeat(40),
    observedAt: 1, transactionRef: { kind: 'demos-storage-program', value: txHash }, contentHash: contentHash(artifact), nonce: '3',
    blockRef: { height: '3', id: txHash, timestamp: 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  let received;
  const { receiptOf, stop } = open(t, {
    async read(address, options) {
      assert.equal(address, logicalAddress);
      const projection = await options[READ_PEER_CREATE](txHash, receipt.nativeAddress, options.signal);
      assert.equal(projection.hash, txHash);
      return { status: 'present', receipt, artifact };
    },
    verifyReceipt({ signal }) { received = signal; stop.abort(); return 'valid'; },
  });
  assert.equal(await receiptOf(artifact), null);
  assert.equal(received, stop.signal);
});
