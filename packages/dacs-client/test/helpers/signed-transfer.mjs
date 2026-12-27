import { createHash } from 'node:crypto';
import { SDK_GAS_OS, signedFeeOs } from '../../src/wallet/signed-write-fees.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

export const sender = createEphemeralWallet();

export function signedTransfer(content, signer = sender) {
  if (content.from !== signer.address || content.from_ed25519_address !== signer.address) throw new Error('test transfer needs its payer');
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { hash, content, signature: { type: 'ed25519', data: signer.signHex(hash) } };
}

// The prepared send keeps its member order. The wallet adds the owner and edits and fills in the node's fees.
export function walletPaymentContent(prepared, { networkFee, rpcFee } = { networkFee: 1, rpcFee: 1 }) {
  const { from, to, amount } = prepared;
  const edit = (type, operation, account, value) => ({ type, operation, isRollback: false, account, txhash: '', amount: value });
  return { ...structuredClone(prepared), from_ed25519_address: from,
    transaction_fee: { network_fee: signedFeeOs(networkFee), rpc_fee: signedFeeOs(rpcFee), additional_fee: '0', rpc_address: null },
    gcr_edits: [edit('balance', 'remove', from, amount), edit('balance', 'add', to, amount),
      edit('balance', 'remove', from, String(SDK_GAS_OS)), edit('nonce', 'add', from, 1)] };
}
