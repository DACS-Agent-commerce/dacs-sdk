import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonicalize, contentHash, demosSignedTransactionProofHash, fixedPriceAgreementLogicalAddress,
  logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { createDemosSource, storageLimits } from '@kynesyslabs/dacs/evidence';

register('../../../test/fixtures/wire-typescript-loader.mjs', import.meta.url);
const { buildSignedChain, makeTree } = await import('../../../test/substrate/fixtures/evidence-state/builder.ts');
// The native receipt has already been checked when the second gate runs. Only
// its unused Vet reader constructor is omitted here. The storage verifier is real.
const hook = registerHooks({ resolve(name, context, next) {
  if (name === '../dacs/sr2-receipts.mjs' && context.parentURL.endsWith('/host/two-sided-composition.mjs')) {
    return { shortCircuit: true, url: 'data:text/javascript,export const createAuthenticatedReceiptReader = () => ({})' };
  }
  return next(name, context);
} });
const { recordPorts } = await import('../src/host/two-sided-composition.mjs');
hook.deregister();

test('the buyer checks an Agreement against the signed walk and the same storage root after reopening', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER)');
  const wallet = '0x' + 'ab'.repeat(32), writer = 'did:demos:agent:' + wallet.slice(2);
  const genesisHash = 'f'.repeat(64), network = 'testnet', blockNumber = 103;
  const jobId = '01K0000000000000000000000C', artifact = { jobId, terms: { jobId } };
  const logicalAddress = fixedPriceAgreementLogicalAddress(jobId), programName = logicalToStorageProgramName(logicalAddress);
  const nativeAddress = 'stor-' + '4'.repeat(40), hash = contentHash(artifact);
  const metadata = { logicalAddress, contentHash: hash, envelopeHash: sha256Hex(canonicalize(artifact)), artifactKind: 'Agreement' };
  const operation = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: nativeAddress, programName, metadata, data: artifact };
  const content = { from: wallet, to: nativeAddress, network, chainIdentity: genesisHash,
    nonce: 3, type: 'storageProgram', data: ['storageProgram', operation], amount: '0', timestamp: 10,
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0' }, gcr_edits: [] };
  const tx = sha256Hex(JSON.stringify(content)), authorizedTransaction = { hash: tx, content, signature: { type: 'ed25519' } };
  const tree = makeTree(wallet, [{ label: 'agreement', storageAddress: nativeAddress, logicalAddress, metadata, value: artifact,
    createdByTx: tx, lastModifiedByTx: tx }]);
  const { raw, validatorRows, trust, input } = buildSignedChain({ owner: wallet, tree, genesisHash, widePoolFrom: null,
    transactionsFor: (_, h) => h === blockNumber ? [tx] : [] });
  const point = input.packet.point.history.find(entry => entry.height === blockNumber);
  const { dataHash: valueHash, metadataHash } = tree.items[0].record;
  const proof = { proofVersion: '1', chainIdentity: genesisHash, writer: wallet, operation: 'create',
    signedTransactionHash: demosSignedTransactionProofHash(authorizedTransaction), finalityProofHash: point.hash,
    nativeRead: { programName, valueHash, metadataHash, observedAt: 1 } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress, observedAt: 1,
    transactionRef: { kind: 'demos-storage-program', value: tx }, contentHash: hash, nonce: '3',
    blockRef: { height: String(blockNumber), id: point.hash, timestamp: point.timestampMs },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  const plan = { stage: 'verified', authorizationProfile: 'embedded-storage-anchor-create', logicalAddress, writer,
    transactionHash: tx, hash, authorizedTransaction };
  let signed = false, walks = 0;
  const source = createDemosSource({ node: 'https://offline.invalid', limits: storageLimits(0), async fetchImpl(_, init) {
    if (init.method === 'GET') return Response.json({ success: true, storageAddress: nativeAddress, data: artifact });
    const { message, data } = JSON.parse(init.body).params[0];
    const reply = response => Response.json({ result: 200, response });
    if (message === 'getStorageProof') return reply({ proofs: [tree.entries[nativeAddress]], asOfBlock: raw.asOfBlock });
    if (message === 'getValidatorSet') return reply({ blockNumber: data.blockNumber, validators: validatorRows });
    assert.equal(message, 'getBlockSegment');
    walks++;
    const headers = raw.blocks.map(b => !signed && b.number === blockNumber ? { ...b, signatures: {} } : b);
    return reply({ from: data.from, to: data.to, head: data.to, headers });
  } });
  const sourceCapability = { pins: { network, chainIdentity: genesisHash }, async readRpc(_, { params: [{ message }] }) {
    if (message === 'getTransactionStatus') return { result: 200, response: { state: 'included', blockNumber } };
    assert.equal(message, 'getTxByHash');
    return { result: 200, response: { ...authorizedTransaction, blockNumber, status: 'confirmed' } };
  } };
  const open = () => recordPorts({
    db, operationFor: () => ({ terms: { buyer: { wallet }, protocol: { jobId, partyCheck: 'two-sided' } },
      state: { protocol: { planned: { plan: { agreementHash: hash } } } } }),
    source, start: trust, clock: () => ({ now: input.clock.evaluatedAtMs, uncertainty: 0 }),
    walletAgreement: { sourceCapability, journal: { entries: async () => [['sr2/adapter/plan', structuredClone(plan)]] } },
    finalResultFrom: 'not-active', maxFutureSkewMs: 0,
  }).records;
  const request = { jobId, artifact, receipt };
  const reader = open();
  assert.equal(await reader.agreementStored(request), false);
  assert.equal(walks, 1);
  signed = true;
  assert.equal(await reader.agreementStored(request), true);
  assert.equal(await open().agreementStored(structuredClone(request)), true);
  assert.equal(walks, 3);
});
