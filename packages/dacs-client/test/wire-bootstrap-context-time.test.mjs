// The generation time of the context scope, through the client's public purchase service against the real delegated seller
// host. The begin request saves and sends the challenge scope, the seller binds its challenge to that scope's hash, and its context
// route requires the context scope, less the bundle hash, to hash the same; so every later step must carry the time the begin fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as wire from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');

const { context: CONTEXT } = wire.DACS_SELLER_HTTP_PATHS;
const { begin: BEGIN, commands: COMMANDS } = wire.DACS_SELLER_SESSION_PATHS;
// How long the wallet takes to sign the presentation, and to answer again on a retry.
const WALLET_SIGNING_MS = 20_000;
const RETRY_AFTER_MS = 5_000;
const refusal = (expected) => (error) => { assert.equal(error.code, expected); return true; };
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
/** A copy of `value` without the members `keys` name. */
const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const contextSends = (w) => w.sent(COMMANDS).filter((request) => json(request.body).body.route === CONTEXT);
const answeredScopes = (w) => w.relayed(CONTEXT).map(({ host }) => json(host.body).result.answer.value.scope);

/** A DEM delivery context purchase run through the bootstrap; the wallet takes WALLET_SIGNING_MS to sign the presentation. Returns `{ w, p, signature }`. */
async function signedLate(t) {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' }), p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  w.advanceBoth(WALLET_SIGNING_MS);
  const signature = w.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  return { w, p, signature };
}

test("the plan step's context scope carries the generatedAt the seller challenge bound, so the seller's context route accepts it after the wallet took time to sign", async (t) => {
  const { w, p, signature } = await signedLate(t);
  const challengeScope = json(w.sent(BEGIN)[0].body).challengeScope;
  await p.call('agreementContextAccept');
  await p.call('agreementPlan', { signature });
  assert.equal(w.relayed(CONTEXT)[0].host.status, 200, "the seller's context route accepted the request");
  assert.deepEqual(without(answeredScopes(w)[0], 'buyerBundleHash'), challengeScope, 'the context scope, less its bundle hash, is the challenge scope');
  assert.equal(w.stored(p.id).state.protocol.stage, 'agreement-signing');
});

test('a retried plan step sends the same context scope as the first, at a later clock', async (t) => {
  const { w, p, signature } = await signedLate(t);
  w.gate(CONTEXT, 'lose-answer');
  await assert.rejects(p.call('agreementContextAccept'));
  w.restart();
  w.advanceBoth(RETRY_AFTER_MS);
  await p.call('agreementContextAccept');
  await p.call('agreementPlan', { signature });
  assert.equal(contextSends(w).length, 2);
  assert.ok(contextSends(w)[1].body.equals(contextSends(w)[0].body), 'the retry sent the stored command');
  assert.deepEqual(answeredScopes(w)[1], answeredScopes(w)[0], 'the retry rebuilt no generatedAt');
});

test('a context purchase with an identity but no saved challenge scope is refused at the plan step with no context read', async (t) => {
  const { w, p, signature } = await signedLate(t);
  w.seedProtocol(p.id, { challengeScope: undefined });
  await assert.rejects(p.call('agreementPlan', { signature }), (error) => refusal('invalid_state')(error) && /no seller challenge scope/.test(error.message));
  assert.equal(contextSends(w).length, 0, 'no context was read');
  assert.equal(w.stored(p.id).state.protocol.planned, undefined);
});

test('an approved Agreement time that differs from the one the seller challenge bound is refused before any context read, and nothing is planned', async (t) => {
  const { w, p, signature } = await signedLate(t);
  const bound = w.stored(p.id).state.protocol.challengeScope.generatedAt;
  await assert.rejects(p.call('agreementPlan', { signature, intentGeneratedAt: w.now() }), refusal('agreement_time_mismatch'));
  assert.equal(contextSends(w).length, 0, 'no context was read');
  assert.equal(w.stored(p.id).state.protocol.planned, undefined);
  assert.equal(w.stored(p.id).status, 'agreement_pending');
  await p.call('agreementContextAccept');
  await p.call('agreementPlan', { signature, intentGeneratedAt: bound });
  assert.equal(answeredScopes(w)[0].generatedAt, bound, 'the approved time equal to the bound one is used');
  assert.equal(w.stored(p.id).state.protocol.stage, 'agreement-signing');
});
