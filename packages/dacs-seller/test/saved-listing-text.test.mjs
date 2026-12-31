// A Listing publication whose text has more than thirty combining marks in a row: once `listing publish` has stored a stage of it, the
// next run finishes it with the stored signatures; a new one is refused before anything is stored. Real stage files, effect history,
// signers and publisher; the anchor and the seller key's holder are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, isListing } from '@kynesyslabs/dacs';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { listingTermsFromConfig, listingTermsFromListing } from '../src/cli/config.mjs';
import { publishListingStage, readListingPublication } from '../src/cli/listing-publication-record.mjs';
import { resolveServiceReportSize } from '../src/cli/service-producer.mjs';
import { attachIdentityPresentation, attachListingSignature, buildUnsignedIdentityBundle, rebuildListingDraft, storedListingMessage } from '../src/dacs/listing.mjs';
import { createDevnetDemoListingPublisher } from '../src/devnet-demo/listing.mjs';
import { testEffectBoundary, testRunCreate } from './helpers/agent-signing.mjs';
import { completeConfig, LISTING_ID } from './helpers/listing-publish-world.mjs';
import { localAnchor, signAnchorWrite, verifyFixtureReceipt } from './helpers/local-anchor-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { NOW, seller } from './helpers/protocol-fixture.mjs';

const { publishIntent, publishStoredStages } = await privateModule(new URL('../src/cli/listing-publish.mjs', import.meta.url), ['publishIntent', 'publishStoredStages']);
const { signStoredPresentation, storedListingSigner } = await privateModule(new URL('../src/cli/listing-publish-effects.mjs', import.meta.url),
  ['signStoredPresentation', 'storedListingSigner']);

const refused = { code: 'canonical.combining_mark_limit' };
// `count` marks in a row after canonical decomposition.
const marks = (count) => `TEST e\u0301${'\u0315'.repeat(count - 1)}`;
const railAuthority = () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
  inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] });
const signed = (message) => seller.signBytes(Buffer.from(message)).toString('base64url');

// A seller data directory whose Listing title has `count` marks. `calls` counts the key's signatures by message and the anchor's writes.
function sellerWorld(t, count) {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'TEST-saved-listing-'));
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  const complete = completeConfig(dataDirectory), config = { ...complete, listing: { ...complete.listing, title: marks(count) } };
  const calls = { presentation: 0, listing: 0, publish: 0 };
  const key = { claim: seller.claim, sign: async (bytes) => {
    calls[Buffer.from(bytes).toString('utf8').startsWith('dacs-listing:') ? 'listing' : 'presentation'] += 1;
    return seller.signBytes(bytes);
  } };
  return { dataDirectory, config, claim: seller.claim, key, calls, chain: localAnchor({ now: () => NOW }) };
}

// The effects of one run over `w`, as openListingPublication gives them to the command. Without `answered` the anchor writes nothing.
function openEffects(w, { answered = true, stopped } = {}) {
  const { dataDirectory, key, chain } = w, network = rememberNetwork();
  const { runCreate } = testRunCreate({ effectBoundary: testEffectBoundary({ dataDirectory, stopped }).effectBoundary });
  const anchor = {
    async publish({ logicalAddress, artifact }) {
      w.calls.publish += 1;
      if (!answered) return { status: 'indeterminate', reason: 'TEST no answer' };
      const writerSignature = signAnchorWrite(seller.signBytes, logicalAddress, contentHash(artifact));
      return { status: 'present', artifact, receipt: await chain.write({ logicalAddress, artifact, writer: seller.claim, writerSignature }) };
    },
    read: ({ logicalAddress }) => chain.read(logicalAddress),
    verifyReceipt: async ({ receipt, logicalAddress, artifact, writer }) => verifyFixtureReceipt({ receipt, logicalAddress, hash: contentHash(artifact), expectedWriter: writer }),
  };
  const publisher = createDevnetDemoListingPublisher({ anchor, runCreate, loadRailResolution: railAuthority, scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
    sign: storedListingSigner({ dataDirectory, listingId: LISTING_ID, key, network }) });
  return { publisher, readCreateHistory: async () => ({ signed: null, records: [], submission: null }),
    signPresentation: (intent) => signStoredPresentation({ runCreate, dataDirectory, listingId: LISTING_ID, key, intent, currentAuthorization: () => true, network }) };
}

// Stores the first `stages` stages of `w`'s Listing, as a run stopped after them leaves them. Returns the draft and the signed Listing.
async function storeStages(w, stages) {
  const notBefore = NOW - 60_000, notAfter = NOW + 24 * 3600_000, terms = listingTermsFromConfig(w.config, w.claim, 1);
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: NOW, sessionSeed: 'TEST' });
  const presentationSignature = signed(message), identityBundle = attachIdentityPresentation({ bundle, bundleHash }, presentationSignature);
  const draft = rebuildListingDraft({ ...terms, identityBundle, listingVersion: 1, notBefore, notAfter });
  const listing = attachListingSignature(draft, signed(storedListingMessage(draft)));
  const fields = [{ listingVersion: 1, terms, presentedAt: NOW, notBefore, notAfter, unsignedIdentityBundle: bundle, bundleHash, message },
    { presentationSignature }, { draft }, { signature: listing.signature }];
  for (let stage = 1; stage <= stages; stage += 1) await publishListingStage(w.dataDirectory, LISTING_ID, stage, fields[stage - 1]);
  return { draft, listing };
}

