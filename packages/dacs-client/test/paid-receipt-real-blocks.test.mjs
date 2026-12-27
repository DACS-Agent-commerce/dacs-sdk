// One complete paid purchase at real block times: the scripted node makes a block every ten seconds of real time, a transaction's result
// is committed by the block after its own, and both sides' clocks run with it. The payment evidence and the Deliverable each wait for
// their blocks, so the seller's payment work outlasts the thirty seconds of the signed request that reported the payment.
import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, entriesOn, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');

const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const BLOCK_MS = 10_000;
// How often the buyer looks again, and how long its purchase may take after the payment: a minute more than its blocks need.
const RECHECK_MS = 2_000, PURCHASE_MS = 180_000;

test('a purchase over blocks of ten real seconds ends with the verified receipt after one payment, one evidence write and one Deliverable', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost: { ticking: true } }), { node } = b.native;
  t.after(node.everyBlock(BLOCK_MS));
  const p = await approvedPaidPurchase(b), paidAt = performance.now();
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  while (protocolOf(b, p).stage !== 'delivered' && performance.now() - paidAt < PURCHASE_MS) {
    await new Promise((resolve) => { setTimeout(resolve, RECHECK_MS); });
    await p.call('protocolRecheck');
  }
  const start = b.now() - (performance.now() - paidAt), at = (ms) => `${((ms - start) / 1000).toFixed(1)} s`;
  for (const { logicalAddress, hash } of node.applied) t.diagnostic(`in a block at ${at(node.inclusion(hash).includedAt)}: ${logicalAddress}`);
  for (const [, { answer }] of entriesOn(b, p, PAYMENTS)) {
    const { status, reason, error, delivery } = answer.result.answer;
    t.diagnostic(`request signed at ${at(answer.request.expiresAt - 30_000)}, expired at ${at(answer.request.expiresAt)}: ${JSON.stringify({ status, reason, error, delivery: delivery?.status })}`);
  }
  assertReceiptHeld(b, p, `${Math.round((performance.now() - paidAt) / 1000)} s after the payment:`);

  // The node really took its time: the payment, its evidence and the Deliverable are in later blocks, ten seconds apart or more.
  const { railId, phaseIndex } = b.native.agreementOf(p.jobId).terms.payoutBindings[0];
  const blockOf = (address) => node.inclusion(node.applied.find(({ logicalAddress }) => logicalAddress === address).hash);
  const chain = [node.inclusion(txHash), blockOf(paymentEvidenceAddress(p.jobId, railId, phaseIndex)), blockOf(`dacs4:deliverable:${p.jobId}`), blockOf(`dacs4:evidence:${p.jobId}`)];
  for (let at = 1; at < 3; at++) assert.ok(chain[at].includedAt - chain[at - 1].includedAt >= BLOCK_MS - 1_000, `block ${at}: ${JSON.stringify(chain)}`);
  const first = entriesOn(b, p, PAYMENTS)[0][1].answer.request;
  assert.ok(chain.at(-1).includedAt > first.expiresAt, 'the delivery finished after the first payment request had expired');
});
