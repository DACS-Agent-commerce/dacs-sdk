import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  canonicalize, contentHash, demosSignedTransactionProofHash, fixedPriceAgreementLogicalAddress,
  logicalToStorageProgramName, sha256Hex,
} from '@kynesyslabs/dacs';
import { nodeCanonicalJson } from '@kynesyslabs/dacs/evidence';

// Keep the saved order, approved transaction and receipt independent of the node's verdict.
const reads = [];
let answer;
globalThis.readAgreementStorage = input => { reads.push(input); return answer; };
const hook = registerHooks({ resolve(name, context, next) {
  if (context.parentURL?.endsWith('/host/two-sided-composition.mjs')) {
    const module = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
    if (name === '../dacs/sr2-receipts.mjs') return module('export const createAuthenticatedReceiptReader = () => ({})');
    if (name === '@kynesyslabs/dacs/evidence') return module('export * from ' + JSON.stringify(next(name, context).url)
      + '; export const readStoredWrite = input => globalThis.readAgreementStorage(input)');
  }
  return next(name, context);
} });
const { recordPorts } = await import('../src/host/two-sided-composition.mjs');
hook.deregister();

const genesisHash = 'f'.repeat(64), network = 'testnet', wallet = '0x' + 'a'.repeat(64);
const writer = 'did:demos:agent:' + wallet.slice(2);
const block = { hash: '8'.repeat(64), height: 12, timestampMs: 1000 };
function purchase(jobId) {
  const logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
  const artifact = { jobId, terms: { jobId } }, hash = contentHash(artifact);
  const nativeAddress = 'stor-' + '4'.repeat(40), programName = logicalToStorageProgramName(logicalAddress);
  const metadata = { logicalAddress, artifactKind: 'Agreement', contentHash: hash };
  const operation = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: nativeAddress, programName, metadata, data: artifact };
  const content = { from: wallet, to: nativeAddress, network, chainIdentity: genesisHash,
    nonce: 3, type: 'storageProgram', data: ['storageProgram', operation], amount: '0', timestamp: 10,
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0' }, gcr_edits: [] };
  const transactionHash = sha256Hex(JSON.stringify(content));
  const authorizedTransaction = { hash: transactionHash, content, signature: { type: 'ed25519' } };
  const signedTransactionHash = demosSignedTransactionProofHash(authorizedTransaction);
  const valueHash = sha256Hex(nodeCanonicalJson(artifact)), metadataHash = sha256Hex(nodeCanonicalJson(metadata));
  const proof = { proofVersion: '1', chainIdentity: genesisHash, writer: wallet, operation: 'create',
    signedTransactionHash, finalityProofHash: block.hash, nativeRead: { programName, valueHash, metadataHash, observedAt: 1 } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress, observedAt: 1,
    transactionRef: { kind: 'demos-storage-program', value: transactionHash }, contentHash: hash, nonce: '3',
    blockRef: { height: String(block.height), id: block.hash, timestamp: block.timestampMs },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  const plan = { stage: 'verified', authorizationProfile: 'embedded-storage-anchor-create', logicalAddress, writer,
    transactionHash, hash, authorizedTransaction };
  const order = { id: jobId, terms: { buyer: { wallet }, protocol: { jobId, partyCheck: 'two-sided' } },
    state: { protocol: { planned: { plan: { agreementHash: hash } } } } };
  const entries = [['sr2/adapter/plan', plan]];
  const open = () => recordPorts({
    db: {}, operationFor: () => structuredClone(order), clock: () => ({ now: 1000, uncertainty: 0 }),
    start: { chain: { genesisHash }, checkpoint: { height: 10, hash: '1'.repeat(64) } },
    walletAgreement: { sourceCapability: { pins: { network, chainIdentity: genesisHash } },
      journal: { entries: async () => structuredClone(entries) } },
    finalResultFrom: 'not-active', maxFutureSkewMs: 0,
  }).records;
  return { open, order, entries, input: { jobId, artifact, receipt }, metadataHash, transactionHash, signedTransactionHash };
}

test('a saved two-sided Agreement needs its own proven CREATE before the buyer can use its receipt', async () => {
  for (const job of ['01K0000000000000000000000A', '01K0000000000000000000000B']) {
    const { open, order, entries, input, metadataHash, transactionHash, signedTransactionHash } = purchase(job);
    const records = open();
    answer = { state: 'unknown', reason: 'evidence-unavailable', next: 'read-again' };
    assert.equal(await records.agreementStored(input), false);
    assert.equal(reads.at(-1).expected.kind, 'storage-write');
    assert.equal(reads.at(-1).expected.transactionHash, transactionHash);
    assert.equal(reads.at(-1).expected.signedTransactionHash, signedTransactionHash);
    answer = { state: 'stored', block, metadataHash };
    assert.equal(await records.agreementStored(input), true);
    assert.equal(await open().agreementStored(structuredClone(input)), true);
    answer = { ...answer, block: { ...block, height: block.height + 1 } };
    assert.equal(await open().agreementStored(input), false);
    const count = reads.length;
    order.terms.protocol.partyCheck = 'damaged';
    assert.equal(await open().agreementStored(input), false);
    delete order.terms.protocol.partyCheck;
    assert.equal(await open().agreementStored(input), false);
    order.terms.protocol.partyCheck = 'two-sided';
    entries.length = 0;
    assert.equal(await open().agreementStored(input), false);
    assert.equal(reads.length, count);
  }
});
