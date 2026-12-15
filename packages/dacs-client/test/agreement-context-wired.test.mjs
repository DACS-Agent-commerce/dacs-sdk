// The installed Agreement context resolver in the client's public protocol factory, against the kit's seller host on loopback.
// The host's context route runs over a fixture seller provider, not the shipped one: its Vet refs name an independent signer, as the
// buyer's Agreement consumer requires, and it reads a kept answer back without writing. A test can replace the host's signed answer
// with another one, signed by the seller's key over the request the client sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { JOB, NOW, TEST_CONNECTION, seller, bootstrapThroughChallenge, bootstrapWorld, walletSign } from './helpers/kit-bootstrap-world.mjs';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';

const { AGREEMENT_CONTEXT_SOURCE, DEM_DELIVERY_CONTEXT_SOURCE, OFFLINE_AGREEMENT_MODE, createAgreementContextResolver, createDemDeliveryContext } = await import('@kynesyslabs/dacs-client');
const { contextWireScope } = await import('../src/dacs/agreement-context-consumer.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { compositionWorld, presentAnswer } = await import('./helpers/public-composition-world.mjs');
const { startSellerHost } = await import('../../dacs-seller/src/host.mjs');
const { contextCapability } = await import('../../dacs-seller/test/helpers/host-context-client.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');

const CONTEXT = wire.DACS_SELLER_HTTP_PATHS.context;
const WIRE_HEADER = wire.DACS_SELLER_HTTP_HEADER;
const AUTHORITY = 'operator:test-seller-route';
const RESPONSE_LIFETIME_MS = 60_000;
const NO_CALLS = { sellerLookups: 0, buyerAccess: 0, challengesIssued: 0 };
const signerOf = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });
const resolver = () => createAgreementContextResolver({ authority: AUTHORITY });
/** Matches the plan step's held refusal whose message names `reason`. */
const heldFor = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };
const code = (expected) => (error) => { assert.equal(error.name, 'OperationError', error.message); assert.equal(error.code, expected, error.message); return true; };
const contextRecord = (purchase) => purchase.get().state.protocol.sellerRequests?.[CONTEXT];
const requestPayload = (init) => JSON.parse(Buffer.from(init.headers[WIRE_HEADER], 'base64url')).payload;

/**
 * A fixture seller provider for the kit host. `resolveBuyer` answers `answerFor(input, listing)` (by default a present answer whose Vet refs
 * name an independent signer) and keeps it by scope; `recoverBuyer` reads a kept answer back, as the seller's stored-outcome check asks,
 * and writes nothing. `reads` counts both.
 */
function readbackSeller(listing, answerFor = presentAnswer) {
  const reads = { resolve: 0, recover: 0 }, kept = new Map();
  const capability = contextCapability({
    resolveBuyer: async (input) => { reads.resolve++; const answer = answerFor(input, listing); kept.set(canonicalize(input.scope), answer); return structuredClone(answer); },
    recoverBuyer: async (body) => { reads.recover++; const answer = kept.get(canonicalize(body.scope)); return answer ? structuredClone(answer) : null; },
  });
  return { capability, reads };
}

/**
 * The kit world whose buyer services hold `agreementContext` (the installed resolver by default) and whose host answers from the readback
 * fixture. `replace(answer)`, when set, gives the context answer the client receives instead of the host's, from `{request, status, text,
 * header}` (the host still served the request); an Error it returns is thrown as the lost answer. `start(jobId, options)` seeds a purchase
 * bound to the Agreement context source and runs the identity and delegation steps; `plan(flow)` asks for the plan.
 */
