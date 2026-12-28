// The installed Agreement context resolver over the delegated seller command channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { AUTHORITY, resolver, resolverWorld } from './helpers/kit-bootstrap-world.mjs';

const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { AGREEMENT_CONTEXT_SOURCE, DEM_DELIVERY_CONTEXT_SOURCE, OFFLINE_AGREEMENT_MODE, createDemDeliveryContext, createProtocolPurchases } = await import('@kynesyslabs/dacs-client');
const { contextWireScope } = await import('../src/dacs/agreement-context-consumer.mjs');
const { compositionWorld, NOW } = await import('./helpers/public-composition-world.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase } = await import('./helpers/paid-receipt-steps.mjs');
const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { expectedPurchaseChargeOs } = await import('../src/public-admission.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const CONTEXT = wire.DACS_SELLER_HTTP_PATHS.context;
const NO_CALLS = { sellerLookups: 0, buyerAccess: 0, challengesIssued: 0 };
const heldFor = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };
const entry = (protocol) => protocol.delegatedCommandHandoffs[protocol.contextAcceptance.requestId];

function assertNothingPlanned(get) {
  assert.equal(get().state.protocol.planned, undefined);
  assert.equal(get().status, 'agreement_pending');
}

test("the installed resolver checks the seller's authenticated context and the plan saves its authority and full scope", async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  const signs = world.signatures();
  await accept();
  const { operation } = await plan();
  const protocol = operation.state.protocol;
  const { answer, resolved } = protocol.contextAcceptance;
  assert.equal(world.commandSends(CONTEXT).length, 1);
  assert.equal(world.signatures(), signs, 'the seller owns the session key');
  assert.equal(entry(protocol).stage, 'answered');
  assert.deepEqual(answer.value.scope, contextWireScope(resolved.scope));
  assert.deepEqual(resolved.scope, { ...answer.value.scope, account: operation.accountId, operation: operation.id });
  assert.deepEqual(answer.value.input.buyer.identityBundle, protocol.buyerBundle);
  assert.ok(protocol.planned);
  assert.deepEqual(protocol.agreementContext, { source: AGREEMENT_CONTEXT_SOURCE, authority: AUTHORITY, scopeHash: contentHash(resolved.scope),
    resolvedAt: protocol.agreementContext.resolvedAt });
  assert.equal(get().status, 'agreement_pending');
});

