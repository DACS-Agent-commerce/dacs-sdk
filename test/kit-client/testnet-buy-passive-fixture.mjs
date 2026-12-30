// A prepared-only buyer for the in-run passive readback tests: one signed Listing served by a scripted TP-1 node and a
// directory double, the live testnet buyer composition over a real keystore and purchase state, and the one real
// `prepare` that stores the retained purchase. The caller supplies the Listing verification cell: the client's purchase
// verifier resolves the in-code DEM rail as malformed, so a payment Listing cannot pass its standard reader;
// everything after verification is the shipped buyer and purchase code.
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ARTIFACT_SEPARATORS, contentHash, signComponentArtifact } from '@kynesyslabs/dacs';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { ok, scriptedNode, setPurchaseAdmission } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { purchaseSupport } from '../../packages/dacs-client/src/dacs/listing.mjs';
import { OFFLINE_AGREEMENT_MODE } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { createRunLatch, openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { composeTestnetBuyer } from '../../scripts/testnet-buy/buyer.mjs';
import { SELLER } from './fixtures.mjs';

const DIRECTORY_ORIGIN = 'https://directory.example.com';
const RPC_ENDPOINT = 'https://rpc.example.invalid/';
const TRANSPORT_AUTHORITY = 'vector-authority';
const PUBLIC_ORIGIN = 'https://seller.example';
const IDEMPOTENCY_KEY = 'TEST-in-run-passive';
const PURCHASE_DATABASE = 'purchases.sqlite';
const WALLET_JOURNAL = 'wallet-journal.sqlite';
const POLICY = Object.freeze({ use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 });
const RUN_CLOCK = Object.freeze({ now: () => 10_000, setTimer: () => 0, clearTimer: () => {} });

// The signed fixture Listing with a public-origin endpoint (the wire accepts an origin, not a path).
async function signedListing(now) {
  const draft = fixtureListing(SELLER, { now });
  delete draft.signature;
  draft.seller.publicEndpoint = PUBLIC_ORIGIN;
  return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: SELLER.claim, algorithm: 'ed25519', sign: SELLER.signBytes });
}

// The scripted node's JSON-RPC answers, with the Directory's bounded page and detail reads served beside them.
function directoryAwareFetch(node, summary, listing) {
  const answer = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  return async (url, init) => {
    const target = new URL(String(url));
    if (target.origin !== DIRECTORY_ORIGIN) return node.fetch(url, init);
    if (target.pathname === '/api/dacs/listings') return answer({ listings: [summary] });
    if (target.pathname.startsWith('/api/dacs/listings/')) return answer(listing);
    return answer({}, 404);
  };
}

// The verification result `prepare` takes for this Listing: transactable, with its pin bytes, price and payee.
function verificationOf(listing, locator) {
  const support = purchaseSupport(listing);
  return { transactable: true, listingId: listing.listingId, version: listing.listingVersion, seller: SELLER.claim,
    contentHash: contentHash(listing), anchor: { kind: 'storage-program', locator }, listing, price: support.price, payee: support.payee, checks: [], evidence: {} };
}

/** The operations rows as the purchase state stores them, read through a separate read-only handle. */
function readPurchaseRows(stateDir) {
  const db = new DatabaseSync(join(stateDir, PURCHASE_DATABASE), { readOnly: true });
  try { return db.prepare('SELECT id, status, state, terms, updated_at FROM operations ORDER BY id').all(); } finally { db.close(); }
}

/**
 * createPassiveBuyerWorld(t, { verifierCell }) builds the scripted node and Directory double, composes the live testnet
 * buyer over a fresh keystore and 0700 state directory, registers the one verified seller and returns the world.
 * `verifierCell.verified` receives the Listing verification result the test's verifier seam answers. The returned
 * `prepare(changes)` calls the buyer's real `prepare` with the fixture's one idempotency key and fields.
 */
export async function createPassiveBuyerWorld(t, { verifierCell }) {
  const now = Date.now();
  const listing = await signedListing(now);
  const locator = fixtureLocator('testnet-buy-passive-listing');
  const node = scriptedNode();
  // The funds check of an Agreement purchase reads the buyer's balance, which the scripted node does not answer itself.
  node.intercept = ({ body }) => body?.params[0]?.message === 'getAddressInfo'
    ? new Response(JSON.stringify(ok({ balance: '1000000000000' })), { headers: { 'content-type': 'application/json' } }) : null;
  node.applied.set('TEST-listing-anchor', { content: { to: locator, from: SELLER.address,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName: 'TEST-listing', data: listing }] } });
  const summary = { ...summaryFor(listing, locator, { observedAt: now }), transactionReadiness: { disposition: 'unassessed', reason: 'not assessed' }, catalogObservedAt: now };
  const stateDir = await mkdtemp(join(tmpdir(), 'testnet-buy-passive-'));
  await chmod(stateDir, 0o700);
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const keystore = keystoreDir(t).file();
  const buyerAddress = await addressOfFixture(t);
  const policy = validatePurchasePolicy({ ...POLICY });
  await openPurchasePolicy({ stateDir, mode: 'buy', policy });
  const sellerEnrollmentFile = join(stateDir, 'seller-enrollment.json');
  await writeFile(sellerEnrollmentFile, JSON.stringify({ entries: [] }), { mode: 0o600 });
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const buyer = await composeTestnetBuyer({ stateDir, mode: 'buy', rpcUrl: RPC_ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY,
    keystorePath: keystore, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: '50000000000', paymentInclusionMarginMs: 180_000, latch: createRunLatch(),
    approval: { approve: async () => false }, clock: RUN_CLOCK, now: () => now, fetchImpl: directoryAwareFetch(node, summary, listing),
    directoryOrigin: DIRECTORY_ORIGIN, purchasePolicy: policy, sellerEnrollmentFile,
    selection: { listingId: listing.listingId, version: listing.listingVersion, seller: SELLER.claim } });
  t.after(() => buyer.close());
  const verification = verificationOf(listing, locator);
  verifierCell.verified = verification;
  buyer.registerVerifiedSeller(verification, { publicOrigin: PUBLIC_ORIGIN });
  const request = { accountId: buyer.accountId, listingId: listing.listingId, version: listing.listingVersion, seller: SELLER.claim,
    idempotencyKey: IDEMPOTENCY_KEY, walletAddress: buyer.walletAddress, protocol: OFFLINE_AGREEMENT_MODE };
  return Object.freeze({
    buyer, node, keystore,
    prepare: (changes = {}) => buyer.service.prepare({ ...request, ...changes }),
    purchaseRows: () => readPurchaseRows(stateDir),
    journalBytes: () => readFile(join(stateDir, WALLET_JOURNAL)),
    purchaseDatabasePath: join(stateDir, PURCHASE_DATABASE),
    journalPath: join(stateDir, WALLET_JOURNAL),
  });
}
