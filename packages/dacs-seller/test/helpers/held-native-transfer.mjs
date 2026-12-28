// The native send after the wallet adds the node's fees, signer, edits and reference block.
// The HTTPS fixture reports a head of one and charges one DEM for the network and zero for RPC.
export function heldNativeTransfer({ from, to, amount, nonce, timestamp }) {
  const content = {
    type: 'native', from, to, amount, data: ['native', { nativeOperation: 'send', args: [to, amount] }], nonce, timestamp,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    from_ed25519_address: from,
    gcr_edits: [
      { type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount },
      { type: 'balance', operation: 'add', isRollback: false, account: to, txhash: '', amount },
      { type: 'balance', account: from, operation: 'remove', amount: '1000000000', txhash: '', isRollback: false },
      { type: 'nonce', operation: 'add', account: from, amount: 1, txhash: '', isRollback: false },
    ],
    reference_block: 1,
  };
  return { content, signature: null, hash: '', status: '', blockNumber: null };
}
