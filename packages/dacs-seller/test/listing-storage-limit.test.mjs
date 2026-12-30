// The seller stores a Listing together with its signature, and one storage CREATE carries at most MAX_STORAGE_ARTIFACT_BYTES.
// A Listing over that size once signed is refused while it is still a draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, contentHash, isListing } from '@kynesyslabs/dacs';
import { fixtureListing } from './fixtures/listings.mjs';
import { anchorFixture } from './helpers/anchor-isolated-fixture.mjs';
import { testRunCreate } from './helpers/agent-signing.mjs';
import { LISTING_ID, NOW, directorySnapshot, installNodeFetch, scriptedNode, sellerDataDirectory, sink, writeConfig } from './helpers/listing-publish-world.mjs';
import { fixtureRecord, seller } from './helpers/protocol-fixture.mjs';
import { main } from '../src/cli/main.mjs';
import { runListingPublish } from '../src/cli/listing-publish.mjs';
import { verifyFixtureReceipt } from '../src/dacs/fixture-anchors.mjs';
import { assertListingFitsStorage, attachIdentityPresentation, attachListingSignature, buildListingDraft, listingSigningMessage, logicalListingAddress, signedListingBytes } from '../src/dacs/listing.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES, buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetDemoListingPublisher, resumeDevnetDemoListingPublication } from '../src/devnet-demo/listing.mjs';

const canonicalBytes = (value) => Buffer.byteLength(canonicalize(value), 'utf8');
const signDraft = (draft) => attachListingSignature(draft, seller.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url'));
const railAuthority = () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
  inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] });

function listingDraft(offering = {}) {
  const draft = { ...fixtureListing(seller, { now: NOW }) };
  delete draft.signature;
  return { ...draft, offering: { ...draft.offering, ...offering } };
}

/** A draft whose category is padded until the Listing its seller signs has `signedBytes` canonical bytes. */
function draftSignedAt(signedBytes) {
  const category = 'data.', padding = signedBytes - canonicalBytes(signDraft(listingDraft({ category: `${category}a` }))) + 1;
  return listingDraft({ category: category + 'a'.repeat(padding) });
}

/** An anchor that runs the storage CREATE's own check on each Listing, keeps it and answers with a fixture receipt. */
function storingAnchor() {
  const calls = { publish: 0, resume: 0 };
  let kept = null;
  const keep = (logicalAddress, artifact) => { kept = structuredClone(fixtureRecord(logicalAddress, artifact)); return structuredClone(kept); };
  return { calls, keep, anchor: {
    writer: seller.claim,
    async publish({ logicalAddress, artifact }) {
      calls.publish += 1;
      buildStorageProgramCreatePayload({ from: seller.address, storageAddress: deriveStorageAddress(seller.address, 'TEST-program', 1), programName: 'TEST-program', logicalAddress,
        signedListing: artifact, nonce: 1, timestamp: NOW });
      return keep(logicalAddress, artifact);
    },
    async resumeRetained() { calls.resume += 1; return structuredClone(kept); },
    async read() { return structuredClone(kept); },
    verifyReceipt: async ({ receipt, logicalAddress, artifact }) => verifyFixtureReceipt({ receipt, logicalAddress, hash: contentHash(artifact), expectedWriter: seller.claim }),
  } };
}

/** A publisher over `anchor` that counts its history scans, signer calls and the stop reads each signature pass makes. */
function countingPublisher(anchor, { sign = (bytes) => seller.signBytes(bytes) } = {}) {
  const calls = { scan: 0, sign: 0, passStopReads: 0 };
  const { runCreate } = testRunCreate({ stopped: () => { calls.passStopReads += 1; return false; } });
  const publish = createDevnetDemoListingPublisher({ anchor, runCreate, loadRailResolution: railAuthority, sign: (bytes) => { calls.sign += 1; return sign(bytes); },
    scanOwnListings: async () => { calls.scan += 1; return { status: 'ok', anchors: [] }; } });
  return { publish, calls };
}

