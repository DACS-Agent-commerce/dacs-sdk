import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');

test('a paid order with a retained response reason delivers once across buyer and seller restarts', async t => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const route = DACS_SELLER_HTTP_PATHS.payments;
  let held = false;
  b.native.node.script.programRead = record => {
    if (!held && b.commandSends(route).length && !b.relayed(route).length
      && record?.metadata.logicalAddress === 'dacs4:deliverable:' + p.jobId) {
      held = true;
      throw new Error('test read unavailable');
    }
    return record;
  };
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  b.native.node.script.programRead = null;
  assert.equal(held, true);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(protocolOf(b, p).stage, 'payment-observed');

  // Retain a historical reason alongside the original request, payment and pointers.
  const reason = 'Recorded ' + '\u0315'.repeat(31);
  const state = structuredClone(b.stored(p.id).state);
  state.protocol.attempts.at(-1).reason = reason;
  b.writeStore('UPDATE operations SET state = ? WHERE id = ?', JSON.stringify(state), p.id);
  const signatures = b.signatures();
  b.restart();
  await b.host.restart();
  assert.equal(protocolView(b.stored(p.id)).lastAttempt.reason, reason);
  for (const wait of [REASK_GAP_MS, REASK_GAP_MS, 301000]) {
    b.advanceBoth(wait);
    await p.call('protocolRecheck');
    if (protocolOf(b, p).stage === 'delivered') break;
  }
  assertReceiptHeld(b, p);
  assert.equal(b.signatures(), signatures);
});

test('a pre-limit paid order with 31 marks in its report restarts, reports, delivers and shows', async t => {
  const over = '\u0315'.repeat(31);
  // Match expected report byte size so the transition from pre-limit text to 31-mark UTF-8 text fits expectedSizeBytes.
  let deliveredText = 'a'.repeat(Buffer.byteLength(over, 'utf8'));
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost: { nativeOptions: { reportText: () => deliveredText } } });
  const p = await approvedPaidPurchase(b);
  const txHash = b.buyerPays(p);

  // Switch the producer to 31 combining marks after payment.
  deliveredText = over;
  const signatures = b.signatures();

  b.restart();
  await b.host.restart();
  await p.call('reportWalletResult', { txHash });
  for (const wait of [REASK_GAP_MS, REASK_GAP_MS, 301000]) {
    if (protocolOf(b, p).stage === 'delivered') break;
    b.advanceBoth(wait);
    await p.call('protocolRecheck');
  }
  assertReceiptHeld(b, p);
  const view = protocolView(b.stored(p.id));
  assert.equal(view.stage, 'delivered');
  assert.equal(view.delivery.report.content.text, over);
  assert.equal(b.signatures(), signatures);
});

test('a pre-limit paid order with 31 marks in its report completes across buyer restart while payment and bundle routes skip answer text checks', async t => {
  const over = '\u0315'.repeat(31);
  let deliveredText = 'a'.repeat(Buffer.byteLength(over, 'utf8'));
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost: { nativeOptions: { reportText: () => deliveredText } } });
  const p = await approvedPaidPurchase(b);
  const txHash = b.buyerPays(p);
  const payments = DACS_SELLER_HTTP_PATHS.payments;
  const bundle = DACS_SELLER_HTTP_PATHS.bundleRequest;
  const buyerCopy = DACS_SELLER_HTTP_PATHS.bundleBuyerCopy;

  // Verify the buyer skips combining-mark checks on payment and bundle answers while pre-payment routes keep them.
  const { checkSellerAnswer, isPaymentOrLaterRoute } = await import('../src/dacs/seller-answer-text.mjs');
  for (const route of [payments, bundle, buyerCopy]) {
    assert.equal(isPaymentOrLaterRoute(route), true);
  }
  const oldSellerBody = Buffer.from(JSON.stringify({ result: { answer: { title: over, report: { title: over, content: { text: over } } } } }));
  assert.throws(() => checkSellerAnswer(oldSellerBody), { code: 'canonical.combining_mark_limit' });

  deliveredText = over;
  b.restart();
  await p.call('reportWalletResult', { txHash });
  for (const wait of [REASK_GAP_MS, REASK_GAP_MS, 301000]) {
    if (protocolOf(b, p).stage === 'delivered') break;
    b.advanceBoth(wait);
    await p.call('protocolRecheck');
  }
  assertReceiptHeld(b, p);
  const view = protocolView(b.stored(p.id));
  assert.equal(view.stage, 'delivered');
  assert.equal(view.delivery.report.content.text, over);
});

test('the seller context repeats a stored Listing through Agreement planning across a restart', async t => {
  const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
  const storedTitle = 'Report ' + '\u0315'.repeat(31);
  const b = await delegatedBuyerWorld(t, { paidHost: { nativeOptions: { storedTitle } } });
  for (const restart of [false, true]) {
    const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    const begin = await p.call('agreementBeginRequest', { address: b.address });
    await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
    const identity = await p.call('agreementIdentity', { address: b.address });
    const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
    const signature = b.walletSign(delegation.message);
    await p.call('agreementIdentityAccept', { presentationSignature: signature });
    if (restart) b.restart();
    await p.call('agreementContextAccept');
    await p.call('agreementPlan', { signature });
    const protocol = protocolOf(b, p);
    assert.equal(protocol.listing.offering.title, storedTitle);
    assert.equal(protocol.stage, 'agreement-signing');
    assert.ok(protocol.planned.plan);
  }
});

test('a purchase plans its Agreement with the claim metadata from the stored Listing', async t => {
  const storedClaimMetadata = { label: 'Seller ' + '\u0315'.repeat(31) };
  const b = await delegatedBuyerWorld(t, { paidHost: { nativeOptions: { storedClaimMetadata } } });
  const { p } = await plannedPurchase(b);
  const protocol = protocolOf(b, p);
  assert.deepEqual(protocol.listing.seller.identity.claims[0].metadata, storedClaimMetadata);
  assert.equal(protocol.stage, 'agreement-signing');
  assert.ok(protocol.planned.plan);
});
