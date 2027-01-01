import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunRecord, resumePurchase } from '../../scripts/testnet-buy/steps.mjs';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';

const selection = { accountId: 'local:TEST-wallet', walletAddress: 'TEST-wallet', listingId: 'TEST-listing', version: 1,
  seller: 'TEST-seller', protocol: 'dacs-sr2-wallet-agreement', publicEndpoint: 'https://seller.example.com', idempotencyKey: 'TEST-key' };
const retained = { accountId: selection.accountId, operationId: 'pur_0123456789ABCDEF', token: 'TEST-token',
  operation: { status: 'approved', state: { protocol: { stage: 'seller-committed' } }, terms: {
    protocol: { partyCheck: 'two-sided' }, buyer: { wallet: selection.walletAddress }, network: 'testnet', domain: { chainIdentity: 'TEST-chain' }, price: { amountOs: '1' } } } };

for (const [label, guard, count] of [
  ['absent', undefined, 0],
  ['missing record', {}, 0],
  ['unproved', { record: {} }, 0],
  ['pending', { record: { stage: 'broadcast-started' } }, 0],
  ['wrong stage', { record: { stage: 'broadcast-answered' } }, 0],
  ['stopped', { record: { stage: 'broadcast-accepted' } }, 0],
  ['accepted', { record: { stage: 'broadcast-accepted' } }, 1],
]) test('payment guard ' + label, async () => {
  const calls = [], sends = [], latch = createRunLatch(), record = createRunRecord('2026-11-01T12:00:00.000Z');
  const payload = { content: { amount: '1' } };
  const buyer = { accountId: selection.accountId, walletAddress: selection.walletAddress, soleRetainedPurchase: () => retained,
    service: {
      prepare: assert.fail,
      prepareHandoff: () => ({ operation: { ...retained.operation, status: 'payment_handoff' }, payload }),
      async nativePaymentLane(input) {
        calls.push(input);
        if (label === 'stopped') latch.stop('unknown-outcome');
        return guard;
      },
      reportWalletResult() { calls.push('report'); },
    },
    wallet: { request(request) {
      sends.push(request);
      return { success: false, error: { code: 'outcome_unknown' } };
    } },
  };
  const passiveReadback = { service: { verifyDeal: async () => ({ verification: { outcome: 'readback_only' } }), status: () => ({}) } };
  const clock = { now: () => 1, setTimer: setTimeout, clearTimer: clearTimeout };
  await resumePurchase({ buyer, passiveReadback, latch, record, selection, clock, retained, tokenWindowEnd: 60000 });
  assert.deepEqual(calls, [{ operationId: retained.operationId, token: retained.token,
    key: JSON.stringify(['testnet', 'TEST-chain', selection.walletAddress]) }], JSON.stringify(record.steps));
  assert.deepEqual(sends, count ? [{ method: 'sendTransaction', params: [payload] }] : []);
  if (label !== 'stopped') assert.equal(record.steps.find(s => s.step === 'payment-handoff')?.code, 'outcome_unknown');
  assert.equal(record.success, false);
});