/** The seller's own artifact anchor over fixture journals, with its publish calls and approval questions counted. */
async function anchorWorld() {
  const w = await anchorFixture({ writer: { claim: seller.claim, sign: seller.signBytes }, artifactKinds: ['Listing'], now: () => NOW });
  const calls = { anchorPublish: 0, approval: 0 };
  w.controls.approval = async () => { calls.approval += 1; };
  const opened = w.open();
  const anchor = { ...opened, publish: (input) => { calls.anchorPublish += 1; return opened.publish(input); } };
  return { calls, anchor, captured: w.captured, journalRows: () => w.journal.rows.size + w.sourceJournal.rows.size };
}

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);

for (const [label, offering] of [['plain text', {}], ['text of two, three and four bytes per character', { title: 'Zażółć 漢字 😀', description: '漢'.repeat(500) }],
  ['escaped characters', { description: '"\\\n\t\u0001'.repeat(100) }], ['decomposed characters', { title: 'e\u0301'.repeat(50) }]]) {
  test(`the predicted size of a draft equals the size of the Listing its seller signs: ${label}`, async () => {
    const draft = listingDraft(offering), signed = signDraft(draft);
    assert.equal(isListing(signed), true);
    assert.equal(await signedListingBytes(draft), canonicalBytes(signed));
    assert.equal(canonicalBytes(signed) - canonicalBytes(draft), 225, 'the signature takes the bytes the README names');
    const store = storingAnchor(), { listing } = await countingPublisher(store.anchor).publish(draft);
    assert.equal(await signedListingBytes(draft), canonicalBytes(listing));
  });
}

test('a Listing of exactly the storage limit once signed publishes', async () => {
  const draft = draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES), store = storingAnchor(), publisher = countingPublisher(store.anchor);
  const { listing, logicalAddress } = await publisher.publish(draft);
  assert.equal(canonicalBytes(listing), MAX_STORAGE_ARTIFACT_BYTES);
  assert.equal(logicalAddress, logicalListingAddress(draft));
  assert.deepEqual([publisher.calls.sign, store.calls.publish], [1, 1]);
});

test('the seller\'s anchor asks for approval of a Listing of exactly the storage limit', async () => {
  const w = await anchorWorld(), draft = draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES), publisher = countingPublisher(w.anchor);
  await assert.rejects(publisher.publish(draft), 'the fixture wallet ends the write after its approval');
  assert.deepEqual([publisher.calls.sign, w.calls.anchorPublish, w.calls.approval], [1, 1, 1]);
  assert.equal(canonicalBytes(w.captured[0].transaction.content.data[1].data), MAX_STORAGE_ARTIFACT_BYTES);
});

for (const [over, label] of [[1, 'one byte'], [300, '300 bytes']]) {
  test(`a Listing ${label} over the storage limit once signed is refused before the scan, the signature, the journal, the approval and the anchor, and the same again`, async () => {
    const w = await anchorWorld(), signedBytes = MAX_STORAGE_ARTIFACT_BYTES + over, draft = draftSignedAt(signedBytes), publisher = countingPublisher(w.anchor);
    const refusals = [await refusal(publisher.publish(draft)), await refusal(publisher.publish(draft))];
    for (const error of refusals) {
      const unsignedBytes = canonicalBytes(draft);
      assert.equal(error.code, 'listing_too_large');
      assert.deepEqual(error.details, { unsignedBytes, signedBytes, limitBytes: MAX_STORAGE_ARTIFACT_BYTES });
      for (const part of [signedBytes, unsignedBytes, MAX_STORAGE_ARTIFACT_BYTES, 'extendedDescriptionUrl', 'extendedDescriptionHash']) assert.ok(error.message.includes(String(part)), error.message);
    }
    assert.equal(refusals[0].message, refusals[1].message);
    assert.deepEqual({ ...publisher.calls, ...w.calls, journalRows: w.journalRows() }, { scan: 0, sign: 0, passStopReads: 0, anchorPublish: 0, approval: 0, journalRows: 0 });
  });
}

