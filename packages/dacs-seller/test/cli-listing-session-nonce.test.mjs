// `dacs-seller listing publish` read-back of a published Listing whose identity carries a session nonce, from an adopted
// stage 5 and from local stages. Moved unchanged from cli-listing-publish.test.mjs when that file returned to phase 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerListingConfirmationTraps, trappedCalls } from './helpers/listing-confirmation-trap.mjs';

registerListingConfirmationTraps();
const { contentHash } = await import('@kynesyslabs/dacs');
const { LISTING_ID, SELLER_SEED, adoptedStageFields, directorySnapshot, installNodeFetch, publishedCreate, scriptedNode, sellerDataDirectory, signedListing, sink } = await import('./helpers/listing-publish-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');

// The reads the passive reader and the history scan make; anything else (a broadcast, a confirm, a nonce read) would be a
// send or a write path.
const READ_MESSAGES = new Set(['getBlockByNumber', 'getChainIdentity', 'getNetworkInfo', 'getTransactionHistory', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms']);
const identity = identityDouble(SELLER_SEED);

const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\n`;

/** A seller data directory and a scripted node that holds its version-1 Listing, signed with `options`, the node installed as `fetch`. */
async function publishWorld(t, { holds = true, ...options } = {}) {
  const directory = await sellerDataDirectory(t);
  const built = signedListing(directory.config, options);
  const published = publishedCreate(built.listing);
  const node = scriptedNode(holds ? published : null);
  installNodeFetch(t, node);
  return { ...directory, built, published, node, logicalAddress: published.logicalAddress };
}

/** Publishes `listing` (the world's by default) as an adopted stage 5, read once through the production reader. */
async function storeAdopted(w, listing = w.built.listing, changes = {}) {
  const fields = { ...(await adoptedStageFields(w.node, listing)), ...changes };
  const record = await publishListingStage(w.dataDirectory, LISTING_ID, 5, fields);
  w.node.calls.length = 0;
  return record;
}

/** Publishes stages 1 to 5 of `built` with origin local-stages and the CREATE's signed projection, read through the production reader. */
async function storeLocalStages(w, built = w.built, { projection = w.published.projection, stage5Listing = built.listing } = {}) {
  await publishListingStage(w.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(w.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  const fields = { ...(await adoptedStageFields(w.node, built.listing)), origin: 'local-stages', signedProjection: projection,
    listing: stage5Listing, contentHash: contentHash(stage5Listing) };
  await publishListingStage(w.dataDirectory, LISTING_ID, 5, fields);
  w.node.calls.length = 0;
}

/** Runs the command in this process: `{ stdout, error }`. */
async function publish(w) {
  const stdout = sink();
  try { await runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity }); return { stdout: stdout.text, error: null }; }
  catch (error) { return { stdout: stdout.text, error }; }
}

function assertSentNothing(w) {
  assert.deepEqual(w.node.calls.filter((message) => !message.startsWith('GET /storage-program/') && !READ_MESSAGES.has(message)), []);
  assert.deepEqual(trappedCalls(), []);
}

test('a published Listing whose identity has a session nonce is read back and reported, from an adopted stage 5 and from local stages, and nothing is sent', async (t) => {
  for (const store of [storeAdopted, storeLocalStages]) {
    const w = await publishWorld(t, { sessionNonce: 'ab'.repeat(32) });
    await store(w);
    const before = directorySnapshot(w.dataDirectory), { stdout, error } = await publish(w);
    assert.equal(error, null, error?.stack);
    assert.equal(stdout, report(w.logicalAddress), store.name);
    assertSentNothing(w);
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, store.name);
  }
});