test('an unsigned context answer is refused and no plan is saved', async (t) => {
  const { world, get, accept } = await resolverWorld(t);
  world.changeNext(CONTEXT, (answer) => ({ ...answer, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(accept(), { code: 'seller_command_answer_invalid' });
  assertNothingPlanned(get);
  assert.equal(world.commandSends(CONTEXT).length, 1);
  assert.equal(entry(get().state.protocol).stage, 'pending');
});

for (const [label, change, reason] of [
  ['another seller', (body) => { body.value.input.seller.identityBundle.presentedBy = testWallet(4).claim; }, 'agreement_context_seller_mismatch'],
  ['another scope', (body) => { body.value.scope.generatedAt += 1; }, 'agreement_context_request_mismatch'],
]) {
  test(`an authenticated context answer naming ${label} is refused and no plan is saved`, async (t) => {
    const { world, get, accept, plan } = await resolverWorld(t);
    world.changeNext(CONTEXT, resignedAnswer(world, (body) => { change(body); return body; }));
    await accept();
    await assert.rejects(plan(), heldFor(reason));
    assertNothingPlanned(get);
    assert.equal(world.commandSends(CONTEXT).length, 1);
  });
}

test('a seller Vet refusal is held and the purchase stays pending', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  const { stage } = get().state.protocol;
  world.changeNext(CONTEXT, resignedAnswer(world, () => ({ code: 'party_vet_non_pass', disposition: 'rejected', errorClass: 'counterparty', reason: 'TEST the buyer did not pass Vet' })));
  await accept();
  await assert.rejects(plan(), heldFor('CONTEXT_REJECTED: TEST the buyer did not pass Vet'));
  assertNothingPlanned(get);
  const protocol = get().state.protocol;
  assert.deepEqual([protocol.bootstrapEnd, protocol.stage], [undefined, stage]);
});

const closedJob = () => ({ error: 'context_job_closed', message: 'TEST the job is closed' });
const closedEnd = { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 };
// Price and buyer fees of this open purchase at the fixture's quoted fee of one OS.
const openAmounts = (row) => ACTIONABLE.has(row.status) ? [BigInt(row.terms.price.amountOs), expectedPurchaseChargeOs(1n)] : [0n, 0n];
const endings = (world, id) => world.events(id).filter(({ data }) => data.stage === 'bootstrap-failed').length;

test('a signed closed context ends the purchase unpaid and frees its price and buyer fees once', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  const row = get(), signatures = world.signatures();
  assert.deepEqual(openAmounts(row), [BigInt(row.terms.price.amountOs), 3_000_000_002n]);
  world.changeNext(CONTEXT, resignedAnswer(world, closedJob, 409));
  await assert.rejects(accept(), { code: 'context_job_closed' });
  const protocol = get().state.protocol;
  assert.equal(protocol.planned, undefined);
  assert.deepEqual([get().status, protocol.bootstrapEnd, protocol.stage], ['agreement_rejected', closedEnd, 'bootstrap-failed']);
  assert.deepEqual([entry(protocol).stage, entry(protocol).refusal], ['answered', { status: 409, ...closedJob() }]);
  assert.ok(Number.isSafeInteger(protocol.sellerSessionFinalAt));
  assert.deepEqual(openAmounts(get()), [0n, 0n]);
  const sent = world.commandSends();
  await assert.rejects(plan(), { code: 'context_job_closed' });
  assert.deepEqual([world.signatures(), world.commandSends(), world.commandSends(CONTEXT).length, endings(world, row.id)], [signatures, sent, 1, 1]);
});

test('a restart closes the saved signed context refusal without another command', async (t) => {
  const { world, get, accept } = await resolverWorld(t);
  world.changeNext(CONTEXT, resignedAnswer(world, closedJob, 409));
  world.failWrites(({ data }) => data?.stage === 'bootstrap-failed');
  await assert.rejects(accept(), /the process stops at this store write/);
  const saved = get(), sent = world.commandSends(), signatures = world.signatures();
  assertNothingPlanned(get);
  assert.deepEqual(entry(saved.state.protocol).refusal, { status: 409, ...closedJob() });
  assert.equal(endings(world, saved.id), 0);
  world.failWrites(null);
  world.restart();
  await assert.rejects(accept(), { code: 'context_job_closed' });
  assert.deepEqual([get().status, get().state.protocol.bootstrapEnd, openAmounts(get()), endings(world, saved.id)], ['agreement_rejected', closedEnd, [0n, 0n], 1]);
  assert.deepEqual([world.commandSends(), world.signatures()], [sent, signatures]);
});

test('planning reads a saved answered context handoff even when the context step has no resolved result', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  world.changeNext(CONTEXT, resignedAnswer(world, closedJob, 409));
  world.failWrites(({ data }) => data?.stage === 'bootstrap-failed');
  await assert.rejects(accept(), /the process stops at this store write/);
  const { savedAnswer } = await import('../src/dacs/delegated-commands.mjs');
  const p = get().state.protocol, saved = entry(p), sent = world.commandSends();
  assert.deepEqual([p.contextAcceptance.resolved, saved.stage, saved.answerClass], [undefined, 'answered', 'failed-bootstrap']);
  assert.throws(() => savedAnswer(saved), { code: 'context_job_closed', details: { status: 409 } });
  world.failWrites(null);
  world.restart();
  await assert.rejects(plan(), { code: 'context_job_closed' });
  assert.deepEqual([get().status, get().state.protocol.planned, world.commandSends()], ['agreement_rejected', undefined, sent]);
});

test('an unsigned 409 context_job_closed leaves the command and purchase open', async (t) => {
  const { world, get, accept } = await resolverWorld(t);
  const held = openAmounts(get());
  world.changeNext(CONTEXT, () => ({ status: 409, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(closedJob())) }));
  await assert.rejects(accept(), { code: 'seller_command_answer_invalid' });
  assertNothingPlanned(get);
  assert.deepEqual([entry(get().state.protocol).stage, get().state.protocol.bootstrapEnd, openAmounts(get())], ['pending', undefined, held]);
});