/** Signs `draft` as a wallet does over the kit's message, and counts how often the wallet is asked: `{ asked, listing }` or `{ asked, error }`. */
function signThroughWallet(draft) {
  let asked = 0;
  const wallet = (message) => { asked += 1; return seller.signBytes(Buffer.from(message)).toString('base64url'); };
  try { return { listing: attachListingSignature(draft, wallet(listingSigningMessage(draft))), asked }; } catch (error) { return { error, asked }; }
}
/** The Listing of `draft` signed by its seller over the Standard's message, without the kit's builders. */
const signedApart = (draft) => ({ ...draft, signature: { algorithm: 'ed25519', signer: seller.claim, value: seller.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url') } });

test('a wallet is asked once for a Listing of exactly the storage limit once signed', () => {
  const { listing, asked } = signThroughWallet(draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES));
  assert.equal(asked, 1);
  assert.equal(isListing(listing), true);
  assert.equal(canonicalBytes(listing), MAX_STORAGE_ARTIFACT_BYTES);
});

// 225 bytes over: the unsigned Listing has the 16,384 bytes readers accept. 226 bytes over: it has one more.
for (const [over, readable] of [[1, true], [225, true], [226, false]]) {
  test(`a wallet is never asked for a Listing ${over} bytes over the storage limit once signed, and its signature is not attached`, () => {
    const signedBytes = MAX_STORAGE_ARTIFACT_BYTES + over, draft = draftSignedAt(signedBytes), signed = signedApart(draft);
    assert.equal(isListing(signed), readable);
    const { error, asked } = signThroughWallet(draft);
    assert.equal(asked, 0);
    assert.throws(() => attachListingSignature(draft, signed.signature.value), { code: 'listing_too_large', message: error.message });
    assert.deepEqual([error.code, error.details], ['listing_too_large', { unsignedBytes: signedBytes - 225, signedBytes, limitBytes: MAX_STORAGE_ARTIFACT_BYTES }]);
    assert.equal(error.message, `the signed Listing would be ${signedBytes} bytes (${signedBytes - 225} without its signature), over the 16384 bytes one storage CREATE carries; shorten its text, or publish the `
      + 'long text elsewhere and name it in offering.extendedDescriptionUrl with offering.extendedDescriptionHash; a Listing of this size is not signed, stored or sent');
  });
}

test('a wallet is never asked for a value that is not a Listing draft', () => {
  for (const draft of [{ ...listingDraft(), listingVersion: 0 }, { ...signDraft(listingDraft()), listingVersion: 0 }, null]) {
    const { error, asked } = signThroughWallet(draft);
    assert.deepEqual([error.message, asked], ['the pinned SDK rejected this listing draft', 0]);
  }
});

test('a Listing with a signature is refused before asking the wallet', () => {
  const draft = draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES), listing = signDraft(draft);
  for (const input of [listing, { ...draft, signature: { value: 'A'.repeat(MAX_STORAGE_ARTIFACT_BYTES) } }]) {
    const { error, asked } = signThroughWallet(input);
    assert.equal(asked, 0);
    assert.equal(error.message, 'the listing draft cannot be signed (SIGNING-RECORD-INVALID)');
  }
});

test('a draft without a canonical form keeps the refusal of its hash, and the wallet is never asked', () => {
  const draft = listingDraft({ description: 'TEST \ud800' }), { error, asked } = signThroughWallet(draft);
  assert.deepEqual([error.code, asked], ['canonical.json_unstable', 0]);
  assert.throws(() => contentHash(draft), { code: error.code, message: error.message });
});

test('buildListingDraft builds a Listing of exactly the storage limit once signed and refuses one byte more', async () => {
  const { seller: { identity }, validity: { notBefore } } = listingDraft();
  const build = (category) => buildListingDraft({ identityBundle: identity, displayName: 'TEST seller', publicEndpoint: 'https://seller.example.invalid', listingId: 'TEST-size', listingVersion: 1,
    title: 'TEST title', description: 'TEST description', category, tags: ['test'], priceDem: '1', notBefore });
  const padding = MAX_STORAGE_ARTIFACT_BYTES - await signedListingBytes(build('test.a')) + 1;
  assert.equal(await signedListingBytes(build(`test.${'a'.repeat(padding)}`)), MAX_STORAGE_ARTIFACT_BYTES);
  for (const more of [1, 300]) assert.throws(() => build(`test.${'a'.repeat(padding + more)}`), { code: 'listing_too_large' });
});

test('an oversized draft that is not a Listing draft keeps the publication\'s own refusal', async () => {
  const draft = { ...draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES + 1), listingVersion: 0 }, publisher = countingPublisher(storingAnchor().anchor);
  await assert.doesNotReject(assertListingFitsStorage(draft));
  await assert.rejects(publisher.publish(draft), /listingVersion must be a positive integer/);
  assert.equal(publisher.calls.sign, 0);
});

