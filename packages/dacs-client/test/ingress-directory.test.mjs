// Client Directory reader and Listing verifier checks for trust-source member
// refusal, price-hint length bounds, chain-anchored reporting, and preserved
// contract order, messages and byte limits. Only fetch and chain reads are scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentHash, encodeAddressSegment } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');

const { createDirectoryClient } = await import('../src/dacs/directory.mjs');
const { createListingVerifier } = await import('../src/dacs/verification.mjs');
const { createReadOnlyListingVerifier, ReadOnlyListingError } = await import('../src/listing/read-only-verifier.mjs');
const { purchaseSupport } = await import('../src/dacs/listing.mjs');
const { addressForClaim } = await import('../src/signatures.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { fixtureListing, fixtureLocator, summaryFor } = await import('./fixtures/listings.mjs');

const names = JSON.parse(readFileSync(new URL('../../../test/fixtures/directory-authority-names.json', import.meta.url))).cases;
const contract = JSON.parse(readFileSync(new URL('./fixtures/directory-contract-c02.json', import.meta.url)));
const liveRfq = JSON.parse(readFileSync(new URL('./fixtures/live-directory-rfq.json', import.meta.url)));
const liveReport = JSON.parse(readFileSync(new URL('./fixtures/live-directory-market-report.json', import.meta.url)));

const CHECKED_AT = Date.UTC(2026, 2, 1);
const HOUR_MS = 3_600_000;
const DIRECTORY = 'https://directory.invalid';
const RPC = 'https://rpc.invalid';
const PIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const PRICE_LEFT_OUT = 'not shown: the price is longer than 78 characters';

const wallet = createEphemeralWallet();
const otherWallet = createEphemeralWallet();
const seller = wallet.claim;
const listing = fixtureListing(wallet, { now: CHECKED_AT, price: '2.5' });
const cheaperListing = fixtureListing(wallet, { now: CHECKED_AT, price: '0.01' });
const otherListing = fixtureListing(wallet, { now: CHECKED_AT, listingId: 'other-listing', price: '9.0' });
const LOCATOR = fixtureLocator('ingress-directory-listing');
const OTHER_LOCATOR = fixtureLocator('ingress-directory-other-listing');
const coordinates = { listingId: listing.listingId, version: listing.listingVersion, seller };
const expectedSupport = purchaseSupport(listing);

const goodRow = (overrides = {}) => {
  const base = summaryFor(listing, LOCATOR, { observedAt: CHECKED_AT - HOUR_MS });
  const { inspection: _inspection, ...row } = base;
  return { ...row, ...overrides };
};

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const genesisBlock = (hash) => ({ result: 200, response: { number: 0, hash } });
const storageReply = (data, owner = addressForClaim(seller)) => ({ success: true, data, owner });

function createWorld({
  pageBody,
  detail = listing,
  storage = { status: 'found', data: listing, owner: addressForClaim(seller) },
  storageThrows = null,
  pinned = false,
  locatorForChain = LOCATOR,
  now = () => CHECKED_AT,
} = {}) {
  const servedPage = pageBody ?? { listings: [goodRow()] };
  const directoryFetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/api/dacs/listings') return jsonResponse(servedPage);
    return jsonResponse(detail);
  };
  const chainFetchImpl = async (input, init) => {
    const { pathname } = new URL(input);
    if (pathname.startsWith('/storage-program/')) {
      if (storageThrows) throw storageThrows;
      if (storage?.status !== 'found') return new Response('not found', { status: 404 });
      return jsonResponse(storageReply(storage.data, storage.owner));
    }
    const { blockNumber } = JSON.parse(init.body).params[0].data;
    if (blockNumber === 0) return jsonResponse(genesisBlock(PIN));
    return jsonResponse({ result: 500, response: 'no block' });
  };
  const directory = createDirectoryClient({ origin: DIRECTORY, fetchImpl: directoryFetchImpl });
  const chain = {
    rpcOrigin: RPC,
    network: 'testnet',
    evidenceMode: 'TEST',
    ...(pinned ? { pinnedIdentity: PIN, networkIdentity: async () => ({ identity: PIN }) } : {}),
    readStorageProgram: async (locator) => {
      if (storageThrows) throw storageThrows;
      if (locator !== locatorForChain) return { status: 'not_found' };
      return storage;
    },
  };
  const verifier = createListingVerifier({ directory, chain, now });
  const readOnly = createReadOnlyListingVerifier({
    directoryOrigin: DIRECTORY,
    rpcUrl: RPC,
    network: 'testnet',
    pinnedIdentity: PIN,
    directoryFetchImpl,
    chainFetchImpl,
    now,
  });
  return { directory, verifier, readOnly };
}

