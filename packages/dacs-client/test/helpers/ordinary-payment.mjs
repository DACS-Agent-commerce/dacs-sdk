// The real wallet CREATE is already in both stores. The fixture supplies the seller
// commitment, Listing and one local ledger observation for the buyer's transfer.
import assert from 'node:assert/strict';
import { nativePaymentContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';

export async function offerPayment(w, id) {
  const { createPurchaseService } = await import('../../src/purchases.mjs');
  const { withTransaction } = await import('../../src/dacs/transfer-record.mjs');
  const { terms, state: { protocol } } = w.row(id), { price, seller, listing } = terms;
  const sellerReceipt = { agreementHash: protocol.agreement.hash, reservedMaximumOs: String(BigInt(price.amountOs) + 3000n) };
  const at = new Date().toISOString();
  w.db.prepare('INSERT INTO challenges VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, id, 'TEST-approve', w.accountId, '{}', 'TEST', at, terms.approvalExpiresAt, at, w.buyer.address);
  w.db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)').run(id, id, id, w.buyer.address, w.row(id).termsHash, 'TEST', at);
  w.ops.transition(id, 'agreement_pending', 'approved', { state: { protocol: { ...protocol, sellerReceipt, commitment: { payee: seller.payee } } }, event: 'TEST-approved' });
  const transfers = [], blockNumber = 8;
  w.protocol.recheckCommitment = async () => {};
  const service = createPurchaseService({ ...w.options,
    verifier: { verify: async () => ({ transactable: true, price, payee: seller.payee, contentHash: listing.contentHash, evidence: { chainMode: terms.domain.mode } }) },
    chain: { ...w.options.chain, evidenceMode: terms.domain.mode,
      getTransaction: async hash => transfers.find(tx => tx.hash === hash),
      observeTransfer: async txHash => {
        const transfer = transfers.find(tx => tx.hash === txHash);
        const { from, to, amount, nonce } = transfer.content;
        return withTransaction({ status: 'included', execution: 'executed', nonce, txHash, blockNumber, payer: from, payee: to, amountOs: amount }, transfer);
      } } });
  const request = { operationId: id, token: w.ops.handoffTokenFor(id) };
  const offer = await service.prepareHandoff(request);
  return { request, offer, service, transfers, blockNumber, terms };
}

export async function payOnce(w, id, afterOffer = () => {}) {
  const { walletLane } = await import('../../src/wallet/wallet-lane.mjs');
  const { request, offer, service, transfers, blockNumber, terms } = await offerPayment(w, id);
  afterOffer();
  assert.equal(offer.operation.status, 'payment_handoff', offer.refused);
  const key = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: w.buyer.address });
  assert.equal((await service.nativePaymentLane({ ...request, key })).record.stage, 'broadcast-accepted');
  assert.equal((await service.prepareHandoff(request)).payload, null);
  const content = nativePaymentContent(offer.payload.content);
  assert.equal(content.nonce, w.node.nonce + 1);
  const tx = signedTransaction(content, w.buyer.signHex);
  transfers.push({ ...tx, status: 'confirmed', blockNumber });
  w.node.nonce = content.nonce;
  const paid = await service.reportWalletResult({ ...request, txHash: tx.hash });
  assert.deepEqual([paid.operation.status, paid.verification.outcome, transfers.length], ['settled_verified', 'verified', 1]);
  assert.equal(w.coordinates.get(id).reportedTxHash, tx.hash);
  w.reopen();
  assert.equal(w.row(id).status, 'settled_verified');
  assert.equal(w.coordinates.get(id).reportedTxHash, tx.hash);
  await assert.rejects(w.cancel(id), { code: 'invalid_state' });
  return transfers;
}
