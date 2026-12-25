import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, ed25519Sign, identityBundleHash, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { validateListing } from '../src/dacs/listing.mjs';
import { identityPresentationValid } from '../src/dacs/session-admission.mjs';
import { fixtureListing } from './fixtures/listings.mjs';

const NOW = 1_780_000_000_000, seed = new Uint8Array(32).fill(17), privateKey = privateKeyFromSeed(seed);
const wallet = { claim: `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex')}`, signBytes: bytes => Buffer.from(ed25519Sign(bytes, privateKey)) };
const signed = (domain, hash) => wallet.signBytes(signedBytes(domain, hash)).toString('base64url');
const QUALIFIED = `${wallet.claim}?jurisdiction=GB`, OTHERS = 300;
const validation = { now: () => NOW, revocationSurfaces: [{ kind: 'well-known', status: 'active', integrity: 'verified' }], readMarker: async () => null,
  loadRailResolution: () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
    inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] }) };

// How often `call` passes exactly `text` through String.prototype.normalize, which is put back afterwards.
async function timesRead(text, call) {
  const original = String.prototype.normalize;
  let times = 0;
  String.prototype.normalize = function (form) {
    if (String(this) === text) times += 1;
    return original.call(this, form);
  };
  try { await call(); } finally { String.prototype.normalize = original; }
  return times;
}

// The seller's Listing after `change` to its identity bundle, whose presenter signs it behind OTHERS other entries.
function listingWith(change, signer) {
  const draft = fixtureListing(wallet, { now: NOW }), bundle = draft.seller.identity;
  delete draft.signature;
  delete bundle.presentation;
  change(bundle);
  const others = Array.from({ length: OTHERS }, () => ({ ref: 'x:a', signature: 's' }));
  const proof = { ref: wallet.claim, signature: signed('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(bundle))) };
  draft.seller.identity = { ...bundle, presentation: { kind: 'per-claim', signatures: [...others, proof] } };
  return { ...draft, signature: { algorithm: 'ed25519', signer, value: signed('dacs-listing:v1:', contentHash(draft)) } };
}

test('a presentation check reads the presenter once for all signature entries', async () => {
  const bundle = listingWith(value => { value.presentedBy = QUALIFIED; }, wallet.claim).seller.identity;
  const hash = identityBundleHash(bundle);
  let valid;
  const times = await timesRead(QUALIFIED, () => { valid = identityPresentationValid(bundle, hash); });
  assert.equal(valid, true);
  // Once for the entries and once for the key.
  assert.ok(times <= 2, `read ${times} times`);
});

test('a Listing validation reads the presenter a fixed number of times for all signature entries', async () => {
  const listing = listingWith(value => { value.presentedBy = QUALIFIED; }, wallet.claim);
  let result;
  const times = await timesRead(QUALIFIED, async () => { result = await validateListing(listing, validation); });
  assert.equal(result.disposition, 'verified');
  assert.ok(times < OTHERS, `read ${times} times`);
});

test('the seller control check reads the Listing signer once for all carried claims', async () => {
  const listing = listingWith(value => { value.claims = [...Array.from({ length: OTHERS }, () => ({ ref: 'x:a' })), ...value.claims]; }, QUALIFIED);
  let result;
  const times = await timesRead(QUALIFIED, async () => { result = await validateListing(listing, validation); });
  assert.equal(result.disposition, 'verified');
  // The SDK's own validator reads the signer for each claim; the control check adds a fixed number.
  assert.ok(times < 2 * OTHERS, `read ${times} times`);
});
