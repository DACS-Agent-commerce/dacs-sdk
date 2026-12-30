import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, listingAddress, logicalToStorageProgramName, publishListingCore, readListingArtifact } from '@kynesyslabs/dacs';
import { scanListingHistory } from '../src/cli/listing-history-scan.mjs';
import { validateListingStageRecord } from '../src/cli/listing-publication-record.mjs';
import { isOversizedListingDraft, listingSigningMessage } from '../src/dacs/listing.mjs';
import { authenticatedListingReadback } from '../src/devnet-demo/listing.mjs';
import { fixtureListing } from './fixtures/listings.mjs';

const owner = '0x' + 'ab'.repeat(32);
const claim = 'did:demos:agent:' + owner.slice(2);
const { signature, ...draft } = fixtureListing({ claim, signBytes: () => Buffer.alloc(64) }, { now: 1_800_000_000_000 });
const { listingId } = draft;
const over = { ...draft, extension: 'x'.repeat(16_385 - Buffer.byteLength(canonicalize({ ...draft, extension: '' }))) };
const first = { ...over, signature };
const second = { ...draft, listingVersion: 2 };
const damaged = { ...over, terms: { ...over.terms, jurisdictions: ['bad'] } };
const address = (version) => listingAddress(claim, listingId, version);
const anchor = (version, value) => ({ address: 'storage-' + version, programName: logicalToStorageProgramName(address(version)), value });
const scan = (anchors) => scanListingHistory({ claim, owner, listingId, scanOwnedListings: async () => ({ status: 'ok', anchors }) });

test('a saved draft must have all the Listing fields even when it exceeds storage', () => {
  const stage = (value) => validateListingStageRecord({ format: 'dacs-seller-listing-stage/v1', listingId, stage: 3, draft: value });
  assert.equal(isOversizedListingDraft(over), true);
  assert.equal(stage(over).draft, over);
  for (const value of [damaged, first, { seller: draft.seller, extension: 'x'.repeat(17_000) }]) {
    assert.equal(isOversizedListingDraft(value), false);
    assert.throws(() => stage(value), /stage 3 holds invalid values/);
  }
  assert.throws(() => listingSigningMessage(damaged), /rejected this listing draft/);
  assert.throws(() => listingSigningMessage(over), { code: 'listing_too_large' });
});

test('history counts a whole oversized body and leaves validity to signed readback', async () => {
  const one = anchor(1, first), two = anchor(2, { ...second, signature });
  assert.deepEqual(await scan([one]), { size: 1, highest: { listing: first, logicalAddress: address(1) } });
  assert.deepEqual(await scan([two, one]), { size: 2, highest: { listing: two.value, logicalAddress: address(2) } });
  assert.equal(readListingArtifact(first), null);
  await assert.rejects(authenticatedListingReadback({ listing: first, logicalAddress: address(1) }), { detail: 'listing-invalid' });
  for (const history of [[one, one], [two], [anchor(1, damaged)], [anchor(1, { ...first, listingVersion: 2 })]]) {
    await assert.rejects(scan(history), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
  }
});

test('the publisher can fill the next slot and cannot write the oversized predecessor', async () => {
  let signs = 0;
  const writes = [], history = [anchor(1, first)];
  const deps = {
    sign: () => { signs++; return Buffer.alloc(64); },
    scanOwnAnchorsByNamePrefix: async () => ({ status: 'ok', anchors: history }),
    resolvePayloadVerificationCapability: () => ({ disposition: 'not-applicable' }),
    loadRailResolution: () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
      inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] }),
    writeArtifact: async (logicalAddress, value) => {
      // A write-once slot: a repeat of the same content writes nothing.
      const slot = history.find(({ programName }) => programName === logicalToStorageProgramName(logicalAddress));
      if (slot) { assert.deepEqual(slot.value, value); return { address: 'storage-2' }; }
      writes.push(logicalAddress);
      history.push(anchor(value.listingVersion, structuredClone(value)));
      return { address: 'storage-2' };
    },
  };
  const unreadable = /not a readable signed Listing/;
  for (const value of [{ ...damaged, signature }, { ...first, signature: null }, { ...first, signature: { ...signature, value: 'A'.repeat(88) } }]) {
    history[0] = anchor(1, value);
    await assert.rejects(publishListingCore(second, deps), unreadable);
  }
  history[0] = anchor(1, first);
  await assert.rejects(publishListingCore(draft, deps), unreadable);
  await assert.rejects(publishListingCore({ ...draft, listingVersion: 3 }, deps), /expected 2, got 3/);
  assert.deepEqual([signs, writes], [0, []]);
  assert.equal((await publishListingCore(second, deps)).logicalAddress, address(2));
  await assert.rejects(publishListingCore(draft, deps), unreadable);
  assert.equal((await publishListingCore(second, deps)).logicalAddress, address(2));
  assert.deepEqual([signs, writes], [2, [address(2)]]);
});