function assertNameAbsent(target, forbidden, label) {
  const text = typeof target === 'string'
    ? target
    : JSON.stringify(target);
  assert.equal(text.includes(forbidden), false, `${label}: refused name must not appear`);
}

function assertErrorHidesName(error, forbidden, label) {
  for (const field of [error?.message, error?.code, error?.member, error?.reason]) {
    if (typeof field === 'string') assertNameAbsent(field, forbidden, label);
  }
}

function refusedError(promise) {
  return promise.then(() => assert.fail('expected a refusal'), (error) => error);
}

const firstFiveChecks = (result) => result.checks.slice(0, 5);
const failedCheckNames = (result) => result.checks.filter((c) => !c.ok).map((c) => c.name);

const rowRefusalCases = [
  ...names.filter((c) => c.found !== null).map((c) => ({
    title: c.title,
    row: goodRow({ ...c.members }),
    found: c.found,
  })),
  {
    title: 'seller.trusted_node',
    row: goodRow({ seller: { ...goodRow().seller, trusted_node: 'TEST' } }),
    found: 'trusted_node',
  },
  {
    title: 'pricing.more[0].trustRoot set to null',
    row: goodRow({ pricing: { ...goodRow().pricing, more: [{ trustRoot: null }] } }),
    found: 'trustRoot',
  },
  {
    title: 'mixed-case and separator spelling tRUst_Ro-oT',
    row: goodRow({ 'tRUst_Ro-oT': 'TEST' }),
    found: 'tRUst_Ro-oT',
  },
];

test('a row that names a source of trust is refused and the name is not repeated', async () => {
  for (const item of rowRefusalCases) {
    const w = createWorld({ pageBody: { listings: [item.row] } });

    const findErr = await refusedError(w.directory.findSummary(coordinates));
    assert.equal(findErr.kind, 'invalid', item.title);
    assert.equal(findErr.code, 'directory_row_malformed', item.title);
    assert.equal(findErr.member, 'authority-member', item.title);
    assertErrorHidesName(findErr, item.found, `findSummary/${item.title}`);

    const listed = await w.directory.search({ limit: 20 });
    assert.deepEqual({ count: listed.listings.length, rejected: listed.rejected }, { count: 0, rejected: 1 }, item.title);

    const verified = await w.verifier.verify(coordinates);
    assert.equal(verified.transactable, false, item.title);
    assert.equal(verified.disposition, 'directory-row-invalid', item.title);
    assert.equal(verified.price, undefined, item.title);
    assert.equal(verified.payee, undefined, item.title);
    assert.equal(verified.validity, undefined, item.title);
    assertNameAbsent(verified, item.found, `verifier/${item.title}`);

    const roErr = await refusedError(w.readOnly.verify(coordinates));
    assert.ok(roErr instanceof ReadOnlyListingError, item.title);
    assert.equal(roErr.reason, 'listing_directory_unavailable', item.title);
    assertErrorHidesName(roErr, item.found, `readOnly/${item.title}`);
  }
});

