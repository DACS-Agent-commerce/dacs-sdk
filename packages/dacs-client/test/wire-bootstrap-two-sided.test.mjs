// The identity message of a real two-sided order is returned once. The other cases, on ordinary orders, are in wire-bootstrap.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';

await import('../../../test/wire/privateProfile.mjs');
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const wire = await import('@kynesyslabs/dacs/wire');

const { canonicalize } = await import('@kynesyslabs/dacs');

const { begin: BEGIN, bootstrap: BOOTSTRAP, identity: IDENTITY } = wire.DACS_SELLER_SESSION_PATHS;
const overtaken = 'Another request for this purchase was saved at the same moment, so this one was not. Nothing was issued twice. Try again.';
const protocolOf = (w, p) => w.stored(p.id).state.protocol;
const on = (service, p) => (method, args) => service[method]({ operationId: p.id, token: p.token, ...args });

/** A two-sided purchase whose wallet signed the delegation message. */
async function delegated(w) {
  const p = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const { delegation } = await p.call('agreementIdentity', { address: w.address });
  assert.equal(w.stored(p.id).terms.protocol.partyCheck, 'two-sided');
  return { p, delegationSignature: w.walletSign(delegation.message) };
}

test('a repeat and a restart return null after the identity message is issued', async t => {
  const w = await delegatedBuyerWorld(t, { twoSided: true }), { p, delegationSignature } = await delegated(w);
  const request = async () => (await p.call('agreementDelegation', { delegationSignature })).message;
  const first = await request();
  assert.match(first, /^dacs-bundle-presentation:v1:/);
  assert.equal(await request(), null);
  w.restart();
  assert.equal(await request(), null);
  assert.equal(protocolOf(w, p).identity.message, first);
  assert.equal(w.sent(BOOTSTRAP).length, 1);
});

test('two page requests, and two services sharing one store, give one identity message', async t => {
  const w = await delegatedBuyerWorld(t, { twoSided: true });
  for (const second of [null, w.secondService().service]) {
    const { p, delegationSignature } = await delegated(w), one = on(w.service, p), two = second ? on(second, p) : one;
    // The request that comes second finds the order changed under it: it gets no message, either as null or as a refusal.
    const answers = await Promise.allSettled([one, two].map(call => call('agreementDelegation', { delegationSignature })));
    const { message } = protocolOf(w, p).identity;
    assert.deepEqual(answers.filter(({ value }) => value?.message).map(({ value }) => value.message), [message]);
    for (const { reason } of answers.filter(({ status }) => status === 'rejected')) assert.deepEqual([reason.code, reason.message], ['purchase_not_open', overtaken]);
    for (const call of [one, two]) assert.equal((await call('agreementDelegation', { delegationSignature })).message, null);
    assert.equal(protocolOf(w, p).identity.message, message);
  }
});

test('a saved presentation answers the seller without another signature, and no Agreement is planned before the records are checked', async t => {
  const w = await delegatedBuyerWorld(t, { twoSided: true }), { p, delegationSignature } = await delegated(w);
  const { message } = await p.call('agreementDelegation', { delegationSignature });
  w.gate(IDENTITY, 'lose-request');
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: w.walletSign(message) }));
  const saved = protocolOf(w, p).buyerBundle;
  assert.ok(saved);
  w.restart();
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: null }), { code: 'bad_signature' });
  await p.call('agreementIdentityAccept', {});
  assert.deepEqual(protocolOf(w, p).buyerBundle, saved);
  // This world has no two-sided records to read.
  await assert.rejects(p.call('agreementPlan', {}), { code: 'vet_not_passed' });
  assert.equal(protocolOf(w, p).planned, undefined);
});

// Each public step with what it is called with, from the answers of the steps before it.
const STEPS = {
  agreementBeginRequest: (w) => ({ address: w.address }),
  agreementBeginAccept: (w, out) => ({ buyerProofSignature: w.walletSign(out.agreementBeginRequest.message) }),
  agreementIdentity: (w) => ({ address: w.address }),
  agreementDelegation: (w, out) => ({ delegationSignature: w.walletSign(out.agreementIdentity.delegation.message) }),
  agreementIdentityAccept: (w, out) => ({ presentationSignature: w.walletSign(out.agreementDelegation.message) }),
};
/** Runs `p` through the steps up to and with `until`; returns their answers and the arguments of the step `next`. */
async function stepsTo(w, p, until, next) {
  const out = {}, names = Object.keys(STEPS);
  for (const name of names.slice(0, names.indexOf(until) + 1)) out[name] = await p.call(name, STEPS[name](w, out));
  return { out, args: STEPS[next](w, out) };
}

test('session refusals keep the complete answer and display a plain code across restarts', async (t) => {
  const { signSessionAnswer } = await import('../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const b = await delegatedBuyerWorld(t, { twoSided: true }), { sellerKey, listing } = b.native;
  const session = 'TEST-session-123', hex = 'af01'.repeat(16), encoded = Buffer.from(hex, 'hex').toString('base64url');
  const steps = [
    [BEGIN, 'agreementBeginRequest', 'agreementBeginAccept', (p) => p.sessionBegin.refusal, session],
    [BOOTSTRAP, 'agreementIdentity', 'agreementDelegation', (p) => p.sessionDelegation.bootstrapRefusal, hex],
    [IDENTITY, 'agreementDelegation', 'agreementIdentityAccept', (p) => p.sessionDelegation.identityRefusal, encoded],
  ].map((step) => [...step, b.purchase()]);
  for (const [path, prior, step, saved, error, p] of steps) {
    const { args } = await stepsTo(b, p, prior, step);
    const answer = { error, message: [session, hex, encoded].join(' ') }, status = 409;
    b.changeNext(path, async ({ headers }) => {
      const request = b.sent(path).at(-1), body = Buffer.from(canonicalize(answer));
      const proof = await signSessionAnswer({ wire: { signer: sellerKey, readSigner: () => sellerKey }, publicEndpoint: listing.seller.publicEndpoint,
        path, requestId: JSON.parse(request.body.toString('utf8')).requestId, requestBytes: request.body, status, bodyBytes: body, now: b.now });
      return { status, headers: { ...headers, ['x-dacs-session-answer']: proof }, body };
    });
    const check = () => assert.rejects(p.call(step, args), { code: 'seller_refusal_invalid',
      message: 'the seller refused this request: seller_refusal_invalid', details: { status } });
    await check();
    const sent = [BEGIN, BOOTSTRAP, IDENTITY].map((path) => b.sent(path).length);
    b.restart();
    await check();
    assert.deepEqual([BEGIN, BOOTSTRAP, IDENTITY].map((path) => b.sent(path).length), sent);
    assert.deepEqual(saved(protocolOf(b, p)), { status, ...answer });
    const events = b.events(p.id).filter(({ type }) => type === 'protocol_seller_session_refused');
    assert.deepEqual(events.map(({ data }) => data), [{ stage: protocolOf(b, p).stage, code: 'seller_refusal_invalid', status }]);
  }
});
