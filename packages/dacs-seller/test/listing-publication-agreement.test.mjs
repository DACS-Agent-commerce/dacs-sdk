import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishListingStage, readListingPublication } from '../src/cli/listing-publication-record.mjs';
import { completeConfig, LISTING_ID, signedListing } from './helpers/listing-publish-world.mjs';

function publication(t) {
  const directory = mkdtempSync(join(tmpdir(), 'seller-listing-stages-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const built = signedListing(completeConfig(directory));
  return {
    ...built,
    save: (stage, fields) => publishListingStage(directory, LISTING_ID, stage, fields),
    read: () => readListingPublication(directory, LISTING_ID),
  };
}

test('consistent unfinished stages can resume at each step', async t => {
  const { intent, presentationSignature, draft, signature, save, read } = publication(t);
  let stage = 0;
  for (const fields of [intent, { presentationSignature }, { draft }, { signature }]) {
    await save(++stage, fields);
    assert.equal((await read()).length, stage);
  }
});

for (const field of ['seller', 'listingId']) {
  test('the saved intent must name the same ' + field, async t => {
    const { intent, save, read } = publication(t);
    intent.terms[field] += '-other';
    await save(1, intent);
    await assert.rejects(read(), { code: 'listing_records_disagree' });
  });
}

test('a presentation from another intent cannot supply stage two', async t => {
  const { intent, save, read } = publication(t);
  const { presentationSignature } = signedListing(completeConfig('.'), { presentedAt: intent.presentedAt - 1 });
  await save(1, intent);
  await save(2, { presentationSignature });
  await assert.rejects(read(), { code: 'listing_records_disagree' });
});

for (const [name, change] of [
  ['version', draft => { draft.listingVersion += 1; }],
  ['title', draft => { draft.offering.title = 'Another service'; }],
  ['validity', draft => { draft.validity.notAfter -= 1; }],
]) {
  test('publication refuses a valid saved draft with a different ' + name + ' before stage four', async t => {
    const { intent, presentationSignature, draft, save, read } = publication(t);
    await save(1, intent);
    await save(2, { presentationSignature });
    const copy = structuredClone(draft);
    change(copy);
    await save(3, { draft: copy });
    await assert.rejects(read(), { code: 'listing_records_disagree' });
  });
}