test('a page that names a source of trust beside its rows is refused whole', async () => {
  const pageCases = [
    ...names.filter((c) => c.found !== null).map((c) => ({
      title: c.title,
      pageBody: { listings: [goodRow()], ...c.members },
      found: c.found,
    })),
    {
      title: 'meta.trust_source',
      pageBody: { listings: [goodRow()], meta: { trust_source: 'TEST' } },
      found: 'trust_source',
    },
  ];

  for (const item of pageCases) {
    const w = createWorld({ pageBody: item.pageBody });

    const searchErr = await refusedError(w.directory.search({ limit: 20 }));
    assert.equal(searchErr.kind, 'invalid', item.title);
    assert.equal(searchErr.message, 'directory listings response is malformed', item.title);
    assert.equal(searchErr.member, 'authority-member', item.title);
    assertErrorHidesName(searchErr, item.found, `search/${item.title}`);

    const findErr = await refusedError(w.directory.findSummary(coordinates));
    assert.equal(findErr.kind, 'invalid', item.title);
    assert.equal(findErr.message, 'directory listings response is malformed', item.title);
    assert.equal(findErr.member, 'authority-member', item.title);
    assertErrorHidesName(findErr, item.found, `findSummary/${item.title}`);

    const verifyErr = await refusedError(w.verifier.verify(coordinates));
    assert.equal(verifyErr.kind, 'invalid', item.title);
    assert.equal(verifyErr.message, 'directory listings response is malformed', item.title);
    assert.equal(verifyErr.member, 'authority-member', item.title);
    assertErrorHidesName(verifyErr, item.found, `verifier/${item.title}`);

    const roErr = await refusedError(w.readOnly.verify(coordinates));
    assert.ok(roErr instanceof ReadOnlyListingError, item.title);
    assert.equal(roErr.reason, 'listing_directory_unavailable', item.title);
    assertErrorHidesName(roErr, item.found, `readOnly/${item.title}`);
  }
});

test('the same words as text, and the names the Directory uses today, change nothing', async () => {
  const acceptedRows = names.filter((c) => c.found === null).map((c) => ({
    title: c.title,
    row: goodRow({ ...c.members }),
    extraKeys: Object.keys(c.members),
  }));
  const baseRow = goodRow();
  acceptedRows.push({
    title: 'trust-source words as text and unrelated approval/verification members',
    row: {
      ...baseRow,
      offering: {
        ...baseRow.offering,
        title: 'trustSource',
        description: 'trustRoot',
        tags: ['trustedNode', 'revocationBinding'],
      },
      approver: 'TEST',
      enrolled: true,
      verified: true,
      credentials: ['TEST'],
    },
    extraKeys: ['approver', 'enrolled', 'verified', 'credentials'],
  });
  for (const [label, recorded] of [['live-directory-rfq', liveRfq.summary], ['live-directory-market-report', liveReport.summary]]) {
    acceptedRows.push({
      title: `recorded row ${label} with transactionReadiness`,
      row: {
        ...recorded,
        transactionReadiness: { ...contract.transactionReadiness },
      },
      extraKeys: ['minPct', 'maxPct'],
    });
  }
  const knownSummaryKeys = new Set([
    'listingId', 'version', 'contentHash', 'anchor', 'seller', 'title', 'description',
    'category', 'tags', 'rails', 'pricingHint', 'publicEndpoint', 'artifactProfile',
    'status', 'catalogObservedAt',
  ]);
  for (const item of acceptedRows) {
    const w = createWorld({ pageBody: { listings: [item.row], note: 'trustRoot' } });
    const result = await w.directory.search({ limit: 20 });
    assert.equal(result.listings.length, 1, item.title);
    assert.equal(result.rejected, 0, item.title);
    const [summary] = result.listings;
    for (const key of Object.keys(summary)) {
      assert.equal(knownSummaryKeys.has(key), true, `${item.title}: unexpected projected key ${key}`);
    }
    for (const key of item.extraKeys) {
      assert.equal(Object.hasOwn(summary, key), false, `${item.title}: ${key} must not be copied out`);
    }
    assert.equal(Object.hasOwn(result, 'note'), false, item.title);
  }
  // Every member listed in directory-contract-c02.json is accepted in its row shape.
  for (const member of contract.rowMembers) {
    assert.equal(Object.hasOwn(baseRow, member), true, `contract rowMember ${member}`);
  }
  const revokedMarkerHash = 'a'.repeat(64);
  const revokedRow = goodRow({
    status: 'revoked',
    revocation: {
      sellerPrimaryClaim: seller,
      listingId: listing.listingId,
      listingVersion: listing.listingVersion,
      listingContentHash: contentHash(listing),
      logicalAddress: `${contract.logicalAddressPrefix}${encodeAddressSegment(seller)}:${listing.listingId}:v${listing.listingVersion}`,
      markerAnchor: { kind: 'storage-program', locator: fixtureLocator('ingress-marker') },
      markerContentHash: revokedMarkerHash,
    },
  });
  for (const member of contract.revocationMembers) {
    assert.equal(Object.hasOwn(revokedRow.revocation, member), true, `contract revocationMember ${member}`);
  }
  for (const member of contract.markerAnchorMembers) {
    assert.equal(Object.hasOwn(revokedRow.revocation.markerAnchor, member), true, `contract markerAnchorMember ${member}`);
  }
  const revokedRes = await createWorld({ pageBody: { listings: [revokedRow] } }).directory.search({ limit: 20 });
  assert.deepEqual({ count: revokedRes.listings.length, rejected: revokedRes.rejected }, { count: 1, rejected: 0 });
});

