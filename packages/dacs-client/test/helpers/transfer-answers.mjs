import { withTransaction } from '../../src/dacs/transfer-record.mjs';

export function confirmedBody({ txHash, blockNumber, payer, payee, amountOs }, nonce, signer = payer) {
  return { hash: txHash, status: 'confirmed', blockNumber,
    content: { type: 'native', from: signer, from_ed25519_address: payer, to: payee, amount: amountOs, nonce,
      data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }] } };
}

export function transferAnswers(read, nonce) {
  const transactions = new Map();
  return {
    async observeTransfer(hash) {
      const seen = await read(hash);
      if (seen.status !== 'included') return seen;
      const body = confirmedBody(seen, nonce);
      transactions.set(hash, body);
      return withTransaction({ ...seen, execution: 'executed', nonce }, body);
    },
    getTransaction: async hash => transactions.get(hash) ?? null,
  };
}
