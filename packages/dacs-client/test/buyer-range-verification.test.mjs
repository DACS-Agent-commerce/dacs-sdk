import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createDirectoryClient } from '../src/dacs/directory.mjs';
import { createListingVerifier } from '../src/dacs/verification.mjs';
import { assertPublicPurchase, buyerAdmission } from '../src/public-admission.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

function configuration(path, name) {
  const url = new URL('../src/dacs/' + path, import.meta.url);
  return `export * from "${url}"; export const ${name} = value => value;`;
}
const fixtures = {
  '../wallet/devnet-native-transport.mjs': configuration('../wallet/devnet-native-transport.mjs', 'isDevnetAgreementTransport'),
  '../devnet-demo/commitment-consumer.mjs': configuration('../devnet-demo/commitment-consumer.mjs', 'devnetNativeCommitmentConfig'),
  './buyer-chain-readback.mjs': configuration('./buyer-chain-readback.mjs', 'createBuyerChainReadback'),
  './native-agreement-payment-consumer.mjs': configuration('./native-agreement-payment-consumer.mjs', 'nativeAgreementPaymentConfig'),
  './native-payment-evidence-consumer.mjs': configuration('./native-payment-evidence-consumer.mjs', 'nativePaymentEvidenceConfig'),
  '../wallet/journal-identity.mjs': 'export const boundJournalId = () => "local", journalHolders = { get: journal => journal };',
  './source-demo-seller-transport.mjs': 'export const sourceDemoSellerTransportConfig = value => value;',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/purchases.mjs?talk') && specifier === './dacs/protocol-purchases.mjs') {
      return next(specifier + '?talk', context);
    }
    if (context.parentURL?.endsWith('/protocol-purchases.mjs?talk')) {
      if (specifier === './two-sided-vet.mjs') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        `export { mutualAgreementInput, sellerIdentityMatches } from "${new URL('../src/dacs/two-sided-vet.mjs', import.meta.url)}";`
        + 'export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet;') };
      if (Object.hasOwn(fixtures, specifier)) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[specifier]) };
    }
    if (context.parentURL?.endsWith('/protocol-purchases.mjs') && Object.hasOwn(fixtures, specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[specifier]) };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/protocol-purchases.mjs?talk')) return { ...result,
      source: String(result.source).replace("import { BUYER_TALKS } from './negotiation-switch.mjs';", 'const BUYER_TALKS = true;') };
    return result;
  },
});
const defaultProto = await import('../src/dacs/protocol-purchases.mjs');
const defaultSvc = await import('../src/purchases.mjs');
const enabledProto = await import('../src/dacs/protocol-purchases.mjs?talk');
const enabledSvc = await import('../src/purchases.mjs?talk');
hook.deregister();

