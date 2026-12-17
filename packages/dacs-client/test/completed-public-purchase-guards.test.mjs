import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');

test("a bare Listing id or an unverified Listing record refuses before any node read", async t => {
  const w = await openWorld(t);
  const { listing, ...inputs } = w.inputs;
  const before = w.node.calls.length;
  for (const bad of [listing.listingId, 1, null, { ...listing, extra: true }, { ...listing, endpoint: 'https://other.invalid' },
    ...Object.keys(listing).map(key => Object.fromEntries(Object.entries(listing).filter(([k]) => k !== key))),
    ...['1', 0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1].map(version => ({ ...listing, version })),
    ...[null, {}, []].map(provenance => ({ ...listing, provenance })), { ...listing, contentHash: 'A'.repeat(64) }]) {
    await assert.rejects(drive({ ...inputs, listing: bad }), { code: 'listing_unverified' });
  }
  await assert.rejects(drive({ ...inputs, listingId: listing.listingId }), { code: 'listing_unverified' });
  assert.equal(w.node.calls.length, before);
  assert.deepEqual(w.events.calls, []);
});

test("a Listing the service no longer verifies, a record that differs from the service's verified Listing, or an absent offline Agreement mode refuses before the first seller request", async t => {
  const w = await openWorld(t);
  await assert.rejects(drive({ ...w.inputs, listing: { ...w.inputs.listing, version: 123 } }), { code: 'listing_not_transactable' });
  for (const [field, code] of [['listing', 'listing_unverified'], ['protocol', 'agreement_context_missing'], ['network', 'network_identity_mismatch']]) {
    const changed = w.change('prepare', (p, op) => { op.terms[field] = {}; });
    await assert.rejects(drive(changed), e => e.code === code && e.message.includes(w.operation().id));
  }
  assert.equal(w.events.signatures.length, 0);
});

test("the start check refuses a protocol with no Agreement context capability before purchase preparation and accepts either kind", async t => {
  const w = await openWorld(t);
  for (const passiveOnly of [false, true]) {
    for (const kind of ['none', 'agreementContext', 'demDeliveryContext']) {
      const before = w.node.calls.length;
      const protocolPurchases = w.protocol(kind, passiveOnly);
      assert.equal(protocolPurchases.agreementContextCapabilityAvailable, kind !== 'none');
      assert.equal(w.node.calls.length, before);
      let calls = 0;
      const stop = new Error('prepare reached');
      await assert.rejects(drive({ ...w.replace('prepare', () => { calls++; throw stop; }), protocolPurchases }),
        kind === 'none' ? { code: 'agreement_context_missing' } : stop);
      assert.equal(calls, Number(kind !== 'none'));
      assert.equal(w.node.calls.length, before);
    }
  }
  assert.deepEqual(w.events.calls, []);
  assert.equal(w.operation(), null);
});

test("the caller's fee ceiling reaches the paid send unchanged and a fee above it refuses with no send", async t => {
  const w = await openWorld(t);
  const inputs = w.replace('approve', request => {
    w.fee(BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n);
    return w.inputs.purchaseService.approve(request);
  });
  await assert.rejects(drive(inputs), { code: 'write-fee-cap' });
  assert.equal(w.events.permits.length, 1);
  assert.equal(w.events.attempts, 0);
});

test("a paid send with no permit from the authorizer sends nothing, spends no wallet guard and names the refusal", async t => {
  for (const permit of [undefined, null, 1]) {
    const w = await openWorld(t);
    await assert.rejects(drive({ ...w.inputs, authorizePaidSend: () => permit }), { code: 'paid_send_not_authorized' });
    assert.ok(!w.events.calls.includes('nativePaymentLane'));
    assert.equal(w.events.attempts, 0);
  }
});

test("a declined answer from the authorizer sends nothing and the driver never approves itself", async t => {
  const w = await openWorld(t);
  const cause = new Error('declined');
  await assert.rejects(drive({ ...w.inputs, authorizePaidSend: async () => { throw cause; } }), { code: 'paid_send_not_authorized', cause });
  assert.equal(w.events.attempts, 0);
  assert.ok(!w.events.calls.includes('nativePaymentLane'));
});

test("a permit is asked for the exact request, spent on that send only, and a second use is refused with no second send", async t => {
  const w = await openWorld(t);
  await drive(w.inputs);
  const { request, permit } = w.events.permits.at(-1);
  assert.equal(w.events.permits.length, 2);
  assert.ok(Object.isFrozen(request.params[0]));
  assert.equal(request, w.events.payment);
  await assert.rejects(w.inputs.wallet.request(request, { paidApproval: permit }), { code: 'paid_approval_used' });
  assert.equal(w.counts().payments, 1);
});

