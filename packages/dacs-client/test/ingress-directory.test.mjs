// Client Directory reader and Listing verifier checks for trust-source member
// refusal, shared raw-byte and row examples, price-hint length bounds,
// chain-anchored reporting, detail handling, result format rules, and preserved
// contract order, messages and byte limits. Only fetch and chain reads are scripted.
import { directoryTests } from '../../../test/ingress/consumers/directory.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalize, contentHash, encodeAddressSegment, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { example as sharedExample, examples as sharedExamples, rules as sharedRules } from '../../../test/ingress/cases/v2/stand-in.mjs';
import {
  ALL_PRODUCERS,
  NO_CANONICAL_OUTPUT_CASES,
  PHASE1_OFF_CASES,
  PINNED_CONTRACT_SHA256,
  PINNED_DIRECTORY_COMMIT,
  PINNED_MANIFEST_SHA256,
  PRODUCER_SPEC,
  RESULT_FILE_VERSION,
  UNSUPPORTED_CAUSE,
  buildCoverageMap,
  checkResultRows,
  compareConsumerResults,
  exampleHash,
  packageCase,
  resultRun,
} from '../../../test/ingress/result-rows.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');

const PRODUCER = 'directory-client';
const run = resultRun(PRODUCER);
const source = (path) => import(new URL(`src/${path}`, run?.packageRoot ?? new URL('../', import.meta.url)).href);

const { RawJsonAdmissionError } = run
  ? await import(new URL('../dacs/dist/canonical/rawJson.js', run.packageRoot).href)
  : await import('@kynesyslabs/dacs');
