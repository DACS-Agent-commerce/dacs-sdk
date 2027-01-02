// Cases of verification.mjs for Listings with a price range:
// display terms for checked price-range Listings, withheld terms/payee on
// failed reads, immutable directory/chain snapshots, disclosure policies,
// crossed-pair signature refusal, verified product refusals, and preservation
// of fixed-price fields and key order.
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { inspect } from 'node:util';
import { contentHash, encodeAddressSegment, signedBytes } from '@kynesyslabs/dacs';
import { bindTp1Profile, listingExplanation, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

// Price talks are off in this build. These cases switch them on in the loaded text only; `?off` loads the verifier as it is shipped.
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context), name = new URL(url).pathname;
    if (name.endsWith('/src/dacs/negotiation-switch.mjs')) return { ...loaded, source: 'export const BUYER_TALKS = true;\n' };
    if (!url.endsWith('/src/dacs/verification.mjs?off')) return loaded;
    const source = String(loaded.source), line = "import { BUYER_TALKS } from './negotiation-switch.mjs';";
    assert.ok(source.includes(line));
    return { ...loaded, source: source.replace(line, 'const BUYER_TALKS = false;') };
  },
});
const { sellerData } = await import('../../dacs-seller/src/mcp/seller-content.mjs');
const { createDirectoryClient } = await import('../src/dacs/directory.mjs');
const { SDK_PROVENANCE } = await import('../src/dacs/listing.mjs');
const { createListingVerifier } = await import('../src/dacs/verification.mjs');
const { createListingVerifier: shippedVerifier } = await import('../src/dacs/verification.mjs?off');
const { createListingVerifier: publicVerifier } = await import('../src/public-verification.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { fixtureListing, fixtureLocator, summaryFor } = await import('./fixtures/listings.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
hook.deregister();

const now = 1_800_000_000_000;
const wallet = createEphemeralWallet();
const claim = wallet.claim;
const address = wallet.address;
const fixed = fixtureListing(wallet, { now });
const { seller, offering, listingId, listingVersion } = fixed;
const query = { listingId, version: listingVersion, seller: claim };
const locator = fixtureLocator('range-verification');
const markerLocator = fixtureLocator('range-withdrawn');
const pinnedIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;

const talk = 'A price talk is needed. No price is agreed.';
const required = 'This Listing requires a stored transcript. This app cannot provide one.';
const unsupported = 'This pricing or purchase sequence is unsupported.';

function signListing(draft) {
  const value = wallet.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url');
  return { ...draft, signature: { algorithm: 'ed25519', signer: claim, value } };
}

function rangeDraft({ timeoutSec = 300, maxTurns = 4, policy = 'none', deadlineSecAfterCommit = 21600 } = {}) {
  const base = structuredClone(fixed);
  delete base.signature;
  const terms = { deadlineSecAfterCommit, cancellationPolicy: 'pre-commit' };
  if (policy !== undefined) terms.transcriptDisclosurePolicy = policy;
  return {
    ...base,
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } },
      { kind: 'deliver-storage-program' },
    ],
    pricing: { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 },
    terms,
  };
}

