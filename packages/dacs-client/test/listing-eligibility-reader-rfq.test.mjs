import test from 'node:test';
import assert from 'node:assert/strict';
import * as moduleApi from 'node:module';
import { contentHash, signedBytes } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { createListingEligibilityReader, ListingIneligibleError } from '../src/dacs/listing-eligibility-reader.mjs';
import { createListingVerifier } from '../src/dacs/verification.mjs';
import { listingPin, protocolSupport } from '../src/dacs/purchase-protocol.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { LOCAL } from './fixtures/tp1-authority-reader.mjs';
import { answer, obtainEndpointProof, serveDiscovery } from './helpers/discovery-fixture.mjs';
import { SELLER_HOST } from './helpers/seller-https-rig.mjs';

const T0 = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const MODULE_SERVICE = Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true });
const PROTOCOL_STUB = Symbol.for('TEST-rfq-protocol-support');

// Stand-in for packages/dacs-client/src/dacs/listing.mjs:purchaseSupport(listing, mode)
// (the real one in listing.mjs ignores the mode).
const actualReader = new URL('../src/dacs/listing-eligibility-reader.mjs', import.meta.url).href;
const actualProtocol = new URL('../src/dacs/purchase-protocol.mjs', import.meta.url).href;
const resolveProtocol = (specifier, context) => {
  if (!context.parentURL?.endsWith('?rfq-protocol=1') || specifier !== './purchase-protocol.mjs') return null;
  const target = JSON.stringify(actualProtocol);
  const code = `export * from ${target};
    import { protocolSupport as real } from ${target};
    export const protocolSupport = (...args) => globalThis[Symbol.for('TEST-rfq-protocol-support')]
      ? globalThis[Symbol.for('TEST-rfq-protocol-support')](args, real)
      : real(...args);`;
  return { url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true };
};
if (moduleApi.registerHooks) {
  moduleApi.registerHooks({ resolve: (specifier, context, next) => resolveProtocol(specifier, context) ?? next(specifier, context) });
} else {
  const loaderCode = `const actualProtocol = ${JSON.stringify(actualProtocol)};
    export async function resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('?rfq-protocol=1') && specifier === './purchase-protocol.mjs') {
        const target = JSON.stringify(actualProtocol);
        const code = \`export * from \${target};
          import { protocolSupport as real } from \${target};
          export const protocolSupport = (...args) => globalThis[Symbol.for('TEST-rfq-protocol-support')]
            ? globalThis[Symbol.for('TEST-rfq-protocol-support')](args, real)
            : real(...args);\`;
        return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    }`;
  moduleApi.register(`data:text/javascript,${encodeURIComponent(loaderCode)}`);
}
const { createListingEligibilityReader: createReaderWithRfqSupport, ListingIneligibleError: RfqListingIneligibleError } = await import(`${actualReader}?rfq-protocol=1`);

const phases = Object.freeze({ commit: 1, payment: 2, delivery: 3 });
function p2ProtocolSupport(listing, mode) {
  const selection = wire.inspectListingTerms(listing);
  if (selection.ok === false) return { supported: false, reasons: [wire.listingExplanation(listing, selection.code)], phases };
  if (selection.kind === 'rfq' && mode !== 'rfq') return { supported: false, reasons: ['A price talk is needed. No price is agreed.'], phases };
  return { supported: true, reasons: [], phases };
}

function rangeListing(wallet, overrides = {}) {
  return fixtureListing(wallet, {
    now: T0,
    pricing: { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 },
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } },
      { kind: 'deliver-storage-program' },
    ],
    ...overrides,
  });
}

function resignListing(wallet, listing) {
  const draft = { ...listing };
  delete draft.signature;
  const value = wallet.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url');
  return { ...draft, signature: { algorithm: 'ed25519', signer: wallet.claim, value } };
}

