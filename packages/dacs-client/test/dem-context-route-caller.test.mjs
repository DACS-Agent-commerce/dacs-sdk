// The buyer's DEM delivery context through the seller's context route: the client's public purchase service, composed with the
// root route capability, against the real delegated seller host. Every context request is a command of the purchase's own
// delegated seller session; a test can replace the host's signed answer with another one, signed again by a key it names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, compositeVerificationAddress, contentHash } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { createDemDeliveryContextRouteCaller, DEM_DELIVERY_CONTEXT_SOURCE } = await import('@kynesyslabs/dacs-client');
const { readBackDemDeliveryContext, resolveDemDeliveryBuyerContext } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const sellerContext = await import('../../dacs-seller/src/dacs/dem-delivery-context-consumer.mjs');
const { JOB } = await import('../../dacs-seller/test/helpers/context-wire-world.mjs');
const { buyer, seller, testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');

const { context: CONTEXT } = wire.DACS_SELLER_HTTP_PATHS;
const { commands: COMMANDS } = wire.DACS_SELLER_SESSION_PATHS;
const AUTHORITY = 'TEST-route-caller';
// The authority of the world's own route capability.
const WORLD_AUTHORITY = 'TEST-delegated-buyer-context';
const WIRE_SCOPE_KEYS = ['source', 'wallet', 'jobId', 'buyer', 'buyerBundleHash', 'seller', 'listingPin', 'rail', 'payee', 'price', 'generatedAt'];
const RESPONSE_LIFETIME_MS = 60_000;
// The seller limits each buyer's context challenges per hour; a test that starts many purchases starts each an hour later.
const CHALLENGE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const OTHER_HEX = 'e'.repeat(64);
const PEER = 'x-dacs-seller-peer';
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const held = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
const contextSends = (w) => w.sent(COMMANDS).filter((request) => json(request.body).body.route === CONTEXT);

/** The delegated world; `start()` runs a new DEM delivery context purchase through the identity step and returns `{ p, signature }`. */
async function routeWorld(t) {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' });
  w.start = async () => {
    const p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    const begin = await p.call('agreementBeginRequest', { address: w.address });
    await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
    const identity = await p.call('agreementIdentity', { address: w.address });
    const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
    const signature = w.walletSign(delegation.message);
    await p.call('agreementIdentityAccept', { presentationSignature: signature });
    return { p, signature };
  };
  // The context step, then the plan step, which reads the context the seller answered.
  w.plan = async ({ p, signature }, intentGeneratedAt) => { await p.call('agreementContextAccept'); return p.call('agreementPlan', { signature, intentGeneratedAt }); };
  return w;
}

/** The front change that keeps the host's answer and signs it again as `signer` (default: the seller's key) at `at` (default: now). */
const signedBy = (w, signer, at) => resignedAnswer({ admission: w.admission, now: () => at ?? w.now(), host: { native: { sellerKey: signer ?? w.host.native.sellerKey } } }, (answer) => answer);
/** A signer that names claim `claim` and signs with wallet `wallet`. */
const keyOf = (claim, wallet) => ({ claim, sign: (bytes) => wallet.signBytes(bytes) });

/** Asserts nothing was planned and no Agreement or payment command was sent. */
function assertNothingPlanned(w, p, label) {
  assert.equal(w.stored(p.id).state.protocol.planned, undefined, `${label}: no Agreement was planned`);
  assert.equal(w.stored(p.id).status, 'agreement_pending', `${label}: the purchase is still pending`);
  assert.deepEqual(w.commandSends().filter((sent) => ![wire.DACS_SELLER_HTTP_PATHS.contextChallenge, CONTEXT].includes(sent.route)), [], `${label}: no Agreement or payment command`);
}

test('the public DEM context caller uses the purchase\'s authenticated seller route and both delivery resolvers receive its bound input', async (t) => {
  const w = await routeWorld(t);
  const flow = await w.start();
  const signsBefore = w.signatures();
  const { operation } = await w.plan(flow);
  assert.equal(contextSends(w).length, 1, 'one context command');
  assert.equal(w.signatures(), signsBefore, 'the context step takes no wallet signature');
  assert.deepEqual(json(contextSends(w)[0].body).body.payload, {}, 'the command carries no local scope');
  const answered = json(w.relayed(CONTEXT)[0].host.body).result.answer.value;
  assert.deepEqual(Object.keys(answered.scope).sort(), [...WIRE_SCOPE_KEYS].sort(), 'the seller answered the wire scope, with no account or operation id');
  assert.deepEqual(answered.input.buyer.identityBundle, operation.state.protocol.buyerBundle);
  // The plan binds the restored local scope and the seller's answered input.
  const local = { ...answered.scope, account: operation.accountId, operation: operation.id };
  assert.deepEqual(operation.state.protocol.agreementContext, { source: DEM_DELIVERY_CONTEXT_SOURCE, authority: WORLD_AUTHORITY, scopeHash: contentHash(local),
    resolvedAt: operation.state.protocol.agreementContext.resolvedAt }, 'the plan binds the full local scope');
  for (const role of ['buyer', 'seller']) {
    assert.deepEqual(operation.state.protocol.planned.draft.parties.find((party) => party.role === role).vetRecordRef, answered.input[role].vetRecordRef, `${role} Vet ref`);
  }
});

test('an unsigned or wrong-seller context answer cannot plan an Agreement', async (t) => {
  const w = await routeWorld(t);
  const flow = await w.start();
  const other = testWallet(4);
  const cases = {
    'an unsigned answer': (answer) => ({ ...answer, headers: Object.fromEntries(Object.entries(answer.headers).filter(([name]) => name !== PEER)) }),
    'an answer signed by another key for the seller': signedBy(w, keyOf(w.host.native.sellerKey.claim, other)),
    'an answer from another seller': signedBy(w, keyOf(other.claim, other)),
  };
  for (const [label, change] of Object.entries(cases)) {
    w.changeNext(CONTEXT, change);
    await assert.rejects(w.plan(flow), label);
    assert.equal(w.stored(flow.p.id).state.protocol.contextAcceptance.resolved, undefined, `${label}: no context was kept`);
    assertNothingPlanned(w, flow.p, label);
  }
  assert.equal(new Set(contextSends(w).map((request) => request.body.toString('utf8'))).size, 1, 'each refused answer left the one stored command to send again');
  assert.equal(contextSends(w).length, Object.keys(cases).length);
});

test('a signed context for another scope or bound input cannot plan an Agreement', async (t) => {
  const w = await routeWorld(t);
  const other = testWallet(4);
  const input = (change) => (value) => change(value.input);
  const SCOPE = 'DEM_DELIVERY_CONTEXT_SCOPE_MISMATCH', EXACT = 'context input is not the exact SDK derive input', TERMS = 'rail, payout, or generation time differs';
  const rejected = [
    ['another wire scope job', (value) => { value.scope.jobId = JOB; }, SCOPE],
    ['another wire scope generation time', (value) => { value.scope.generatedAt += 1; }, SCOPE],
    ['another input job', input((value) => { value.jobId = JOB; }), EXACT],
    ['another verified Listing pin', input((value) => { value.verifiedListing.pin.version += 1; }), 'verified Listing or pin differs'],
    ['another buyer identity bundle', input((value) => { value.buyer.identityBundle.presentedAt += 1; }), 'buyer identity differs'],
    ['another selected rail', input((value) => { value.selectedRail.railVersion += 1; }), TERMS],
    ['another payout payee', input((value) => { value.payoutBindings[0].payeeAddress = other.address; }), TERMS],
    ['another generation time', input((value) => { value.generatedAt += 1; }), TERMS],
  ];
  for (const [role, claim] of [['buyer', w.host.native.buyerKey.claim], ['seller', w.host.native.sellerKey.claim]]) {
    const ref = (change) => input((value) => change(value[role].vetRecordRef));
    rejected.push(
      [`a ${role} Vet ref with an extra key`, ref((vet) => { vet.extra = true; }), `${role} Vet ref is not an exact orchestrator-signed record ref`],
      [`a ${role} Vet ref of another anchor kind`, ref((vet) => { vet.anchor.kind = 'storage-other'; }), `${role} Vet ref is not at the canonical composite address`],
      [`a ${role} Vet ref at another job's address`, ref((vet) => { vet.anchor.locator = compositeVerificationAddress(JOB, claim); }), `${role} Vet ref is not at the canonical composite address`],
      [`a ${role} Vet ref naming another signer`, ref((vet) => { vet.signer = other.claim; }), `${role} Vet ref is not signed by the bound phase orchestrator`],
      [`a ${role} Vet ref whose content hash is not 64 lowercase hex`, ref((vet) => { vet.contentHash = 'E'.repeat(64); }), `${role} Vet ref is not an exact orchestrator-signed record ref`]);
  }
  // The seller attests its Vet refs: another well-formed content hash it signs is its answer, and the plan carries it.
  const accepted = ['buyer', 'seller'].map((role) => [`the ${role} ref the seller signed`, (value) => { value.input[role].vetRecordRef.contentHash = OTHER_HEX; }, null, role]);
  for (const [label, change, reason, role] of [...rejected, ...accepted]) {
    // A held context answer is kept, so each leg is its own purchase.
    w.advanceBoth(CHALLENGE_LIMIT_WINDOW_MS);
    const flow = await w.start();
    w.changeNext(CONTEXT, resignedAnswer(w, (answer) => { const value = structuredClone(answer.value); change(value); return { ...answer, value }; }));
    if (reason) {
      await assert.rejects(w.plan(flow), held(reason), label);
      assertNothingPlanned(w, flow.p, label);
    } else {
      const { operation } = await w.plan(flow);
      assert.equal(operation.state.protocol.planned.draft.parties.find((party) => party.role === role).vetRecordRef.contentHash, OTHER_HEX, label);
    }
  }
});

test('a stale or replayed signed context answer cannot plan an Agreement', async (t) => {
  const w = await routeWorld(t);
  const earlier = await w.start();
  await w.plan(earlier);
  const [{ host: otherAnswer }] = w.relayed(CONTEXT), flow = await w.start();
  w.changeNext(CONTEXT, signedBy(w, null, w.now() - 2 * RESPONSE_LIFETIME_MS));
  await assert.rejects(w.plan(flow), 'an answer whose signature expired');
  assertNothingPlanned(w, flow.p, 'expired');
  // The seller's genuine, unexpired answer to another purchase's context command, given for this one.
  w.changeNext(CONTEXT, () => otherAnswer);
  await assert.rejects(w.plan(flow), 'an answer signed for another request');
  assertNothingPlanned(w, flow.p, 'replayed');
  assert.equal(w.stored(flow.p.id).state.protocol.contextAcceptance.resolved, undefined);
});

test('an oversized context answer is refused before JSON decoding and cannot plan an Agreement', async (t) => {
  const w = await routeWorld(t);
  const flow = await w.start();
  // The host's answer padded inside its value so the whole answer is `bytes` bytes, then signed again by the seller's key.
  const padded = (bytes) => (answer) => {
    const outer = json(answer.body), withPad = (padding) => ({ ...outer.result.answer, value: { ...outer.result.answer.value, padding } });
    const pad = bytes - Buffer.byteLength(canonicalize({ ...outer, result: { answer: withPad('') } }));
    return resignedAnswer(w, () => withPad('x'.repeat(pad)))(answer);
  };
  const limit = wire.DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
  w.changeNext(CONTEXT, padded(limit + 1));
  await assert.rejects(w.plan(flow), 'one byte over the limit');
  assertNothingPlanned(w, flow.p, 'oversized');
  assert.equal(w.stored(flow.p.id).state.protocol.contextAcceptance.resolved, undefined, 'nothing was kept from the oversized answer');
  // At the limit the signed answer is decoded and reaches the answer's shape check.
  w.changeNext(CONTEXT, padded(limit));
  await assert.rejects(w.plan(flow), held('DEM_DELIVERY_CONTEXT_FAILED: malformed result'), 'at the limit');
  assertNothingPlanned(w, flow.p, 'at the limit');
});

/** A purchase row with only what a buyer context scope reads, for the route capability's own checks. */
function bareOperation() {
  const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: 'a'.repeat(64) };
  return { accountId: 'TEST-buyer', id: 'TEST-operation', terms: { buyer: { wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address },
    listing: listingPin, price: { amount: '1', currency: 'DEM', amountOs: '1000000000' }, protocol: { jobId: JOB } } };
}
const bareResolution = (capability, options) => resolveDemDeliveryBuyerContext(capability, { operation: bareOperation(), listing: null,
  buyerBundle: { bundleVersion: '1', presentedBy: buyer.claim }, generatedAt: 1, ...options });

