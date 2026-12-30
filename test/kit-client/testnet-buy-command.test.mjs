// Command prefixes with the packaged seller process and the real composed buyer, using fixture chain and directory reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { startWorld } from '../../packages/dacs-seller/test/helpers/cli-start-world.mjs';
import { purchaseWorld } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { summaryFor } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { prepareSellerChild, assertSellerChainHandoff } from './seller-child.mjs';
import { runTestnetBuy } from '../../scripts/testnet-buy.mjs';

const DIRECTORY = 'https://directory.example.com';
const POLICY = { use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
const clock = { now: () => performance.now(), setTimer: setTimeout, clearTimer: clearTimeout };
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

for (const shared of [false, true]) {
  test(`the packaged seller and composed command buyer verify the Listing over ${shared ? 'one shared' : 'separate'} fixture chain state`, { timeout: 180_000 }, async (t) => {
    const seller = await purchaseWorld(t);
    const prepared = await prepareSellerChild(t, seller);
    const retained = await assertSellerChainHandoff(seller);
    const buyerNode = shared ? seller.node : (await startWorld(t)).node;
    const listing = retained.listing, claim = listing.seller.identity.presentedBy;
    const directoryRow = { ...summaryFor(listing, retained.reference.nativeAddress, { observedAt: Date.now() }),
      transactionReadiness: { disposition: 'unassessed', reason: 'not assessed' }, catalogObservedAt: Date.now() };
    const buyerReads = [];
    const fetchImpl = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin === DIRECTORY) return json(target.pathname === '/api/dacs/listings' ? { listings: [directoryRow] } : listing);
      buyerReads.push({ path: target.pathname, body: init?.body });
      return buyerNode.fetch(url, init);
    };
    const root = await mkdtemp(join(tmpdir(), 'testnet-buy-command-'));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const policy = join(root, 'policy.json'), enrollment = join(root, 'enrollment.json'), result = join(root, 'result.json');
    await writeFile(policy, JSON.stringify(POLICY), { mode: 0o600 });
    await writeFile(enrollment, JSON.stringify({ entries: [{ claim, evidence: 'TEST-enrollment', revoked: false,
      profile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
        chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion },
      modules: { ...TESTNET_PROFILE_TP1.tuple } }] }), { mode: 0o600 });
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = (enabled) => { if (enabled) queueMicrotask(() => input.write(`${PASSPHRASE}\n`)); };
    const errors = [];
    const output = { isTTY: true, write: () => true }, errorOutput = { write: (chunk) => { errors.push(String(chunk)); return true; } };
    const args = { 'state-dir': join(root, 'buyer'), 'seller-data-dir': seller.dataDirectory,
      rpc: seller.config.rpcUrl, 'transport-authority': 'TEST-command-buyer', keystore: keystoreDir(t).file(),
      'buyer-address': await addressOfFixture(t), 'directory-origin': DIRECTORY, 'listing-id': listing.listingId,
      'listing-version': String(listing.listingVersion), 'seller-claim': claim, 'seller-enrollment-file': enrollment,
      'fee-ceiling-os': '18000000000', 'payment-inclusion-margin-ms': '180000', 'purchase-policy': policy, result };
    const exitCode = await runTestnetBuy({ argv: ['buy', ...Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])],
      io: { stdin: input, stdout: output, stderr: errorOutput, now: Date.now }, clock, fetchImpl, spawnImpl: prepared.spawnImpl });
    assert.equal(exitCode, 1, errors.join(''));
    const record = JSON.parse(await readFile(result, 'utf8'));
    assert.ok(prepared.spawnImpl.lastChild, `buyer with a measured margin stopped before seller start: ${JSON.stringify(record.steps)}`);
    assert.ok(prepared.spawnImpl.lastChild.pid > 0);
    assert.ok(record.steps.some((step) => step.step === 'seller-ready' && step.outcome === 'ok'), `${JSON.stringify(record)} ${await readFile(join(root, 'buyer', 'seller-stderr.log'), 'utf8')}`);
    // With its own chain state the buyer finds no such Listing. Over the seller's chain state it verifies, and the purchase stops at
    // prepare because this fixture's buyer and seller use one wallet. Neither run signs or sends anything.
    const ok = (step) => ({ step, outcome: 'ok' });
    assert.deepEqual(record.steps, shared
      ? [...['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify'].map(ok), { step: 'prepare', outcome: 'refused', code: 'self_purchase' }, ok('seller-stop')]
      : [...['seller-start', 'seller-ready', 'seller-stop'].map(ok), { step: 'listing-verify', outcome: 'refused', code: 'listing_verification_failed' }]);
    assert.deepEqual(record.transactions, []);
    assert.ok(buyerReads.some((read) => read.path === `/storage-program/${retained.reference.nativeAddress}`), 'the buyer read the chain-backed Listing');
    assert.ok(prepared.fixtureNode.requests.some((read) => read.path === `/storage-program/${retained.reference.nativeAddress}`), 'the packaged seller read the same retained Listing');
    assert.equal(prepared.spawnImpl.lastChild.exitCode, 0);
  });
}