function rfqResult(listing, pin = listingPin(listing)) {
  const verifiedListing = { disposition: 'verified', listing, pin };
  return {
    listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy, contentHash: pin.contentHash,
    disposition: 'verified', eligibility: 'not-transactable', transactable: false, checks: [{ name: 'tp1-protocol-support', ok: false }],
    validity: listing.validity, verifiedListing,
  };
}

function withP2Support(t) {
  globalThis[PROTOCOL_STUB] = (args, real) => {
    const [listing, mode] = args;
    return mode === 'rfq' || listing?.pricing?.kind === 'negotiable' ||
      listing?.terms?.transcriptDisclosurePolicy === 'encrypted-anchored-required' ? p2ProtocolSupport(listing, mode) : real(...args);
  };
  t.after(() => { delete globalThis[PROTOCOL_STUB]; });
}

function recordRealProtocolSupport(t) {
  const calls = [];
  globalThis[PROTOCOL_STUB] = (args, real) => {
    const result = real(...args);
    calls.push({ argsLength: args.length, listing: args[0], mode: args[1], result });
    return result;
  };
  t.after(() => { delete globalThis[PROTOCOL_STUB]; });
  return calls;
}

function rfqResultWithoutPrefilledFailure(listing, pin = listingPin(listing)) {
  const verifiedListing = { disposition: 'verified', listing, pin };
  return {
    listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy, contentHash: pin.contentHash,
    disposition: 'verified', eligibility: 'not-transactable', transactable: false, checks: [],
    validity: listing.validity, verifiedListing,
  };
}

test('ordinary fixed-price Listing returns byte-for-byte the same eligibility decision as before', async () => {
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { now: T0 });
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, listingPin: pin, now: T0 };
  const verifier = { verify: async () => ({ transactable: true, disposition: 'verified', listing }) };
  const decision = await createListingEligibilityReader({ verifier, service: FIXED_TEXT })(scope);
  const expected = JSON.stringify({
    seller: seller.claim,
    publicEndpoint: listing.seller.publicEndpoint,
    listingPin: pin,
    pricingKind: 'fixed',
    negotiation: 'negotiate-fixed-price',
    commitPhase: wire.TP1_COMMIT_PHASE,
    rail: 'pay-dem',
    delivery: wire.TP1_CAPABILITIES.delivery,
    service: FIXED_TEXT,
    output: wire.TP1_CAPABILITIES.output,
    buyerRequestInput: false,
    notBefore: listing.validity.notBefore,
    expiresAt: listing.validity.notAfter,
  });
  assert.equal(JSON.stringify(decision), expected);
  // A transactable result whose pricing kind is not 'fixed' is refused.
  const nonFixed = createListingEligibilityReader({
    verifier: { verify: async () => ({ transactable: true, listing: rangeListing(seller) }) },
    service: FIXED_TEXT,
  });
  await assert.rejects(nonFixed(scope), (error) => error instanceof ListingIneligibleError && error.message === 'the Listing is not transactable');
});

test('with price talks switched off, a verified price-range Listing is refused', async () => {
  const seller = createEphemeralWallet();
  const listing = rangeListing(seller);
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, listingPin: pin, now: T0 };
  assert.equal(wire.classifyPurchase({ disposition: 'verified', listing, pin }).kind, 'rfq');
  const reader = createListingEligibilityReader({ verifier: { verify: async () => rfqResult(listing, pin) }, service: FIXED_TEXT });
  await assert.rejects(reader(scope), (error) =>
    error instanceof ListingIneligibleError && error.code === 'listing_ineligible' &&
    error.checks.some((check) => check.name === 'tp1-protocol-support' && check.ok === false));

  // Through the real Listing verifier (verification.mjs omits verifiedListing), it is also refused.
  const locator = fixtureLocator('rfq-off');
  const verifier = createListingVerifier({
    now: () => T0,
    directory: { origin: 'https://directory.example.test', evidenceMode: 'TEST', findSummary: async () => summaryFor(listing, locator, { observedAt: T0 - HOUR_MS }), getListingDetail: async () => listing },
    chain: { rpcOrigin: 'https://rpc.example.test', network: 'testnet', evidenceMode: 'TEST',
      pinnedIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      networkIdentity: async () => ({ identity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity }),
      readStorageProgram: async () => ({ status: 'found', data: listing, owner: seller.address }) },
  });
  const fresh = await verifier.verify({ listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim, fresh: true });
  assert.equal(fresh.disposition, 'verified');
  assert.equal(fresh.transactable, false);
  assert.equal(Object.hasOwn(fresh, 'listing'), true);
  assert.equal(fresh.listing, undefined);
  assert.equal(Object.hasOwn(fresh, 'pricing'), false);
  assert.equal(Object.hasOwn(fresh, 'verifiedListing'), false);
  await assert.rejects(createListingEligibilityReader({ verifier, service: FIXED_TEXT })(scope), { code: 'listing_ineligible' });
});

