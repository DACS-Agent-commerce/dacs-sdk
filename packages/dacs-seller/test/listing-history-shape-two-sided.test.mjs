// An oversized earlier Listing keeps its version slot in the two-sided build only. The released build refuses the same history, as Phase 0 does
// (test/agent/publishListing.test.ts). The other cases of this history are in listing-history-shape.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
// The two-sided build is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, listingAddress, logicalToStorageProgramName, publishListingCore } = await import('@kynesyslabs/dacs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const claim = 'did:demos:agent:' + 'ab'.repeat(32);
const { signature, ...draft } = fixtureListing({ claim, signBytes: () => Buffer.alloc(64) }, { now: 1_800_000_000_000 });
const over = { ...draft, extension: 'x'.repeat(16_385 - Buffer.byteLength(canonicalize({ ...draft, extension: '' }))) };
const first = { ...over, signature };
const second = { ...draft, listingVersion: 2 };
const damaged = { ...over, terms: { ...over.terms, jurisdictions: ['bad'] } };
const address = (version) => listingAddress(claim, draft.listingId, version);
const anchor = (version, value) => ({ address: 'storage-' + version, programName: logicalToStorageProgramName(address(version)), value });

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
