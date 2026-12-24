// A paid purchase whose seller's clock was behind when the payment was reported still ends with one of every effect and the buyer's
// receipt: the buyer against the real delegated seller host, over native payments on the scripted node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, entriesOn, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const PAYMENT_ANSWER_WAIT_MS = 10_000, CLOCK_BACK_MS = 600_000;
/** Nothing but the buyer's transfer. */
const ONLY_PAID = Object.freeze({ transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });

for (const restarted of [false, true]) {
  test(`a payment reported while the seller's clock was ten minutes behind is delivered once when the clock is right again${restarted ? ', also after a seller restart in between' : ''}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true, ownClocks: true }), p = await approvedPaidPurchase(b);
    const txHash = b.buyerPays(p);
    b.setSellerBehind(CLOCK_BACK_MS);
    await p.call('reportWalletResult', { txHash });
    const refused = b.relayed(PAYMENTS).map(({ answer }) => [answer.status, JSON.parse(answer.body).error]);
    t.diagnostic(`answers while the clock was behind: ${JSON.stringify(refused)}`);
    assert.ok(refused.length > 0 && refused.every(([status]) => status !== 200), 'no payment command was accepted');
    assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'nothing was signed or sent');
    assert.notEqual(protocolOf(b, p).stage, 'delivered');
    if (restarted) await b.host.restart();
    b.setSellerBehind(0);
    b.advanceBoth(PAYMENT_ANSWER_WAIT_MS);
    await p.call('protocolRecheck');
    assertReceiptHeld(b, p);
    assert.ok(entriesOn(b, p).length >= 1);
    assert.equal(b.approvalSignatures(), 1, 'the buyer approved one payment');
  });
}