test('required transcript storage closes fresh eligibility', async (t) => {
  withP2Support(t);
  const seller = createEphemeralWallet();
  const base = fixtureListing(seller, { now: T0 });
  const listing = resignListing(seller, { ...base, terms: { ...base.terms, transcriptDisclosurePolicy: 'encrypted-anchored-required' } });
  const scope = { seller: seller.claim, listingPin: listingPin(listing), publicEndpoint: listing.seller.publicEndpoint, now: T0 };
  const reader = createReaderWithRfqSupport({ verifier: { verify: async () => ({ transactable: true, listing }) }, service: FIXED_TEXT });
  await assert.rejects(reader(scope), (error) =>
    error instanceof RfqListingIneligibleError && error.code === 'listing_ineligible' &&
    error.checks.some((check) => check.name === 'tp1-protocol-support' && check.ok === false));
});

test('fresh eligibility binds the RFQ pair to the current proof scope and window', async (t) => {
  withP2Support(t);
  t.mock.method(Date, 'now', () => T0);
  const seller = createEphemeralWallet();
  const listing = rangeListing(seller);
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, listingPin: pin, publicEndpoint: listing.seller.publicEndpoint, now: T0 };
  const result = rfqResult(listing, pin);
  let reads = 0;
  const verifier = { verify: async (query) => { reads++; assert.equal(query.fresh, true); return result; } };
  const reader = createReaderWithRfqSupport({ verifier, service: FIXED_TEXT });
  const decision = await reader(scope);
  assert.deepEqual([decision.pricingKind, decision.negotiation, decision.service, decision.buyerRequestInput],
    ['negotiable', 'negotiate-rfq', FIXED_TEXT, false]);
  assert.deepEqual([decision.notBefore, decision.expiresAt], [listing.validity.notBefore, listing.validity.notAfter]);
  for (const changes of [
    { listingPin: { ...pin, contentHash: '2'.repeat(64) } },
    { publicEndpoint: 'https://other.example.test' },
    { now: listing.validity.notBefore - 1 },
    { now: listing.validity.notAfter + 1 },
  ]) {
    await assert.rejects(reader({ ...scope, ...changes }), { code: 'listing_ineligible' });
  }
  for (const answer of [
    { ...result, disposition: 'rejected' },
    { ...result, transactable: true, listing },
    { ...result, verifiedListing: { ...result.verifiedListing, pin: { ...pin, version: 2 } } },
    { transactable: false, disposition: 'not-found', checks: [{ name: 'chain-anchor-present', ok: false }] },
  ]) {
    const supplied = createReaderWithRfqSupport({ verifier: { verify: async () => answer }, service: FIXED_TEXT });
    await assert.rejects(supplied(scope), { code: 'listing_ineligible' });
  }
  assert.equal(reads, 5);
});

