// A buyer's discovery read against a loopback TLS seller: a real TP-1 binding, a seller key that signs discovery
// documents, the chain Listing a stand-in host verifier returns, and a counting key signer for real request signing.
// The endpoint-proof module reaches the loopback seller through its real connector (discovery-connector-loader.mjs).
import * as moduleApi from 'node:module';
import { contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { LOCAL } from '../fixtures/tp1-authority-reader.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { SELLER_HOST, startHttpsSeller } from './seller-https-rig.mjs';
import { DISCOVERY_REACH, resolve } from './discovery-connector-loader.mjs';

if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
else moduleApi.register(new URL('./discovery-connector-loader.mjs', import.meta.url));
export const { obtainEndpointProof } = await import('../../src/dacs/endpoint-proof.mjs');
export const { createListingEligibilityReader, ListingIneligibleError } = await import('../../src/dacs/listing-eligibility-reader.mjs');

export const T0 = 1793102400000;
export const ENDPOINT = `https://${SELLER_HOST}`;
export const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const DISCOVERY_LIFETIME_MS = 600_000;
const JOB = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 0x27) });
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json' });

/** The result createListingVerifier (verification.mjs) gives for a transactable chain Listing. */
export const transactableResult = (listing) => ({
  listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy, contentHash: contentHash(listing),
  disposition: 'verified', eligibility: 'transactable', transactable: true, checks: [{ name: 'chain-anchor-present', ok: true }], validity: listing.validity, listing,
});

/** The same result refused by `failed`, one failing check: no Listing is returned. */
export const refusedResult = (listing, failed) => ({ ...transactableResult(listing), eligibility: 'not-transactable', transactable: false, checks: [{ name: 'chain-anchor-present', ok: true }, failed], listing: undefined });

/** A responder answering every request with `body`, `status` and `headers`. */
export const answer = (body, { status = 200, headers = JSON_HEADERS } = {}) => (_req, res) => { res.writeHead(status, headers); res.end(body); };

/**
 * Starts a loopback TLS seller answering through `respond` and points the discovery read's connector at it: every
 * DNS answer is public and every connection reaches the loopback port. Returns the rig's `seen`, plus `lookups`.
 */
export async function serveDiscovery(t, respond, options) {
  const rig = await startHttpsSeller(t, respond, options);
  const port = Number(new URL(rig.origin).port);
  const seen = Object.assign(rig.seen, { lookups: 0 });
  globalThis[DISCOVERY_REACH] = { resolveHost: (host) => { seen.lookups++; return rig.resolveHost(host); }, request: (requestOptions, callback) => rig.request({ ...requestOptions, port }, callback) };
  t.after(() => { delete globalThis[DISCOVERY_REACH]; });
  return seen;
}

/**
 * A buyer and seller for one chain Listing at `publicEndpoint`. `document(overrides)` signs discovery bytes;
 * `verifier.answer` decides what the host verifier returns; `obtain(reader, overrides)` runs the discovery read;
 * `signRequest(proof)` signs a new-purchase proposal with the counting key signer and sends nothing.
 */
export async function discoveryWorld({ publicEndpoint = ENDPOINT } = {}) {
  const seller = createEphemeralWallet(), buyer = createEphemeralWallet(), local = { ...LOCAL };
  const binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => ({
      local: { ...scope.local }, chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-discovery', sessionId: scope.sessionId,
      participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
    }),
  });
  const chainListing = fixtureListing(seller, { now: T0, publicEndpoint });
  const listingPin = { listingId: chainListing.listingId, version: chainListing.listingVersion, contentHash: contentHash(chainListing) };
  const listing = { seller: seller.claim, publicEndpoint, listingPin };
  const state = { time: T0, keySignatures: 0 };
  const verifier = { queries: [], answer: async () => transactableResult(chainListing), verify(query) { verifier.queries.push(query); return verifier.answer(query); } };
  const document = (overrides = {}) => wire.signDiscoveryDocument({
    format: wire.DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller: seller.claim, publicEndpoint, transport: [wire.DACS_SELLER_HTTP_V1],
    listings: [listingPin], capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt: T0, expiresAt: T0 + DISCOVERY_LIFETIME_MS, ...overrides,
  }, { claim: seller.claim, sign: seller.signBytes }, binding, { ...local });
  const obtain = (readListingEligibility, overrides = {}) => obtainEndpointProof({ listing, binding, local: { ...local }, now: () => state.time, readListingEligibility, ...overrides });
  const keySigner = { claim: buyer.claim, sign: (bytes) => { state.keySignatures++; return buyer.signBytes(bytes); } };
  const signRequest = (proof) => wire.signWireRequest({
    signer: keySigner, binding, local: { ...local }, now: state.time, endpointProof: proof, publicEndpoint, path: wire.DACS_SELLER_HTTP_PATHS.proposals,
    jobId: JOB, text: '{}', seller: seller.claim, job: { jobId: JOB, listingPin, agreementHash: sha256Hex('agreement'), profile: binding.profile },
  });
  return { seller, binding, local, chainListing, listingPin, listing, state, verifier, document, obtain, signRequest };
}