test('a context refusal kept with a payment handoff or a sent payment leaves the wallet and the payment unchanged', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const saved = b.stored(p.id).state.protocol, id = saved.contextAcceptance.requestId, prior = entry(saved);
  const { answeredHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');
  const bytes = Buffer.from(JSON.stringify({ request: prior.request, result: { answer: closedJob() } }));
  const refused = answeredHandoffEntry(prior, prior.request, bytes, 409);
  b.seedProtocol(p.id, { delegatedCommandHandoffs: { ...saved.delegatedCommandHandoffs, [id]: refused } });
  for (const sent of [false, true]) {
    if (sent) b.buyerPays(p);
    const row = b.stored(p.id), coords = b.coordinates(p.id), commands = b.commandSends(), signatures = b.signatures();
    assert.equal(row.status, 'payment_handoff');
    await assert.rejects(p.call('agreementContextAccept'), { code: 'invalid_state' });
    assert.deepEqual([b.stored(p.id), b.coordinates(p.id), b.commandSends(), b.signatures()], [row, coords, commands, signatures]);
    const held = createCoordinateStore({ db: b.db, now: b.now }).unresolvedForSender(b.address, '', BLOCKS_PURCHASE);
    assert.deepEqual(held.map(({ operationId }) => operationId), [p.id]);
  }
});

test('two overlapping plan calls use the one accepted context', async (t) => {
  const { world, accept, plan } = await resolverWorld(t);
  await accept();
  for (const { operation } of await Promise.all([plan(), plan()])) assert.ok(operation.state.protocol.planned);
  assert.equal(world.commandSends(CONTEXT).length, 1);
});

test('a lost context answer is read back with the same stored command after restart', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  world.gate(CONTEXT, 'lose-answer');
  await assert.rejects(accept(), { code: 'seller_https_failed' });
  assertNothingPlanned(get);
  const first = entry(get().state.protocol);
  assert.equal(first.stage, 'pending');
  assert.equal(world.commandSends(CONTEXT).length, 1);
  world.restart();
  await accept();
  const { operation } = await plan();
  assert.ok(operation.state.protocol.planned);
  const { requestId } = operation.state.protocol.contextAcceptance;
  assert.deepEqual(world.commandSends(CONTEXT).map((sent) => sent.requestId), [requestId, requestId]);
  const commands = world.sent(wire.DACS_SELLER_SESSION_PATHS.commands).filter(({ body }) => JSON.parse(body).requestId === requestId);
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0].body, commands[1].body);
  const replies = world.relayed(CONTEXT);
  assert.deepEqual(replies[1].host.body, replies[0].host.body);
});

test('the plan step asks again after a signed unknown context outcome across a restart', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  world.changeNext(CONTEXT, resignedAnswer(world, () => ({ error: 'seller_effect_pending', message: 'TEST pending' }), 503));
  await assert.rejects(accept(), { code: 'seller_effect_pending' });
  assertNothingPlanned(get);
  const first = get().state.protocol;
  assert.equal(entry(first).answerClass, 'unknown');
  world.restart();
  const { operation } = await plan();
  assert.ok(operation.state.protocol.planned);
  assert.equal(entry(operation.state.protocol).reaskOf, first.contextAcceptance.requestId);
  assert.equal(world.commandSends(CONTEXT).length, 2);
});

test('a stop while a context command is in flight suspends the purchase, and after the resume the same request is sent again', async (t) => {
  const { world, purchase, get, accept, plan } = await resolverWorld(t);
  const signs = world.signatures();
  world.changeNext(CONTEXT, (answer) => { world.setStopped(true); return answer; });
  await assert.rejects(accept(), { code: 'writes_stopped' });
  const { contextAcceptance, sellerSuspension } = get().state.protocol;
  assert.deepEqual([entry(get().state.protocol).stage, sellerSuspension.cause], ['pending', 'writes_stopped']);
  await assert.rejects(plan(), { code: 'writes_stopped' });
  assertNothingPlanned(get);
  world.setStopped(false);
  await purchase.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id });
  await accept();
  assert.ok((await plan()).request);
  assert.equal(entry(get().state.protocol).stage, 'answered');
  assert.deepEqual(world.commandSends(CONTEXT).map(({ requestId }) => requestId), [contextAcceptance.requestId, contextAcceptance.requestId]);
  assert.equal(world.signatures(), signs);
});

