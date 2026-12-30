import { once } from 'node:events';
import { fork } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { requestFeeCeilingOf } = await import('../src/wallet/signed-write-fees.mjs');

// Each row owns a listening seller and the discovery connector until its cleanup runs.
async function guardRow(t, name, check) {
  let events;
  await t.test(name, async row => {
    const w = await openWorld(row);
    events = w.events;
    await check(w);
  });
  assert.ok(events.closed.includes('host') && events.closed.includes('directory'), name);
}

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
  const { listing } = w.inputs;
  const contentHash = (listing.contentHash[0] === '0' ? '1' : '0') + listing.contentHash.slice(1);
  await assert.rejects(drive({ ...w.inputs, listing: { ...listing, contentHash } }),
    e => e.code === 'listing_unverified' && e.message.includes(w.operation().id));
  assert.deepEqual(w.events.paths, []);
  for (const [field, code] of [['listing', 'listing_unverified'], ['protocol', 'agreement_context_missing'], ['network', 'network_identity_mismatch']]) {
    const changed = w.change('prepare', (p, op) => { op.terms[field] = {}; });
    await assert.rejects(drive(changed), e => e.code === code && e.message.includes(w.operation().id));
  }
  assert.equal(w.events.signatures.length, 0);
});

test("the start check refuses a protocol with no Agreement context capability before purchase preparation and accepts either kind", async t => {
  const w = await openWorld(t);
  const malformed = { ...w.inputs.protocolPurchases, agreementContextCapabilityAvailable: 'true' };
  await assert.rejects(drive({ ...w.inputs, protocolPurchases: malformed }), { name: 'TypeError', message: /protocolPurchases/ });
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

test("a fee above the host ceiling refuses with no payment send", async t => {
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
  for (const [name, authorizePaidSend] of Object.entries({
    missing: () => undefined, empty: () => null, invalid: () => 1, rejected: () => Promise.reject(Error('refused')),
  })) await guardRow(t, name, async w => {
    await assert.rejects(drive({ ...w.inputs, authorizePaidSend }), { code: 'paid_send_not_authorized' });
    assert.ok(!w.events.calls.includes('nativePaymentLane'));
    assert.equal(w.events.attempts, 0);
  });
});

test("a declined answer from the authorizer sends nothing and the driver never approves itself", async t => {
  const w = await openWorld(t);
  const cause = new Error('declined');
  await assert.rejects(drive({ ...w.inputs, authorizePaidSend: async () => { throw cause; } }), { code: 'paid_send_not_authorized', cause });
  assert.equal(w.events.attempts, 0);
  assert.ok(!w.events.calls.includes('nativePaymentLane'));
});

test("the driver gives the authorizer the payment's own fee limit", async t => {
  await guardRow(t, 'one permit for one request', async w => {
    const calls = [];
    let limit;
    const inputs = w.change('approve', (protocol, operation, handoff) => { limit = handoff.paymentFeeCeilingOs; });
    await drive({ ...inputs, authorizePaidSend: (...args) => {
      calls.push(args);
      return w.inputs.authorizePaidSend(...args);
    } });
    const { request, permit } = w.events.permits.at(-1);
    assert.ok(BigInt(limit) > 0n && BigInt(limit) < BigInt(PAID_WRITE_FEE_CEILING_OS));
    assert.deepEqual(calls, [[request, { feeCeilingOs: limit }]]);
    assert.equal(requestFeeCeilingOf(request), limit, 'the wallet can check the limit on the request itself');
    assert.equal(w.events.permits.length, 2);
    assert.ok(Object.isFrozen(request.params[0]));
    assert.equal(request, w.events.payment);
    await assert.rejects(w.inputs.wallet.request(request, { paidApproval: permit }), { code: 'paid_approval_used' });
    assert.equal(w.counts().payments, 1);
  });

  await guardRow(t, 'the wallet refuses a permit issued for another request', async refused => {
    await assert.rejects(drive({ ...refused.inputs, authorizePaidSend: request => refused.inputs.authorizePaidSend(structuredClone(request)) }),
      error => error.code === 'payment_unresolved' && error.cause?.code === 'paid_approval_mismatch');
    assert.equal(refused.events.calls.filter(name => name === 'reportWalletResult').length, 1);
    assert.equal(refused.events.attempts, 0);
    assert.equal(refused.counts().payments, 0);
  });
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
  for (const step of ['agreementContextAccept', 'agreementPlan']) await guardRow(t, step, async w => {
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
  });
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
  await guardRow(t, 'approve', async approved => {
    approved.pause('approve');
    await assert.rejects(drive(approved.inputs), { code: 'interrupted' });
    assert.equal(approved.operation().status, 'payment_handoff');
    const before = approved.counts();
    await approved.reopen();
    await assert.rejects(drive(approved.inputs), { code: 'payment_unresolved' });
    assert.deepEqual(approved.counts(), before);
    assert.equal(approved.events.attempts, 0);
  });

  for (const point of ['prepare', 'agreementBeginRequest', 'proof', 'agreementBeginAccept', 'delegation', 'agreementDelegation', 'bundle',
    'capability', 'agreementIdentityAccept', 'context', 'agreementContextAccept', 'proposal', 'agreementPlan', 'agreementSubmit', 'reportWalletResult']) await guardRow(t, point, async w => {
    w.pause(point);
    await assert.rejects(drive(w.inputs));
    const saved = w.snapshot();
    await w.reopen();
    await drive(w.inputs);
    w.checkResume(saved);
    assert.equal(w.events.signatures.length, 5, point);
    assert.equal(w.counts().payments, 1);
  });
});

test("a payment handoff without a usable fee limit sends nothing and never asks the authorizer", async t => {
  for (const limit of [undefined, null, '0', '-1', '1.5', 18000000000]) await guardRow(t, String(limit), async w => {
    const inputs = w.change('approve', (protocol, operation, handoff) => { handoff.paymentFeeCeilingOs = limit; });
    let asked = 0;
    await assert.rejects(drive({ ...inputs, authorizePaidSend: () => { asked += 1; return {}; } }), { code: 'paid_send_not_authorized' });
    assert.deepEqual([asked, w.events.attempts, w.counts().payments], [0, 0, 0]);
    assert.ok(!w.events.calls.includes('nativePaymentLane'));
  });
});

test("a lost payment answer never authorizes another payment after restart", async t => {
  const w = await openWorld(t);
  const wallet = { ...w.inputs.wallet, async request(request, options) {
    const answer = await w.inputs.wallet.request(request, options);
    if (request.method === 'sendTransaction') throw new Error('answer lost');
    return answer;
  } };
  const lost = { ...w.inputs, wallet };
  await drive(lost).catch((error) => assert.equal(error.code, 'payment_unresolved'));
  assert.equal(w.counts().payments, 1);
  await w.reopen();
  const recovered = await drive(w.inputs);
  assert.ok(w.node.applied.has(recovered.transcript.paymentTxHash));
  assert.equal(w.events.attempts, 1);
  assert.equal(w.events.permits.length, 2);
});

test("a payment withheld before sending can be cancelled and a second purchase pays once, while a payment that may have been sent stays blocked", async t => {
  await guardRow(t, 'signed and withheld before sending', async w => {
    w.withholdPayment();
    await assert.rejects(drive(w.inputs), { code: 'payment_unresolved' });
    const first = w.operation(), withheldHash = w.events.withheldHash;
    assert.equal(first.status, 'payment_handoff');
    assert.equal(w.counts().payments, 0);
    await w.nextListing();
    await assert.rejects(drive(w.inputs), { code: 'unresolved_payment' });
    const ended = await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
    assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled']);
    const second = await drive(w.inputs);
    assert.notEqual(second.jobId, first.terms.protocol.jobId);
    assert.notEqual(w.operation().id, first.id);
    assert.equal(w.operation().status, 'settled_verified');
    assert.equal(second.transcript.deliverable.status, 'delivered');
    assert.equal(w.counts().payments, 1);
    assert.ok(w.node.applied.has(second.transcript.paymentTxHash));
    assert.ok(!w.node.applied.has(withheldHash));
  });

  await guardRow(t, 'signed and withheld under a lease that later ends', async w => {
    w.withholdPayment({ claimMs: 1000 });
    await assert.rejects(drive(w.inputs), { code: 'payment_recovery_uncertain' });
    const first = w.operation(), withheldHash = w.events.withheldHash;
    assert.equal(first.status, 'payment_uncertain');
    assert.equal(w.counts().payments, 0);
    const held = await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
    assert.deepEqual([held.cancelled, held.operation.status], [false, 'payment_uncertain']);
    w.advanceTime(1001);
    await w.nextListing();
    await assert.rejects(drive(w.inputs), { code: 'unresolved_payment' });
    const ended = await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
    assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled']);
    const second = await drive(w.inputs);
    assert.notEqual(second.jobId, first.terms.protocol.jobId);
    assert.notEqual(w.operation().id, first.id);
    assert.equal(w.operation().status, 'settled_verified');
    assert.equal(second.transcript.deliverable.status, 'delivered');
    assert.equal(w.counts().payments, 1);
    assert.ok(w.node.applied.has(second.transcript.paymentTxHash));
    assert.ok(!w.node.applied.has(withheldHash));
  });

  await guardRow(t, 'confirmation started before the wallet failed', async w => {
    w.withholdPayment({ passes: [['p1', 'signed'], ['p1', 'confirm-started']] });
    await assert.rejects(drive(w.inputs), { code: 'payment_recovery_uncertain' });
    const first = w.operation();
    assert.equal(first.status, 'payment_uncertain');
    await w.nextListing();
    const refused = await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
    assert.deepEqual([refused.cancelled, refused.operation.status], [false, 'payment_uncertain']);
    await assert.rejects(drive(w.inputs), { code: 'unresolved_payment' });
    assert.equal(w.counts().payments, 0);
  });
});

test('a completed payment is read back after the approval ends and the buyer reopens', async t => {
  const w = await openWorld(t);
  const completed = await drive(w.inputs);
  assert.equal(w.operation().status, 'settled_verified');
  assert.equal(w.counts().payments, 1);
  const before = w.counts();
  w.advanceTime(1_800_001);
  await w.reopen();
  assert.deepEqual(await drive(w.inputs), completed);
  assert.deepEqual(w.counts(), before);
  assert.deepEqual(w.events.calls.slice(-3), ['prepare', 'portalOperation', 'verifyDeal']);
});

test('a payment awaiting confirmation stays held after the approval ends and the buyer reopens', async t => {
  const w = await openWorld(t);
  w.withholdPayment({ passes: [['p1', 'signed'], ['p1', 'confirm-started']] });
  await assert.rejects(drive(w.inputs), { code: 'payment_recovery_uncertain' });
  const first = w.operation(), before = w.counts();
  assert.equal(first.status, 'payment_uncertain');
  assert.equal(before.attempts, 1);
  w.advanceTime(1_800_001);
  await w.reopen();
  await assert.rejects(drive(w.inputs), { code: 'payment_recovery_uncertain' });
  const held = await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
  assert.deepEqual([held.cancelled, held.operation.status], [false, 'payment_uncertain']);
  assert.deepEqual(w.counts(), before);
});



async function runDriver(w, stop) {
  const { sellerOrigin, listing, accountId, chain: { network, pinnedIdentity }, purchaseService, wallet, handoffTokenFor } = w.inputs;
  const child = fork(new URL('./helpers/identity-driver-child.mjs', import.meta.url), [], { serialization: 'advanced' });
  const exit = once(child, 'exit');
  try {
    child.send({ input: { sellerOrigin, listing, accountId, chain: { network, pinnedIdentity } }, methods: Object.keys(purchaseService) });
    for (;;) {
      const call = await Promise.race([once(child, 'message').then(([message]) => message), exit.then(() => assert.fail('driver exited'))]);
      if (!call.method) return call;
      const { method, args } = call;
      if (method === 'request' && stop === 'page' && w.events.signatures.length === 2) return 'page';
      const result = await (wallet[method] ?? purchaseService[method])(...args);
      if (method === stop || (stop === 'signature' && w.events.signatures.length === 3)) return stop;
      child.send({ result, token: method === 'prepare' ? handoffTokenFor(result.operation.id) : undefined });
    }
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
}


test('a new driver asks again for an unanswered identity signature of an ordinary purchase', async t => {
  for (const cut of ['agreementDelegation', 'page', 'signature']) await guardRow(t, cut, async w => {
    assert.equal(await runDriver(w, cut), cut);
    const before = w.counts(), saved = w.snapshot();
    assert.equal(before.signatures, cut === 'signature' ? 3 : 2);
    assert.equal(saved.protocol.buyerBundle, undefined);
    await w.reopen();
    await drive(w.inputs);
    w.checkResume(saved);
    assert.equal(w.events.signatures.length, before.signatures + 3);
    assert.equal(w.counts().payments, 1);
    assert.equal(w.operation().status, 'settled_verified');
  });
});

test('two drivers sharing a saved delegation of an ordinary purchase sign one identity message and pay once', async t => {
  const w = await openWorld(t);
  w.pause('delegation');
  await assert.rejects(drive(w.inputs));
  assert.equal(w.events.signatures.length, 2);
  const both = Promise.withResolvers();
  let arrived = 0;
  const inputs = w.replace('agreementDelegation', async args => {
    const result = await w.inputs.purchaseService.agreementDelegation(args);
    if (++arrived === 2) both.resolve();
    await both.promise;
    return result;
  });
  const outcomes = await Promise.allSettled([drive(inputs), drive(inputs)]);
  assert.deepEqual(outcomes.map(row => row.reason?.code ?? row.status).sort(), ['fulfilled', 'invalid_state']);
  // Both drivers may ask, and the wallet signs the same saved message for both.
  assert.equal(w.events.signatures.length, 6);
  assert.equal(new Set(w.events.signatures).size, 5);
  assert.equal(w.counts().payments, 1);
});

test('a saved identity bundle survives a driver restart with no further identity request', async t => {
  const w = await openWorld(t);
  w.pause('bundle');
  await assert.rejects(runDriver(w, 'agreementIdentityAccept'));
  const saved = w.operation().state.protocol.buyerBundle;
  assert.ok(saved);
  await w.reopen();
  assert.equal(await runDriver(w, 'agreementPlan'), 'agreementPlan');
  assert.deepEqual(w.operation().state.protocol.buyerBundle, saved);
  assert.equal(w.events.signatures.length, 3);
});

test('an unnumbered purchase keeps its idempotency key across updates', async () => {
  const sellerOrigin = 'https://seller.example.test', unused = () => assert.fail('unexpected call');
  const listing = { listingId: 'TEST-listing', version: 3, seller: 'did:demos:agent:' + '2'.repeat(64),
    contentHash: '3'.repeat(64), endpoint: sellerOrigin, provenance: { source: 'TEST' } };
  const wallet = { request: unused, getPublicAccount: () => ({ address: '0x' + '1'.repeat(64) }) };
  let key;
  const prepare = ({ idempotencyKey }) => { key = idempotencyKey; throw new Error('TEST stop at prepare'); };
  const purchaseService = new Proxy({ prepare }, { get: (service, name) => service[name] ?? unused });
  await assert.rejects(drive({ sellerOrigin, listing, wallet, purchaseService, accountId: 'TEST-account',
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: unused },
    chain: { network: 'testnet', pinnedIdentity: 'TEST' }, handoffTokenFor: unused, authorizePaidSend: unused }), /TEST stop at prepare/);
  assert.equal(key, 'ed41337c003feb64a714a0836e337a68abf83e34c08d88627271a8c3134db2a7');
});

test('a numbered purchase needs a free account and keeps its own idempotency key', async t => {
  const w = await openWorld(t, { hostChanges: { maxStartsPerHour: 12 } });
  for (const purchaseNumber of [0, -1, 1.5, '2', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(drive({ ...w.inputs, purchaseNumber }), { name: 'TypeError', message: /purchaseNumber/ });
  }
  assert.deepEqual(w.events.calls, []);
  w.pause('agreementDelegation');
  await assert.rejects(drive(w.inputs), { code: 'interrupted' });
  const first = w.operation(), second = { ...w.inputs, purchaseNumber: 2 };
  w.pause('agreementDelegation');
  await assert.rejects(drive({ ...w.inputs, purchaseNumber: 1 }), { code: 'interrupted' });
  assert.equal(w.operation().id, first.id);
  await assert.rejects(drive(second), { code: 'unpaid_purchase_account_limit' });
  await w.inputs.purchaseService.cancel({ accountId: w.inputs.accountId, operationId: first.id });
  await assert.rejects(drive(w.inputs), { code: 'invalid_state' });
  const result = await drive(second);
  assert.notEqual(w.operation().id, first.id);
  assert.deepEqual(await drive(second), result);
  assert.equal(w.counts().payments, 1);
});

test("the driver waits for the receipt of one reported transfer within its payment budget", async t => {
  const w = await openWorld(t);
  const service = w.inputs.purchaseService;
  let retryAt;
  const inputs = { ...w.inputs, purchaseService: { ...service,
    reportWalletResult: async args => {
      const result = await service.reportWalletResult(args);
      retryAt = result.operation.state.protocol.deliveredPending.retryAt;
      assert.ok(retryAt > Date.now());
      return result;
    },
    protocolRecheck: args => {
      assert.ok(Date.now() >= retryAt, 'the receipt check waits for retryAt');
      return service.protocolRecheck(args);
    },
  } };
  const result = await drive(inputs);
  assert.equal(result.transcript.deliverable.status, 'delivered');
  const before = w.counts();
  assert.equal(before.payments, 1);
  const pending = w.replace('portalOperation', async (...args) => {
    const operation = structuredClone(await service.portalOperation(...args));
    operation.state.protocol.stage = 'delivered-evidence-pending';
    operation.state.protocol.deliveredPending = { retryAt: Date.now() + 241_000 };
    return operation;
  });
  await assert.rejects(drive(pending), { code: 'deliverable_unverified' });
  assert.deepEqual(w.counts(), before);
  assert.equal(w.events.calls.filter(name => name === 'reportWalletResult').length, 1);
});

test('the program run again on a saved payment waits for the payment record its first check started', async t => {
  const w = await openWorld(t), first = await drive(w.inputs), before = w.counts();
  const service = w.inputs.purchaseService, calls = [];
  // The fixture's clock stands still. The program waits on the computer's clock, so let it run from here.
  const at = Date.now(), from = performance.now();
  const clock = t.mock.method(Date, 'now', () => at + Math.floor(performance.now() - from));
  const again = wait => {
    calls.length = 0;
    let retryAt;
    return { ...w.inputs, purchaseService: { ...service,
      async verifyDeal(args) {
        calls.push('verifyDeal');
        const result = structuredClone(await service.verifyDeal(args));
        if (retryAt) return result;
        retryAt = Date.now() + wait;
        Object.assign(result.operation.state.protocol, { stage: 'delivered-evidence-pending', deliveredPending: { retryAt } });
        return result;
      },
      protocolRecheck(args) {
        calls.push('protocolRecheck');
        assert.ok(Date.now() >= retryAt, 'the check waits for retryAt');
        return service.protocolRecheck(args);
      } } };
  };
  assert.deepEqual(await drive(again(50)), first);
  assert.deepEqual(calls, ['verifyDeal', 'protocolRecheck', 'verifyDeal']);
  await assert.rejects(drive(again(241_000)), { code: 'deliverable_unverified' });
  assert.deepEqual(calls, ['verifyDeal']);
  assert.deepEqual(w.counts(), before);
  clock.mock.restore();
});

test('a driver that comes back after the 15 minutes asks for no payment', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await openWorld(t);
  const inputs = w.replace('approve', request => {
    w.fee(BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n);
    return w.inputs.purchaseService.approve(request);
  });
  await assert.rejects(drive(inputs), { code: 'write-fee-cap' });
  assert.equal(w.operation().status, 'approved');
  const before = w.counts();
  w.fee(1n);
  await w.reopen();
  await assert.rejects(drive(w.replace('prepareHandoff', () => ({ payload: null, refused: 'pay_time_over', refusal: 'Check the purchase status.' }))),
    { code: 'pay_time_over', message: /Check the purchase status/ });
  w.advanceTime(900_000);
  await w.reopen();
  await assert.rejects(drive(w.inputs), { code: 'invalid_state', message: /expired/ });
  assert.equal(w.operation().status, 'expired');
  assert.deepEqual(w.counts(), before);
});

test('a driver whose wallet ran out of time asks it once and ends as waiting for a check', async t => {
  const w = await openWorld(t);
  let asked = 0;
  const wallet = { ...w.inputs.wallet, async request(request, options) {
    if (request.method !== 'sendTransaction' || request.params[0].content?.type !== 'native') return w.inputs.wallet.request(request, options);
    asked++;
    return { success: false, error: { code: 'pay_time_over', message: 'TEST' } };
  } };
  await assert.rejects(drive({ ...w.inputs, wallet }), error => error.code === 'payment_unresolved' && error.cause?.code === 'pay_time_over');
  assert.equal(asked, 1);
  assert.equal(w.events.calls.filter(name => name === 'reportWalletResult').length, 1);
  assert.equal(w.counts().payments, 0);
});
