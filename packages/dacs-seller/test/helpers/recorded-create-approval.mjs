// Unshipped test helper: the approval that the seller's ledger keeps for one storage CREATE, rebuilt from the CREATE its wallet signed.
// The product matches such a line to a signed CREATE by all these fields, so a line with the address alone matches none.
export function recordedCreateApproval(signed, seller) {
  const { content } = signed, create = content.data[1], { metadata } = create, network = content.transaction_fee.network_fee, total = 2 + network;
  const debit = { storageFeeDem: '1', sellerAmountDem: '0', sdkGasDem: '1', networkFeeDem: String(network), rpcFeeDem: '0', additionalFeeDem: '0', totalDem: String(total), totalOs: `${total}000000000`, note: 'TEST' };
  return { approvalHash: `TEST-approval:${signed.hash}`, request: { method: 'sendTransaction', address: content.from, purpose: 'TEST approved CREATE', content: {
    kind: 'devnet-demo-artifact-storage-create', action: 'immutable DACS storage anchor CREATE', artifactKind: metadata.artifactKind, jobId: metadata.artifactBinding.jobId, owner: seller, wallet: content.from,
    logicalAddress: metadata.logicalAddress, storageAddress: content.to, programName: create.programName, contentHash: metadata.contentHash, envelopeHash: metadata.envelopeHash,
    ...(metadata.deliveryBinding ? { deliveryBinding: structuredClone(metadata.deliveryBinding) } : {}), exactStorageBytes: JSON.stringify(create.data), exactCreate: JSON.stringify(create), nonce: content.nonce,
    timestamp: content.timestamp, network: content.network, chainIdentity: content.chainIdentity, debit } } };
}
