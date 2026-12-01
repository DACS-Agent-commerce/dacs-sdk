// The real Listing caller over the real seller session: createDevnetDemoListingPublisher built over the production port's own
// anchor and its issued runCreate, in a traced world, so its retained signature pass and its Listing CREATE are each seen
// read by read, and its published Listing is read back through the anchor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ARTIFACT_SEPARATORS, contentHash, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { T0 } from './helpers/seller-node-wallet-world.mjs';
import { GATED_PHASES, assertReadsClassified } from './helpers/seller-publish-trace.mjs';
import { assertTransmittedOnce, createOperationOf, listingWorld } from './helpers/seller-publish-listing.mjs';
import { railAuthority } from './helpers/effect-path-controls.mjs';

const { createDevnetDemoListingPublisher } = await import('../src/devnet-demo/listing.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const SIGNER_CLASSES = Object.freeze(['agent-sign', 'rpc-sign', 'listing-sign', 'vet-sign', 'presentation-sign', 'signer-other']);
const EFFECTS = Object.freeze(['approve', 'sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign']);
const countOf = (events, name) => events.filter((event) => event === name).length;
const effectCounts = (events) => Object.fromEntries(EFFECTS.map((name) => [name, countOf(events, name)]));

// The Listing publisher over the world's current port: its own anchor and issued runCreate, and the world's traced signer.
const listingPublisher = (world) => createDevnetDemoListingPublisher({ anchor: world.port.artifactAnchor, runCreate: world.port.runCreate,
  sign: (bytes) => world.signer.sign(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority });

// The fixture Listing draft of the world's seller at T0, without its signature: the publisher signs it.
function listingDraft(world) {
  const draft = fixtureListing(world.signer, { now: T0 });
  delete draft.signature;
  return draft;
}

test('createDevnetDemoListingPublisher with the issued runCreate signs in its own retained signature pass, then transmits the Listing CREATE once and resolves an authenticated finalized receipt', async (t) => {
  const { world } = await listingWorld(t);
  const draft = listingDraft(world);
  const since = world.trace.baseline();
  const published = await listingPublisher(world)(draft);
  const events = world.trace.events(), details = world.trace.eventDetails();

  // The signature pass: one Listing signature under its own operation id, read at its admission and at its gated sign, with
  // nothing approved, sent or signed as a transaction before it.
  const signatureId = `listing-signature-${sha256Hex(signedBytes(ARTIFACT_SEPARATORS.Listing, contentHash(published.listing)))}`;
  const signerEvents = events.slice(since).filter((event) => SIGNER_CLASSES.includes(event));
  assert.deepEqual(signerEvents, ['listing-sign'], 'the Listing signature is the publish\'s only signer call, and it is not signer-other');
  const signedAt = events.indexOf('listing-sign', since);
  assert.equal(details[signedAt].operationId, signatureId, 'the Listing signature runs in its own retained pass');
  const signaturePass = events.slice(since, signedAt);
  assert.deepEqual(effectCounts(signaturePass), effectCounts([]), `the signature pass approved, signed and sent nothing: ${signaturePass.join(' ')}`);
  // The CREATE's admission read is the first read after the signature that no pass has claimed yet.
  const createAdmission = events.findIndex((event, at) => at > signedAt && event === 'kit-read' && details[at].operationId === null);
  const kitReadsOf = (from, to) => events.slice(from, to).flatMap((event, offset) => (event === 'kit-read' ? [details[from + offset].operationId] : []));
  assert.deepEqual({ beforeSignature: kitReadsOf(since, signedAt), afterSignature: kitReadsOf(signedAt, createAdmission) },
    { beforeSignature: [null, signatureId], afterSignature: [signatureId] }, 'the signature pass\'s admission read and gated sign read, then its own read after the signature');

  // The Listing CREATE: a pass of its own after the signature pass, its approval asked before it opens, transmitted once, with one
  // admission read and one gated read at each phase. The caller's own pass check is not a test check, so it logs no `ca`.
  const operationId = createOperationOf(world.trace, signedAt);
  assert.match(operationId ?? '', /^demo\/artifact\//, 'the CREATE signature ran in the anchor\'s pass');
  assert.notEqual(operationId, signatureId, 'the CREATE and the signature pass have different operation ids');
  const windows = world.trace.createWindows(operationId, { since: createAdmission });
  assert.deepEqual(['S', ...GATED_PHASES].map((window) => countOf(windows[window], 'kit-read')), [1, 1, 1, 1], 'S = 1 and F = 1 at each gated phase');
  assert.deepEqual(GATED_PHASES.map((phase) => windows[phase].at(-1)), ['sign', 'node:confirmTx', 'node:broadcastTx'], 'each phase ends at its own effect');
  assert.equal(countOf(events.slice(signedAt, createAdmission), 'approve'), 1, 'the CREATE\'s approval is asked once, after the Listing signature and before its pass opens');
  assert.equal(countOf(windows.sign, 'approve'), 0, `the pass asks no approval of its own: ${windows.sign.join(' ')}`);
  assertTransmittedOnce(world, since);
  assertReadsClassified(world.trace, { since });

  // The publisher resolved only on the authenticated finalized receipt; the anchor reads the same Listing back.
  assert.equal(published.listing.signature.signer, world.signer.claim);
  const readBack = await world.port.artifactAnchor.read({ logicalAddress: logicalListingAddress(published.listing), artifact: published.listing, artifactKind: 'Listing',
    writer: world.signer.claim, fresh: true });
  assert.equal(readBack.status, 'present', `the Listing reads back: ${JSON.stringify(readBack)}`);
  assert.deepEqual([readBack.receipt.state, readBack.receipt.observationDisposition, readBack.receipt.contentHash], ['finalized', 'established', contentHash(published.listing)],
    'the Listing reads back finalized and established');
  assert.deepEqual({ ref: published.ref, txRef: published.txRef, logicalAddress: published.logicalAddress },
    { ref: readBack.receipt.nativeAddress, txRef: readBack.receipt.transactionRef.value, logicalAddress: readBack.receipt.logicalAddress }, 'the publisher resolved the CREATE the anchor reads back');

  // After a restart the same draft reuses the retained signature: no second Listing signature, and nothing signed or sent.
  await world.restart();
  const restarted = world.trace.baseline();
  const again = await listingPublisher(world)(draft);
  const afterRestart = world.trace.events().slice(restarted);
  assert.equal(countOf(afterRestart, 'listing-sign'), 0, 'the retained Listing signature is reused after the restart');
  assert.deepEqual(effectCounts(afterRestart), effectCounts([]), `the restarted publish signed and sent nothing: ${afterRestart.join(' ')}`);
  assert.deepEqual(again.listing, published.listing, 'the restarted publish resolves the same signed Listing');
});