test('an RFQ read must finish within the signed window and at or after the request', async (t) => {
  withP2Support(t);
  const seller = createEphemeralWallet();
  const base = rangeListing(seller);
  const listing = resignListing(seller, { ...base, validity: { notBefore: T0 - 1, notAfter: T0 + 1 } });
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, listingPin: pin, publicEndpoint: listing.seller.publicEndpoint, now: T0 };
  const result = rfqResult(listing, pin);
  let time = T0;
  t.mock.method(Date, 'now', () => time);
  const readAt = (finish, request = scope) => {
    time = T0;
    const verifier = { verify: async (query) => {
      assert.equal(query.fresh, true);
      await Promise.resolve();
      time = finish;
      return result;
    } };
    return createReaderWithRfqSupport({ verifier, service: MODULE_SERVICE })(request);
  };
  const decision = await readAt(T0 + 1);
  assert.deepEqual(decision.service, MODULE_SERVICE);
  assert.equal(decision.buyerRequestInput, false);
  for (const finish of [T0 + 5002, T0 - 1, NaN, T0 + 0.5]) {
    await assert.rejects(readAt(finish), (error) =>
      error instanceof RfqListingIneligibleError && error.code === 'listing_ineligible' &&
      error.checks.some((check) => check.name === 'listing-validity-window' && check.detail === 'the Listing is outside its validity window'));
  }
  for (const start of [-1, NaN, T0 + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(readAt(T0 + 1, { ...scope, now: start }), { code: 'listing_ineligible' });
  }
  await assert.rejects(readAt(T0, { ...scope, seller: 'other' }), (error) =>
    error instanceof RfqListingIneligibleError && error.code === 'listing_ineligible' &&
    error.checks.some((check) => check.name === 'chain-listing-seller' && check.ok === false));
});

test('with no prefilled failure and fixed clock, the new RFQ branch calls real protocolSupport in rfq mode and reports its reasons', async (t) => {
  const calls = recordRealProtocolSupport(t);
  t.mock.method(Date, 'now', () => T0);
  const seller = createEphemeralWallet();
  const listing = rangeListing(seller);
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, listingPin: pin, now: T0 };
  const result = rfqResultWithoutPrefilledFailure(listing, pin);
  const reader = createReaderWithRfqSupport({
    verifier: { verify: async (query) => { assert.equal(query.fresh, true); return result; } },
    service: FIXED_TEXT,
  });
  await assert.rejects(reader(scope), (error) => {
    assert.ok(error instanceof RfqListingIneligibleError);
    assert.equal(error.code, 'listing_ineligible');
    assert.equal(error.message, 'the chain Listing does not support this purchase');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].listing, listing);
    assert.equal(calls[0].mode, 'rfq');
    assert.equal(calls[0].argsLength, 2);
    assert.equal(calls[0].result.supported, false);
    assert.ok(calls[0].result.reasons.includes('pricing is not fixed-price'));
    assert.ok(calls[0].result.reasons.includes('negotiation is not fixed-price'));
    assert.deepEqual(error.checks, [{ name: 'tp1-protocol-support', ok: false, detail: calls[0].result.reasons.join('; ') }]);
    return true;
  });
});

test('a fixed-price Listing invokes real protocolSupport with two arguments and returns the unchanged eligibility decision', async (t) => {
  const calls = recordRealProtocolSupport(t);
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { now: T0 });
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, listingPin: pin, now: T0 };
  const decision = await createReaderWithRfqSupport({
    verifier: { verify: async () => ({ transactable: true, disposition: 'verified', listing }) },
    service: FIXED_TEXT,
  })(scope);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].listing, listing);
  assert.equal(calls[0].mode, undefined);
  assert.equal(calls[0].argsLength, 2);
  assert.equal(calls[0].result.supported, true);
  assert.equal(JSON.stringify(decision), JSON.stringify({
    seller: seller.claim,
    publicEndpoint: listing.seller.publicEndpoint,
    listingPin: pin,
    pricingKind: 'fixed',
    negotiation: 'negotiate-fixed-price',
    commitPhase: wire.TP1_COMMIT_PHASE,
    rail: 'pay-dem',
    delivery: wire.TP1_CAPABILITIES.delivery,
    service: FIXED_TEXT,
    output: wire.TP1_CAPABILITIES.output,
    buyerRequestInput: false,
    notBefore: listing.validity.notBefore,
    expiresAt: listing.validity.notAfter,
  }));
});

