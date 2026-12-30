// The command selector over a real shared fixture chain and the real Listing verifier.
// Only the fixture rail authority is supplied at the reader boundary; no Listing verdict is substituted.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

const listingUrl = new URL('../../packages/dacs-client/src/dacs/listing.mjs', import.meta.url).href;
const listingApi = await import(listingUrl);
let loadRailResolution;
mock.module(listingUrl, { namedExports: { ...listingApi,
  validateListing: (listing, options) => listingApi.validateListing(listing, { ...options, loadRailResolution }),
} });
const { createListingVerifier } = await import('../../packages/dacs-client/src/dacs/verification.mjs');
const { createDemosPublicChainReader } = await import('@kynesyslabs/dacs-client/substrate/demos');
const { createDirectoryClient } = await import('../../packages/dacs-client/src/dacs/directory.mjs');
const { purchaseWorld } = await import('../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs');
const { T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { summaryFor } = await import('../../packages/dacs-seller/test/fixtures/listings.mjs');
const { railSteward } = await import('../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs');
const { sellerListingRailResolution } = await import('../../packages/dacs-seller/src/cli/seller-composition.mjs');
loadRailResolution = sellerListingRailResolution(railSteward().railAuthority());

const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url).href;
const sellerUrl = new URL('../../scripts/testnet-buy/seller-process.mjs', import.meta.url).href;
const realBuyer = await import(buyerUrl), realSeller = await import(sellerUrl);
let buyer, publicOrigin;
mock.module(buyerUrl, { namedExports: { ...realBuyer, composeTestnetBuyer: async () => buyer } });
mock.module(sellerUrl, { namedExports: { ...realSeller,
  startSellerProcess: async () => ({ publicOrigin, stop: async () => ({ exitCode: 0 }) }),
} });
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
after(() => mock.restoreAll());

const DIRECTORY = 'https://directory.example.com';
const BUYER_WALLET = '0x' + '12'.repeat(32);
const POLICY = { use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

for (const field of ['listing-id', 'listing-version', 'seller-claim']) {
  test(`a changed ${field} refuses after the shared-node Listing verifies as transactable`, async (t) => {
    const seller = await purchaseWorld(t), listing = seller.listing;
    const selection = { listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy };
    publicOrigin = listing.seller.publicEndpoint;
    const row = { ...summaryFor(listing, seller.stage5.reference.nativeAddress, { observedAt: T0 }),
      catalogObservedAt: T0, transactionReadiness: { disposition: 'unassessed', reason: 'not assessed' } };
    const reads = [];
    const fetchImpl = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin === DIRECTORY) return json(target.pathname === '/api/dacs/listings' ? { listings: [row] } : listing);
      reads.push(target.pathname);
      return seller.node.fetch(url, init);
    };
    const verifier = createListingVerifier({ now: () => T0,
      directory: createDirectoryClient({ origin: DIRECTORY, fetchImpl }),
      chain: createDemosPublicChainReader({ rpcUrl: seller.config.rpcUrl, network: 'testnet',
        pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, fetchImpl }),
    });
    let verified, prepares = 0, registrations = 0;
    buyer = { accountId: `local:${BUYER_WALLET}`, walletAddress: BUYER_WALLET,
      verifier: { verify: async () => {
        verified = await verifier.verify({ ...selection, fresh: true });
        assert.equal(verified.transactable, true, JSON.stringify(verified.checks));
        assert.ok(verified.checks.every((check) => check.ok));
        return verified;
      } },
      readTransactionFees: async () => 1_000_000_000n,
      registerVerifiedSeller: () => { registrations += 1; },
      service: { prepare: async () => { prepares += 1; throw new Error('unexpected prepare'); } },
      wallet: { request: async () => { throw new Error('unexpected signature'); } },
      close: async () => {},
    };
    const root = await mkdtemp(join(tmpdir(), 'testnet-buy-selection-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const policy = join(root, 'policy.json'), enrollment = join(root, 'enrollment.json'), result = join(root, 'result.json');
    await writeFile(policy, JSON.stringify(POLICY), { mode: 0o600 });
    const changed = { 'listing-id': `${selection.listingId}-changed`, 'listing-version': String(selection.version + 1),
      'seller-claim': `did:demos:agent:${'01'.repeat(32)}` };
    const claim = field === 'seller-claim' ? changed[field] : selection.seller;
    await writeFile(enrollment, JSON.stringify({ entries: [{ claim, evidence: 'TEST-enrollment', revoked: false,
      profile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
        chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion },
      modules: { ...TESTNET_PROFILE_TP1.tuple } }] }), { mode: 0o600 });
    const sellerDataDir = join(root, 'seller');
    await mkdir(sellerDataDir, { mode: 0o700 });
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = (enabled) => { if (enabled) queueMicrotask(() => input.write('TEST-passphrase\n')); };
    const output = { isTTY: true, write: () => true };
    const args = { 'state-dir': join(root, 'buyer'), 'seller-data-dir': sellerDataDir,
      rpc: seller.config.rpcUrl, 'transport-authority': 'TEST-buyer', keystore: join(root, 'keystore.json'),
      'buyer-address': buyer.walletAddress, 'directory-origin': DIRECTORY, 'listing-id': selection.listingId,
      'listing-version': String(selection.version), 'seller-claim': selection.seller, 'seller-enrollment-file': enrollment,
      'fee-ceiling-os': '18000000000', 'payment-inclusion-margin-ms': '180000', 'purchase-policy': policy, result, [field]: changed[field] };
    const exitCode = await runTestnetBuy({ argv: ['buy', ...Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])],
      io: { stdin: input, stdout: output, stderr: output, now: () => T0 },
      clock: { now: () => 0, setTimer: setTimeout, clearTimer: clearTimeout } });
    assert.equal(exitCode, 1);
    assert.equal(verified.transactable, true);
    assert.ok(reads.includes(`/storage-program/${seller.stage5.reference.nativeAddress}`));
    const record = JSON.parse(await readFile(result, 'utf8'));
    assert.equal(record.steps.find((step) => step.step === 'listing-verify').code, 'listing_selector_mismatch');
    assert.equal(prepares, 0);
    assert.equal(registrations, 0);
    assert.equal(record.steps.some((step) => step.step === 'prepare'), false);
  });
}
