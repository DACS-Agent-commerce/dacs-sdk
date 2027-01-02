// A seller whose deployment has no proven window serves a not-ready proof. A talk it has accepted still sends its entry under it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { DACS_SELLER_HTTP_PATHS: PATHS, TP1_RFQ_CAPABILITIES, openWireEnvelope, signDiscoveryDocument, signSellerSessionDelegation,
  wireEnvelopeSigningBytes } = await import('@kynesyslabs/dacs/wire');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { createSellerEndpointProof, ownListingDecision } = await import('../src/dacs/seller-endpoint-proof.mjs');
const { sellerRangeScope } = await import('../src/dacs/seller-range-scope.mjs');
const { requestFor } = await import('./helpers/delegated-custody-fixture.mjs');
const { JOB, buyer, seller, testWallet } = await import('./helpers/protocol-fixture.mjs');
const { seller: listed, stageFields } = await import('./helpers/range-listing.mjs');
const { wireBuyer } = await import('./helpers/wire-buyer.mjs');

const signer = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });
const key = testWallet(35);

async function talk() {
  // The range Listing of the other talk tests, under a seller whose key this test holds.
  const listing = JSON.parse(JSON.stringify(stageFields().at(-1).listing).replaceAll(listed.split(':').at(-1), seller.claim.split(':').at(-1)));
  const pin = listingPin(listing), publicEndpoint = new URL(listing.seller.publicEndpoint).origin, at = listing.validity.notBefore + 60_000;
  const now = () => at;
  const peer = await wireBuyer({ buyer: signer(buyer), seller: signer(seller), listingPin: pin, publicEndpoint, clock: now });
  const { binding, connection: local } = peer;
  const wire = { binding, local, now, signer: signer(seller), range: sellerRangeScope(listing, seller.claim, pin), tuple: () => null, ready: () => true };
  const document = await signDiscoveryDocument({ ...peer.endpointProof.payload, capabilities: TP1_RFQ_CAPABILITIES, ready: false }, signer(seller), binding, local(),
    () => ownListingDecision({ wire, listing, publicEndpoint }));
  const request = requestFor({ jobId: JOB, listingPin: pin }, at + 20_000, { path: PATHS.entry, profile: binding.profile });
  const delegation = await signSellerSessionDelegation({ version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim,
    sessionPublicKey: key.claim.split(':').at(-1), listingPin: pin, jobId: JOB, notBefore: at - 1000, expiresAt: at + 60_000, profile: binding.profile }, signer(buyer), binding, local());
  const endpoint = createSellerEndpointProof({ wire, listing, publicEndpoint, readDiscovery: () => document, hostLease: {},
    handle: { signDelegatedRequest: (input) => ({ signature: key.signBytes(wireEnvelopeSigningBytes(input.request)) }) },
    heldSessions: { readFrozenBegin: () => ({ challengeScope: {} }) } });
  return { wire, request, send: () => endpoint.signEnvelope({ request, delegation, session: { claim: key.claim, generation: 1, scope: { jobId: JOB } }, retry: false }) };
}

test('a talk sends its entry under a not-ready proof once its context is accepted, and not before', async () => {
  const { wire, request, send } = await talk();
  await assert.rejects(send(), { code: 'seller_not_ready', status: 503 });
  wire.tuple = (jobId) => (jobId === JOB ? wire.binding.profile : null);
  const { header } = await send();
  const opened = await openWireEnvelope(header, 'request', { binding: wire.binding, local: wire.local(), purchaseProfile: wire.binding.profile, requireDelegation: true });
  assert.deepEqual(opened.payload, request);
});