for (const [stages, signatures] of [[1, { presentation: 1, listing: 1 }], [2, { presentation: 0, listing: 1 }], [3, { presentation: 0, listing: 1 }], [4, { presentation: 0, listing: 0 }]]) {
  test(`a Listing with thirty-one marks and ${stages} stored stages is published with the signatures it still misses`, async (t) => {
    const w = sellerWorld(t, 31), { listing } = await storeStages(w, stages);
    const published = await publishStoredStages(w, openEffects(w));
    assert.equal(isListing(published.listing), true);
    assert.equal(contentHash(published.listing), contentHash(listing));
    assert.deepEqual(w.calls, { ...signatures, publish: 1 });
  });
}

test('a rerun after an unanswered write publishes the same signed Listing without another signature', async (t) => {
  const w = sellerWorld(t, 31);
  await storeStages(w, 3);
  await assert.rejects(publishStoredStages(w, openEffects(w, { answered: false })), { code: 'listing_publication_unresolved' });
  assert.deepEqual(w.calls, { presentation: 0, listing: 1, publish: 1 });
  const { listing } = await publishStoredStages(w, openEffects(w)), stored = await readListingPublication(w.dataDirectory, LISTING_ID);
  assert.deepEqual(listing.signature, stored.at(-1).signature);
  assert.deepEqual(w.calls, { presentation: 0, listing: 1, publish: 2 });
});

test('the publisher signs a Listing over the limit only when it is the stored draft', async (t) => {
  const w = sellerWorld(t, 31), { draft } = await storeStages(w, 3), { publisher } = openEffects(w);
  const other = { ...draft, offering: { ...draft.offering, title: marks(32) } };
  for (const input of [[draft], [other, draft]]) await assert.rejects(publisher(...input), refused);
  assert.deepEqual(w.calls, { presentation: 0, listing: 0, publish: 0 });
});

test('a new Listing is stored at thirty marks and refused at thirty-one before anything is stored', async (t) => {
  for (const [count, stages] of [[30, 1], [31, 0]]) {
    const w = sellerWorld(t, count), store = publishIntent(w, listingTermsFromConfig(w.config, w.claim, 1), 1);
    await (stages === 1 ? store : assert.rejects(store, refused));
    assert.equal((await readListingPublication(w.dataDirectory, LISTING_ID)).length, stages);
    assert.deepEqual(w.calls, { presentation: 0, listing: 0, publish: 0 });
  }
});

test('the terms and the report size of a published Listing are worked out whatever its text', async (t) => {
  const w = sellerWorld(t, 31), { listing } = await storeStages(w, 0);
  assert.deepEqual(listingTermsFromListing(listing), listingTermsFromConfig(w.config, w.claim, 1));
  const modulePath = join(w.dataDirectory, 'TEST-text.mjs');
  writeFileSync(modulePath, 'export default () => "TEST response";\n');
  const size = await resolveServiceReportSize(w.config, w.claim, 1);
  assert.equal(await resolveServiceReportSize({ ...w.config, service: { kind: 'text-module', modulePath } }, w.claim, 1), size);
});

test('the publisher checks a new title before sizing and reuses an existing Listing signature', async t => {
  const w = sellerWorld(t, 31), { draft } = await storeStages(w, 3);
  const { publisher } = openEffects(w);
  const normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(publisher(draft), refused);
  assert.equal(normalize.mock.calls.some(call => String(call.this) === draft.offering.title), false);
  normalize.mock.restore();
  await assert.rejects(openEffects(w, { answered: false }).publisher(draft, draft), {
    name: 'SubstrateError', message: 'Listing publication was indeterminate', cause: new Error('TEST no answer'),
  });
  const repeated = await openEffects(w).publisher(draft);
  assert.equal(contentHash(repeated.listing), contentHash(draft));
  assert.deepEqual(w.calls, { presentation: 0, listing: 1, publish: 2 });
});

test('a local draft needs its stored spelling or the canonical copy for a new signature', async t => {
  const w = sellerWorld(t, 31), { draft } = await storeStages(w, 3);
  const saved = structuredClone(draft);
  saved.offering.title = draft.offering.title.normalize('NFC');
  assert.notEqual(saved.offering.title, draft.offering.title);
  await assert.rejects(openEffects(w).publisher(draft, saved), refused);
  assert.deepEqual(w.calls, { presentation: 0, listing: 0, publish: 0 });
});

test('the retained signature lookup observes a stop before signing or publishing', async t => {
  const w = sellerWorld(t, 31), { draft } = await storeStages(w, 0);
  const { publisher } = openEffects(w, { stopped: () => true });
  await assert.rejects(publisher(draft), { code: 'seller_stopped' });
  assert.deepEqual(w.calls, { presentation: 0, listing: 0, publish: 0 });
});

test('resuming a draft that changed the saved terms asks for no signature or publication', async t => {
  const w = sellerWorld(t, 30), { draft } = await storeStages(w, 2);
  const changed = structuredClone(draft);
  changed.offering.title = 'Changed title';
  await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft: changed });
  await assert.rejects(publishStoredStages(w, openEffects(w)), { code: 'listing_records_disagree' });
  assert.deepEqual(w.calls, { presentation: 0, listing: 0, publish: 0 });
});
