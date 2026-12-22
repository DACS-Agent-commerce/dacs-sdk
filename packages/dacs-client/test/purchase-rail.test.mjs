// The DEM rail behind the purchase verdict: the steward-signed record the client carries, the checks it must pass on every
// verdict, and the Listings it still refuses. Wallets and other stewards are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentHash, encodeAddressSegment, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { railSteward } from '../../dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
setPurchaseAdmission('testnet-tp1');
const { DEM_RAIL_RECORD, purchaseRailResolution, validateListing } = await import('../src/dacs/listing.mjs');
const { displayRailResolution } = await import('../src/dacs/listing-read-only.mjs');
const { createListingVerifier } = await import('../src/dacs/verification.mjs');
const { RAIL_REGISTRY_VERSION } = await import('../src/dacs/purchase-protocol.mjs');

const CHECKED_AT = Date.UTC(2026, 2, 1);
const HOUR_MS = 3_600_000;
// Accepted rails of a Listing, as fresh plain JSON: the Listing schema refuses frozen members.
const dem = (railVersion = 1) => ({ railId: 'demos-native:DEM', railVersion });
const extra = () => ({ railId: 'x402:default', railVersion: 1 });
const HELD_VERDICT = { disposition: 'indeterminate', step: 8, reason: 'malformed-rail-authority' };
const seller = createEphemeralWallet(), stranger = createEphemeralWallet();
const locator = fixtureLocator('TEST-purchase-rail'), markerLocator = fixtureLocator('TEST-purchase-rail-marker');
const eligible = fixtureListing(seller, { now: CHECKED_AT });

const sellerFile = (path) => readFileSync(new URL(`../../dacs-seller/${path}`, import.meta.url), 'utf8');
const failures = (result) => result.checks.filter((check) => !check.ok).map((check) => check.name);
const readerDetail = (result) => result.checks.find((check) => check.name === 'standard-reader-verified').detail;

// One verdict over a Directory row and a storage program that both serve `listing`, unless a part is replaced.
function verdict(listing, { summary = {}, chainListing = listing, owner = seller.address, marker, options = {} } = {}) {
  const directory = { findSummary: async () => ({ ...summaryFor(listing, locator, { observedAt: CHECKED_AT - HOUR_MS }), ...summary }), getListingDetail: async () => listing };
  const chain = { readStorageProgram: async (address) => (address === markerLocator ? { status: 'found', owner, data: marker } : { status: 'found', owner, data: chainListing }) };
  return createListingVerifier({ directory, chain, now: () => CHECKED_AT, ...options })
    .verify({ listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim });
}

// The Standard reader's verdict on the eligible Listing under `loadRailResolution`.
async function readerVerdict(loadRailResolution) {
  const { disposition, step, reason } = await validateListing(eligible, { now: () => CHECKED_AT, loadRailResolution, readMarker: async () => null,
    revocationSurfaces: [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: CHECKED_AT - HOUR_MS }] });
  return { disposition, step, reason };
}

