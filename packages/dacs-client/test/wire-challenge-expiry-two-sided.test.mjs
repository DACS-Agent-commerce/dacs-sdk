// The expiry of the seller's challenge on a real two-sided order. The other cases, on ordinary orders, are in wire-challenge-expiry.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';

await import('../../../test/wire/privateProfile.mjs');
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { challenge, checkStatus, ends, expired, purchases } = await import('./helpers/challenge-expiry.mjs');
const { purchaseNext } = await import('../src/index.mjs');

test('payment and Agreement evidence determine the expiry guidance of a two-sided order', async t => {
  const w = await delegatedBuyerWorld(t, { twoSided: true }), p = await challenge(w);
  const { terms, state } = w.stored(p.id);
  assert.equal(terms.protocol.partyCheck, 'two-sided');
  assert.equal(state.protocol.versionAdmission.party, terms.seller.claim);
  w.advanceBoth(p.expiresAt - w.now());
  w.seedProtocol(p.id, { paymentRequest: 'handed to the wallet' });
  // The plan asks the two-sided check before it looks at the challenge.
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), { code: 'payment_state_unknown' });
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), { code: 'unresolved_payment' });
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: p.presentationSignature }), { code: 'unresolved_payment' });
  assert.equal(w.stored(p.id).status, 'agreement_pending');
  assert.equal(ends(w, p.id), 0);
  w.seedProtocol(p.id, { paymentRequest: 'no payment request yet' });
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: p.presentationSignature }), expired);
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), expired);
  checkStatus(w, p);
  for (const patch of [{ paymentRequest: null }, { nativePaymentLaneIssued: true }, { signatures: {} }, { agreement: {} },
    { commitment: {} }, { planned: {} }, { sessionBegin: null }, { buyerBundle: {} }, { challenge: null }]) {
    const row = w.stored(p.id);
    Object.assign(row.state.protocol, patch);
    assert.match(purchaseNext(row), /not known yet/);
    assert.doesNotMatch(purchaseNext(row), /nothing was paid|start a new purchase/i);
  }
  w.seedProtocol(p.id, { signatures: { agreement: 'TEST' } });
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), { code: expired.code, message: /not known yet/ });
  assert.equal(purchases(w), 1);
});
