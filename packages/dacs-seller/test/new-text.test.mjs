import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { parseSellerConfig } from '../src/cli/config.mjs';
import { buildListingDraft, listingSigningMessage, rebuildListingDraft, storedListingMessage } from '../src/dacs/listing.mjs';
import { createDevnetPurchasedReportProducer, isDevnetPurchasedReport, purchasedReportSize } from '../src/devnet-demo/deliverable.mjs';
import { completeConfig } from './helpers/listing-publish-world.mjs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';

const marks = n => '\u0315'.repeat(n);
const refused = { code: 'canonical.combining_mark_limit' };
const producer = 'did:demos:agent:' + 'a'.repeat(64);
const listing = { listingId: 'item', listingVersion: 1, offering: { title: 'Title' } };
const agreement = { jobId: '0'.repeat(26), listingRef: { listingId: 'item', version: 1, contentHash: contentHash(listing) } };
const deliver = text => createDevnetPurchasedReportProducer({ producer, produce: () => text })({ listing, agreement, settlementId: 'settled' });

test('operator settings and restored Listing helpers accept more than thirty marks while new Listing drafts refuse them', () => {
  const config = completeConfig('/TEST-seller');
  const read = () => parseSellerConfig(Buffer.from(JSON.stringify(config).replaceAll('\u0315', '\\u0315')));
  config.service.text = marks(30);
  assert.equal(read().service.text, marks(30));
  config.service.text += marks(1);
  assert.equal(read().service.text, marks(31));
  config.listing.title = marks(31);
  config.service.text = 'Text';
  assert.equal(read().listing.title, marks(31));
  assert.equal(purchasedReportSize({ listingId: 'item', title: marks(31) }, 1, marks(31)) > 0, true);
  assert.throws(() => buildListingDraft({ description: marks(31) }), refused);
  assert.equal(rebuildListingDraft({ description: marks(31), tags: [], identityBundle: fixtureIdentityBundle({ claim: producer, signBytes: () => Buffer.alloc(64) }, 0), listingId: 'item', listingVersion: 1, displayName: 'd', publicEndpoint: 'https://s.invalid', title: marks(31), category: 'cat', priceDem: '1', deadlineSecAfterCommit: 60, notBefore: 0, notAfter: 1000 }).offering.description, marks(31));
  storedListingMessage({ offering: { description: marks(31) } });
  listingSigningMessage({ offering: { description: marks(30) } });
  assert.throws(() => listingSigningMessage({ offering: { description: marks(31) } }), refused);
});

test('a producer delivers reports with more than thirty marks and retained reports keep their bytes', () => {
  const report = deliver(marks(30));
  assert.equal(report.content.text, marks(30));
  const longReport = deliver(marks(31));
  assert.equal(longReport.content.text, marks(31));
  const saved = { ...report, content: { ...report.content, text: marks(31) } };
  assert.equal(isDevnetPurchasedReport(saved), true);
  assert.equal(saved.content.text, marks(31));
});