function listingPin(listing) {
  return { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
}

function world(listing, hint = '91') {
  const row = summaryFor(listing, locator, { observedAt: now });
  row.pricing.priceHint = hint;
  const state = { row, detail: listing, data: listing, owner: address, status: 'found', reads: 0, writes: [] };
  const directory = createDirectoryClient({
    origin: 'https://directory.example.test',
    fetchImpl: async (url, init) => {
      if (init.method !== 'GET') state.writes.push(init.method);
      return Response.json(new URL(url).pathname.endsWith('/listings') ? { listings: [row] } : state.detail);
    },
  });
  const chain = {
    rpcOrigin: 'https://rpc.example.test',
    network: 'testnet',
    evidenceMode: 'TEST',
    pinnedIdentity,
    networkIdentity: async () => ({ identity: pinnedIdentity }),
    readStorageProgram: async (name) => {
      if (name === markerLocator) return { status: 'found', data: state.marker };
      assert.equal(name, locator);
      state.reads++;
      return { status: state.status, data: state.data, owner: state.owner };
    },
  };
  const verifier = createListingVerifier({ directory, chain, now: () => now, cacheImmutable: true });
  return { state, directory, chain, verifier, read: (fresh = false) => verifier.verify({ ...query, purchaseId: 'sample', partyCheck: 'two-sided', fresh }) };
}

function revoke(state) {
  const listingContentHash = contentHash(state.data);
  const body = { listingId, listingVersion, listingContentHash, revokedAt: now - 100, reason: 'withdrawn' };
  const value = wallet.signBytes(signedBytes('dacs-revocation:v1:', contentHash(body))).toString('base64url');
  state.marker = { ...body, signature: { algorithm: 'ed25519', signer: claim, value } };
  state.row.status = 'revoked';
  state.row.revocation = {
    sellerPrimaryClaim: claim,
    listingId,
    listingVersion,
    listingContentHash,
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(claim)}:${listingId}:v${listingVersion}`,
    markerAnchor: { kind: 'storage-program', locator: markerLocator },
    markerContentHash: contentHash(state.marker),
  };
}

function noDisplay(result) {
  assert.equal(result.transactable, false);
  assert.equal(result.price, null);
  assert.equal(result.payee, null);
  for (const field of ['pricing', 'title', 'description', 'publicEndpoint', 'verifiedListing', 'listing']) {
    assert.equal(Object.hasOwn(result, field), false, field);
  }
}

test('Ordinary fixed-price Listing preserves baseline fields and key order', async () => {
  const { read, verifier } = world(fixed);
  const result = await read(true);
  assert.equal(result.transactable, true);
  assert.equal(result.eligibility, 'transactable');
  assert.equal(result.standardReaderReason, 'verified');
  assert.deepEqual(result.listing, fixed);
  assert.deepEqual(result.price, { amount: '2.5', currency: 'DEM', amountOs: '2500000000' });
  assert.equal(result.payee, address);
  for (const field of ['pricing', 'title', 'description', 'publicEndpoint', 'verifiedListing']) {
    assert.equal(Object.hasOwn(result, field), false, field);
  }
  assert.deepEqual(Object.keys(result), [
    'listingId', 'version', 'seller', 'contentHash', 'anchor', 'disposition',
    'eligibility', 'standardReaderInput', 'revocation', 'transactable', 'chainAnswered',
    'checks', 'standardReaderReason', 'validity', 'price', 'payee', 'listing', 'evidence',
  ]);

  // Display matches baseline; a two-sided purchase read also includes the reader reason after the checks.
  const expected = (purchase) => JSON.stringify({
    ...query, contentHash: contentHash(fixed), anchor: { kind: 'storage-program', locator },
    disposition: 'verified',
    eligibility: 'transactable', standardReaderInput: 'chain-readback', revocation: 'absent',
    transactable: true, chainAnswered: true,
    checks: [
      { name: 'directory-detail-hash-matches-summary', ok: true },
      { name: 'directory-coordinates-match', ok: true },
      { name: 'chain-anchor-present', ok: true },
      { name: 'chain-readback-equals-directory-detail', ok: true },
      { name: 'chain-anchor-owner-is-seller', ok: true },
      { name: 'catalog-observation-fresh', ok: true },
      { name: 'standard-reader-verified', ok: true, detail: 'verified at step 9: verified' },
      { name: 'v0.1-purchase-support', ok: true },
    ],
    ...(purchase && { standardReaderReason: 'verified' }),
    validity: fixed.validity, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' },
    payee: address, listing: fixed,
    evidence: {
      directoryOrigin: 'https://directory.example.test', directoryMode: 'public-directory-read',
      chainRpcOrigin: 'https://rpc.example.test', chainNetwork: 'testnet', chainMode: 'TEST',
      checkedAt: new Date(now).toISOString(), sdk: SDK_PROVENANCE,
      note: 'Directory results are discovery hints; transactable requires the storage-program readback, seller ownership and the SDK reader to agree.',
    },
  });
  assert.equal(JSON.stringify(await verifier.verify(query)), expected(false));
  assert.equal(JSON.stringify(result), expected(true));
  assert.equal(JSON.stringify(await read()), expected(true));
});

test('Hint is not proof of a range on the checked chain Listing and failed reads withhold terms and payee', async () => {
  const listing = signListing(rangeDraft({ timeoutSec: 14400 }));
  for (const priceHint of ['1', '9999']) {
    const next = world(listing, priceHint);
    const result = await next.read(false);
    assert.equal(result.disposition, 'verified');
    assert.equal(result.transactable, false);
    assert.deepEqual(result.pricing.range, { lower: '2', upper: '2.8' });
    assert.equal(result.pricing.timeoutSec, 14400);
    assert.equal(result.pricing.maxTurns, 4);
    assert.equal('verifiedListing' in result, false);
    assert.equal('listing' in result, false);
  }
  for (const [name, change] of [
    ['chain-anchor-present', (s) => { s.status = 'missing'; }],
    ['catalog-observation-fresh', (s) => { s.row.catalogObservedAt = now - 86_400_001; }],
    ['chain-anchor-owner-is-seller', (s) => { s.owner = '0x' + '11'.repeat(32); }],
    ['directory-detail-hash-matches-summary', (s) => { s.row.contentHash = '1'.repeat(64); }],
    ['chain-readback-equals-directory-detail', (s) => { s.data = signListing(rangeDraft({ timeoutSec: 60 })); }],
    ['standard-reader-verified', revoke],
    ['standard-reader-verified', (s) => { s.data = s.detail = { ...listing, signature: fixed.signature }; }],
  ]) {
    const next = world(listing);
    change(next.state);
    const failed = await next.read(true);
    assert.equal(failed.checks.find((c) => c.name === name).ok, false, name);
    if (change === revoke) assert.equal(failed.disposition, 'revoked');
    noDisplay(failed);
  }
});

test('Range verification keeps the checked directory and chain copies through later reads', async () => {
  const listing = signListing(rangeDraft());
  const detail = structuredClone(listing);
  const data = structuredClone(listing);
  const directory = {
    origin: 'https://directory.example.test',
    evidenceMode: 'TEST',
    findSummary: async () => summaryFor(listing, locator, { observedAt: now }),
    getListingDetail: async () => detail,
  };
  const chain = {
    rpcOrigin: 'https://rpc.example.test',
    network: 'testnet',
    evidenceMode: 'TEST',
    pinnedIdentity,
    readStorageProgram: async () => {
      detail.offering.title = 'Changed detail';
      return { status: 'found', data, owner: address };
    },
    networkIdentity: async () => {
      data.pricing.bandCenter.amount = '99';
      return { identity: pinnedIdentity };
    },
  };
  const verifier = createListingVerifier({ directory, chain, now: () => now });
  const result = await verifier.verify({ ...query, fresh: true });
  assert.equal(result.disposition, 'verified');
  assert.equal(result.transactable, false);
  assert.equal(result.title, listing.offering.title);
  assert.deepEqual(result.verifiedListing.listing, listing);
  assert.equal(result.payee, address);
  assert.equal('standardReaderReason' in result, false);
});

// The reader's own objects change while the reference record is read.
function changingReadback(listing, change, create = createListingVerifier) {
  const data = structuredClone(listing), readback = { status: 'found', data, owner: address }, state = { reads: 0 };
  const directory = { origin: 'https://directory.example.test', evidenceMode: 'TEST',
    findSummary: async () => summaryFor(listing, locator, { observedAt: now }), getListingDetail: async () => structuredClone(listing) };
  const chain = { rpcOrigin: 'https://rpc.example.test', network: 'testnet', evidenceMode: 'TEST', pinnedIdentity,
    readStorageProgram: async () => { state.reads++; return readback; },
    networkIdentity: async () => {
      change(data);
      readback.owner = '0x' + '11'.repeat(32);
      return { identity: pinnedIdentity };
    } };
  const verifier = create({ directory, chain, now: () => now, cacheImmutable: true });
  return { state, readback, data, read: () => verifier.verify({ ...query, purchaseId: 'sample', fresh: false }) };
}

test('A price talk answers with the chain data and the owner it checked when the reader changes its objects', async () => {
  const listing = signListing(rangeDraft());
  const next = changingReadback(listing, (data) => { data.pricing.bandCenter.amount = '99'; });
  const result = await next.read();
  assert.equal(next.data.pricing.bandCenter.amount, '99');
  assert.equal(result.disposition, 'verified');
  assert.equal(result.contentHash, contentHash(listing));
  assert.equal(result.chainAnswered, true);
  assert.deepEqual(result.pricing.range, { lower: '2', upper: '2.8' });
  assert.equal(result.payee, address);
  // A range is never kept for reuse. The next read asks the node and sees what it answers now.
  const changed = await next.read();
  assert.equal(next.state.reads, 2);
  noDisplay(changed);
});

for (const [talks, create] of [['off', shippedVerifier], ['on', createListingVerifier]]) test(`A fixed price still reads the reader's objects with price talks ${talks}`, async () => {
  const next = changingReadback(fixed, (data) => { data.pricing.price.amount = '99'; }, create);
  const result = await next.read();
  assert.equal(result.transactable, false);
  assert.equal(result.contentHash, contentHash(next.data));
  assert.equal(result.checks.find((c) => c.name === 'chain-readback-equals-directory-detail').ok, true);
  assert.equal(result.checks.find((c) => c.name === 'standard-reader-verified').ok, false);
});

