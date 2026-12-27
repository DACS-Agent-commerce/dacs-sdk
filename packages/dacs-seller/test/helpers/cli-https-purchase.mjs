import assert from 'node:assert/strict';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD as RECORD } from '@kynesyslabs/dacs/wire';
import { createNodeObserver, createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, refuseSimulatedReply } from '../../src/dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { heldNativeTransfer } from './held-native-transfer.mjs';
import { buyer, seller as otherWriter } from './protocol-fixture.mjs';

const APPROVED_BINDING = Object.freeze({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion });
const OTHER_GENESIS = sha256Hex('TEST another chain');

// `transaction` hashed over its content and signed by `wallet` (a testWallet), as a Demos wallet signs it.
function signedBy(wallet, transaction) {
  transaction.hash = sha256Hex(JSON.stringify(transaction.content));
  transaction.signature = { type: 'ed25519', data: `0x${wallet.signBytes(Buffer.from(transaction.hash)).toString('hex')}` };
  return transaction;
}

// `writer`'s signed storage CREATE of `artifact` at `logicalAddress` on the approved chain.
export function signedCreate(writer, { artifact, artifactKind, logicalAddress, nonce, timestamp }) {
  const programName = logicalToStorageProgramName(logicalAddress);
  const transaction = buildStorageProgramCreatePayload({ from: writer.address, storageAddress: deriveStorageAddress(writer.address, programName, nonce), programName,
    logicalAddress, signedListing: artifact, nonce, timestamp });
  Object.assign(transaction.content, { from_ed25519_address: writer.address, network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  transaction.content.data[1].metadata = { logicalAddress, artifactKind, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)),
    networkBinding: { ...APPROVED_BINDING } };
  return signedBy(writer, transaction);
}

export function holdBuyerTransactions(node, { agreement, agreementAddress, payee, amountOs, now }) {
  // The buyer's signed Agreement CREATE and transfer are held in blocks two and three, after the Listing in block one; a CREATE
  // another writer signs, one for another chain, and a transfer whose amount or signature is not the payer's are refused unheld.
  const create = signedCreate(buyer, { artifact: agreement, artifactKind: 'Agreement', logicalAddress: agreementAddress, nonce: 1, timestamp: now });
  const otherChain = structuredClone(create);
  otherChain.content.chainIdentity = OTHER_GENESIS;
  assert.throws(() => node.holdAgreement({ agreement, signedTransaction: signedBy(buyer, otherChain) }), { message: 'TEST-held-agreement-mismatch:chainIdentity' });
  assert.throws(() => node.holdAgreement({ agreement, signedTransaction: signedCreate(otherWriter, { artifact: agreement, artifactKind: 'Agreement', logicalAddress: agreementAddress,
    nonce: 1, timestamp: now }) }), { message: 'TEST-held-agreement-mismatch:from' });
  assert.deepEqual(node.holdAgreement({ agreement, signedTransaction: create }), { txHash: create.hash, blockNumber: 2 });
  const transfer = signedBy(buyer, heldNativeTransfer({ from: buyer.address, to: payee, amount: amountOs, nonce: 2, timestamp: now + 1000 }));
  const otherAmount = structuredClone(transfer);
  otherAmount.content.data[1].args[1] = '1';
  assert.throws(() => node.holdTransfer({ signedTransaction: signedBy(buyer, otherAmount) }), { message: 'TEST-held-transfer-mismatch:amount' });
  const forged = structuredClone(transfer);
  forged.signature.data = `0x${'0'.repeat(128)}`;
  assert.throws(() => node.holdTransfer({ signedTransaction: forged }), { message: 'TEST-held-transfer-mismatch:signature' });
  assert.deepEqual(node.holdTransfer({ signedTransaction: transfer }), { txHash: transfer.hash, blockNumber: 3 });
  return { create, transfer };
}

// A read-only SR-2 reader of any writer's CREATE over `node`, set up as the passive Listing reader sets up its own.
export function passiveCreateReader(t, node, fetch) {
  const fetchImpl = async (url, options) => {
    const response = await fetch(url, options);
    await refuseSimulatedReply(response);
    return response;
  };
  const owner = createNodeTransportOwner({ endpoint: node.rpcUrl, transportAuthority: 'TEST-passive-create-reader', fetchImpl });
  t.after(() => owner.close());
  const observer = createNodeObserver({ owner, reviewedNodeReplies: true });
  return createDemosSr2Adapter({ rpcUrl: node.rpcUrl, journal: createInMemoryDemosSr2Journal(), fetchImpl: owner.fetchImpl, identityRecord: RECORD,
    observeIdentity: async ({ signal }) => (await observer.observe({ signal })).chainIdentity });
}
