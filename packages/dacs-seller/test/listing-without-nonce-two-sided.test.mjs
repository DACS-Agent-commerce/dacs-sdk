// Under the two-sided profile a Listing's identity has no session nonce, and one that has it is refused before any signature.
// The build that speaks that profile is chosen before the SDK is loaded. listing-as-phase-zero.test.mjs has the other build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, contentHash, ed25519Sign, privateKeyFromSeed, sha256Hex, signedBytes } = await import('@kynesyslabs/dacs');
const { commandWorld, fixtureIdentity } = await import('./helpers/listing-publish-command-world.mjs');
const { LISTING_ID, completeConfig, directorySnapshot, signedListing, sink } = await import('./helpers/listing-publish-world.mjs');
const { publishListingStage, readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { resolveServiceReportSize } = await import('../src/cli/service-producer.mjs');
const { LISTING_WITHOUT_NONCE, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage, verifyComponent } = await import('../src/dacs/listing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const NOW = 1_780_000_000_000, VALIDITY_MS = 30 * 24 * 3600_000;
const { address, claim, privateKey } = await fixtureIdentity.deriveWalletIdentity(await fixtureIdentity.generateWalletMnemonic());
const key = privateKeyFromSeed(privateKey.slice(0, 32)), signer = { address, claim, signBytes: (bytes) => Buffer.from(ed25519Sign(bytes, key)) };
const REFUSED = { code: 'listing_identity_session_nonce', message: 'A Listing\'s identity must not carry a session nonce.' };

test('an identity presentation carries a session nonce exactly as issued, and has no such field without one', () => {
  assert.equal(LISTING_WITHOUT_NONCE, true);
  const issued = '0123456789abcdef'.repeat(4), session = buildUnsignedIdentityBundle({ address, presentedAt: NOW, sessionNonce: issued });
  const expected = { bundleVersion: '1', presentedBy: claim, presentedAt: NOW, claims: [{ ref: claim }] };
  assert.equal(canonicalize(session.bundle), canonicalize({ ...expected, sessionNonce: issued }));
  assert.equal(canonicalize(buildUnsignedIdentityBundle({ address, presentedAt: NOW, sessionSeed: 'TEST seed' }).bundle), canonicalize(expected));
});

for (const [label, sessionNonce] of [['a nonce', 'ab'.repeat(32)], ['an empty text', ''], ['128 characters', 'a'.repeat(128)]]) {
  test(`a Listing's identity must not carry a session nonce: with ${label}, the draft, its signing message and its signature are each refused`, () => {
    const draft = fixtureListing(signer, { now: NOW });
    delete draft.signature;
    draft.seller.identity.sessionNonce = sessionNonce;
    const terms = { identityBundle: draft.seller.identity, displayName: 'TEST seller', publicEndpoint: 'https://seller.example/dacs', listingId: 'TEST-listing', listingVersion: 1,
      title: 'TEST report', description: 'TEST description', category: 'data.test', tags: ['test'], priceDem: '1', notBefore: NOW };
    const signature = '0x' + signer.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('hex'), category = 'x'.repeat(16_385);
    const oversized = { ...draft, offering: { ...draft.offering, category } };
    assert.throws(() => buildListingDraft(terms), REFUSED, 'the draft');
    assert.throws(() => listingSigningMessage(draft), REFUSED, 'the signing message');
    assert.throws(() => attachListingSignature(draft, signature), REFUSED, 'the signature');
    assert.throws(() => buildListingDraft({ ...terms, category }), REFUSED);
    assert.throws(() => listingSigningMessage(oversized), REFUSED);
    assert.throws(() => attachListingSignature(oversized, signature), REFUSED);
  });
}

test('the command publishes a Listing whose identity has no session nonce, with a presentation that verifies for the seller', async (t) => {
  const w = await commandWorld(t);
  await w.run();
  const { listing } = (await readListingPublication(w.dataDirectory, LISTING_ID)).at(-1), { presentation, ...unsigned } = listing.seller.identity;
  const sent = JSON.stringify(w.node.broadcasts);
  assert.ok(sent.includes(listing.signature.value), 'the node was sent this Listing');
  assert.equal(sent.includes('sessionNonce'), false, 'the Listing the node was sent has no session nonce');
  assert.deepEqual(Object.keys(unsigned).sort(), ['bundleVersion', 'claims', 'presentedAt', 'presentedBy']);
  assert.equal(verifyComponent({ signedBytes: signedBytes('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(unsigned))),
    signature: { algorithm: 'ed25519', signer: w.claim, value: presentation.signatures[0].signature } }), true);
});

test('an unfinished attempt whose identity has a session nonce is kept and refused after each of its four stages, with nothing signed, asked, sent or written', async (t) => {
  const effectsOf = (w) => ({ ...w.keySignatures, creates: w.signatures.length, confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length });
  for (let last = 1; last <= 4; last += 1) {
    const w = await commandWorld(t), presentedAt = Date.now(), notBefore = presentedAt - 60_000;
    const built = signedListing(w.config, { signer, presentedAt, notBefore, notAfter: notBefore + VALIDITY_MS, sessionNonce: 'ab'.repeat(32) });
    const stages = [built.intent, { presentationSignature: built.presentationSignature }, { draft: built.draft }, { signature: built.signature }];
    for (const [index, fields] of stages.slice(0, last).entries()) await publishListingStage(w.dataDirectory, LISTING_ID, index + 1, fields);
    const before = directorySnapshot(w.dataDirectory), signed = effectsOf(w), stdout = sink();
    await assert.rejects(runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity: fixtureIdentity }), REFUSED, `stage ${last}`);
    assert.equal(stdout.text, '');
    assert.deepEqual(effectsOf(w), signed, `stage ${last}: nothing signed or sent`);
    assert.deepEqual(w.asked, [], `stage ${last}: the operator was not asked`);
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, `stage ${last}: the attempt is kept unchanged`);
  }
});

test('the report of a new Listing is sized without the session nonce', async (t) => {
  const w = await commandWorld(t), modulePath = join(w.dataDirectory, 'identity.mjs'), sessionNonce = 'ab'.repeat(32);
  writeFileSync(modulePath, 'export default ({ listing }) => JSON.stringify(listing.seller.identity);\n');
  const config = { ...completeConfig('/x'), service: { kind: 'text-module', modulePath } };
  const sizeWithout = await resolveServiceReportSize(config, claim, 1), size = await resolveServiceReportSize(config, claim, 1, { identity: { sessionNonce } });
  assert.equal(size - sizeWithout, JSON.stringify(`"sessionNonce":"${sessionNonce}",`).length - 2, 'the escaped member');
});