test('An explicit display read returns the checked range without proof input', async () => {
  const result = await world(signListing(rangeDraft())).read(false);
  assert.deepEqual(result.pricing.range, { lower: '2', upper: '2.8' });
  assert.equal('verifiedListing' in result, false);
});

test('A fresh range proof stays out of public JSON, seller data, logs and copied records', async () => {
  const listing = signListing(rangeDraft());
  const { directory, chain, state } = world(listing);
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD, local,
    readAuthority: async scope => ({
      local: { ...scope.local }, chainIdentity: pinnedIdentity, provenance: 'TEST-authority',
      sessionId: scope.sessionId, participants: [],
    }),
  });
  const verifier = publicVerifier({ directory, chain, admission: { binding, currentLocal: () => ({ ...local }) }, now: () => now });
  const display = await verifier.verify(query);
  const fresh = await verifier.verify({ ...query, fresh: true });
  assert.equal(state.reads, 2);
  assert.deepEqual(fresh.verifiedListing, { disposition: 'verified', listing, pin: listingPin(listing) });
  assert.equal(display.transactable, false);
  assert.equal(display.price, null);
  assert.equal(display.pricing.sentence, talk);
  assert.equal('listing' in display || 'verifiedListing' in display, false);
  assert.equal(JSON.stringify(fresh) === JSON.stringify(display), true, 'public JSON changed on a fresh read');
  assert.equal(sellerData(fresh).text, sellerData(display).text);
  assert.equal(inspect(fresh), inspect(display));
  assert.deepEqual({ ...fresh }, display);
  assert.deepEqual(structuredClone(fresh), display);
});