test('an expired challenge or changed purchase refuses before a context request is signed', async (t) => {
  const w = await routeWorld(t);
  // The seller challenge expired before the presentation was accepted.
  const expired = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await expired.call('agreementBeginRequest', { address: w.address });
  await expired.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await expired.call('agreementIdentity', { address: w.address });
  const delegation = await expired.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  w.advanceBoth(w.stored(expired.id).state.protocol.challenge.expiresAt - w.now());
  await assert.rejects(expired.call('agreementIdentityAccept', { presentationSignature: w.walletSign(delegation.message) }), code('context_challenge_expired'));
  // The purchase is no longer pending.
  const ended = await w.start();
  w.writeStore("UPDATE operations SET status = 'cancelled' WHERE id = ?", ended.p.id);
  await assert.rejects(w.plan(ended), code('invalid_state'));
  assert.equal(contextSends(w).length, 0, 'no context command was sent');
  // The purchase's write check is asked before the route: a purchase that allows no new write never reaches it.
  const routed = [];
  const answer = await bareResolution(createDemDeliveryContextRouteCaller({ authority: AUTHORITY }), { writable: () => 'purchase is cancelled', route: async (body) => { routed.push(body); } });
  assert.deepEqual([answer, routed], [{ disposition: 'indeterminate', reason: 'DEM delivery context route not sent: purchase is cancelled' }, []]);

  // The host stops once the presentation is accepted: the context step records the purchase's one suspension and sends nothing.
  // The next context step is stopped at its entry and writes nothing.
  const flow = await w.start();
  w.setStopped(true);
  await assert.rejects(w.plan(flow), code('writes_stopped'));
  const { sellerSuspension, revision } = w.stored(flow.p.id).state.protocol;
  assert.equal(sellerSuspension?.cause, 'writes_stopped');
  await assert.rejects(w.plan(flow), code('writes_stopped'));
  const after = w.stored(flow.p.id).state.protocol;
  assert.deepEqual([after.sellerSuspension, after.revision], [sellerSuspension, revision], 'a repeated stop keeps the first suspension and writes nothing');
  assert.equal(contextSends(w).length, 0, 'nothing was sent');
});

