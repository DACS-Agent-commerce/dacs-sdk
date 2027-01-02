import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, openWireEnvelope, retainedPurchaseContinuation, signDiscoveryDocument,
  signSellerSessionDelegation, signWireEnvelope, signWireRequest, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createSellerEndpointProof } from '../src/dacs/seller-endpoint-proof.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { requestFor } from './helpers/delegated-custody-fixture.mjs';
import { JOB, NOW, buyer, seller, testWallet } from './helpers/protocol-fixture.mjs';
import { wireBuyer } from './helpers/wire-buyer.mjs';

const signer = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });
const path = PATHS.contextChallenge;

async function challengeFixture() {
  const listing = fixtureListing(seller, { now: NOW }), pin = listingPin(listing);
  const publicEndpoint = new URL(listing.seller.publicEndpoint).origin;
  const now = () => NOW, key = testWallet(35);
  const peer = await wireBuyer({ buyer: signer(buyer), seller: signer(seller), listingPin: pin, publicEndpoint, clock: now });
  const { binding, connection: local } = peer;
  const document = await signDiscoveryDocument({ ...peer.endpointProof.payload, ready: false }, signer(seller), binding, local());
  const request = requestFor({ jobId: JOB, listingPin: pin }, NOW + 20_000, { path, profile: binding.profile });
  const delegation = await signSellerSessionDelegation({ version: '1', kind: 'seller-session-delegation', buyer: buyer.claim,
    seller: seller.claim, sessionPublicKey: key.claim.split(':').at(-1), listingPin: pin, jobId: JOB, notBefore: NOW - 1000,
    expiresAt: NOW + 60_000, profile: binding.profile }, signer(buyer), binding, local());
  const wire = { binding, local, now, signer: signer(seller), tuple: () => null, ready: () => true };
  return { listing, publicEndpoint, wire, key, request, delegation, readDiscovery: () => document, proof: await peer.verifyDiscovery(document) };
}

test('a held begin continues its delegated challenge under a not-ready proof only while work is ready', async () => {
  const { wire, listing, publicEndpoint, readDiscovery, key, request, delegation } = await challengeFixture();
  const hostLease = {}, session = { claim: key.claim, generation: 1, scope: { jobId: JOB } };
  const signatures = [];
  const handle = { signDelegatedRequest(input) {
    signatures.push(input);
    return { signature: key.signBytes(wireEnvelopeSigningBytes(input.request)) };
  } };
  const heldSessions = { readFrozenBegin(input) {
    assert.equal(input.lease, hostLease);
    return input.seller === seller.claim && input.jobId === JOB && input.claim === key.claim ? { challengeScope: {} } : null;
  } };
  const make = (store) => createSellerEndpointProof({ wire, listing, publicEndpoint, readDiscovery, handle, hostLease, heldSessions: store });
  const attempt = { request, delegation, session, retry: false };
  const refused = { code: 'seller_not_ready', status: 503 };
  const endpoint = make(heldSessions);
  await assert.rejects(make(null).signEnvelope(attempt), refused);
  await assert.rejects(endpoint.signEnvelope({ ...attempt, session: { ...session, claim: testWallet(36).claim } }), refused);
  await assert.rejects(endpoint.signEnvelope({ ...attempt, request: { ...request, jobId: '01K7FZ8Q9W3V5T2R1N0M8K6J4J' }, delegation: null }), refused);
  wire.tuple = () => wire.binding.profile;
  await assert.rejects(make(null).signEnvelope(attempt), refused, 'a tuple alone cannot authorize a challenge');
  wire.tuple = () => null;
  wire.ready = () => false;
  await assert.rejects(endpoint.signEnvelope(attempt), refused);
  assert.equal(signatures.length, 0);

  wire.ready = () => true;
  const { header } = await endpoint.signEnvelope(attempt);
  const opened = await openWireEnvelope(header, 'request', { binding: wire.binding, local: wire.local(), purchaseProfile: wire.binding.profile, requireDelegation: true });
  assert.deepEqual(opened.payload, request);
  assert.equal(signatures.length, 1);
  assert.equal(signatures[0].lease, hostLease);
});

test('a challenge continuation binds the verified delegation, route and exact request body before signing', async () => {
  const { wire, request, publicEndpoint, key, proof, delegation } = await challengeFixture();
  const { binding } = wire;
  const scope = { seller: seller.claim, publicEndpoint, listingPin: request.listingPin, buyer: buyer.claim, jobId: JOB, path, bodyHash: request.bodyHash, kind: 'retry' };
  const mint = (change) => retainedPurchaseContinuation(binding, { ...scope, ...change });
  assert.throws(() => mint({}), { code: 'wire_input_invalid' });
  const continuation = mint({ sessionClaim: key.claim });
  let calls = 0;
  const context = { binding, local: wire.local(), publicEndpoint, endpointProof: proof, now: NOW, continuation,
    signer: { claim: key.claim, sign(bytes) { calls++; return key.signBytes(bytes); } } };
  const envelope = { ...context, purchaseProfile: binding.profile };
  const invalid = { code: 'continuation_capability_invalid' };
  await assert.rejects(signWireEnvelope(request, envelope), invalid);
  await assert.rejects(signWireEnvelope({ ...request, expiresAt: NOW + 70_000 }, { ...envelope, now: delegation.payload.expiresAt }, delegation), invalid);
  await assert.rejects(signWireEnvelope(request, { ...envelope, continuation: mint({ sessionClaim: testWallet(36).claim }) }, delegation), invalid);
  await assert.rejects(signWireEnvelope({ ...request, path: PATHS.context }, envelope, delegation), invalid);
  await assert.rejects(signWireEnvelope({ ...request, bodyHash: sha256Hex('another body') }, envelope, delegation), invalid);
  assert.equal(calls, 0);
  await signWireRequest({ ...context, delegation, seller: seller.claim, jobId: JOB, path, text: '{}',
    job: { listingPin: request.listingPin, agreementHash: request.agreementHash, profile: binding.profile } });
  assert.equal(calls, 1);
});
