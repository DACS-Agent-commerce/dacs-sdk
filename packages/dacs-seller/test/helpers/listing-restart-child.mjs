import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { register } from 'node:module';
import { contentHash, listingAddress } from '@kynesyslabs/dacs';
import { attachIdentityPresentation, buildListingDraft, buildUnsignedIdentityBundle, storedListingMessage } from '../../src/dacs/listing.mjs';
import { publishListingStage, readListingPublication } from '../../src/cli/listing-publication-record.mjs';
import { unexpected } from './listing-restart-stubs.mjs';

const [, , dataDirectory, mode, number] = process.argv;
const stage = Number(number);
const listingId = 'example', presentedAt = 1_800_000_000_000;
// A throwaway test key from a constant seed: every process of this test must be the same seller.
const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' });
const signText = (text) => sign(null, Buffer.from(text), key).toString('base64url');
const address = '0x' + createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address, presentedAt });
const claim = bundle.presentedBy;
const terms = { seller: claim, displayName: 'Seller', publicEndpoint: 'https://seller.example.invalid', listingId, priceDem: '1',
  category: 'data.market', deadlineSecAfterCommit: 3600, description: 'Daily prices', tags: ['market'], title: 'Market data' };
const dates = { listingVersion: 1, notBefore: presentedAt, notAfter: presentedAt + 3600000 };
const presentationSignature = signText(message);
const draft = buildListingDraft({ ...terms, ...dates, identityBundle: attachIdentityPresentation({ bundle, bundleHash }, presentationSignature) });

if (mode === 'save') {
  // Stage 5 keeps a Listing signature that does not verify: its readback must refuse the Listing as invalid.
  const listing = { ...draft, signature: { algorithm: 'ed25519', signer: claim, value: Buffer.alloc(64).toString('base64url') } };
  const category = 'data.' + 'x'.repeat(17_000);
  const largeDraft = { ...draft, offering: { ...draft.offering, category } };
  const fields = {
    1: { ...dates, terms: { ...terms, category }, presentedAt, unsignedIdentityBundle: bundle, bundleHash, message },
    2: { presentationSignature },
    3: { draft: largeDraft },
    4: { signature: { algorithm: 'ed25519', signer: claim, value: signText(storedListingMessage(largeDraft)) } },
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