async function resolverWorld(t, { agreementContext = resolver(), answerFor, stopped } = {}) {
  const fixture = {};
  const startHost = ({ dataDirectory, buildCapabilities }) => startSellerHost({ dataDirectory, buildCapabilities: async (lease) => {
    const members = await buildCapabilities(lease);
    Object.assign(fixture, readbackSeller(members.listing, answerFor));
    return { ...members, demDeliveryContext: fixture.capability };
  } });
  const world = await bootstrapWorld(t, { agreementContext, startHost, stopped });
  world.reads = () => ({ ...fixture.reads });
  world.replace = null;
  world.intercept = async (path, init, forward) => {
    if (path !== CONTEXT) return forward();
    const response = await forward();
    const answer = { request: requestPayload(init), status: response.status, text: await response.text(), header: response.headers.get(WIRE_HEADER) };
    const given = world.replace ? await world.replace(answer) : answer;
    if (given instanceof Error) throw given;
    return new Response(given.text, { status: given.status, headers: { 'content-type': 'application/json', ...(given.header ? { [WIRE_HEADER]: given.header } : {}) } });
  };
  world.start = async (jobId = JOB, options = {}) => {
    const purchase = world.purchase(jobId, { agreementContext: AGREEMENT_CONTEXT_SOURCE, ...options });
    const { presentation } = await bootstrapThroughChallenge(world, purchase);
    return { purchase, signature: walletSign(presentation.message) };
  };
  world.plan = ({ purchase, signature }) => world.service().planRequest(purchase.get(), signature);
  world.events = (purchase) => world.ops().history(purchase.id).map((event) => event.type);
  return world;
}

/** A response header the seller's key signs over `text` for `request`, at the client's clock. */
function signAnswer(world, request, text, { status = 200 } = {}) {
  const payload = { ...request, kind: 'response', bodyHash: sha256Hex(Buffer.from(text)), expiresAt: world.clock.time + RESPONSE_LIFETIME_MS, requestHash: wire.wireRequestHash(request), status };
  return wire.signWireEnvelope(payload, { signer: signerOf(seller), binding: world.binding, local: { ...TEST_CONNECTION }, purchaseProfile: world.binding.profile });
}

/** The host's answer with its JSON changed by `change` and signed again by the seller's key. */
const resigned = (world, change) => async (answer) => {
  const body = JSON.parse(answer.text);
  change(body);
  const text = JSON.stringify(body);
  return { ...answer, text, header: await signAnswer(world, answer.request, text) };
};

/** A seller-signed answer with `status` and the JSON `body`, in place of the host's. */
const signedAnswer = (world, status, body) => async (answer) => {
  const text = JSON.stringify(body);
  return { ...answer, status, text, header: await signAnswer(world, answer.request, text, { status }) };
};

/** Asserts no Agreement was planned and the purchase is still pending. */
function assertNothingPlanned(purchase, label) {
  assert.equal(purchase.get().state.protocol.planned, undefined, `${label}: no Agreement was planned`);
  assert.equal(purchase.get().status, 'agreement_pending', `${label}: the purchase is still pending`);
}

test("the installed resolver asks the seller's context route over the signed wire and the plan step saves the plan from its authenticated answer", async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  const signs = world.signs.length;
  const { operation } = await world.plan(flow);
  const sent = world.sent(CONTEXT);
  assert.equal(sent.length, 1, 'one context request');
  assert.equal(world.signs.length - signs, 1, 'the session key signed the one context request');
  const body = JSON.parse(sent[0].init.body);
  assert.deepEqual(Object.keys(body).sort(), ['buyerIdentityBundle', 'scope']);
  assert.ok(!('account' in body.scope) && !('operation' in body.scope), 'the wire scope has no account or operation id');
  const full = { ...body.scope, account: operation.accountId, operation: operation.id };
  assert.deepEqual(body.scope, contextWireScope(full));
  assert.deepEqual(body.buyerIdentityBundle, operation.state.protocol.buyerBundle);
  assert.deepEqual(Object.keys(sent[0].init.headers).sort(), ['accept', 'content-type', WIRE_HEADER].sort(), 'the wire header is the request\'s only authentication');
  assert.equal(requestPayload(sent[0].init).path, CONTEXT, 'the request is signed for the context route');
  assert.equal(contextRecord(flow.purchase).lastClass, SELLER_ANSWER_CLASS.RESULT, 'the host answered with a signed result');
  assert.ok(operation.state.protocol.planned, 'the Agreement is planned');
  assert.deepEqual(operation.state.protocol.agreementContext, { source: AGREEMENT_CONTEXT_SOURCE, authority: AUTHORITY, scopeHash: contentHash(full),
    resolvedAt: operation.state.protocol.agreementContext.resolvedAt });
  assert.equal(flow.purchase.get().status, 'agreement_pending');
  assert.deepEqual(world.reads(), { resolve: 1, recover: 0 });
});

