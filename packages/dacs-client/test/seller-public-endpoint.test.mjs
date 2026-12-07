import test from 'node:test';
import assert from 'node:assert/strict';
import * as wire from '@kynesyslabs/dacs/wire';
import { world, purchase, JOB, T0, setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { fetchClient } from './helpers/seller-https-rig.mjs';
const { createSellerHttpsClient } = await import('../src/dacs/seller-http.mjs');
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const clientOverFetch = fetchClient(createSellerHttpsClient);
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');

const SELLER_ORIGIN = 'https://seller.example.com';
const failIfCalled = (calls) => async () => { calls.push('fetch'); throw new Error('no request may be sent'); };

test('a signed request goes to the public https endpoint of the seller', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  const sent = [];
  const client = clientOverFetch({
    url: SELLER_ORIGIN, authentication: w.auth, fetchImpl: async (url, init) => { sent.push({ url, init }); throw new Error('seller unreachable'); }
  });
  await assert.rejects(client.agreementState({ jobId: JOB }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `${SELLER_ORIGIN}${wire.DACS_SELLER_HTTP_PATHS.state}`);
  assert.equal(typeof sent[0].init.headers[wire.DACS_SELLER_HTTP_HEADER], 'string');
  assert.equal(w.state.signs.length, 1);
});

test('a public endpoint written with a trailing slash is reached at the same address', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  const sent = [];
  const client = clientOverFetch({
    url: `${SELLER_ORIGIN}/`, authentication: w.auth, fetchImpl: async (url) => { sent.push(url); throw new Error('seller unreachable'); }
  });
  await assert.rejects(client.agreementState({ jobId: JOB }));
  assert.deepEqual(sent, [`${SELLER_ORIGIN}${wire.DACS_SELLER_HTTP_PATHS.state}`]);
});

test('preparing a purchase keeps the public https origin of a seller whose transport is declared', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  const p = await purchase(t, w, { paid: true });
  // The seller agent origin is the verified Listing's own endpoint.
  const listing = fixtureListing(w.seller, { now: T0, publicEndpoint: SELLER_ORIGIN });
  const { terms } = await p.service.prepareTerms({ verification: { listing }, domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity: w.binding.profile.chainIdentity }, sellerClaim: w.seller.claim });
  assert.equal(terms.sellerAgent, SELLER_ORIGIN);
  assert.deepEqual(terms.sellerTransport, p.transport.declaration);
});

// The seller transport is declared only alongside native payment evidence, so a payable purchase lacking either cannot authenticate its seller requests.
for (const missing of ['sellerTransport', 'nativePaymentEvidence']) {
  test(`preparing a payable purchase at a public https seller without ${missing} is refused before anything is signed`, async (t) => {
    const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
    const p = await purchase(t, w, { paid: true });
    const listing = fixtureListing(w.seller, { now: T0, publicEndpoint: SELLER_ORIGIN });
    const prepare = () => p.service.prepareTerms({ verification: { listing }, domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity: w.binding.profile.chainIdentity }, sellerClaim: w.seller.claim });
    assert.equal((await prepare()).terms.sellerAgent, SELLER_ORIGIN);
    delete p.config[missing];
    p.reopen();
    await assert.rejects(prepare(), (error) => error.name === 'OperationError' && error.code === 'seller_agent_unavailable' && /declared seller transport/.test(error.message));
    assert.equal(w.state.signs.length, 0);
    assert.equal(p.policies(), 0);
  });
}

// Without native payment the terms declare no seller transport, so its seller requests could never be authenticated.
test('the default unpaid configuration with a public https seller is refused at prepare, with no purchase row and nothing to sign', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const paid = await compositionWorld(t);
  assert.ok((await paid.prepare()).operation.terms.protocol.sellerTransport, 'the same setup with a declared seller transport prepares');
  const unpaid = await compositionWorld(t, { unpaid: true });
  const before = unpaid.rows();
  await assert.rejects(unpaid.prepare(), (error) => error.name === 'OperationError' && error.code === 'seller_agent_unavailable' && /declared seller transport/.test(error.message));
  assert.equal(unpaid.rows(), before, 'no purchase row, event, coordinate, approval or nonce record');
  assert.equal(unpaid.counters.challengesIssued, 0);
});