test('a host stop before the context command reaches the caller and sends nothing', async (t) => {
  const { world, get, accept } = await resolverWorld(t);
  const signs = world.signatures();
  world.setStopped(true);
  await assert.rejects(accept(), { code: 'writes_stopped' });
  assertNothingPlanned(get);
  assert.ok(!world.events(get().id).some((event) => event.type === 'protocol_agreement-context'));
  const before = get();
  await assert.rejects(accept(), { code: 'writes_stopped' });
  assert.deepEqual(get(), before);
  assert.deepEqual([world.commandSends(CONTEXT).length, world.signatures() - signs], [0, 0]);
});

test('a signed answer over the response limit is refused before planning', async (t) => {
  const { world, get, accept } = await resolverWorld(t);
  const bytes = wire.DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes + 1;
  world.changeNext(CONTEXT, async (answer) => {
    // Sign the envelope directly because the normal response writer enforces the same byte limit.
    const outer = JSON.parse(answer.body);
    outer.result.answer.value.padding = '';
    outer.result.answer.value.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(outer)));
    const body = Buffer.from(JSON.stringify(outer));
    assert.equal(body.length, bytes);
    const { payload } = JSON.parse(Buffer.from(answer.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
    const { sellerKey } = world.host.native, { binding } = world.admission;
    const header = await wire.signWireEnvelope({ ...payload, bodyHash: sha256Hex(body) }, {
      signer: { claim: sellerKey.claim, sign: sellerKey.signBytes }, binding, local: world.admission.currentLocal(), purchaseProfile: binding.profile,
    });
    return { ...answer, body, headers: { ...answer.headers, [wire.DACS_SELLER_HTTP_HEADER]: header } };
  });
  await assert.rejects(accept(), { code: 'seller_https_failed', causeCode: 'oversized' });
  assertNothingPlanned(get);
  assert.equal(world.commandSends(CONTEXT).length, 1);
});

async function unpaidWorld(t, dacsProtocol = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const { db, ops, coordinates, store, admission, chain } = await compositionWorld(t, { unpaid: true });
  const protocol = createProtocolPurchases({ db, ops, coordinates, store, admission, chain, dacsProtocol, feeCeilingOs: '50000000000' });
  return { service: () => protocol };
}
test('the protocol object reports agreementContextConfigured exactly when an Agreement context provider was configured', async (t) => {
  const demDeliveryContext = createDemDeliveryContext({ readBack: async () => { throw new Error('unexpected context readback'); }, authority: 'TEST-dem-provider', resolveBuyer: async () => null, resolveSeller: async () => null });
  const worlds = [await unpaidWorld(t, { agreementContext: resolver() }), await unpaidWorld(t, { demDeliveryContext }), await unpaidWorld(t)];
  assert.deepEqual(worlds.map((world) => world.service().agreementContextConfigured), [true, false, false]);
  setPurchaseAdmission('testnet-tp1');
  const passive = [await compositionWorld(t, { passiveOnly: true }), await compositionWorld(t, { passiveOnly: true, demDeliveryContext }), await compositionWorld(t, { passiveOnly: true, withoutContext: true })];
  assert.deepEqual(passive.map((world) => world.protocol.agreementContextConfigured), [true, false, false], 'passive-only');
});

