import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash, ed25519Sign, listingAddress, logicalToStorageProgramName, privateKeyFromSeed, publicKeyFromSeed, sha256Hex, signedBytes, canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';
import { ENDPOINT, FIXTURE_MNEMONIC, T0 } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { scriptedNode } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { signedCreateContent } from '../helpers/node-transaction-answer.mjs';
import { deriveWalletIdentity } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { listingTermsFromConfig } from '../../packages/dacs-seller/src/cli/config.mjs';
import { publishListingStage } from '../../packages/dacs-seller/src/cli/listing-publication-record.mjs';
import { attachIdentityPresentation, buildUnsignedIdentityBundle, rebuildListingDraft } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../packages/dacs-seller/src/dacs/wallet-transactions.mjs';
import { adoptedStageFields, LISTING_ID } from '../../packages/dacs-seller/test/helpers/listing-publish-world.mjs';
import { newDataDirectory } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { band } from '../../packages/dacs-seller/test/helpers/range-listing.mjs';
import { checkAgreement } from './price-talk-evidence.mjs';
import { checkPurchaseHistory } from './price-talk-stops.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

installFactoryStandIns();
const { paidNetwork } = await import('./price-talk-network.mjs');
const { createPaidWorld, observeBuyer } = await import('./paid-world.mjs');

test('paidNetwork.install wraps node.fetch so getChainIdentity and prefix searchStoragePrograms survive globalThis.fetch replacement', async t => {
  const node = scriptedNode();
  const programName = 'dacs1:listing:did:demos:agent:12';
  node.applied.set('tx-prefix', {
    hash: 'tx-prefix',
    content: {
      type: 'storageProgram',
      to: 'stor-' + '1'.repeat(40),
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName }],
    },
  });
  const network = paidNetwork(t);
  network.install(node);

  // paid-world.mjs:274 replaces globalThis.fetch with a throwing stub before seller/buyer run,
  // and price-talk-whole-purchase.mjs:91 forwards RPC directly to node.fetch.
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected global fetch'); });

  const idRes = await node.fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getChainIdentity', data: {} }] }),
  });
  assert.equal(idRes.status, 404);

  const searchRes = await node.fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'nodeCall',
      params: [{ message: 'searchStoragePrograms', data: { query: 'dacs1:listing:', options: { exactMatch: false, limit: 10, offset: 0 } } }],
    }),
  });
  assert.equal(searchRes.status, 200);
  const body = await searchRes.json();
  assert.deepEqual(body.response, [{ programName, storageAddress: 'stor-' + '1'.repeat(40) }]);
});