const { createDirectoryClient } = await source('dacs/directory.mjs');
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
  const row = summaryFor(listing, LOCATOR, { observedAt: CHECKED_AT - HOUR_MS });
  delete row.inspection;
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
  const directory = createDirectoryClient({ origin: DIRECTORY, fetchImpl: directoryFetchImpl, twoSided: true });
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
  // These answers are the two-sided ones; the caller names the kind of its order in each check.
  const listings = createListingVerifier({ directory, chain, now });
  const verifier = { verify: (query) => listings.verify({ partyCheck: 'two-sided', ...query }) };
  const readOnly = createReadOnlyListingVerifier({
    directoryOrigin: DIRECTORY,
    rpcUrl: RPC,
    network: 'testnet',
    pinnedIdentity: PIN,
    directoryFetchImpl,
    chainFetchImpl,
    now,
    twoSided: true,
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

async function assertReadOnlyRefusal(readOnly, item) {
  const error = await refusedError(readOnly.verify(coordinates));
  assert.ok(error instanceof ReadOnlyListingError, item.title);
  assert.equal(error.reason, 'listing_directory_unavailable', item.title);
  assertErrorHidesName(error, item.found, `readOnly/${item.title}`);
}

const ONE_MIB = 1_048_576;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX_EVEN = /^(?:[0-9a-f]{2})+$/;
const OFF_SET = new Set(PHASE1_OFF_CASES);
const rawBytesOf = (item) => (
  item.input.rawUtf8Text !== undefined
    ? Buffer.from(item.input.rawUtf8Text, 'utf8')
    : Buffer.from(item.input.rawHex, 'hex')
);
const isJsonObjectBytes = (bytes) => {
  let i = 0;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i += 1;
  return i < bytes.length && bytes[i] === 0x7b;
};
const resultRow = (item, outcome, { cause = null, canonicalSha256 = null } = {}) => ({
  consumer: PRODUCER,
  caseId: item.id,
  exampleSha256: exampleHash(item),
  outcome,
  cause,
  canonicalSha256,
  calls: [],
});
const byteRows = [];
const rowExampleRows = [];
const test = directoryTests(PRODUCER, run, () => [...byteRows, ...rowExampleRows]);

test('every shared byte example gets its agreed answer from a listings page and a Listing detail', async () => {
  const candidates = sharedExamples('bytes.raw').filter(
    (item) => item.input.nonBytesKind === undefined && item.input.options === undefined,
  );
  let nextBytes = Buffer.alloc(0);
  const directory = createDirectoryClient({
    origin: DIRECTORY,
    maxBytes: ONE_MIB,
    detailMaxBytes: ONE_MIB,
    fetchImpl: async () => new Response(nextBytes, { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  for (const item of candidates) {
    const bytes = rawBytesOf(item);
    nextBytes = bytes;
    if (item.expected === 'refused') {
      const detailErr = await refusedError(directory.getListingDetail(coordinates));
      const pageErr = await refusedError(directory.search({ limit: 20 }));
      assert.equal(detailErr.kind, 'invalid', `detail/${item.id}`);
      assert.equal(pageErr.kind, 'invalid', `page/${item.id}`);
      if (item.id === 'bytes.raw/one-byte-over-1mib') {
        assert.equal(detailErr.code, 'response_byte_limit', `detail/${item.id}`);
        assert.equal(pageErr.code, 'response_byte_limit', `page/${item.id}`);
      } else {
        assert.ok(detailErr.cause instanceof RawJsonAdmissionError, `detail/${item.id}: expected RawJsonAdmissionError`);
        assert.ok(pageErr.cause instanceof RawJsonAdmissionError, `page/${item.id}: expected RawJsonAdmissionError`);
      }
      byteRows.push(resultRow(item, 'refused', { cause: 'invalid' }));
    } else {
      const pageErr = await refusedError(directory.search({ limit: 20 }));
      assert.equal(pageErr.kind, 'invalid', `page/${item.id}`);
      assert.equal(pageErr.message, 'directory listings response is malformed', `page/${item.id}`);
      if (isJsonObjectBytes(bytes)) {
        const value = await directory.getListingDetail(coordinates);
        const digest = sha256Hex(canonicalize(value));
        assert.equal(digest, item.want.canonicalSha256, `detail/${item.id}`);
        byteRows.push(resultRow(item, 'accepted', { canonicalSha256: digest }));
      } else {
        const detailErr = await refusedError(directory.getListingDetail(coordinates));
        assert.equal(detailErr.kind, 'invalid', `detail/${item.id}`);
        assert.equal(detailErr.message, 'directory listing detail is malformed', `detail/${item.id}`);
      }
    }
  }

  nextBytes = Buffer.alloc(ONE_MIB + 1, 0x20);
  const detailSpaceErr = await refusedError(directory.getListingDetail(coordinates));
  const pageSpaceErr = await refusedError(directory.search({ limit: 20 }));
  assert.equal(detailSpaceErr.kind, 'invalid');
  assert.equal(detailSpaceErr.code, 'response_byte_limit');
  assert.equal(pageSpaceErr.kind, 'invalid');
  assert.equal(pageSpaceErr.code, 'response_byte_limit');

  checkResultRows(PRODUCER, byteRows);
});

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
    await assertReadOnlyRefusal(w.readOnly, item);
  }

  const activeExample = sharedExample('directory.row/active-valid');
  const rejectedExample = sharedExample('directory.row/authority-member-rejected');
  const activeCoords = {
    listingId: activeExample.input.row.listingId,
    version: activeExample.input.row.version,
    seller: activeExample.input.row.seller.primaryClaim,
  };
  const rejectedCoords = {
    listingId: rejectedExample.input.row.listingId,
    version: rejectedExample.input.row.version,
    seller: rejectedExample.input.row.seller.primaryClaim,
  };

  assert.equal(activeExample.expected, 'accepted');
  const activeSummary = await createWorld({ pageBody: { listings: [activeExample.input.row] } }).directory.findSummary(activeCoords);
  assert.ok(activeSummary !== null);
  assert.equal(activeSummary.listingId, activeCoords.listingId);
  rowExampleRows.push(resultRow(activeExample, 'accepted'));

  assert.equal(rejectedExample.expected, 'refused');
  const rejectedErr = await refusedError(
    createWorld({ pageBody: { listings: [rejectedExample.input.row] } }).directory.findSummary(rejectedCoords),
  );
  assert.equal(rejectedErr.kind, 'invalid');
  assert.equal(rejectedErr.code, 'directory_row_malformed');
  assert.equal(rejectedErr.member, 'authority-member');
  assertErrorHidesName(rejectedErr, 'trustedNode', 'findSummary/directory.row/authority-member-rejected');
  for (const variant of rejectedExample.input.variants ?? []) {
    const [variantName] = Object.keys(variant);
    const variantErr = await refusedError(
      createWorld({ pageBody: { listings: [{ ...activeExample.input.row, ...variant }] } }).directory.findSummary(activeCoords),
    );
    assert.equal(variantErr.kind, 'invalid', variantName);
    assert.equal(variantErr.code, 'directory_row_malformed', variantName);
    assert.equal(variantErr.member, 'authority-member', variantName);
    assertErrorHidesName(variantErr, variantName, `findSummary/variant/${variantName}`);
  }
  rowExampleRows.push(resultRow(rejectedExample, 'refused', { cause: 'invalid' }));

  checkResultRows(PRODUCER, rowExampleRows);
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
    await assertReadOnlyRefusal(w.readOnly, item);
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
  // An ordinary check of the same answers keeps the fields Phase 0 reported beside the failed checks.
  const ordinary = await createWorld({ detail: tamperedDetail }).verifier.verify({ ...coordinates, partyCheck: undefined });
  assert.equal(ordinary.transactable, false);
  assert.deepEqual([ordinary.price?.amount, typeof ordinary.payee, ordinary.validity], ['2.5', 'string', listing.validity]);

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

test('a Listing detail has no check of trust-source member names', async () => {
  const detailWithTopName = { ...listing, trustRoot: 'TEST' };
  const topWorld = createWorld({ detail: detailWithTopName });
  const topRead = await topWorld.directory.getListingDetail(coordinates);
  assert.equal(topRead.trustRoot, 'TEST');

  const verified = await topWorld.verifier.verify(coordinates);
  assert.equal(verified.transactable, false);
  const failed = failedCheckNames(verified);
  assert.equal(failed.includes('directory-detail-hash-matches-summary'), true);
  assert.equal(failed.includes('chain-readback-equals-directory-detail'), true);
  assert.deepEqual({ price: verified.price, payee: verified.payee, validity: verified.validity }, { price: null, payee: null, validity: null });

  const detailWithNestedName = { ...listing, extra: { trusted_node: 'TEST' } };
  const nestedRead = await createWorld({ detail: detailWithNestedName }).directory.getListingDetail(coordinates);
  assert.deepEqual(nestedRead.extra, { trusted_node: 'TEST' });
});

function stableJsonValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? '-0' : String(value)) : 'null';
  if (Array.isArray(value)) return `[${value.map(stableJsonValue).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJsonValue(value[k])}`).join(',')}}`;
  }
  return 'null';
}

function expectedDigestOf(item) {
  const want = item.want;
  if (!want || typeof want !== 'object' || Array.isArray(want)) return null;
  if (typeof want.canonicalSha256 === 'string' && HEX64.test(want.canonicalSha256)) return want.canonicalSha256;
  if (typeof want.canonicalUtf8Hex === 'string' && HEX_EVEN.test(want.canonicalUtf8Hex)) {
    return createHash('sha256').update(Buffer.from(want.canonicalUtf8Hex, 'hex')).digest('hex');
  }
  if (typeof want.signedBytesHex === 'string' && HEX_EVEN.test(want.signedBytesHex)) {
    return createHash('sha256').update(Buffer.from(want.signedBytesHex, 'hex')).digest('hex');
  }
  if (typeof want.recordHash === 'string' && HEX64.test(want.recordHash)) return want.recordHash;
  if (Object.keys(want).length > 0) {
    return createHash('sha256').update(stableJsonValue(want), 'utf8').digest('hex');
  }
  return null;
}

function buildValidProducerRow(producer, item) {
  const digest = exampleHash(item);
  const local = packageCase(producer, item.id);
  if (local) {
    const { outcome, cause, canonicalSha256 } = local;
    return { consumer: producer, caseId: item.id, exampleSha256: digest, outcome, cause, canonicalSha256, calls: [] };
  }
  if (OFF_SET.has(item.id)) {
    return { consumer: producer, caseId: item.id, exampleSha256: digest, outcome: 'unsupported', cause: UNSUPPORTED_CAUSE, canonicalSha256: null, calls: [] };
  }
  if (item.expected === 'refused') {
    return { consumer: producer, caseId: item.id, exampleSha256: digest, outcome: 'refused', cause: item.cause ?? 'invalid', canonicalSha256: null, calls: [] };
  }
  return {
    consumer: producer,
    caseId: item.id,
    exampleSha256: digest,
    outcome: 'accepted',
    cause: null,
    canonicalSha256: Object.hasOwn(NO_CANONICAL_OUTPUT_CASES, item.id) ? null : expectedDigestOf(item),
    calls: [],
  };
}

function buildSettledResultSet() {
  const allExamples = Object.keys(sharedRules()).flatMap((rule) => sharedExamples(rule));
  const byId = new Map(allExamples.map((item) => [item.id, item]));
  const coverage = buildCoverageMap(allExamples);
  const byProducer = new Map(ALL_PRODUCERS.map((p) => [p, []]));
  for (const [id, producers] of Object.entries(coverage)) {
    for (const p of producers) byProducer.get(p).push(id);
  }
  return ALL_PRODUCERS.map((producer) => {
    const spec = PRODUCER_SPEC[producer];
    const ids = [...byProducer.get(producer)].sort();
    const artifacts = spec.source === 'external-repo'
      ? { directoryCommit: PINNED_DIRECTORY_COMMIT }
      : { [`package:${producer}`]: createHash('sha256').update(producer, 'utf8').digest('hex') };
    return {
      formatVersion: RESULT_FILE_VERSION,
      producer,
      group: spec.group,
      source: spec.source,
      manifestSha256: PINNED_MANIFEST_SHA256,
      contractSha256: spec.source === 'external-repo' ? null : PINNED_CONTRACT_SHA256,
      artifacts,
      rows: ids.map((id) => buildValidProducerRow(producer, byId.get(id))),
    };
  });
}

const cloneSet = (files) => structuredClone(files);
const getProducerFile = (files, producer) => files.find((file) => file.producer === producer);
const hasCode = (report, code, producer) => report.problems.some((p) => p.code === code && (producer === undefined || p.producer === producer));

test('a result in the older form is refused', () => {
  const settled = buildSettledResultSet();
  checkResultRows('directory-client', getProducerFile(settled, 'directory-client').rows);
  checkResultRows('directory', getProducerFile(settled, 'directory').rows);

  const validReport = compareConsumerResults(settled);
  assert.equal(validReport.ok, true);
  assert.deepEqual(validReport.problems, []);

  // 1. Older file: directoryCommit at top level, no artifacts, rows with ok.
  const olderFileSet = cloneSet(settled);
  const olderDir = getProducerFile(olderFileSet, 'directory');
  olderDir.directoryCommit = PINNED_DIRECTORY_COMMIT;
  delete olderDir.artifacts;
  olderDir.rows = olderDir.rows.map((r) => ({ caseId: r.caseId, exampleSha256: r.exampleSha256, ok: r.outcome === 'accepted' }));
  const olderFileReport = compareConsumerResults(olderFileSet);
  assert.equal(olderFileReport.ok, false);
  assert.equal(hasCode(olderFileReport, 'CROSS-FILE-INVALID', 'directory'), true);

  // 2. Settled file with directoryCommit at the top level as well.
  const extraTopCommitSet = cloneSet(settled);
  getProducerFile(extraTopCommitSet, 'directory').directoryCommit = PINNED_DIRECTORY_COMMIT;
  const extraTopCommitReport = compareConsumerResults(extraTopCommitSet);
  assert.equal(extraTopCommitReport.ok, false);
  assert.equal(hasCode(extraTopCommitReport, 'CROSS-FILE-INVALID', 'directory'), true);

  // 3. Settled directory file without artifacts.directoryCommit.
  const missingArtifactCommitSet = cloneSet(settled);
  delete getProducerFile(missingArtifactCommitSet, 'directory').artifacts.directoryCommit;
  const missingArtifactCommitReport = compareConsumerResults(missingArtifactCommitSet);
  assert.equal(missingArtifactCommitReport.ok, false);
  assert.equal(hasCode(missingArtifactCommitReport, 'CROSS-FILE-INVALID', 'directory'), true);

  // 4. An older row replacing a settled row.
  const olderRowSet = cloneSet(settled);
  const olderRowDir = getProducerFile(olderRowSet, 'directory');
  const firstOlder = olderRowDir.rows[0];
  olderRowDir.rows[0] = { caseId: firstOlder.caseId, exampleSha256: firstOlder.exampleSha256, ok: false };
  const olderRowReport = compareConsumerResults(olderRowSet);
  assert.equal(olderRowReport.ok, false);
  assert.equal(hasCode(olderRowReport, 'CROSS-ROW-INVALID', 'directory'), true);
  assert.throws(() => checkResultRows('directory', olderRowDir.rows), /CROSS-ROW-INVALID/);

  // 5. A settled row with ok added as well.
  const rowWithOkSet = cloneSet(settled);
  const rowWithOkDir = getProducerFile(rowWithOkSet, 'directory');
  rowWithOkDir.rows[0] = { ...rowWithOkDir.rows[0], ok: false };
  const rowWithOkReport = compareConsumerResults(rowWithOkSet);
  assert.equal(rowWithOkReport.ok, false);
  assert.equal(hasCode(rowWithOkReport, 'CROSS-ROW-INVALID', 'directory'), true);
  assert.throws(() => checkResultRows('directory', rowWithOkDir.rows), /CROSS-ROW-INVALID/);

  // 6. A settled row named peer-names-trust-source.
  const shortNameSet = cloneSet(settled);
  const shortNameDir = getProducerFile(shortNameSet, 'directory');
  shortNameDir.rows.push({
    consumer: 'directory',
    caseId: 'peer-names-trust-source',
    exampleSha256: '0'.repeat(64),
    outcome: 'refused',
    cause: 'invalid',
    canonicalSha256: null,
    calls: [],
  });
  const shortNameReport = compareConsumerResults(shortNameSet);
  assert.equal(shortNameReport.ok, false);
  assert.equal(hasCode(shortNameReport, 'CROSS-ROW-UNKNOWN-CASE', 'directory'), true);

  // 7. A settled row with unsupported for a refused example.
  const refusedAsUnsupportedSet = cloneSet(settled);
  const refusedAsUnsupportedDir = getProducerFile(refusedAsUnsupportedSet, 'directory');
  const refusedIdx = refusedAsUnsupportedDir.rows.findIndex((r) => r.outcome === 'refused');
  assert.ok(refusedIdx >= 0);
  const targetCaseId = refusedAsUnsupportedDir.rows[refusedIdx].caseId;
  refusedAsUnsupportedDir.rows[refusedIdx] = {
    ...refusedAsUnsupportedDir.rows[refusedIdx],
    outcome: 'unsupported',
    cause: UNSUPPORTED_CAUSE,
    canonicalSha256: null,
  };
  const refusedAsUnsupportedReport = compareConsumerResults(refusedAsUnsupportedSet);
  assert.equal(refusedAsUnsupportedReport.ok, false);
  assert.equal(
    refusedAsUnsupportedReport.problems.some((p) => p.code === 'CROSS-ORACLE-MISMATCH' && p.producer === 'directory' && p.caseId === targetCaseId),
    true,
  );
});
