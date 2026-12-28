// The plan of one payment-evidence CREATE: its content, its approval request, its debit and the check of the finalized content.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { EmbeddedWalletError } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { isObject, isHeight, sameJson } from './payment-evidence-intake.mjs';
import { storageFeeOs } from './signed-write-fees.mjs';

export const OS_PER_DEM = 1_000_000_000n;
export const GAS_DEM = 1n;
const BUILT_CONTENT_MEMBERS = ['type', 'from', 'to', 'data', 'nonce', 'timestamp', 'network', 'chainIdentity'];
const FINAL_CONTENT_KEYS = [...BUILT_CONTENT_MEMBERS, 'reference_block', 'amount', 'from_ed25519_address', 'transaction_fee', 'gcr_edits'].sort().join();

// The storage fee, gas, network and RPC fee of the CREATE in whole DEM, and its total debit in OS.
export function debitOf(operation, networkFeeDem, rpcFeeDem) {
  const storageFeeDem = storageFeeOs(operation.data) / OS_PER_DEM;
  return { storageFeeDem, totalDebitOs: String((storageFeeDem + GAS_DEM + networkFeeDem + rpcFeeDem) * OS_PER_DEM) };
}

// The CREATE as the journal checks it, its approval request, and the closure that compares the SDK's finalized content with both.
// Like the SR-2 adapter's source writes, the CREATE names the pinned network and chain in its content and the source's transport
// binding in its metadata, which the seller host's readback requires. Neither the plan nor the request has a block height.
export function planCreate(request, { signer, nonce, timestamp, networkFeeDem, rpcFeeDem, pins, networkBinding, assertUnlocked }) {
  const storageAddress = deriveStorageAddress(signer, request.programName, nonce, '');
  const transaction = buildStorageProgramCreatePayload({ from: signer, storageAddress, programName: request.programName,
    logicalAddress: request.logicalAddress, signedListing: request.artifact, nonce, timestamp });
  Object.assign(transaction.content, { network: pins.network, chainIdentity: pins.chainIdentity });
  const operation = transaction.content.data[1], envelopeHash = sha256Hex(canonicalize(request.artifact));
  operation.metadata = { logicalAddress: request.logicalAddress, artifactKind: request.artifactKind, contentHash: request.receiptContentHash, envelopeHash, networkBinding };
  const amountOf = dem => String(dem * OS_PER_DEM);
  const { storageFeeDem, totalDebitOs } = debitOf(operation, networkFeeDem, rpcFeeDem);
  const fee = { network_fee: amountOf(networkFeeDem), rpc_fee: amountOf(rpcFeeDem), additional_fee: amountOf(0n), rpc_address: null };
  const storageContext = { operation: 'CREATE_STORAGE_PROGRAM', sender: signer, data: { variables: operation, metadata: operation.metadata } };
  const edits = [
    { type: 'balance', operation: 'remove', isRollback: false, account: signer, txhash: '', amount: amountOf(storageFeeDem) },
    { type: 'storageProgram', target: storageAddress, isRollback: false, txhash: '', context: storageContext },
    { type: 'balance', account: signer, operation: 'remove', amount: amountOf(GAS_DEM), txhash: '', isRollback: false },
    { type: 'nonce', operation: 'add', account: signer, amount: 1, txhash: '', isRollback: false },
  ];
  const debit = { storageFeeOs: String(storageFeeDem * OS_PER_DEM), gasOs: String(GAS_DEM * OS_PER_DEM), networkFeeOs: String(networkFeeDem * OS_PER_DEM),
    rpcFeeOs: String(rpcFeeDem * OS_PER_DEM), additionalFeeOs: '0', totalOs: totalDebitOs };
  const approvalRequest = { method: 'sendTransaction', address: signer,
    purpose: `Create immutable ${request.artifactKind} for job ${request.jobId}. Total debit ${totalDebitOs} OS.`,
    content: { kind: 'payment-evidence-storage-create', action: 'immutable DACS storage anchor CREATE', artifactKind: request.artifactKind,
      jobId: request.jobId, owner: request.writer, wallet: signer, logicalAddress: request.logicalAddress, storageAddress,
      programName: request.programName, contentHash: request.receiptContentHash, envelopeHash, exactCreate: JSON.stringify(operation),
      nonce, timestamp, network: pins.network, chainIdentity: pins.chainIdentity, debit } };
  const built = transaction.content;
  // The SDK adds reference_block to its copy: any height passes here, and `signPlanned` judges it by the node's rule. Every other member
  // must be the approved one.
  function finalContent(content) {
    assertUnlocked();
    const unchanged = isObject(content) && Object.keys(content).sort().join() === FINAL_CONTENT_KEYS && isHeight(content.reference_block)
      && BUILT_CONTENT_MEMBERS.every(name => sameJson(content[name], built[name])) && content.from_ed25519_address === signer
      && content.amount === amountOf(0n) && sameJson(content.transaction_fee, fee) && sameJson(content.gcr_edits, edits);
    if (!unchanged) throw new EmbeddedWalletError('payload_mismatch', 'the finalized CREATE differs from the approved content, fee or edits; nothing was signed');
    return { totalDebitOs, feeDebitOs: totalDebitOs };
  }
  return { transaction, approvalRequest, finalContent };
}