test('a signed Agreement on a row that declares no seller transport is refused with seller_agent_unavailable before any seller request', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  const p = await purchase(t, w, { paid: true, configureTerms: (terms) => {
    delete terms.protocol.sellerTransport;
    Object.assign(terms, { network: 'testnet', domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity: w.binding.profile.chainIdentity } });
  }, protocolPatch: { stage: 'agreement-signing', planned: { plan: { agreementHash: 'a'.repeat(64) }, draft: {}, agreementMessage: 'TEST-agreement' }, signatures: { agreement: 'TEST-signature' } } });
  const before = JSON.stringify(p.get());
  await assert.rejects(p.service.submitAgreement(p.get()), (error) => error.name === 'OperationError' && error.code === 'seller_agent_unavailable' && /declares no seller transport/.test(error.message));
  assert.equal(w.state.signs.length, 0, 'no seller request was signed');
  assert.equal(JSON.stringify(p.get()), before, 'the row is unchanged');
});

test('a public endpoint without a wire authentication is refused', async () => {
  assert.throws(() => clientOverFetch({ url: SELLER_ORIGIN, fetchImpl: failIfCalled([]) }), { name: 'TypeError', message: /wire authentication/ });
});

test('a loopback endpoint is refused even with a wire authentication', async (t) => {
  const w = await world(t);
  for (const url of ['http://127.0.0.1:19001/', 'https://127.0.0.1:19001', 'https://[::1]', 'https://10.0.0.5']) {
    assert.throws(() => clientOverFetch({ url, authentication: w.auth, fetchImpl: failIfCalled([]) }), { name: 'TypeError', message: /seller agent endpoint/ }, url);
  }
});

for (const [name, endpoint] of [
  ['plain http', 'http://seller.example.com'],
  ['credentials', 'https://user:secret@seller.example.com'],
  ['a path prefix', 'https://seller.example.com/prefix'],
  ['a query', 'https://seller.example.com?x=1'],
  ['a fragment', 'https://seller.example.com#part'],
  ['a backslash after the scheme', 'https:\\\\seller.example.com'],
  ['an unparsable address', 'seller.example.com']
]) {
  test(`an endpoint with ${name} is refused before anything is signed or sent`, async (t) => {
    const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
    const calls = [];
    assert.throws(() => clientOverFetch({ url: endpoint, authentication: w.auth, fetchImpl: failIfCalled(calls) }));
    assert.equal(w.state.signs.length, 0);
    assert.deepEqual(calls, []);
  });
}

test('a public endpoint request is refused while purchase actions are held, before signing or sending', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  setPurchaseAdmission('held');
  const calls = [];
  const client = clientOverFetch({ url: SELLER_ORIGIN, authentication: w.auth, fetchImpl: failIfCalled(calls) });
  await assert.rejects(client.agreementState({ jobId: JOB }), (error) => error.code === 'seller_unavailable' && error.answerClass === SELLER_ANSWER_CLASS.NOT_SENT);
  assert.equal(w.state.signs.length, 0);
  assert.deepEqual(calls, []);
});

// Regression coverage: the public seller client's authentication has no route preparation, so its path is unchanged.
test('public createPublicSellerClient with authentication exposing only request and verifyResponse signs and sends through the unchanged path through the existing start/finish path', async (t) => {
  const w = await world(t, { publicEndpoint: SELLER_ORIGIN });
  const calls = [], sent = [];
  // Records with the existing start and finish: a two-method authentication never prepares a route, previews or reserves.
  const requestRecords = { start(_path, body) { calls.push('start'); return { text: JSON.stringify(body), stored: false, continuation: false, newPurchase: false, check() {}, refused() {}, finish: (answerClass) => calls.push(`finish:${answerClass}`) }; },
    preview() { calls.push('preview'); throw new Error('TEST no preview'); }, reserve() { calls.push('reserve'); throw new Error('TEST no reserve'); }, failure() {} };
  const authentication = { request: w.auth.request, verifyResponse: w.auth.verifyResponse };
  const client = clientOverFetch({ url: SELLER_ORIGIN, authentication, requestRecords, fetchImpl: async (url) => { sent.push(url); throw new Error('seller unreachable'); } });
  await assert.rejects(client.agreementState({ jobId: JOB }), (error) => error.code === 'seller_unavailable');
  assert.deepEqual({ calls, sent, signs: w.state.signs.length },
    { calls: ['start', `finish:${SELLER_ANSWER_CLASS.UNKNOWN}`], sent: [`${SELLER_ORIGIN}${wire.DACS_SELLER_HTTP_PATHS.state}`], signs: 1 });
});
