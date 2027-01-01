// An ordinary stored Listing attempt that is too large for one storage CREATE keeps the answer of Phase 0. The two-sided
// answer to the same attempt is in cli-listing-publish-stages-two-sided.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandWorld, storeIntent } from './helpers/listing-publish-command-world.mjs';

const { LISTING_ID, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { SMALL_CATEGORY, effectsOf, publishAttempt, sizeListing, stateOf, storeAttempt, unsignedBytes } = await import('./helpers/stored-listing-attempt.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { MAX_STORAGE_ARTIFACT_BYTES } = await import('../src/dacs/wallet-transactions.mjs');

test('a shorter text for a stored oversized ordinary attempt is refused for its terms, with no line about its size', async t => {
  const w = await commandWorld(t, { listing: { category: 'test.a' } });
  w.config.listing.category = `test.${'a'.repeat(MAX_STORAGE_ARTIFACT_BYTES)}`;
  writeConfig(w.dataDirectory, w.config);
  await storeIntent(w);
  writeConfig(w.dataDirectory, { ...w.config, listing: { ...w.config.listing, category: 'test.a' } });
  const stdout = sink();
  await assert.rejects(w.run({ stdout }), { code: 'listing_terms_differ_from_attempt' });
  assert.equal(stdout.text, '');
  assert.deepEqual((await readListingPublication(w.dataDirectory, LISTING_ID)).map(({ stage }) => stage), [1]);
  assert.deepEqual([w.keySignatures.presentation, w.keySignatures.listing, w.signatures.length], [0, 0, 0]);
});

const disagree = { status: 1, stdout: '', report: { code: 'listing_records_disagree' } };
const tooLarge = (bytes) => ({ status: 1, stdout: '',
  report: { code: 'listing_too_large', unsignedBytes: bytes, signedBytes: bytes + 225, limitBytes: MAX_STORAGE_ARTIFACT_BYTES } });
// An ordinary run opens its wallet journal before it reads the size, which changes that file but none of its records.
const withoutJournal = ({ files, ...effects }) => ({ ...effects, files: files.filter(([name]) => name !== 'seller-artifacts.sqlite') });

// The limit counts the signature: up to 16384 unsigned bytes a reader accepts the draft, and from 16385 it does not.
for (const bytes of [MAX_STORAGE_ARTIFACT_BYTES, MAX_STORAGE_ARTIFACT_BYTES + 1]) {
  for (const [label, categoryOf] of [['small', () => SMALL_CATEGORY], ['equally large', (category) => category.replace(/a$/, 'b')]]) {
    test(`stored terms of a ${bytes} byte draft beside another, ${label} stored draft are refused, and nothing is signed or sent`, async t => {
      const w = await commandWorld(t);
      sizeListing(w, bytes);
      const draft = await storeAttempt(w, 3, { category: categoryOf(w.config.listing.category) });
      assert.equal(unsignedBytes(draft) >= bytes, label !== 'small');
      const before = stateOf(w);
      assert.deepEqual([await publishAttempt(w), await publishAttempt(w)], [disagree, disagree]);
      assert.deepEqual(stateOf(w), before);
    });
  }
}

for (const bytes of [16_161, MAX_STORAGE_ARTIFACT_BYTES, MAX_STORAGE_ARTIFACT_BYTES + 1]) {
  for (const last of [3, 4]) {
    test(`a stored draft of ${bytes} bytes that matches its terms, with ${last} stored stages, is refused for its size as in Phase 0`, async t => {
      const w = await commandWorld(t);
      sizeListing(w, bytes);
      assert.equal(unsignedBytes(await storeAttempt(w, last)), bytes);
      const before = withoutJournal(stateOf(w));
      assert.deepEqual([await publishAttempt(w), await publishAttempt(w)], [tooLarge(bytes), tooLarge(bytes)]);
      assert.deepEqual(withoutJournal(stateOf(w)), before);
    });
  }
}

// Phase 0 read such a Listing back instead and answered listing_publication_unconfirmed. Neither signs or sends.
for (const bytes of [MAX_STORAGE_ARTIFACT_BYTES, MAX_STORAGE_ARTIFACT_BYTES + 1]) {
  test(`a draft of ${bytes} bytes stored as published is refused, and nothing is signed or sent`, async t => {
    const w = await commandWorld(t);
    sizeListing(w, bytes);
    await storeAttempt(w, 5);
    const before = stateOf(w);
    assert.deepEqual([await publishAttempt(w), await publishAttempt(w)], [disagree, disagree]);
    assert.deepEqual(stateOf(w), before);
  });
}

for (const last of [2, 3]) {
  test(`an ordinary attempt with ${last} stored stages and its presentation signature as hex text publishes with that signature, as in Phase 0`, async t => {
    const w = await commandWorld(t);
    await storeAttempt(w, last, { hex: true });
    const before = effectsOf(w);
    const answer = await publishAttempt(w), stages = await readListingPublication(w.dataDirectory, LISTING_ID);
    const { presentationSignature } = stages[1], { listing, logicalAddress } = stages[4];
    assert.match(presentationSignature, /^[0-9a-f]{128}$/);
    assert.equal(listing.seller.identity.presentation.signatures[0].signature, Buffer.from(presentationSignature, 'hex').toString('base64url'));
    const published = { status: 0, stdout: `listing: ${logicalAddress}\nversion: 1\n`, report: null };
    assert.deepEqual([answer, await publishAttempt(w)], [published, published]);
    assert.deepEqual(effectsOf(w), { presentation: before.presentation, listing: before.listing + 1, creates: 1, confirms: 1, broadcasts: 1, asked: 1 });
  });
}
