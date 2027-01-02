import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

// Baseline fixed-price answers after reopening each saved step.
const phase1 = {
  payment_handoff: [
    'The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.',
    'The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.',
  ],
  payment_uncertain: [
    'The payment is unresolved. Retry is blocked; provide the transaction hash from your wallet history to verify_deal.',
    'The payment is unresolved. Retry is blocked because it may have been sent. Use verify_deal to check the original payment.',
  ],
  broadcast_reported: [
    'Your wallet reported a transaction. Waiting for the configured Demos RPC node to report it included (call verify_deal).',
    'The payment is unresolved. Retry is blocked because it may have been sent. Use verify_deal to check the original payment.',
  ],
  settled_verified: [
    'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)',
    'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)',
  ],
};

// As in the ordinary payment fixture, stop after the saved approval and use only local answers.
function approve(w, id) {
  const { terms, state: { protocol } } = w.row(id);
  const sellerReceipt = { agreementHash: protocol.agreement.hash,
    reservedMaximumOs: String(BigInt(terms.price.amountOs) + 3000n) };
  const at = new Date().toISOString();
  w.db.prepare('INSERT INTO challenges VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, id, 'TEST-approve', w.accountId, '{}', 'TEST', at, terms.approvalExpiresAt, at, w.buyer.address);
  w.db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)')
    .run(id, id, id, w.buyer.address, w.row(id).termsHash, 'TEST', at);
  w.ops.transition(id, 'agreement_pending', 'approved', { state: { protocol: { ...protocol, sellerReceipt,
    commitment: { payee: terms.seller.payee } } }, event: 'TEST-approved' });
}

async function local(w, id, transfers) {
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
  const { terms } = w.row(id);
  const { price, seller, listing } = terms;
  w.protocol.recheckCommitment = async () => {};
  return createPurchaseService({ ...w.options,
    verifier: { verify: async () => ({ transactable: true, price, payee: seller.payee,
      contentHash: listing.contentHash, evidence: { chainMode: terms.domain.mode } }) },
    chain: { ...w.options.chain, evidenceMode: terms.domain.mode,
      getTransaction: async hash => transfers.find(tx => tx.hash === hash),
      observeTransfer: async txHash => {
        const transfer = transfers.find(tx => tx.hash === txHash);
        if (!transfer) return null;
        const { from, to, amount, nonce } = transfer.content;
        return withTransaction({ status: 'included', execution: 'executed', nonce, txHash, blockNumber: 8,
          payer: from, payee: to, amountOs: amount }, transfer);
      } } });
}

test('fixed-price purchase holds an expired approval before the first handoff', async t => {
  const w = agreementCreateWorld(t);
  const id = w.purchase();
  await w.submit(id);
  approve(w, id);
  w.passWindow(id);
  w.reopen();
  const service = await local(w, id, []);
  const answer = await service.prepareHandoff({ operationId: id, token: w.ops.handoffTokenFor(id) });
  assert.deepEqual([answer.operation.status, answer.payload, answer.refused],
    ['approved', null, 'payment_time_too_short']);
  assert.equal(w.coordinates.get(id), null);
});

test('ordinary purchase continues after its window at every saved payment step', async t => {
  const w = agreementCreateWorld(t);
  const id = w.purchase();
  await w.submit(id);
  approve(w, id);
  const { purchaseNext } = await import('../src/purchases.mjs');
  const { walletLane } = await import('../src/wallet/wallet-lane.mjs');
  const { terms } = w.row(id);
  const key = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: w.buyer.address });
  const request = { operationId: id, token: w.ops.handoffTokenFor(id) };
  const transfers = [];
  async function restart(status) {
    w.reopen();
    const saved = w.row(id);
    assert.ok(Date.parse(saved.expiresAt) <= Date.now());
    assert.equal(saved.status, status);
    assert.equal(saved.terms.protocol.partyCheck === 'two-sided', false);
    const service = await local(w, id, transfers);
    const view = await service.status(w.accountId, id);
    assert.equal(view.operation.status, status);
    const next = purchaseNext(view.operation, terms.domain.mode);
    assert.deepEqual([next, view.next], phase1[status]);
    return service;
  }
  let service = await local(w, id, transfers);
  const offer = await service.prepareHandoff(request);
  assert.equal(offer.operation.status, 'payment_handoff', offer.refused);
  assert.equal((await service.nativePaymentLane({ ...request, key })).record.stage, 'broadcast-accepted');
  w.passWindow(id);
  service = await restart('payment_handoff');
  assert.equal((await service.prepareHandoff(request)).payload, null);
  const content = nativePaymentContent(offer.payload.content);
  const tx = signedTransaction(content, w.buyer.signHex);
  // A lost wallet reply leaves no hash. Then stop again after recording the report, before verification.
  w.ops.transition(id, 'payment_handoff', 'payment_uncertain', { data: { reason: 'wallet answer lost' } });
  service = await restart('payment_uncertain');
  assert.equal((await service.verifyDeal({ accountId: w.accountId, operationId: id })).verification.outcome, 'hash_required');
  assert.ok(w.coordinates.reportHash(id, tx.hash));
  w.ops.transition(id, 'payment_uncertain', 'broadcast_reported', { data: { txHash: tx.hash, source: 'portal-wallet' } });
  service = await restart('broadcast_reported');
  transfers.push({ ...tx, status: 'confirmed', blockNumber: 8 });
  w.node.nonce = content.nonce;
  const paid = await service.verifyDeal({ accountId: w.accountId, operationId: id });
  assert.deepEqual([paid.operation.status, paid.verification.outcome], ['settled_verified', 'verified']);
  await restart('settled_verified');
  assert.equal(w.coordinates.get(id).reportedTxHash, tx.hash);
  assert.equal(transfers.length, 1);
  await assert.rejects(w.cancel(id), { code: 'invalid_state' });
});
