// A confirmed native DEM transfer served by a fake node and read back through the real pay-DEM observer,
// so the observation has the shape the stack under test produces for a transaction that carries a signed nonce.
import { nativeSendEdits } from '../../../../test/helpers/node-transaction-answer.mjs';
import { observePayDemTransferCore, sha256Hex } from '@kynesyslabs/dacs';

import { buyer, seller, NOW } from './protocol-fixture.mjs';
import { readInactiveForkNetworkInfo } from './network-info.mjs';

export const FIXTURE_SIGNED_NONCE = 1;

export function confirmedTransfer({ signer = buyer, payee = seller.address, amountOs = '2500000000',
  blockNumber = 8, includedAt = NOW + 3000, nonce = FIXTURE_SIGNED_NONCE } = {}) {
  const payer = signer.address;
  const content = { type: 'native', from: payer, from_ed25519_address: payer, to: payee, amount: Number(amountOs), nonce: String(nonce),
    gcr_edits: nativeSendEdits({ payer, payee, amount: amountOs }),
    data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }] };
  const txHash = sha256Hex(JSON.stringify(content));
  const signature = { type: 'ed25519', data: Buffer.from(signer.signBytes(Buffer.from(txHash))).toString('hex') };
  return { txHash, payer, payee, amountOs, blockNumber, includedAt, transaction: { hash: txHash, status: 'confirmed', blockNumber, content, signature } };
}

export function confirmedNativeTransferNode({ txHash, transaction, blockNumber, includedAt }) {
  const block = { number: blockNumber, status: 'confirmed', content: { timestamp: includedAt, ordered_transactions: [txHash] } };
  return {
    getNetworkInfo: async () => ({ result: 200, response: await readInactiveForkNetworkInfo() }),
    getTransactionStatus: async () => ({ result: 200, response: { state: 'included', blockNumber } }),
    getTxByHash: async () => ({ result: 200, response: transaction }),
    getBlockByNumber: async () => ({ result: 200, response: block }),
  };
}

export const observeConfirmedNativeTransfer = transfer => observePayDemTransferCore(transfer.txHash, confirmedNativeTransferNode(transfer));
