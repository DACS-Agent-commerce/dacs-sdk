// An ordinary stored Listing attempt that is too large for one storage CREATE keeps the answer of Phase 0. The two-sided
// answer to the same attempt is in cli-listing-publish-stages-two-sided.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandWorld, storeIntent } from './helpers/listing-publish-command-world.mjs';

const { LISTING_ID, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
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
