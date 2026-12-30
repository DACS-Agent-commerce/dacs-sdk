import assert from 'node:assert/strict';
import { register } from 'node:module';
import { contentHash, listingAddress } from '@kynesyslabs/dacs';
import { buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize } from '../../src/dacs/listing.mjs';
import { publishListingStage, readListingPublication } from '../../src/cli/listing-publication-record.mjs';
import { unexpected } from './listing-restart-stubs.mjs';

const [, , dataDirectory, mode, number] = process.argv;
const stage = Number(number);
const listingId = 'example', presentedAt = 1_800_000_000_000;
const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: '0x' + 'ab'.repeat(32), presentedAt });
const claim = bundle.presentedBy;
const terms = { seller: claim, displayName: 'Seller', publicEndpoint: 'https://seller.example.invalid', listingId, priceDem: '1',
  category: 'data.market', deadlineSecAfterCommit: 3600, description: 'Daily prices', tags: ['market'], title: 'Market data' };
const dates = { listingVersion: 1, notBefore: presentedAt, notAfter: presentedAt + 3600000 };
const draft = buildListingDraft({ ...terms, ...dates, identityBundle: identityBundleAtSignedSize(bundle) });
const value = Buffer.alloc(64).toString('base64url');
const signature = { algorithm: 'ed25519', signer: claim, value };

if (mode === 'save') {
  const listing = { ...draft, signature };
  const category = 'data.' + 'x'.repeat(17_000);
  const fields = {
    1: { ...dates, terms: { ...terms, category }, presentedAt, unsignedIdentityBundle: bundle, bundleHash, message },
    2: { presentationSignature: value },
    3: { draft: { ...draft, offering: { ...draft.offering, category } } },
    4: { signature },
    5: { origin: 'adopted', listing, logicalAddress: listingAddress(claim, listingId, 1), listingVersion: 1, signedProjection: {},
      contentHash: contentHash(listing), observedAt: presentedAt, reference: { nativeAddress: 'fixture', transactionRef: { value: 'a'.repeat(64) } } },
  };
  await publishListingStage(dataDirectory, listingId, stage, fields[stage]);
  process.kill(process.pid, 'SIGKILL');
}

register('./listing-restart-stubs.mjs', import.meta.url);
const { runListingPublish } = await import('../../src/cli/listing-publish.mjs');
const before = await readListingPublication(dataDirectory, listingId);
assert.deepEqual(before.map((record) => record.stage), stage === 5 ? [5] : [1, 2, 3, 4].slice(0, stage));
let output = '';
const run = () => runListingPublish({ dataDirectory, stdout: { write(text) { output += text; } }, identity: { claim },
  fetchImpl: unexpected, authorize: unexpected, historyScanner: unexpected, readDeploymentEvidence: unexpected });
if (stage === 5) {
  await assert.rejects(run, { code: 'listing_publication_unconfirmed', detail: 'listing-invalid' });
  assert.equal(output, '');
} else {
  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'listing_too_large');
    assert.equal(error.details.hint, 'publish-with-new-listing-id');
    assert.equal(output, error.message + '\n');
    assert.match(output, /over the 16384 bytes.*Shorten its text and set a new listingId/);
    if (stage === 4) {
      assert.match(output, /Its signature is saved locally\. This run will not sign it or send a storage CREATE again\./);
      assert.doesNotMatch(output, /not signed|not sent|nothing was/);
    }
    return true;
  });
}
assert.deepEqual(await readListingPublication(dataDirectory, listingId), before);
process.stdout.write(output);