test('an unknown context dispatch reuses its retained body after restart', async (t) => {
  const w = await routeWorld(t);
  const flow = await w.start();
  // The host served the request; its answer never reached the client.
  w.gate(CONTEXT, 'lose-answer');
  await assert.rejects(w.plan(flow));
  assert.equal(contextSends(w).length, 1, 'an unknown dispatch is sent once in its call');
  assertNothingPlanned(w, flow.p, 'lost answer');
  w.restart();
  // The next explicit context step sends the stored body again, and the seller answers from what it already wrote.
  await flow.p.call('agreementContextAccept');
  // An approved time other than the one the challenge bound is refused before anything is planned.
  await assert.rejects(w.plan(flow, w.now() + 1), code('agreement_time_mismatch'));
  const { operation } = await w.plan(flow);
  assert.equal(contextSends(w).length, 2);
  assert.equal(new Set(contextSends(w).map((request) => request.body.toString('utf8'))).size, 1, 'every send carried the same body bytes');
  assert.ok(operation.state.protocol.planned, 'the Agreement is planned');
});

test('a buyer route capability cannot configure the shipped seller context host', () => {
  const capability = createDemDeliveryContextRouteCaller({ authority: AUTHORITY });
  assert.throws(() => sellerContext.demDeliveryContextConfig(capability), { name: 'TypeError', message: 'demDeliveryContext requires a constructed application capability' });
});