test('chainListing uses rfq mode for negotiable listings and omits verification.price', async t => {
  const network = paidNetwork(t);
  let activeNode;
  const fixtureId = await deriveWalletIdentity(FIXTURE_MNEMONIC);
  const pk = privateKeyFromSeed(Uint8Array.from(fixtureId.privateKey.subarray(0, 32)));
  fixtureId.privateKey.fill(0);
  const signBytes = bytes => Buffer.from(ed25519Sign(bytes, pk));
  const testNetwork = {
    ...network,
    config: { receiptFeeCeilings: network.config.receiptFeeCeilings },
    initialize(t, configure) { return newDataDirectory(t, configure); },
    install(node) { activeNode = node; network.install(node); },
    async publish({ dataDirectory }) {
      const config = JSON.parse(readFileSync(join(dataDirectory, 'seller.json'), 'utf8'));
      const listingConfig = { ...config, listing: { ...config.listing, band: band() } };
      delete listingConfig.listing.priceDem;
      const unsigned = buildUnsignedIdentityBundle({ address: fixtureId.address, presentedAt: T0 - 1000 });
      const presentationSignature = signBytes(Buffer.from(unsigned.message)).toString('base64url');
      const identityBundle = attachIdentityPresentation(unsigned, presentationSignature);
      const terms = listingTermsFromConfig(listingConfig, fixtureId.claim, 1);
      const draft = rebuildListingDraft({ ...terms, identityBundle, listingVersion: 1, notBefore: T0 - 60_000, notAfter: T0 + 7 * 24 * 3600_000 });
      const signature = { algorithm: 'ed25519', signer: fixtureId.claim, value: signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url') };
      const listing = { ...structuredClone(draft), signature };
      const logicalAddress = listingAddress(fixtureId.claim, listing.listingId, listing.listingVersion);
      const programName = logicalToStorageProgramName(logicalAddress);
      const storageAddress = deriveStorageAddress(fixtureId.address, programName, 1);
      const tx = buildStorageProgramCreatePayload({ from: fixtureId.address, storageAddress, programName, logicalAddress, signedListing: listing, nonce: 1, timestamp: T0 });
      Object.assign(tx.content, { from_ed25519_address: fixtureId.address, network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
      tx.content.data[1].metadata = {
        logicalAddress, artifactKind: 'Listing', contentHash: contentHash(listing), envelopeHash: sha256Hex(canonicalize(listing)),
        networkBinding: { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion, endpoint: 'https://seller-node.example.invalid/', transportAuthority: 'dacs-seller-tp1-node' },
      };
      tx.content = signedCreateContent(tx.content, { referenceBlock: 0 });
      tx.hash = sha256Hex(JSON.stringify(tx.content));
      tx.signature = { type: 'ed25519', data: `0x${signBytes(Buffer.from(tx.hash)).toString('hex')}` };
      activeNode.applied.set(tx.hash, structuredClone(tx));
      await publishListingStage(dataDirectory, LISTING_ID, 5, await adoptedStageFields(activeNode, listing));
      return listing;
    },
  };
  const seams = {};
  // chainListing assigns seams.verification before startDelegated compares stage 5
  // against the fixed-price seller.json (which cannot carry band until config.mjs supports it).
  await createPaidWorld(t, { seams, network: testNetwork }).catch(err => {
    if (err?.code !== 'seller_config_listing_mismatch') throw err;
  });
  assert.equal(seams.verification.listing.pricing.kind, 'negotiable');
  assert.equal(Object.hasOwn(seams.verification, 'price'), false);
});

test('checkAgreement verifies Ed25519 signatures, signature count, listingRef, and payoutBindings payee', () => {
  const mkParty = fill => {
    const seed = new Uint8Array(32).fill(fill);
    const priv = privateKeyFromSeed(seed);
    const rawPub = Buffer.from(publicKeyFromSeed(seed).export({ format: 'jwk' }).x, 'base64url');
    const claim = 'did:demos:agent:' + rawPub.toString('hex');
    return { priv, claim, payee: '0x' + rawPub.toString('hex') };
  };
  const buyer = mkParty(11), seller = mkParty(22), other = mkParty(33);
  const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: 'a'.repeat(64) };
  const jobId = '01J8N4YV7YVYQ4DB7M8T000001';
  const price = { amount: '2.4', currency: 'DEM', amountOs: '2400000000' };
  const make = (overrides = {}, { signWith = { buyer: buyer.priv, seller: seller.priv }, extraSig = false, sigValue } = {}) => {
    const draft = {
      payeeBoundAgreementVersion: '1',
      jobId,
      listingRef: listingPin,
      parties: [{ role: 'buyer', primaryClaim: buyer.claim }, { role: 'seller', primaryClaim: seller.claim }],
      derivedFromPattern: 'rfq',
      derivedFromChannel: { subnet: 'chan-1', lastMessageHash: 'b'.repeat(64) },
      generatedAt: T0,
      terms: {
        deliverable: { deliverableType: 'storage-program', hash: 'c'.repeat(64) },
        price: { amount: price.amount, currency: 'DEM' },
        rail: { railId: 'demos-native:DEM', railVersion: 1 },
        payoutBindings: [{ payeeAddress: seller.payee, phaseIndex: 2, railId: 'demos-native:DEM' }],
        deadline: T0 + 60_000,
      },
      ...overrides,
    };
    const bytes = signedBytes('dacs-payee-bound-agreement:v1:', contentHash(draft));
    const sig = (party, key) => ({
      party,
      algorithm: 'ed25519',
      value: sigValue ?? Buffer.from(ed25519Sign(bytes, key)).toString('base64url'),
    });
    const signatures = [sig(buyer.claim, signWith.buyer), sig(seller.claim, signWith.seller)];
    if (extraSig) signatures.push(sig(other.claim, other.priv));
    const artifact = { ...draft, signatures };
    const hash = contentHash(artifact);
    return {
      record: {
        channelId: 'chan-1',
        session: { buyer: { primaryClaim: buyer.claim }, seller: { primaryClaim: seller.claim }, lastMessageHash: 'b'.repeat(64), listingPin },
        agreement: { finalized: artifact },
      },
      operation: {
        terms: { protocol: { jobId }, agreementHash: hash, price, seller: { payee: seller.payee } },
        state: { protocol: { agreement: { hash, terms: { price } } } },
      },
    };
  };

  // Valid signed agreement passes.
  const valid = make();
  checkAgreement(valid.record, valid.operation, price);

  // Forged signature bytes must fail.
  const forged = make({}, { sigValue: Buffer.alloc(64, 9).toString('base64url') });
  assert.throws(() => checkAgreement(forged.record, forged.operation, price));

  // Extra signature beyond the two parties must fail.
  const extra = make({}, { extraSig: true });
  assert.throws(() => checkAgreement(extra.record, extra.operation, price));

  // Mismatched listingRef must fail.
  const wrongListing = make({ listingRef: { ...listingPin, contentHash: 'f'.repeat(64) } });
  assert.throws(() => checkAgreement(wrongListing.record, wrongListing.operation, price));

  // Mismatched payoutBindings payeeAddress must fail.
  const wrongPayee = make({
    terms: {
      ...valid.record.agreement.finalized.terms,
      payoutBindings: [{ payeeAddress: other.payee, phaseIndex: 2, railId: 'demos-native:DEM' }],
    },
  });
  assert.throws(() => checkAgreement(wrongPayee.record, wrongPayee.operation, price));
});

test('price-talk-whole-purchase routes service through observeBuyer so reportWalletResult sets world.reporting', async () => {
  const source = readFileSync(new URL('./price-talk-whole-purchase.mjs', import.meta.url), 'utf8');
  assert.match(source, /observeBuyer\(world,\s*\{\s*service:\s*buyer\.purchaseService\s*\}\)/);
  assert.doesNotMatch(source, /const\s*\{\s*purchaseService:\s*service,\s*wallet,\s*accountId\s*\}\s*=\s*buyer;/);

  const world = { prepared: [], active: [], reporting: false };
  let sawReporting;
  const wrapped = observeBuyer(world, {
    service: {
      async reportWalletResult() { sawReporting = world.reporting; return { ok: true }; },
    },
  });
  await wrapped.service.reportWalletResult({ operationId: 'op', token: 'tok', txHash: '0'.repeat(64) });
  assert.equal(sawReporting, true);
  assert.equal(world.reporting, false);
});

test('the two approvals match only their own transfers and deliveries, in either payment order', () => {
  const approved = [
    { jobId: 'left', txHash: 'first', delivery: 'left-item', payer: 'a', payee: 'shop', amountOs: '2400000000' },
    { jobId: 'right', txHash: 'second', delivery: 'right-item', payer: 'b', payee: 'shop', amountOs: '2450000000' },
  ];
  const [left, right] = approved.map(row => ({ hash: row.txHash,
    content: { type: 'native', from: row.payer, to: row.payee, amount: row.amountOs } }));
  const items = approved.map(row => ({ hash: row.delivery, content: { type: 'storageProgram',
    data: ['CREATE', { metadata: { artifactKind: 'Deliverable' }, data: { jobId: row.jobId } }] } }));
  const complete = [right, left, ...items];
  checkPurchaseHistory(approved, complete);
  const refused = rows => assert.throws(() => checkPurchaseHistory(approved, rows), { code: 'ERR_ASSERTION' });
  refused([...complete, left]);
  refused([...complete, items[1]]);
  refused([right, left, items[0]]);
  refused([{ ...right, content: { ...right.content, from: left.content.from } }, left, ...items]);
  refused([{ ...right, content: { ...right.content, amount: left.content.amount } }, left, ...items]);
  refused([right, left, { ...items[0], content: items[1].content }, items[1]]);
});