function revokedRow() {
  const body = { listingId: eligible.listingId, listingVersion: eligible.listingVersion, listingContentHash: contentHash(eligible), revokedAt: CHECKED_AT - HOUR_MS, reason: 'withdrawn' };
  const marker = { ...body, signature: { algorithm: 'ed25519', signer: seller.claim, value: seller.signBytes(signedBytes('dacs-revocation:v1:', contentHash(body))).toString('base64url') } };
  return { marker, summary: { status: 'revoked', revocation: { sellerPrimaryClaim: seller.claim, listingId: eligible.listingId, listingVersion: eligible.listingVersion,
    listingContentHash: contentHash(eligible), logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${eligible.listingId}:v${eligible.listingVersion}`,
    markerAnchor: { kind: 'storage-program', locator: markerLocator }, markerContentHash: contentHash(marker) } } };
}

test('an eligible DEM Listing passes every check while purchase actions are admitted', async () => {
  for (const acceptedRails of [[dem()], [{ railId: 'demos-native:DEM' }]]) {
    const listing = fixtureListing(seller, { now: CHECKED_AT, acceptedRails });
    const result = await verdict(listing);
    assert.deepEqual(failures(result), [], JSON.stringify(result.checks));
    assert.deepEqual([result.transactable, result.eligibility, result.disposition], [true, 'transactable', 'verified']);
    assert.deepEqual(result.listing, listing);
  }
});

test('a client with purchase actions held keeps the refusal it had', async (t) => {
  setPurchaseAdmission('held');
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  assert.equal(purchaseRailResolution(DEM_RAIL_RECORD), undefined);
  const result = await verdict(eligible);
  assert.deepEqual(failures(result), ['standard-reader-verified', 'v0.1-purchase-support']);
  assert.equal(readerDetail(result), 'indeterminate at step 8: malformed-rail-authority');
  assert.deepEqual([result.transactable, result.listing], [false, undefined]);
});

test('a rail record that fails any pin, signature, identity, version or network check releases no rail', async () => {
  const steward = railSteward('purchase rail'), other = railSteward('purchase rail, another steward');
  const live = steward.railAuthority();
  const recordOf = (authority, pins = {}) => {
    const text = JSON.stringify(authority);
    return { text, sha256: sha256Hex(text), stewardPublicKey: authority.stewardPublicKey, ...pins };
  };
  const signedWith = (changes) => recordOf(steward.railAuthority({ changes }));
  const { text } = DEM_RAIL_RECORD;
  assert.equal((await readerVerdict(purchaseRailResolution(recordOf(live)))).disposition, 'verified', 'the same steward\'s live rail resolves');

  const refused = {
    'text changed under the packaged pins': { ...DEM_RAIL_RECORD, text: text.replace('"production":false', '"production":true') },
    'a production record under its own pins': recordOf({ ...live, production: true }),
    'a trailing newline': { ...DEM_RAIL_RECORD, text: `${text}\n` },
    'another digest': recordOf(live, { sha256: DEM_RAIL_RECORD.sha256 }),
    'another pinned steward key': recordOf(live, { stewardPublicKey: DEM_RAIL_RECORD.stewardPublicKey }),
    'a rail another steward signed': recordOf({ ...live, rail: other.railAuthority().rail }),
    'another steward claim': recordOf({ ...live, stewardClaim: other.stewardClaim }),
    'no signature': recordOf({ ...live, rail: steward.unsignedRail() }),
    'a member changed after signing': recordOf({ ...live, rail: { ...live.rail, parameters: { TEST: 1 } } }),
    ...Object.fromEntries(['disabled', 'failed', 'mocked', 'operator_gated', 'closed_data', 'bilateral', 'gated'].map((availability) => [`availability ${availability}`, signedWith({ availability })])),
    'rail version 2': signedWith({ railVersion: 2 }),
    'rail version as text': signedWith({ railVersion: '1' }),
    'another rail id': signedWith({ railId: 'demos-native:OTHER' }),
    'another rail type under the DEM id': signedWith({ railType: 'evm-erc20', phaseHandler: 'pay-evm-erc20',
      asset: { kind: 'erc20', symbol: 'TEST', decimals: 6, chainId: 1, contract: `0x${'1'.repeat(40)}` }, network: { kind: 'evm', chainId: 1, rpcAttestation: 'evm-rpc' } }),
    'another network': signedWith({ network: { kind: 'evm', chainId: 1, rpcAttestation: 'evm-rpc' } }),
    'another handler': signedWith({ phaseHandler: 'pay-x402' }),
    'another decimal count': signedWith({ asset: { kind: 'native-dem', symbol: 'DEM', decimals: 6 } }),
    'registry anchoring': signedWith({ governance: { proposedBy: steward.stewardClaim, acceptedAt: 1, anchoring: 'single-signer' } }),
  };
  for (const [name, record] of Object.entries(refused)) {
    assert.equal(purchaseRailResolution(record), undefined, name);
    assert.deepEqual(await readerVerdict(purchaseRailResolution(record)), HELD_VERDICT, name);
  }
});

test('a Listing the released rail cannot admit is refused with its failed check named', async () => {
  const withRails = (acceptedRails) => fixtureListing(seller, { now: CHECKED_AT, acceptedRails });
  const changed = { ...eligible, offering: { ...eligible.offering, title: 'TEST changed after signing' } };
  const cases = {
    'an extra rail': [withRails([dem(), extra()]), {}, ['standard-reader-verified'], 'rejected at step 8: unknown-rail'],
    'rail version 2': [withRails([dem(2)]), {}, ['standard-reader-verified', 'v0.1-purchase-support'], 'rejected at step 8: unknown-rail-version'],
    'rail version 2 beside version 1': [withRails([dem(), dem(2)]), {}, ['standard-reader-verified'], 'rejected at step 8: unknown-rail-version'],
    'another anchor owner': [eligible, { owner: stranger.address }, ['chain-anchor-owner-is-seller']],
    'changed chain bytes': [eligible, { chainListing: changed }, ['chain-readback-equals-directory-detail', 'standard-reader-verified'], 'rejected at step 4: listing-signature-invalid'],
    'a stale catalog': [eligible, { summary: { catalogObservedAt: CHECKED_AT - 25 * HOUR_MS } }, ['catalog-observation-fresh', 'standard-reader-verified']],
    'a revoked Listing': [eligible, revokedRow(), ['standard-reader-verified'], 'revoked at step 5: verified-revocation-marker'],
    'another currency': [fixtureListing(seller, { now: CHECKED_AT, pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'USD' } } }), {}, ['v0.1-purchase-support']],
  };
  for (const [name, [listing, parts, checks, detail]] of Object.entries(cases)) {
    const result = await verdict(listing, parts);
    assert.deepEqual([result.transactable, result.listing], [false, undefined], name);
    assert.deepEqual(failures(result), checks, `${name}: ${JSON.stringify(result.checks)}`);
    if (detail) assert.equal(readerDetail(result), detail, name);
  }
});

test('a caller-supplied rail value changes no verdict', async () => {
  // Each value would change a verdict below if the verifier used it: the first refuses the eligible Listing, the second admits the extra rail.
  const railAuthority = railSteward('purchase rail caller').railAuthority({ changes: { availability: 'disabled' } });
  const loadRailResolution = () => {
    const display = displayRailResolution();
    return { ...display, inCodeDefinitions: [...display.inCodeDefinitions, { ...extra(), phaseHandler: 'pay-x402', governanceAnchoring: 'in-code', signatureValid: true }] };
  };
  const options = { railAuthority, loadRailResolution, record: { text: '{}' } };
  assert.deepEqual(await verdict(eligible, { options }), await verdict(eligible));
  const extraRail = fixtureListing(seller, { now: CHECKED_AT, acceptedRails: [dem(), extra()] });
  assert.deepEqual(await verdict(extraRail, { options }), await verdict(extraRail));
});

test('the read-only display path and the default resolution are unchanged while purchase actions are admitted', async () => {
  assert.deepEqual(await readerVerdict(undefined), HELD_VERDICT);
  assert.equal((await readerVerdict(displayRailResolution)).disposition, 'verified');
});

test('the client\'s rail record is the seller package\'s record byte for byte', () => {
  const records = 'vectors/testnet-records/';
  assert.equal(DEM_RAIL_RECORD.text, sellerFile(`${records}rail-record.json`));
  assert.equal(`${DEM_RAIL_RECORD.sha256}\n`, sellerFile(`${records}rail.sha256`));
  assert.equal(DEM_RAIL_RECORD.stewardPublicKey, JSON.parse(sellerFile(`${records}steward-public-key.json`)).stewardPublicKey);
  const composition = sellerFile('src/cli/seller-composition.mjs');
  assert.equal(DEM_RAIL_RECORD.sha256, /^export const PINNED_RAIL_SHA256 = '([^']+)';$/m.exec(composition)?.[1]);
  assert.equal(DEM_RAIL_RECORD.stewardPublicKey, /^export const PINNED_STEWARD_PUBLIC_KEY = '([^']+)';$/m.exec(composition)?.[1]);
  assert.equal(JSON.parse(DEM_RAIL_RECORD.text).railRegistryVersion, RAIL_REGISTRY_VERSION);
});