test('a draft its caller changes during the size check is published as it was given', async () => {
  const draft = listingDraft(), expected = contentHash(draft), store = storingAnchor();
  const pending = countingPublisher(store.anchor).publish(draft);
  draft.offering.category = 'data.changed';
  assert.equal(contentHash((await pending).listing), expected);
});

test('the resume of a retained Listing of exactly the storage limit sends it without a new signature', async () => {
  const listing = signDraft(draftSignedAt(MAX_STORAGE_ARTIFACT_BYTES)), logicalAddress = logicalListingAddress(listing), store = storingAnchor();
  const { receipt } = store.keep(logicalAddress, listing);
  assert.deepEqual(await resumeDevnetDemoListingPublication({ anchor: store.anchor, logicalAddress }), { address: receipt.nativeAddress, txRef: receipt.transactionRef.value });
  assert.deepEqual(store.calls, { publish: 0, resume: 1 });
});

test('listing publish refuses a Listing over the storage limit before it stores its intent, reports both sizes and the limit, refuses the same again, and stores the intent once seller.json is shortened to the limit', async (t) => {
  const { dataDirectory, identity, config } = await sellerDataDirectory(t), node = scriptedNode(null);
  installNodeFetch(t, node);
  // The rail record below never verifies, so the command ends right after it stored its intent, before it opens the seller key.
  const run = (input) => runListingPublish({ ...input, railAuthority: {}, readDeploymentEvidence: () => assert.fail('no deployment evidence is read') });
  const publishWith = async (category) => {
    writeConfig(dataDirectory, { ...config, listing: { ...config.listing, category } });
    const stdout = sink(), stderr = sink();
    const status = await main(['listing', 'publish', '--data-dir', dataDirectory], { stdout, stderr, identity, commands: { 'listing publish': { run } } });
    assert.deepEqual([status, stdout.text], [1, '']);
    return JSON.parse(stderr.text);
  };
  const stored = () => directorySnapshot(dataDirectory).filter(([name]) => name !== 'seller.json');
  const before = stored();
  const refused = await publishWith(`test.${'a'.repeat(MAX_STORAGE_ARTIFACT_BYTES)}`);
  assert.deepEqual(Object.keys(refused), ['code', 'unsignedBytes', 'signedBytes', 'limitBytes']);
  assert.deepEqual([refused.code, refused.limitBytes], ['listing_too_large', MAX_STORAGE_ARTIFACT_BYTES]);
  const largest = MAX_STORAGE_ARTIFACT_BYTES - (refused.signedBytes - MAX_STORAGE_ARTIFACT_BYTES);
  for (let repeat = 0; repeat < 2; repeat += 1) {
    const { code, signedBytes } = await publishWith(`test.${'a'.repeat(largest + 1)}`);
    assert.deepEqual([code, signedBytes], ['listing_too_large', MAX_STORAGE_ARTIFACT_BYTES + 1]);
  }
  assert.deepEqual(stored(), before, 'no stage, journal, approval or effect history was written');

  assert.deepEqual(await publishWith(`test.${'a'.repeat(largest)}`), { code: 'listing_evidence_invalid' });
  const intent = JSON.parse(readFileSync(join(dataDirectory, 'listing', LISTING_ID, '1-intent.json'), 'utf8'));
  const identityBundle = attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, seller.signBytes(Buffer.from(intent.message)).toString('base64url'));
  const { listingVersion, notBefore, notAfter } = intent;
  assert.equal(canonicalBytes(signDraft(buildListingDraft({ ...intent.terms, identityBundle, listingVersion, notBefore, notAfter }))), MAX_STORAGE_ARTIFACT_BYTES);
});