test('an unsigned context answer is refused as unauthenticated and no plan is saved', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  world.replace = (answer) => ({ ...answer, header: null });
  await assert.rejects(world.plan(flow), heldFor('agreement_context_unauthenticated'));
  assertNothingPlanned(flow.purchase, 'unsigned');
  assert.equal(world.sent(CONTEXT).length, 1, 'sent once: a call never sends again');
  assert.deepEqual(world.reads(), { resolve: 1, recover: 0 });
  assert.equal(contextRecord(flow.purchase).lastClass, SELLER_ANSWER_CLASS.UNKNOWN, 'kept for the next plan step\'s readback');
});

test('an authenticated answer that names another seller is refused and no plan is saved', async (t) => {
  const other = testWallet(4);
  const world = await resolverWorld(t, { answerFor: (input, listing) => {
    const answer = presentAnswer(input, listing);
    answer.value.input.seller.identityBundle = { ...answer.value.input.seller.identityBundle, presentedBy: other.claim };
    return answer;
  } });
  const flow = await world.start();
  await assert.rejects(world.plan(flow), heldFor('agreement_context_seller_mismatch'));
  assertNothingPlanned(flow.purchase, 'another seller');
});

test('the DEM delivery context plan step still gives its provider only the scope, the bundle and the writable check', async (t) => {
  const calls = [];
  const demDeliveryContext = createDemDeliveryContext({ readBack: async () => { throw new Error('unexpected context readback'); }, authority: 'TEST-dem-provider', resolveSeller: async () => null,
    resolveBuyer: async (...args) => { calls.push(args); return { disposition: 'absent', reason: 'TEST no context' }; } });
  const world = await bootstrapWorld(t, { demDeliveryContext });
  const purchase = world.purchase(JOB, { agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const { presentation } = await bootstrapThroughChallenge(world, purchase);
  await assert.rejects(world.service().planRequest(purchase.get(), walletSign(presentation.message)), heldFor('TEST no context'));
  assert.equal(calls.length, 1);
  const [[request, options]] = calls;
  assert.deepEqual(Object.keys(request).sort(), ['buyerIdentityBundle', 'scope']);
  assert.deepEqual(Object.keys(options), ['writable']);
});

test('an answer that arrives after the approval window ends the step with invalid_state and saves no plan', async (t) => {
  const WINDOW_MS = 30_000;
  const world = await resolverWorld(t);
  const flow = await world.start(JOB, { windowMs: WINDOW_MS });
  // The host's signed answer reaches the client once the purchase's approval window has passed.
  world.replace = (answer) => { world.clock.time = NOW + WINDOW_MS; return answer; };
  await assert.rejects(world.plan(flow), (error) => code('invalid_state')(error) && error.message.includes('approval window elapsed'));
  assert.equal(flow.purchase.get().state.protocol.planned, undefined, 'no Agreement was planned');
  assert.equal(world.sent(CONTEXT).length, 1);
});

test('a seller Vet refusal is held and the purchase stays pending', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  const { stage } = flow.purchase.get().state.protocol;
  world.replace = signedAnswer(world, 200, { code: 'party_vet_non_pass', disposition: 'rejected', errorClass: 'counterparty', reason: 'TEST the buyer did not pass Vet' });
  await assert.rejects(world.plan(flow), heldFor('CONTEXT_REJECTED: TEST the buyer did not pass Vet'));
  const protocol = flow.purchase.get().state.protocol;
  assert.ok(protocol.attempts.at(-1).reason.startsWith('CONTEXT_REJECTED:'), protocol.attempts.at(-1).reason);
  assert.deepEqual([protocol.planned, protocol.bootstrapEnd, protocol.stage], [undefined, undefined, stage]);
  assertNothingPlanned(flow.purchase, 'Vet refusal');
});

test('a definite seller refusal of the context request is held and the purchase stays pending', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  const { stage } = flow.purchase.get().state.protocol;
  world.replace = signedAnswer(world, 409, { error: 'context_job_closed', message: 'TEST the job is closed' });
  await assert.rejects(world.plan(flow), heldFor('CONTEXT_REJECTED: context_job_closed'));
  const protocol = flow.purchase.get().state.protocol;
  assert.deepEqual([protocol.planned, protocol.bootstrapEnd, protocol.stage], [undefined, undefined, stage]);
  assertNothingPlanned(flow.purchase, 'job closed');
});