import { FIXTURE_PROFILE, PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { registerPaymentLane } from '../src/wallet/payment-proof-lane.mjs';

const start = 1_800_000_000_000;
const iso = ms => new Date(ms).toISOString();
const sellerWallet = createEphemeralWallet();
const buyerWallet = '0x' + 'cd'.repeat(32);
const accountId = 'local';
const jobId = '01M5YKPJG0248H248H248H248H';
const pinnedIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const wireProfile = PUBLIC_PROFILE;
const digest = value => sha256Hex(canonicalize(value));
const endpoint = 'https://seller.example.test';
const locator = fixtureLocator('buyer-range-verification');

const baseListing = fixtureListing(sellerWallet, { now: start });
function signListing(draft) {
  const value = sellerWallet.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url');
  return { ...draft, signature: { algorithm: 'ed25519', signer: sellerWallet.claim, value } };
}
const unsignedListing = () => {
  const draft = structuredClone(baseListing);
  delete draft.signature;
  return draft;
};
const rangeListing = signListing({
  ...unsignedListing(),
  seller: { ...structuredClone(baseListing.seller), publicEndpoint: endpoint },
  pipeline: [
    { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
    { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } },
    { kind: 'deliver-storage-program' },
  ],
  pricing: { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 },
  terms: { deadlineSecAfterCommit: 21600, cancellationPolicy: 'pre-commit', transcriptDisclosurePolicy: 'none' },
  validity: { notBefore: start - 1000, notAfter: start + 24 * 3600_000 },
});
const fixedListing = signListing({
  ...unsignedListing(),
  seller: { ...structuredClone(baseListing.seller), publicEndpoint: endpoint },
  validity: { notBefore: start - 1000, notAfter: start + 24 * 3600_000 },
});

function realVerifier(listing, queries, opts = {}) {
  const row = summaryFor(listing, locator, { observedAt: opts.observedAt ?? start });
  const directory = createDirectoryClient({
    origin: 'https://directory.example.test',
    fetchImpl: async url => Response.json(new URL(url).pathname.endsWith('/listings') ? { listings: [row] } : listing),
  });
  const chain = {
    rpcOrigin: 'https://rpc.example.test',
    network: 'testnet',
    evidenceMode: 'TEST',
    pinnedIdentity,
    networkIdentity: async () => ({ identity: pinnedIdentity, mode: 'public-chain-read' }),
    readStorageProgram: async name => {
      assert.equal(name, locator);
      return { status: 'found', data: listing, owner: opts.owner ?? sellerWallet.address };
    },
  };
  const inner = createListingVerifier({ directory, chain, now: () => start });
  return {
    async verify(q) {
      queries.push(structuredClone(q));
      const res = await inner.verify(q);
      return opts.transform ? opts.transform(res) : res;
    },
  };
}

function makeWorld(t, { listing = rangeListing, enabled = false, buyerTalk = { accountId }, verifierOpts = {}, twoSided = true, screen = true, walletReadable = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-range-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'purchases.sqlite');
  const store = { transaction, isUniqueViolation };
  const queries = [];
  const verifier = realVerifier(listing, queries, verifierOpts);
  const protoMod = enabled ? enabledProto : defaultProto;
  const svcMod = enabled ? enabledSvc : defaultSvc;
  let db, time = start, nextJob = jobId;
  const now = () => time;
  const chain = {
    network: 'testnet', pinnedIdentity,
    networkIdentity: () => ({ identity: pinnedIdentity, mode: 'public-chain-read' }),
    getAddressBalance: () => 10n ** 15n,
    getTransactionFees: () => 1n,
    getAddressNonce: () => 0,
  };
  const binding = holder => ({ profile: wireProfile, recordDigest: digest('record'), local: { endpoint, transportAuthority: 'local' }, holder });
  const twoSidedVet = {
    usePaymentClock() {},
    async prepareTerms() { return { terms: { partyCheck: 'two-sided', policyDigest: digest('policy') }, forJob: () => ({}) }; },
  };
  function open(holder) {
    db?.close();
    db = openDatabase(file);
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, iso(start));
    const ops = createPurchaseOperations({ db, store, now, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * 60_000 });
    const coordinates = { get: () => null, unresolvedForSender: () => [] };
    const sellerTransport = {
      declaration: { delegation: true },
      delegatedCommandsFor: () => ({ endpoint, approval: { read() {}, readBeginState() {} } }),
      sessionPolicyFor: () => ({ expiresAt: start + 75 * 60_000 }),
    };
    const journal = {
      holder,
      entriesSync: () => { if (!walletReadable) throw new Error('wallet unavailable'); return []; },
      holderState: prev => prev === holder ? 'current' : 'unproven',
    };
    const sourceCapability = { pins: { network: chain.network, chainIdentity: chain.pinnedIdentity }, transportBinding: 'fixture' };
    registerPaymentLane(sourceCapability, { journal, laneLock: () => assert.fail('unexpected lane release') });
    const compose = extra => protoMod.createPublicProtocolPurchases({
      db, ops, store, coordinates, now, admission: { binding: binding(holder) },
      buyerAccess: { assertWallet() {} }, listingVerifier: verifier, service: { kind: 'fixed-text' },
      receiptFeeCeilings: { payFeeCeilingOs: '7', anchorFeeCeilingOs: '8' }, buyerMandateCapOs: '3000000000',
      dacsProtocol: {
        ...(enabled ? { buyerTalk, ...(twoSided ? { twoSidedVet } : {}), ...(screen ? { rfqPaymentScreen: () => true } : {}) } : {}),
        ...extra, sellerTransport,
        walletAgreement: { bridgeFor() {}, journal, network: chain.network, rpcUrl: endpoint, sourceCapability },
        nativeSellerCommitment: {}, nativeAgreementPayment: {}, nativePaymentEvidence: { rpcOrigin: endpoint },
      },
    });
    const protocol = compose();
    const checks = Object.fromEntries(['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid',
      'closingText', 'proofStart', 'provePayment'].map(name => [name, () => assert.fail(name)]));
    checks.provenUnpaid = protoMod.unpaidProofOf(protocol);
    const purchases = svcMod.createPublicPurchaseService({
      purchaseChecks: checks, db, ops, store, coordinates, now, chain, protocol,
      challenges: { issue: r => r.binding, verifyAndConsume: () => ({ challengeId: 'c' }) },
      generateJobId: () => nextJob, purposes: { APPROVE_PURCHASE: 'local' },
      accounts: { listWallets: () => [{ address: buyerWallet }] }, verifier, feeCeilingOs: '7',
      config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.test',
        purchaseLimits: { maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2, maxStartsPerHour: 10 } },
    });
    return { db, ops, purchases, protocol, queries, compose, reload: () => open('next'), setNextJob: id => { nextJob = id; }, setReadable: v => { walletReadable = v; } };
  }
  return open('first');
}