test('the public protocol reports either configured Agreement context without I/O', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  // The member's value when it is an own boolean, and 'absent' otherwise.
  const own = (protocol) => (Object.hasOwn(protocol, 'agreementContextCapabilityAvailable') && typeof protocol.agreementContextCapabilityAvailable === 'boolean'
    ? protocol.agreementContextCapabilityAvailable : 'absent');
  const demDeliveryContext = createDemDeliveryContext({ readBack: async () => { throw new Error('unexpected context readback'); }, authority: 'TEST-context-capability', resolveBuyer: async () => null, resolveSeller: async () => null });
  const rows = [
    ['an Agreement context', {}, true, true, AGREEMENT_CONTEXT_SOURCE],
    ['a DEM delivery context', { demDeliveryContext }, true, false, DEM_DELIVERY_CONTEXT_SOURCE],
    ['neither kind', { withoutContext: true }, false, false, undefined],
  ];
  for (const [label, options, available, configured, source] of rows) {
    for (const passiveOnly of [false, true]) {
      const where = `${label}${passiveOnly ? ', passive-only' : ''}`;
      const world = await compositionWorld(t, { ...options, ...(passiveOnly ? { passiveOnly } : {}) });
      assert.deepEqual(world.counters, NO_CALLS, `${where}: construction made no call`);
      assert.equal(own(world.protocol), available, where);
      assert.equal(world.protocol.agreementContextConfigured, configured, where);
      if (passiveOnly) continue;
      // The value matches what the protocol admits for an Agreement action.
      const { operation } = await world.prepare();
      assert.equal(operation.terms.protocol.agreementContext, source, where);
      assert.equal(Boolean(operation.terms.protocol.agreementContext), world.protocol.agreementContextCapabilityAvailable, where);
    }
  }
  // Both kinds are refused at construction, so no protocol reports two.
  await assert.rejects(unpaidWorld(t, { agreementContext: resolver(), demDeliveryContext }), { name: 'TypeError', message: 'configure one Agreement context capability' });
  // A configured kind on a protocol without the offline Agreement mode: the member reports the configured kind, not that it can prepare.
  for (const [options, configuredKind] of [[{ agreementContext: resolver() }, true], [{ demDeliveryContext }, false]]) {
    const protocol = (await unpaidWorld(t, options)).service();
    assert.equal(protocol.supportsMode(OFFLINE_AGREEMENT_MODE), false);
    assert.equal(own(protocol), true);
    assert.equal(protocol.agreementContextConfigured, configuredKind);
  }
});

async function localPurchase(t, options) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t, options);
  const args = await world.preparedWithIdentity();
  const get = () => world.ops.get(world.accountId, args.operationId);
  return { get, plan: () => world.service.agreementPlan(args) };
}

test('the DEM delivery context plan step gives its provider only the scope, the bundle and the writable check', async (t) => {
  const calls = [];
  const demDeliveryContext = createDemDeliveryContext({ readBack: async () => { throw new Error('unexpected context readback'); }, authority: 'TEST-dem-provider', resolveSeller: async () => null,
    resolveBuyer: async (...args) => { calls.push(args); return { disposition: 'absent', reason: 'TEST no context' }; } });
  const { plan } = await localPurchase(t, { demDeliveryContext });
  await assert.rejects(plan(), heldFor('TEST no context'));
  assert.equal(calls.length, 1);
  const [[request, options]] = calls;
  assert.deepEqual(Object.keys(request).sort(), ['buyerIdentityBundle', 'scope']);
  assert.deepEqual(Object.keys(options), ['writable']);
});

test('an answer that arrives after the approval window ends the step with invalid_state and saves no plan', async (t) => {
  let now = NOW;
  const calls = [];
  const operatorContext = { authority: AUTHORITY, resolve(request) {
    calls.push(request);
    now = Date.parse(get().expiresAt);
    return { disposition: 'absent', reason: 'TEST late answer' };
  } };
  const { get, plan } = await localPurchase(t, { operatorContext, clock: () => now });
  await assert.rejects(plan(), { code: 'invalid_state', message: /approval window elapsed/ });
  assert.equal(get().state.protocol.planned, undefined);
  assert.equal(calls.length, 1);
});

test("an operator-written Agreement context provider receives only the request and cannot use the seller's context route", async (t) => {
  const calls = [];
  const operatorContext = { authority: 'operator:test-provider', resolve(...args) { calls.push(args.length); return { disposition: 'absent', reason: 'TEST no context' }; } };
  const { get, plan } = await localPurchase(t, { operatorContext });
  await assert.rejects(plan(), heldFor('TEST no context'));
  assert.deepEqual(calls, [1]);
  assert.equal(get().state.protocol.sellerRequests?.[CONTEXT], undefined);
  assertNothingPlanned(get);
});