test('a detail with an added member fails against the row and the chain copy', async () => {
  const tamperedDetail = { ...listing, verifiedDomain: 'unverified.example.test' };

  const withTrueRow = await createWorld({ detail: tamperedDetail }).verifier.verify(coordinates);
  assert.equal(withTrueRow.transactable, false);
  const trueFailed = failedCheckNames(withTrueRow);
  assert.equal(trueFailed.includes('directory-detail-hash-matches-summary'), true);
  assert.equal(trueFailed.includes('chain-readback-equals-directory-detail'), true);
  assert.deepEqual({ price: withTrueRow.price, payee: withTrueRow.payee, validity: withTrueRow.validity }, { price: null, payee: null, validity: null });

  const withChangedHashRow = await createWorld({
    pageBody: { listings: [goodRow({ contentHash: contentHash(tamperedDetail) })] },
    detail: tamperedDetail,
  }).verifier.verify(coordinates);
  assert.equal(withChangedHashRow.transactable, false);
  const changedFailed = failedCheckNames(withChangedHashRow);
  assert.equal(changedFailed.includes('directory-detail-hash-matches-summary'), false);
  assert.equal(changedFailed.includes('chain-readback-equals-directory-detail'), true);
  assert.deepEqual({ price: withChangedHashRow.price, payee: withChangedHashRow.payee, validity: withChangedHashRow.validity }, { price: null, payee: null, validity: null });
});