const inputFor = (listing, idempotencyKey = 'range-1', acct = accountId) => ({
  accountId: acct, listingId: listing.listingId, version: listing.listingVersion,
  seller: sellerWallet.claim, protocol: defaultProto.OFFLINE_AGREEMENT_MODE, idempotencyKey, walletAddress: buyerWallet,
});

test('Public path holds real createListingVerifier range result', async t => {
  const w = makeWorld(t, { enabled: false });
  await assert.rejects(w.purchases.prepare(inputFor(rangeListing)), { code: 'listing_not_transactable' });
  assert.equal(w.queries.length, 1);
  assert.equal(w.queries[0].fresh, undefined);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);

  const queries = [];
  const fresh = await realVerifier(rangeListing, queries).verify({
    listingId: rangeListing.listingId, version: rangeListing.listingVersion, seller: sellerWallet.claim, fresh: true,
  });
  assert.equal(fresh.transactable, false);
  assert.equal(Object.hasOwn(fresh, 'price'), true);
  assert.equal(fresh.price, null);
  assert.equal(Object.hasOwn(fresh, 'listing'), false);
  assert.equal(fresh.verifiedListing.disposition, 'verified');
  assert.throws(() => assertPublicPurchase(null, fresh), { code: 'profile_not_admitted' });
});

test('Opted-in buyerTalk accepts real createListingVerifier range result with unpriced terms, repeat, restart and next purchase', async t => {
  const w = makeWorld(t, { enabled: true });
  const { operation, created, verification } = await w.purchases.prepare(inputFor(rangeListing));
  assert.equal(created, true);
  assert.equal(w.queries[0].fresh, true);
  assert.equal(verification.transactable, false);
  assert.equal(verification.price, null);
  assert.equal(Object.hasOwn(verification, 'listing'), false);
  assert.equal(operation.status, 'agreement_pending');
  assert.equal(operation.terms.protocol.partyCheck, 'two-sided');
  assert.equal(operation.terms.protocol.substrate, 'source-pinned-native-rfq');
  assert.equal(Object.hasOwn(operation.terms, 'price'), false);
  assert.equal(Object.hasOwn(operation.state.protocol, 'anchorWrite'), false);
  assert.deepEqual(operation.state.protocol.listing, rangeListing);
  assert.equal(w.purchases.setTalkEnd, undefined);

  // Row 17: context before talk consent refuses with changed (no purchase_talk_end recorded)
  const token = w.ops.handoffTokenFor(operation.id);
  await assert.rejects(w.purchases.agreementContextAccept({ operationId: operation.id, token }), { code: 'changed' });

  // Repeat and restart return the same operation
  assert.equal((await w.purchases.prepare(inputFor(rangeListing))).created, false);
  const restarted = w.reload();
  const again = await restarted.purchases.prepare(inputFor(rangeListing));
  assert.equal(again.created, false);
  assert.equal(again.operation.id, operation.id);

  // Next purchase stays busy until first is cancelled
  const nextJob = jobId.slice(0, -1) + 'J';
  restarted.setNextJob(nextJob);
  await assert.rejects(restarted.purchases.prepare(inputFor(rangeListing, 'range-2')), { code: 'busy' });
  restarted.setReadable(true);
  const cancelled = await restarted.purchases.cancel({ accountId, operationId: operation.id });
  assert.equal(cancelled.cancelled, true);
  const second = await restarted.reload().purchases.prepare(inputFor(rangeListing, 'range-2'));
  assert.equal(second.created, true);
  assert.equal(second.operation.terms.protocol.jobId, nextJob);
});