test('a route caller without the protocol route refuses before any effect', async () => {
  const capability = createDemDeliveryContextRouteCaller({ authority: AUTHORITY });
  let checks = 0;
  const answer = await bareResolution(capability, { writable: () => { checks++; return true; } });
  assert.deepEqual(answer, { disposition: 'indeterminate', reason: 'DEM delivery context has no seller route for this purchase' });
  assert.equal(checks, 0, 'not even the write check runs');
});

test('a saved indeterminate context answer replays on the context call and is re-asked once under a new ID on the plan call', async (t) => {
  const w = await routeWorld(t);
  const flow = await w.start();
  // The seller did the work, but its signed answer says the outcome is not established.
  const uncertain = { error: 'operation_uncertain', message: 'the context operation did not finish and its outcome is not established' };
  w.changeNext(CONTEXT, resignedAnswer(w, () => uncertain, 503));
  await assert.rejects(flow.p.call('agreementContextAccept'), code(uncertain.error));
  const sent = contextSends(w).length;
  assert.equal(sent, 1, 'the context command was sent once');
  // A passive recheck reads and sends nothing, and the purchase stays pending.
  await flow.p.call('protocolRecheck');
  const rechecked = w.stored(flow.p.id);
  assert.deepEqual([rechecked.status, rechecked.state.protocol.stage, contextSends(w).length], ['agreement_pending', 'identity', sent]);
  assert.deepEqual(await readBackDemDeliveryContext(createDemDeliveryContextRouteCaller({ authority: AUTHORITY }), { jobId: flow.p.jobId, buyer: buyer.claim }),
    { disposition: 'indeterminate', reason: 'DEM delivery context has no readback' });
  assertNothingPlanned(w, flow.p, 'recheck');
  const original = Object.entries(rechecked.state.protocol.delegatedCommandHandoffs).find(([, entry]) => entry.route === CONTEXT);
  const saved = canonicalize(original[1]);
  assert.equal(original[1].answerClass, 'unknown', 'the saved answer keeps its class');
  for (const restart of [false, true]) {
    if (restart) w.restart();
    await assert.rejects(flow.p.call('agreementContextAccept'), code(uncertain.error));
    assert.equal(contextSends(w).length, sent, 'a repeated context call replays the saved answer and sends nothing');
    assert.equal(canonicalize(w.stored(flow.p.id).state.protocol.delegatedCommandHandoffs[original[0]]), saved, 'the original answer is immutable');
    assertNothingPlanned(w, flow.p, 'explicit replay');
  }
  const contextEntries = () => Object.entries(w.stored(flow.p.id).state.protocol.delegatedCommandHandoffs).filter(([, entry]) => entry.route === CONTEXT);
  // The plan call asks once more under a new ID that records the old one; an answer that is still unknown refuses the plan.
  w.changeNext(CONTEXT, resignedAnswer(w, () => uncertain, 503));
  await assert.rejects(flow.p.call('agreementPlan', { signature: flow.signature }), code('invalid_state'));
  assert.equal(contextSends(w).length, sent + 1, 'the plan call sent one new context command');
  let entries = contextEntries();
  assert.equal(entries.length, 2);
  const second = entries.find(([id]) => id !== original[0]);
  assert.equal(second[1].reaskOf, original[0], 'the new command records the one it asks again');
  assert.notEqual(second[0], original[0], 'the old ID is never sent again');
  assert.equal(canonicalize(w.stored(flow.p.id).state.protocol.delegatedCommandHandoffs[original[0]]), saved, 'the original answer is immutable');
  assertNothingPlanned(w, flow.p, 'first plan call');
  // After a restart the next plan call asks again from the newest entry, and a settled answer plans.
  w.restart();
  const { operation } = await flow.p.call('agreementPlan', { signature: flow.signature });
  assert.equal(contextSends(w).length, sent + 2);
  entries = contextEntries();
  assert.equal(entries.length, 3);
  assert.equal(entries.find(([id]) => id !== original[0] && id !== second[0])[1].reaskOf, second[0], 'it asks again from the newest entry');
  assert.ok(operation.state.protocol.planned, 'the Agreement is planned');
  // A settled answer is never asked again.
  await flow.p.call('agreementPlan', { signature: flow.signature });
  assert.equal(contextSends(w).length, sent + 2, 'a settled context answer sends nothing');
});
