// Unshipped: a saved, unfinished or published Listing attempt whose steps the product may no longer write itself, over the world
// of listing-publish-command-world.mjs, and the real command run over it. Load it after the wire profile is selected.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureIdentity, openedPublication, storeIntent } from './listing-publish-command-world.mjs';

const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { stampEvidence } = await import('@kynesyslabs/dacs/rig');
const { LISTING_ID, directorySnapshot, sink, writeConfig } = await import('./listing-publish-world.mjs');
const { listingTermsFromConfig } = await import('../../src/cli/config.mjs');
const { publishListingStage } = await import('../../src/cli/listing-publication-record.mjs');
const { main } = await import('../../src/cli/main.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle, identityBundleAtSignedSize, logicalListingAddress, rebuildListingDraft } = await import('../../src/dacs/listing.mjs');
const { openSellerKey } = await import('../../src/seller-key.mjs');

export const SMALL_CATEGORY = 'test.a';
export const unsignedBytes = (draft) => Buffer.byteLength(canonicalize(draft), 'utf8');

// The draft of these terms with `category`, whatever its size: the builder itself refuses one that is too large.
function draftWith({ terms, listingVersion, notBefore, notAfter }, identityBundle, category) {
  const draft = rebuildListingDraft({ ...terms, category: SMALL_CATEGORY, identityBundle, listingVersion, notBefore, notAfter });
  draft.offering.category = category;
  return draft;
}

/** Makes the draft of `w`'s seller.json `bytes` bytes without its signature, through its category. */
export function sizeListing(w, bytes) {
  const now = Date.now(), { bundle } = buildUnsignedIdentityBundle({ address: w.address, presentedAt: now, sessionSeed: 'TEST size' });
  const terms = listingTermsFromConfig(w.config, w.claim, 1);
  const smallest = draftWith({ terms, listingVersion: 1, notBefore: now, notAfter: now }, identityBundleAtSignedSize(bundle), SMALL_CATEGORY);
  w.config.listing.category = SMALL_CATEGORY + 'a'.repeat(bytes - unsignedBytes(smallest));
  writeConfig(w.dataDirectory, w.config);
}

/**
 * Stores stages 1 to `last` of the attempt `w`'s seller.json gives, signed by the seller's own key. The stored draft has
 * `category` in place of its terms' own when given; with `hex` stage 2 holds the presentation signature as hex text. Stages 3
 * and 5 are written as files, as an earlier version left them. Returns the stored draft.
 */
export async function storeAttempt(w, last, { category = w.config.listing.category, hex = false } = {}) {
  const writeStage = (stage, name, fields) => writeFileSync(join(w.dataDirectory, 'listing', LISTING_ID, name),
    `${JSON.stringify(stampEvidence({ format: 'dacs-seller-listing-stage/v1', stage, listingId: LISTING_ID, ...fields }))}\n`, { mode: 0o600 });
  const intent = await storeIntent(w);
  let key;
  const opened = await openedPublication(w, { openKey: async (input) => { key = await openSellerKey(input); return key; } });
  try {
    const sign = async (message) => Buffer.from(await key.sign(Buffer.from(message)));
    const signed = await sign(intent.message), presentationSignature = signed.toString(hex ? 'hex' : 'base64url');
    await publishListingStage(w.dataDirectory, LISTING_ID, 2, { presentationSignature });
    if (last === 2) return null;
    const draft = draftWith(intent, attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentationSignature), category);
    writeStage(3, '3-draft.json', { draft });
    if (last === 3) return draft;
    const signature = { algorithm: 'ed25519', signer: w.claim, value: (await sign(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url') };
    await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature });
    if (last === 4) return draft;
    const listing = { ...draft, signature };
    writeStage(5, '5-published.json', { origin: 'local-stages', listing, logicalAddress: logicalListingAddress(listing), listingVersion: 1,
      reference: { nativeAddress: 'TEST-listing', transactionRef: { value: 'cd'.repeat(32) } }, signedProjection: { record: 'TEST' },
      contentHash: contentHash(listing), observedAt: Date.now() });
    return draft;
  } finally { await opened.close(); }
}

/** What `w` has signed, sent and asked. */
export const effectsOf = (w) => ({ presentation: w.keySignatures.presentation, listing: w.keySignatures.listing, creates: w.signatures.length,
  confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length, asked: w.asked.length });
/** The same with `w`'s files, without the lock's. */
export const stateOf = (w) => ({ ...effectsOf(w), files: directorySnapshot(w.dataDirectory) });

/** Runs `listing publish` over `w` through the dispatcher: `{ status, stdout, report }`, `report` being its refusal, or null. */
export async function publishAttempt(w) {
  const stdout = sink(), stderr = sink();
  const status = await main(['listing', 'publish', '--data-dir', w.dataDirectory], { stdout, stderr, identity: fixtureIdentity,
    commands: { 'listing publish': { run: (input) => w.run({ stdout: input.stdout }), effect: true } } });
  return { status, stdout: stdout.text, report: stderr.text === '' ? null : JSON.parse(stderr.text) };
}