test('caller proof creation reaches the real off-state support check for a verified price-range Listing with no prefilled failure', async (t) => {
  const calls = recordRealProtocolSupport(t);
  t.mock.method(Date, 'now', () => T0);
  const seller = createEphemeralWallet();
  const local = { ...LOCAL };
  const binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: async (scope) => ({
      local: { ...scope.local },
      chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      provenance: 'TEST-rfq-off-caller',
      sessionId: scope.sessionId,
      participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
    }),
  });
  const publicEndpoint = `https://${SELLER_HOST}`;
  const listing = rangeListing(seller, { publicEndpoint });
  const pin = listingPin(listing);
  const body = await wire.signDiscoveryDocument({
    format: wire.DACS_SELLER_DISCOVERY_FORMAT,
    profile: binding.profile,
    seller: seller.claim,
    publicEndpoint,
    transport: [wire.DACS_SELLER_HTTP_V1],
    listings: [pin],
    capabilities: wire.TP1_CAPABILITIES,
    ready: true,
    issuedAt: T0,
    expiresAt: T0 + 600_000,
  }, { claim: seller.claim, sign: seller.signBytes }, binding, { ...local });
  const seen = await serveDiscovery(t, answer(body));
  const result = rfqResultWithoutPrefilledFailure(listing, pin);
  const reader = createReaderWithRfqSupport({
    verifier: { verify: async (query) => { assert.equal(query.fresh, true); return result; } },
    service: FIXED_TEXT,
  });
  await assert.rejects(
    obtainEndpointProof({
      listing: { seller: seller.claim, publicEndpoint, listingPin: pin },
      binding,
      local: { ...local },
      now: () => T0,
      readListingEligibility: reader,
    }),
    (error) => {
      assert.ok(error instanceof RfqListingIneligibleError);
      assert.equal(error.code, 'listing_ineligible');
      assert.equal(error.message, 'the chain Listing does not support this purchase');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].listing, listing);
      assert.equal(calls[0].mode, 'rfq');
      assert.equal(calls[0].argsLength, 2);
      assert.equal(calls[0].result.supported, false);
      assert.deepEqual(error.checks, [{ name: 'tp1-protocol-support', ok: false, detail: calls[0].result.reasons.join('; ') }]);
      return true;
    },
  );
  assert.equal(seen.requests?.length ?? seen.lookups, 1);
});

test('real verifier and direct protocolSupport compatibility checks report off-state reasons for a price-range Listing', async () => {
  const seller = createEphemeralWallet();
  const listing = rangeListing(seller);
  const pin = listingPin(listing);
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, listingPin: pin, now: T0 };
  const locator = fixtureLocator('rfq-off-detail');
  const verifier = createListingVerifier({
    now: () => T0,
    directory: { origin: 'https://directory.example.test', evidenceMode: 'TEST', findSummary: async () => summaryFor(listing, locator, { observedAt: T0 - HOUR_MS }), getListingDetail: async () => listing },
    chain: { rpcOrigin: 'https://rpc.example.test', network: 'testnet', evidenceMode: 'TEST',
      pinnedIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      networkIdentity: async () => ({ identity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity }),
      readStorageProgram: async () => ({ status: 'found', data: listing, owner: seller.address }) },
  });
  await assert.rejects(createListingEligibilityReader({ verifier, service: FIXED_TEXT })(scope), (error) =>
    error instanceof ListingIneligibleError && error.code === 'listing_ineligible' &&
    error.message === 'the Listing is not transactable' &&
    error.checks.some((entry) => entry.name === 'v0.1-purchase-support' && entry.ok === false && /pricing is not fixed-price/.test(entry.detail)));
  // The prepareTerms caller invokes protocolSupport(listing) directly with no mode argument.
  const direct = protocolSupport(listing);
  assert.equal(direct.supported, false);
  assert.ok(direct.reasons.includes('pricing is not fixed-price'));
  assert.ok(direct.reasons.includes('negotiation is not fixed-price'));
});