test('two overlapping plan calls for one purchase send one context request', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  const plans = await Promise.all([world.plan(flow), world.plan(flow)]);
  for (const { operation } of plans) assert.ok(operation.state.protocol.planned, 'each call returns the planned Agreement');
  assert.equal(world.sent(CONTEXT).length, 1, 'one context request');
  assert.deepEqual(world.reads(), { resolve: 1, recover: 0 });
});

test('a plan step that failed after the context request was sent resends the same stored request body on the next call', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  // The host served the request; its answer never reached the client.
  world.replace = () => new TypeError('TEST the answer was lost');
  await assert.rejects(world.plan(flow), heldFor('agreement_context_unavailable'));
  assert.equal(world.sent(CONTEXT).length, 1, 'sent once in its call');
  assertNothingPlanned(flow.purchase, 'lost answer');
  assert.equal(contextRecord(flow.purchase).lastClass, SELLER_ANSWER_CLASS.UNKNOWN);
  world.replace = null;
  world.restart();
  // The next plan step is the readback: it sends the stored body again and the seller answers from what it kept.
  const { operation } = await world.plan(flow);
  const bodies = world.sent(CONTEXT).map((request) => request.init.body);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], bodies[0], 'the same body bytes');
  assert.ok(operation.state.protocol.planned, 'the Agreement is planned');
  assert.deepEqual(world.reads(), { resolve: 1, recover: 1 }, 'the seller read its kept answer back and wrote nothing again');
});

test('the protocol object reports agreementContextConfigured exactly when an Agreement context provider was configured', async (t) => {
  const demDeliveryContext = createDemDeliveryContext({ readBack: async () => { throw new Error('unexpected context readback'); }, authority: 'TEST-dem-provider', resolveBuyer: async () => null, resolveSeller: async () => null });
  const worlds = [await bootstrapWorld(t, { agreementContext: resolver() }), await bootstrapWorld(t, { demDeliveryContext }), await bootstrapWorld(t)];
  assert.deepEqual(worlds.map((world) => world.service().agreementContextConfigured), [true, false, false]);
  setPurchaseAdmission('testnet-tp1');
  const passive = [await compositionWorld(t, { passiveOnly: true }), await compositionWorld(t, { passiveOnly: true, demDeliveryContext }), await compositionWorld(t, { passiveOnly: true, withoutContext: true })];
  assert.deepEqual(passive.map((world) => world.protocol.agreementContextConfigured), [true, false, false], 'passive-only');
});