test('No sale from display of a verified price range', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const draft = rangeDraft();
  const listing = signListing(draft);
  const { state, verifier, read } = world(listing);
  for (const fresh of [true, false]) {
    const result = await read(fresh);
    assert.equal(result.disposition, 'verified');
    assert.equal(result.transactable, false);
    assert.equal(result.price, null);
    assert.equal(result.payee, address);
    assert.equal(result.standardReaderReason, 'verified');
    assert.equal(Object.hasOwn(result, 'listing'), false);
    assert.equal(Object.hasOwn(result, 'verifiedListing'), fresh);
    if (fresh) assert.deepEqual(result.verifiedListing, { disposition: 'verified', listing, pin: listingPin(listing) });
    assert.deepEqual(result.pricing, {
      kind: 'negotiable',
      bandCenter: { amount: '2.5', currency: 'DEM' },
      range: { lower: '2', upper: '2.8' },
      initiator: 'buyer',
      maxTurns: 4,
      timeoutSec: 300,
      deadlineSecAfterCommit: 21600,
      transcriptDisclosurePolicy: 'none',
      sentence: talk,
    });
    assert.deepEqual([result.title, result.description, result.publicEndpoint],
      [offering.title, offering.description, seller.publicEndpoint]);
    assert.deepEqual(result.checks.filter((c) => !c.ok).map((c) => c.name), ['v0.1-purchase-support']);
    const effect = (name) => () => state.writes.push(name);
    const reads = [];
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();
    const purchases = createPurchaseService({
      db, config: {}, now: () => now, store: { transaction, isUniqueViolation },
      verifier: { async verify(request) {
        const checked = await verifier.verify(fresh ? { ...request, fresh: true } : request);
        reads.push(checked);
        return checked;
      } },
      purposes: { APPROVE_PURCHASE: 'approve-purchase' }, accounts: { listWallets: () => [{ address: '0x' + '12'.repeat(32) }] },
      generateJobId: effect('job'),
      ops: { findByKey: () => null, createIdempotent: effect('purchase') },
      coordinates: { unresolvedForSender: () => [] }, challenges: { issue: effect('sign') },
      protocol: { supportsMode: () => true, prepareTerms: effect('prepare') },
      chain: { networkIdentity: effect('domain'), getAddressBalance: effect('funds'), getTransactionFees: effect('fee'), send: effect('pay') },
    }, undefined, false, effect('admit'));
    await assert.rejects(purchases.prepare({ ...query, protocol: OFFLINE_AGREEMENT_MODE, accountId: 'buyer', idempotencyKey: `one-${fresh}` }),
      {
        code: 'listing_not_transactable',
        message: 'the listing did not pass independent verification for a v0.1 purchase',
        details: { checks: result.checks, disposition: 'verified' },
      });
    assert.equal(reads.length, 1);
    assert.equal(Object.hasOwn(reads[0], 'verifiedListing'), fresh);
    assert.deepEqual(reads[0].verifiedListing, result.verifiedListing);
    assert.equal(changes(), before);
    assert.deepEqual(state.writes, []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  }
});