test('price, payee and validity are reported only from the chain copy the seller owns', async () => {
  const cheaperRow = goodRow({ contentHash: contentHash(cheaperListing) });

  // 1. No chain copy.
  const missing = await createWorld({
    pageBody: { listings: [cheaperRow] },
    detail: cheaperListing,
    storage: { status: 'not_found' },
  }).verifier.verify(coordinates);
  assert.equal(missing.transactable, false);
  assert.equal(failedCheckNames(missing).includes('chain-anchor-present'), true);
  assert.deepEqual({ price: missing.price, payee: missing.payee, validity: missing.validity }, { price: null, payee: null, validity: null });

  // 2. Unreadable chain.
  const unreadable = await createWorld({
    pageBody: { listings: [cheaperRow] },
    detail: cheaperListing,
    storageThrows: new Error('chain unavailable'),
  }).verifier.verify(coordinates);
  assert.equal(unreadable.transactable, false);
  assert.equal(failedCheckNames(unreadable).includes('chain-anchor-present'), true);
  assert.deepEqual({ price: unreadable.price, payee: unreadable.payee, validity: unreadable.validity }, { price: null, payee: null, validity: null });

  // 3. Same bytes in another account's record.
  const wrongOwner = await createWorld({
    pageBody: { listings: [cheaperRow] },
    detail: cheaperListing,
    storage: { status: 'found', data: cheaperListing, owner: otherWallet.address },
  }).verifier.verify(coordinates);
  assert.equal(wrongOwner.transactable, false);
  assert.deepEqual(firstFiveChecks(wrongOwner).filter((c) => !c.ok).map((c) => c.name), ['chain-anchor-owner-is-seller']);
  assert.deepEqual({ price: wrongOwner.price, payee: wrongOwner.payee, validity: wrongOwner.validity }, { price: null, payee: null, validity: null });

  // 4. Seller's other Listing served under requested coordinates.
  const otherRow = goodRow({
    contentHash: contentHash(otherListing),
    anchor: { kind: 'storage-program', locator: OTHER_LOCATOR },
  });
  const wrongCoords = await createWorld({
    pageBody: { listings: [otherRow] },
    detail: otherListing,
    locatorForChain: OTHER_LOCATOR,
    storage: { status: 'found', data: otherListing, owner: addressForClaim(seller) },
  }).verifier.verify(coordinates);
  assert.equal(wrongCoords.transactable, false);
  assert.deepEqual(firstFiveChecks(wrongCoords).filter((c) => !c.ok).map((c) => c.name), ['directory-coordinates-match']);
  assert.deepEqual({ price: wrongCoords.price, payee: wrongCoords.payee, validity: wrongCoords.validity }, { price: null, payee: null, validity: null });

  // 5. True Listing with all five checks passing.
  const ok = await createWorld({ pinned: true }).verifier.verify(coordinates);
  assert.deepEqual(firstFiveChecks(ok).map((c) => c.name), [
    'directory-detail-hash-matches-summary',
    'directory-coordinates-match',
    'chain-anchor-present',
    'chain-readback-equals-directory-detail',
    'chain-anchor-owner-is-seller',
  ]);
  assert.deepEqual(firstFiveChecks(ok).filter((c) => !c.ok), []);
  assert.deepEqual(ok.price, expectedSupport.price);
  assert.deepEqual(ok.payee, expectedSupport.payee);
  assert.deepEqual(ok.validity, listing.validity);
});

test('a price over its limit is left out and never shortened', async () => {
  const exact78 = '1' + '0'.repeat(77);
  const over79 = '1' + '0'.repeat(78);

  const row78 = goodRow({ pricing: { kind: 'fixed', priceHint: exact78, currency: 'DEM' } });
  const res78 = await createWorld({ pageBody: { listings: [row78] } }).directory.search({ limit: 20 });
  assert.equal(res78.listings.length, 1);
  assert.equal(res78.rejected, 0);
  assert.equal(res78.listings[0].pricingHint.priceHint, exact78);

  const row79 = goodRow({ pricing: { kind: 'fixed', priceHint: over79, currency: 'DEM' } });
  const res79 = await createWorld({ pageBody: { listings: [row79] } }).directory.search({ limit: 20 });
  assert.equal(res79.listings.length, 1);
  assert.equal(res79.rejected, 0);
  assert.equal(JSON.stringify(res79).includes(over79.slice(0, 12)), false);
});

test('a list says that a price was left out, and that is neither a free offer nor a missing price', async () => {
  const over79 = '1' + '0'.repeat(78);
  const readPrice = async (pricing) => {
    const res = await createWorld({ pageBody: { listings: [goodRow({ pricing })] } }).directory.search({ limit: 20 });
    assert.equal(res.listings.length, 1);
    return res.listings[0].pricingHint.priceHint;
  };
  const leftOut = await readPrice({ kind: 'fixed', priceHint: over79, currency: 'DEM' });
  const freeOffer = await readPrice({ kind: 'fixed', priceHint: '0', currency: 'DEM' });
  const missing = await readPrice({ kind: 'fixed', currency: 'DEM' });

  assert.equal(leftOut, PRICE_LEFT_OUT);
  assert.equal(freeOffer, '0');
  assert.equal(missing, undefined);
  assert.notEqual(leftOut, freeOffer);
  assert.notEqual(leftOut, missing);
  assert.notEqual(freeOffer, missing);
});

