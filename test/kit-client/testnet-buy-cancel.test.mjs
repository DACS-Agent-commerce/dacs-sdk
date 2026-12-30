import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { NATIVE_AGREEMENT_PAYMENT } from '../../packages/dacs-client/src/dacs/native-agreement-payment-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../../packages/dacs-client/src/dacs/seller-sr2-agreement-consumer.mjs';
import { paidRecovery } from '../../scripts/testnet-buy/buyer.mjs';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { createRunRecord, resumePurchase } from '../../scripts/testnet-buy/steps.mjs';

test('a service offering cancellation cannot bypass the saved native handoff checks', async () => {
  const walletAddress = '0x' + 'ab'.repeat(32), accountId = 'local:' + walletAddress, operationId = 'pur_0123456789ABCDEF';
  const selection = { accountId, walletAddress, protocol: 'dacs-sr2-wallet-agreement', listingId: 'item', version: 1,
    seller: 'seller', idempotencyKey: 'resume', publicEndpoint: 'https://seller.example.com' };
  const native = { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: NATIVE_AGREEMENT_PAYMENT,
    sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION };
  for (const reason of ['other payment', 'changed terms', 'reported', 'verified']) {
    const terms = { buyer: { wallet: walletAddress }, protocol: reason === 'other payment' ? {} : native };
    const operation = { id: operationId, accountId, terms, termsHash: reason === 'changed terms' ? '00'.repeat(32) : contentHash(terms),
      status: 'payment_uncertain', state: { protocol: { stage: 'seller-committed' } } };
    const coords = { kind: 'dem-transfer', reportedTxHash: reason === 'reported' ? 'cd'.repeat(32) : null,
      verifiedAt: reason === 'verified' ? '2026-11-01T12:00:00.000Z' : null };
    const calls = [];
    const service = {
      prepare: () => calls.push('prepare'), settleRetainedPayment: async () => ({ operation }),
      verifyDealPassive: async () => ({ status: 'unavailable' }),
      cancel() { calls.push('cancel'); return { cancelled: true, operation: { ...operation, status: 'cancelled' } }; },
    };
    const recovery = paidRecovery({ service, accountId, operationId, ops: { get: () => { calls.push('check'); return operation; } },
      coordinates: { get: () => coords } });
    const buyer = { ...recovery, accountId, walletAddress, service, wallet: { request: () => calls.push('wallet') }, soleRetainedPurchase() {} };
    const record = createRunRecord('2026-11-01T12:00:00.000Z');
    await resumePurchase({ buyer, record, selection, latch: createRunLatch(), clock: { now: () => 0, setTimer: setTimeout, clearTimer: clearTimeout },
      retained: { accountId, operationId, token: 'saved', operation }, late: true, tokenWindowEnd: 600_000 });
    assert.deepEqual(calls, ['check'], reason);
    assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'payment_recovery_uncertain' }, reason);
  }
});