test('Opted-in buyerTalk refuses wrong account and tampered real-verifier shapes', async t => {
  const wrongAccount = makeWorld(t, { enabled: true, buyerTalk: { accountId: 'other' } });
  await assert.rejects(wrongAccount.purchases.prepare(inputFor(rangeListing)), { code: 'listing_not_transactable' });
  assert.equal(wrongAccount.queries[0].fresh, undefined);
  assert.equal(wrongAccount.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);

  const queries = [];
  const fresh = await realVerifier(rangeListing, queries).verify({
    listingId: rangeListing.listingId, version: rangeListing.listingVersion, seller: sellerWallet.claim, fresh: true,
  });
  const admit = buyerAdmission({ accountId });
  assert.doesNotThrow(() => admit(null, fresh, accountId));
  assert.throws(() => admit(null, fresh, 'other'), { code: 'profile_not_admitted' });

  for (const mutate of [
    res => ({ ...res, price: '1' }),
    res => ({ ...res, listing: rangeListing }),
    res => ({ ...res, disposition: 'rejected' }),
    res => ({ ...res, checks: res.checks.map(c => c.name === 'chain-anchor-owner-is-seller' ? { ...c, ok: false } : c) }),
    res => Object.defineProperty({ ...res }, 'verifiedListing', { value: { ...res.verifiedListing, pin: { ...res.verifiedListing.pin, contentHash: '0'.repeat(64) } } }),
  ]) {
    const tampered = makeWorld(t, { enabled: true, verifierOpts: { transform: mutate } });
    await assert.rejects(tampered.purchases.prepare(inputFor(rangeListing)));
    assert.equal(tampered.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  }
});

test('Ordinary fixed-price Listing behaves identically with buyerTalk on or off', async t => {
  for (const enabled of [false, true]) {
    const w = makeWorld(t, { listing: fixedListing, enabled });
    const { operation, created, verification } = await w.purchases.prepare(inputFor(fixedListing, 'fixed-1'));
    assert.equal(created, true);
    assert.equal(verification.transactable, true);
    assert.equal(Object.hasOwn(verification, 'verifiedListing'), false);
    assert.deepEqual(operation.terms.price.currency, 'DEM');
    assert.ok(operation.state.protocol.anchorWrite);
    assert.equal(operation.terms.protocol.substrate, 'source-pinned-native-fixed-price-demo; finality-held');
  }
});

test('Opted-in buyerTalk opens the talk once with the purchase commands', async t => {
  const opened = [];
  const w = makeWorld(t, { enabled: true, buyerTalk: { accountId, openStore: ports => { opened.push(ports); return { accountId }; } } });
  assert.equal(opened.length, 1);
  const { checks, commands } = opened[0];
  assert.equal(typeof checks.session, 'function');
  assert.equal(commands, enabledProto.buyerCommandsOf(w.protocol));
  assert.equal(commands.binding.profile, wireProfile);

  // The commands read the saved row, give no permission without an approval, and read a withdrawn purchase as none.
  const { operation } = await w.purchases.prepare(inputFor(rangeListing));
  assert.deepEqual(commands.read(accountId, operation.id), w.ops.get(accountId, operation.id));
  assert.equal(commands.read('other', operation.id), null);
  assert.throws(() => commands.check(commands.read(accountId, operation.id)));
  w.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(iso(start), operation.id);
  assert.equal(commands.read(accountId, operation.id), null);
});

test('The shipped switch withholds a supplied talk store and leaves saved purchases alone', async t => {
  const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
  const w = makeWorld(t, { listing: fixedListing });
  const { operation } = await w.purchases.prepare(inputFor(fixedListing, 'fixed-off'));
  const saved = db => db.prepare('SELECT * FROM operations WHERE id = ?').get(operation.id);
  const before = saved(w.db), next = w.reload();
  const unused = () => assert.fail('inactive price talk invoked a host port');
  const twoSidedVet = createTwoSidedVet({ accountId, currentProfile: FIXTURE_PROFILE,
    ownList: { read: unused }, registry: unused, credentials: { read: unused }, requirementFor: unused,
    write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused,
    records: { fetch: unused }, clock: unused });
  const protocol = next.compose({ twoSidedVet, buyerTalk: { accountId, openStore: unused }, rfqPaymentScreen: unused });
  assert.equal(defaultProto.buyerTalkOf(protocol), undefined);
  assert.equal(defaultProto.buyerCommandsOf(protocol), undefined);
  assert.equal(next.purchases.startTalk, undefined);
  assert.equal(next.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'buyer_talks'").get(), undefined);
  assert.deepEqual(saved(next.db), before);
});
