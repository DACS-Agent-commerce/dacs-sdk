import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, storAddress } from '@kynesyslabs/dacs';
import { privateDirectory } from './helpers/approval-channel-world.mjs';
import { publishListingStage } from '../src/cli/listing-publication-record.mjs';
import { completeConfig, signedListing, publishedCreate, writeConfig } from './helpers/listing-publish-world.mjs';
import { parseSellerConfig, readBoundSellerConfig } from '../src/cli/config.mjs';
import { assertTp1ListingTerms } from '../src/cli/listing-publish.mjs';

for (const seconds of [1, 60, 61]) {
  const config = completeConfig('/TEST-seller');
  config.listing.deadlineSecAfterCommit = seconds;
  for (const [label, check] of [
    ['seller.json', () => parseSellerConfig(Buffer.from(JSON.stringify(config)))],
    ['Listing publication', () => assertTp1ListingTerms({ ...config.listing, publicEndpoint: config.publicOrigin })],
  ]) test(`${label} checks the commitment window at ${seconds} s`, () => {
    if (seconds === 61) assert.doesNotThrow(check);
    else assert.throws(check, { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit', message: /at least 61 seconds/ });
  });
}

test('reading a short deadline from disk requires the matching published Listing', async t => {
  const dir = privateDirectory(t), config = completeConfig(dir);
  config.listing.deadlineSecAfterCommit = 60;
  writeConfig(dir, config);
  await assert.rejects(readBoundSellerConfig(dir), { message: /at least 61 seconds/ });
  const { listing } = signedListing(config), { logicalAddress, projection } = publishedCreate(listing);
  await publishListingStage(dir, listing.listingId, 5, {
    origin: 'adopted', listing, logicalAddress, listingVersion: listing.listingVersion, contentHash: contentHash(listing),
    reference: { nativeAddress: storAddress(logicalAddress), transactionRef: { value: projection.hash } },
    signedProjection: projection, observedAt: listing.validity.notBefore,
  });
  assert.equal((await readBoundSellerConfig(dir)).listing.deadlineSecAfterCommit, 60);
  config.listing.deadlineSecAfterCommit = 59;
  writeConfig(dir, config);
  await assert.rejects(readBoundSellerConfig(dir), { message: /at least 61 seconds/ });
});