test('Disclosure policies on range Listings explain refusals without amounts', async () => {
  const incomplete = rangeDraft();
  delete incomplete.offering.description;
  const rejected = await world(signListing(incomplete)).read(true);
  assert.equal(rejected.disposition, 'rejected');
  noDisplay(rejected);

  const recommended = 'encrypted-anchored-recommended';
  for (const policy of [undefined, recommended]) {
    const draft = rangeDraft({ policy });
    if (policy === undefined) delete draft.terms.transcriptDisclosurePolicy;
    const result = await world(signListing(draft)).read(true);
    if (policy === undefined) assert.equal(Object.hasOwn(result.verifiedListing.listing.terms, 'transcriptDisclosurePolicy'), false);
    assert.equal(result.pricing.transcriptDisclosurePolicy, policy ?? 'none');
    assert.equal(result.pricing.sentence, talk);
    assert.equal(result.description, offering.description);
    assert.deepEqual(result.verifiedListing.listing.terms, draft.terms);
    if (policy) assert.equal(listingExplanation(draft), 'Transcript storage is recommended. This app keeps the talk private.');
  }

  const reqListing = signListing(rangeDraft({ policy: 'encrypted-anchored-required' }));
  const result = await world(reqListing).read(true);
  assert.equal(result.disposition, 'verified');
  assert.equal(result.transactable, false);
  assert.equal(result.price, null);
  assert.deepEqual(result.pricing, { kind: 'negotiable', code: 'transcript', sentence: required });
  for (const field of ['verifiedListing', 'title', 'description', 'publicEndpoint']) {
    assert.equal(field in result, false, field);
  }
});

test('Signature refusals on crossed pairs omit purchase-support detail and display no pricing', async () => {
  const draft = rangeDraft();
  const crossed = { ...draft, pipeline: fixed.pipeline };
  for (const candidate of [crossed, { ...draft, pricing: fixed.pricing }]) {
    const result = await world({ ...candidate, signature: fixed.signature }).read(true);
    assert.match(result.checks.at(-2).detail, /listing-signature-invalid/);
    assert.deepEqual(result.checks.at(-1), { name: 'v0.1-purchase-support', ok: false });
    assert.equal(result.pricing, undefined);
    assert.equal(result.price, null);
  }
});

test('Verified product refusals display only the pricing kind, code and reason', async () => {
  const draft = rangeDraft();
  const metered = { kind: 'metered', unit: 'item', unitPrice: fixed.pricing.price };
  for (const candidate of [{ ...draft, pricing: metered }, { ...draft, offering: { ...draft.offering, title: '' } }]) {
    const result = await world(signListing(candidate)).read(true);
    assert.equal(result.disposition, 'verified');
    assert.deepEqual(result.pricing, { kind: candidate.pricing.kind, code: 'invalid', sentence: unsupported });
    assert.equal(result.transactable, false);
    assert.equal(result.price, null);
    for (const field of ['verifiedListing', 'title', 'description', 'publicEndpoint']) {
      assert.equal(field in result, false, field);
    }
  }
});

test('Range Listing with an extra fixed price field returns null price', async () => {
  const draft = rangeDraft();
  const mixed = { ...draft, pricing: { ...draft.pricing, price: fixed.pricing.price } };
  const signed = signListing(mixed);
  // Without RFQ, only the negotiable kind keeps the extra amount out of price.
  const withoutRfq = signListing({ ...mixed, pipeline: fixed.pipeline });
  for (const [candidate, sentence] of [
    [signed, unsupported],
    [{ ...signed, signature: fixed.signature }, undefined],
    [withoutRfq, 'A price range needs one RFQ step first.'],
  ]) {
    const result = await world(candidate).read(true);
    assert.equal(result.transactable, false);
    assert.equal(result.price, null);
    assert.equal(Object.hasOwn(result, 'listing'), false);
    if (sentence !== undefined) {
      assert.equal(result.disposition, 'verified');
      assert.deepEqual(result.pricing, { kind: 'negotiable', code: 'invalid', sentence });
      for (const field of ['verifiedListing', 'title', 'description', 'publicEndpoint']) {
        assert.equal(field in result, false, field);
      }
    } else {
      assert.equal(result.disposition, 'rejected');
      assert.equal(result.pricing, undefined);
    }
  }
});