test('existing page check order, exact words and default byte limits stay unchanged', async () => {
  // Missing listings array is refused before checking sibling members.
  const noListingsErr = await refusedError(
    createWorld({ pageBody: { trustRoot: 'TEST' } }).directory.search({ limit: 20 }),
  );
  assert.equal(noListingsErr.kind, 'invalid');
  assert.equal(noListingsErr.message, 'directory listings response is malformed');
  assert.equal(noListingsErr.member, undefined);

  // Oversized page check runs after the sibling trust-source member check.
  const oversizedPlusTrustErr = await refusedError(
    createWorld({ pageBody: { listings: [goodRow(), goodRow()], trustRoot: 'TEST' } }).directory.search({ limit: 1 }),
  );
  assert.equal(oversizedPlusTrustErr.kind, 'invalid');
  assert.equal(oversizedPlusTrustErr.message, 'directory listings response is malformed');
  assert.equal(oversizedPlusTrustErr.member, 'authority-member');

  // Oversized page wording unchanged when no trust-source member is present.
  const oversizedErr = await refusedError(
    createWorld({ pageBody: { listings: [goodRow(), goodRow()] } }).directory.search({ limit: 1 }),
  );
  assert.equal(oversizedErr.code, 'directory_page_oversized');
  assert.equal(oversizedErr.message, 'directory page holds 2 rows, more than the 1 requested');

  // Invalid cursor wording unchanged.
  const cursorErr = await refusedError(
    createWorld({ pageBody: { listings: [goodRow()], cursor: 'bad' } }).directory.search({ limit: 20 }),
  );
  assert.equal(cursorErr.code, 'directory_cursor_invalid');
  assert.equal(cursorErr.message, 'directory page cursor is malformed');

  // Trust-source member check in rowProblem runs before listingId check.
  const badIdAndTrust = await refusedError(
    createWorld({ pageBody: { listings: [goodRow({ listingId: 'bad id', trustRoot: 'TEST' })] } }).directory.findSummary({ ...coordinates, listingId: 'bad id' }),
  );
  assert.equal(badIdAndTrust.code, 'directory_row_malformed');
  assert.equal(badIdAndTrust.member, 'authority-member');

  // Existing rowProblem order stays unchanged when no trust-source member is present.
  const badId = goodRow({ listingId: listing.listingId, version: 0 });
  const badVersionErr = await refusedError(
    createWorld({ pageBody: { listings: [badId] } }).directory.findSummary({ ...coordinates, version: 0 }),
  );
  assert.equal(badVersionErr.code, 'directory_row_malformed');
  assert.equal(badVersionErr.member, 'version');
  assert.equal(badVersionErr.message, 'directory row is malformed at version');

  // Default page byte limit is 1,000,000 and detail byte limit is 65,536.
  const exactPage = JSON.stringify({ listings: [] }).padEnd(1_000_000, ' ');
  const overPage = exactPage + ' ';
  const dirPage = (text) => createDirectoryClient({
    origin: DIRECTORY,
    fetchImpl: async () => new Response(text, { headers: { 'content-type': 'application/json' } }),
  });
  assert.equal((await dirPage(exactPage).search({ limit: 20 })).listings.length, 0);
  const pageLimitErr = await refusedError(dirPage(overPage).search({ limit: 20 }));
  assert.equal(pageLimitErr.kind, 'invalid');
  assert.equal(pageLimitErr.code, 'response_byte_limit');

  const exactDetail = JSON.stringify(listing).padEnd(65_536, ' ');
  const overDetail = exactDetail + ' ';
  assert.equal((await dirPage(exactDetail).getListingDetail(coordinates)).listingId, listing.listingId);
  const detailLimitErr = await refusedError(dirPage(overDetail).getListingDetail(coordinates));
  assert.equal(detailLimitErr.kind, 'invalid');
  assert.equal(detailLimitErr.code, 'response_byte_limit');
});