test("a repeat after a refused permit reports the payment pending and never sends", async t => {
  const w = await openWorld(t);
  await assert.rejects(drive({ ...w.inputs, authorizePaidSend: () => null }), { code: 'paid_send_not_authorized' });
  await w.reopen();
  await assert.rejects(drive(w.inputs), { code: 'payment_unresolved' });
  assert.equal(w.events.attempts, 0);
});

test("a missing or malformed driver input refuses before any node read, seller request or wallet effect", async t => {
  const w = await openWorld(t);
  const before = w.node.calls.length;
  for (const key of Object.keys(w.inputs)) {
    const bad = { ...w.inputs };
    delete bad[key];
    await assert.rejects(drive(bad), TypeError);
    if (key !== 'listing') await assert.rejects(drive({ ...w.inputs, [key]: null }), TypeError);
  }
  for (const agreementContextCapabilityAvailable of [undefined, 'yes', 1]) {
    const protocolPurchases = { ...w.inputs.protocolPurchases, agreementContextCapabilityAvailable };
    await assert.rejects(drive({ ...w.inputs, protocolPurchases }), TypeError);
  }
  for (const sellerOrigin of ['http://example.org', 'https://127.0.0.1', w.inputs.sellerOrigin + '/',
    w.inputs.sellerOrigin + '/path', w.inputs.sellerOrigin + '?query', 'https://name@example.org']) {
    await assert.rejects(drive({ ...w.inputs, sellerOrigin }), { name: 'TypeError', message: /sellerOrigin/ });
  }
  await assert.rejects(drive({ ...w.inputs, extra: true }), TypeError);
  await assert.rejects(drive({ ...w.inputs, sellerClient: {} }), { name: 'TypeError', message: /sellerClient/ });
  for (const name of ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentityAccept', 'agreementContextAccept']) {
    await assert.rejects(drive(w.replace(name, null)), TypeError);
  }
  await assert.rejects(drive({ ...w.inputs, wallet: { ...w.inputs.wallet, getPublicAccount: () => null } }), { code: 'wallet_account_unavailable' });
  assert.equal(w.node.calls.length, before);
  assert.deepEqual(w.events.calls, []);
});

test("a frozen service view is accepted and the driver never compares it to an instance", async t => {
  const w = await openWorld(t);
  const result = await drive({ ...w.inputs, purchaseService: Object.freeze({ ...w.inputs.purchaseService }),
    protocolPurchases: Object.freeze({ ...w.inputs.protocolPurchases }) });
  assert.equal(result.jobId, w.operation().terms.protocol.jobId);
});

test("a context or plan step left indeterminate stays pending until the next explicit request and the driver adds no retry", async t => {
  for (const step of ['agreementContextAccept', 'agreementPlan']) {
    const w = await openWorld(t);
    // Planning consumes the saved context locally. Lose that reply after the real service saved its signing request.
    if (step === 'agreementPlan') w.pause(step);
    else w.loseAnswer(step);
    await assert.rejects(drive(w.inputs));
    assert.equal(w.operation().status, 'agreement_pending');
    assert.equal(w.events.calls.at(-1), step);
    assert.equal(w.events.calls.filter(name => name === step).length, 1);
    const saved = w.snapshot();
    await drive(w.inputs);
    w.checkResume(saved);
  }
});

test("two overlapping calls for one purchase pay once", async t => {
  const w = await openWorld(t);
  const results = await Promise.allSettled([drive(w.inputs), drive(w.inputs)]);
  const successes = results.filter(r => r.status === 'fulfilled');
  assert.ok(successes.length);
  assert.equal(new Set(successes.map(r => r.value.transcript.paymentTxHash)).size, 1);
  assert.equal(w.counts().payments, 1);
});

test("a repeat after each retained stage resumes at the next stage and repeats no signature, CREATE or payment", async t => {
  for (const point of ['prepare', 'agreementBeginRequest', 'proof', 'agreementBeginAccept', 'delegation', 'agreementDelegation', 'bundle',
    'capability', 'agreementIdentityAccept', 'context', 'agreementContextAccept', 'proposal', 'agreementPlan', 'agreementSubmit', 'reportWalletResult']) {
    const w = await openWorld(t);
    w.pause(point);
    await assert.rejects(drive(w.inputs));
    const saved = w.snapshot();
    await w.reopen();
    await drive(w.inputs);
    w.checkResume(saved);
    assert.equal(w.events.signatures.length, 5, point);
    assert.equal(w.counts().payments, 1);
  }
});
