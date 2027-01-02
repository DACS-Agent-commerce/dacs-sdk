import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { buildNativeTransferPayload, createCoordinateStore, payloadHash } = await import('../src/dacs/wallet-transactions.mjs');
const { checkBuyerSignature, paymentAgreement } = await import('../src/wallet/buyer-signature.mjs');
const { openDurableWalletJournal, walletLaneKey } = await import('../src/wallet/durable-journal.mjs');
const { armPayment, duringPayment, paymentKeyCall } = await import('../src/wallet/payment-key.mjs');
const { bindPaymentProof } = await import('../src/wallet/payment-proof.mjs');
const { paymentLane } = await import('../src/wallet/payment-key-end.mjs');

const skip = !existsSync(new URL('../src/dacs/rfq-payment-record.mjs', import.meta.url)) && 'RFQ payments absent on base';

async function issuedPayment(t) {
  const { payment, expected } = await import('./helpers/negotiation-payment.mjs');
  const { generatedAt } = await import('./helpers/rfq-buyer.mjs');
  const { row, store, lane } = await payment(t, false, { talk: await talkedOrders() });
  const dir = mkdtempSync(join(tmpdir(), 'rfq-payment-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const source = { journal, pins: expected };
  const { buyer, seller, price, protocol } = row.terms;
  const from = buyer.wallet, target = seller.payee, amountOs = price.amountOs;
  const payload = buildNativeTransferPayload({
    from, to: target, amountOs, nonce: 6, timestamp: generatedAt + 2000, encoding: 'os-string',
  });
  // A private RFQ has no public CREATE. The issued guard survives in the purchase database.
  const coordinates = createCoordinateStore({ db: store.db, now: () => generatedAt + 2000 });
  const coords = coordinates.save({ operationId: row.id, kind: 'dem-transfer', network: row.terms.network,
    payload, from, target, amountOs, expectedNonce: 6, nonceFence: 5 });
  assert.equal(coords.payloadHash, payloadHash(payload));
  bindPaymentProof(journal, store.ops, coordinates, journal, store.db);
  const issued = await armPayment(source, journal, row, coords);
  assert.equal(issued.nativePaymentRequestHash, coords.payloadHash);
  Object.assign(row.state.protocol, issued, { nativePaymentLaneIssued: true });
  store.ops.transition(row.id, 'agreement_pending', 'payment_handoff', { state: row.state });
  const { key } = paymentLane(source, payload.content);
  const prepared = await journal.get(key);
  assert.equal(prepared.stage, 'prepared');
  assert.equal(prepared.rfqJobId, protocol.jobId);
  assert.equal(await journal.get(walletLaneKey(lane)), undefined);
  const purchases = { findByJobId: id => id === protocol.jobId ? store.read() : null };
  return { source, purchases, key, prepared, request: { method: 'sendTransaction', params: [payload] } };
}

test('an issued RFQ payment with a missing key row must stop before the wallet can sign', { skip }, async t => {
  const { source, purchases, key, request } = await issuedPayment(t);
  const { journal } = source, { get } = journal;
  t.mock.method(journal, 'get', async k => k === key ? null : get(k));
  const buyer = { ...source, purchases, stopped: () => false, requirePass: true };
  const { content } = request.params[0];
  const calls = [];
  const answer = await duringPayment(source, purchases, request, async () => {
    calls.push('wallet');
    const observed = await paymentAgreement(buyer, content);
    const check = () => checkBuyerSignature(buyer, content, observed, { now: () => content.timestamp });
    return paymentKeyCall(source, content, check, () => {
      check();
      calls.push('key');
      return { success: true };
    }, observed);
  });
  assert.deepEqual({ calls, code: answer.error?.code }, { calls: [], code: 'paid_approval_used' });
});

test('an RFQ owner lookup must consume a rejecting thenable and keep the payment held', { skip }, async t => {
  const { source, purchases, key, prepared, request } = await issuedPayment(t);
  const lookups = [];
  let consumed = false;
  purchases.findByJobId = id => {
    lookups.push(id);
    return { then(_resolve, reject) { consumed = true; reject(new Error('purchase unavailable')); } };
  };
  const answer = await duringPayment(source, purchases, request, () => assert.fail('unexpected wallet call'));
  assert.deepEqual(lookups, [prepared.rfqJobId]);
  assert.equal(answer.error?.code, 'paid_approval_used');
  assert.deepEqual(await source.journal.get(key), prepared);
  assert.equal(consumed, true, 'the owner must handle the lookup rejection');
});