test('a host stop on the Agreement context route reaches the caller as the stop and holds nothing', async (t) => {
  const stop = { flow: null };
  const world = await resolverWorld(t, { stopped: () => Boolean(stop.flow?.purchase.get().state.protocol.buyerBundle) });
  const flow = stop.flow = await world.start();
  const signs = world.signs.length;
  await assert.rejects(world.plan(flow), code('writes_stopped'));
  const { sellerSuspension, revision } = flow.purchase.get().state.protocol;
  assert.deepEqual([sellerSuspension?.cause, sellerSuspension?.path], ['writes_stopped', CONTEXT], 'the transport recorded the purchase\'s one suspension');
  assert.ok(!world.events(flow.purchase).includes('protocol_agreement-context'), 'no Agreement context note');
  assertNothingPlanned(flow.purchase, 'stopped');
  await assert.rejects(world.plan(flow), code('writes_stopped'));
  const after = flow.purchase.get().state.protocol;
  assert.deepEqual([after.sellerSuspension, after.revision], [sellerSuspension, revision], 'a repeated stop keeps the first suspension and writes nothing');
  assert.deepEqual([world.sent(CONTEXT).length, world.signs.length - signs, world.reads().resolve], [0, 0, 0], 'nothing signed, sent or read');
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
  await assert.rejects(bootstrapWorld(t, { agreementContext: resolver(), demDeliveryContext }), { name: 'TypeError', message: 'configure one Agreement context capability' });
  // A configured kind on a protocol without the offline Agreement mode: the member reports the configured kind, not that it can prepare.
  for (const [options, configuredKind] of [[{ agreementContext: resolver() }, true], [{ demDeliveryContext }, false]]) {
    const protocol = (await bootstrapWorld(t, options)).service();
    assert.equal(protocol.supportsMode(OFFLINE_AGREEMENT_MODE), false);
    assert.equal(own(protocol), true);
    assert.equal(protocol.agreementContextConfigured, configuredKind);
  }
});

test("an operator-written Agreement context provider is called with the request alone and cannot send on the seller's context route", async (t) => {
  const calls = [];
  const provider = { authority: 'operator:test-provider', resolve(...args) { calls.push(args.length); return { disposition: 'absent', reason: 'TEST no context' }; } };
  const world = await resolverWorld(t, { agreementContext: provider });
  const flow = await world.start();
  const signs = world.signs.length;
  await assert.rejects(world.plan(flow), heldFor('TEST no context'));
  assert.deepEqual(calls, [1], 'one call, with the request alone');
  assert.deepEqual([world.sent(CONTEXT).length, world.signs.length - signs, contextRecord(flow.purchase)], [0, 0, undefined], 'nothing signed, sent or recorded');
  assertNothingPlanned(flow.purchase, 'operator provider');
});

test('a seller-signed answer that echoes another scope is refused as a request mismatch and no plan is saved', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  world.replace = resigned(world, (body) => { body.value.scope.generatedAt += 1; });
  await assert.rejects(world.plan(flow), heldFor('agreement_context_request_mismatch'));
  assertNothingPlanned(flow.purchase, 'another scope');
  assert.equal(world.sent(CONTEXT).length, 1);
});

test('a seller-signed answer over the response limit is refused and no plan is saved', async (t) => {
  const world = await resolverWorld(t);
  const flow = await world.start();
  const bytes = wire.DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes + 1;
  // The host's answer padded inside its value to one byte over the limit, then signed by the seller's key.
  world.replace = async (answer) => {
    const body = JSON.parse(answer.text);
    body.value.padding = '';
    const text = JSON.stringify({ ...body, value: { ...body.value, padding: 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(body))) } });
    assert.equal(Buffer.byteLength(text), bytes);
    return { ...answer, text, header: await signAnswer(world, answer.request, text) };
  };
  // The wire refuses the body while it verifies the answer, so the transport reports it as unauthenticated.
  await assert.rejects(world.plan(flow), heldFor('agreement_context_unauthenticated'));
  assertNothingPlanned(flow.purchase, 'oversized');
  assert.equal(world.sent(CONTEXT).length, 1);
});
