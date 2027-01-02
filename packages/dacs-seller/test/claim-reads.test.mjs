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

// The seller's Listing after `change` to its identity bundle, whose presenter signs it behind `otherCount` other entries.
function listingWith(change, signer, otherCount = OTHERS) {
  const draft = fixtureListing(wallet, { now: NOW }), bundle = draft.seller.identity;
  delete draft.signature;
  delete bundle.presentation;
  change(bundle);
  const others = Array.from({ length: otherCount }, () => ({ ref: 'x:a', signature: 's' }));
  const proof = { ref: wallet.claim, signature: signed('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(bundle))) };
  draft.seller.identity = { ...bundle, presentation: { kind: 'per-claim', signatures: [...others, proof] } };
  return { ...draft, signature: { algorithm: 'ed25519', signer, value: signed('dacs-listing:v1:', contentHash(draft)) } };
}

test('a presentation check reads the presenter the same number of times for 1 and 600 signatures', async () => {
  const count = async (total) => {
    const bundle = listingWith(value => { value.presentedBy = QUALIFIED; }, wallet.claim, total - 1).seller.identity;
    const hash = identityBundleHash(bundle);
    let valid;
    const counts = { validation: 0, presentation: 0 };
    const original = String.prototype.normalize;
    const originalLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    String.prototype.normalize = function (form) {
      if (String(this) === QUALIFIED) {
        if ((new Error().stack ?? '').includes('signingBytesFor')) counts.validation += 1;
        else counts.presentation += 1;
      }
      return original.call(this, form);
    };
    try { valid = identityPresentationValid(bundle, hash); } finally {
      String.prototype.normalize = original;
      Error.stackTraceLimit = originalLimit;
    }
    assert.equal(valid, true);
    return counts;
  };
  const one = await count(1), many = await count(600);
  // 1: signingBytesFor canonicalize(record); 2: canonicalize(copy); 3: isIdentityBundle carriesClaim;
  // 4: capture canonicalize; 5: identityBundleHash canonicalize; 6: claimIdentityMatcher; 7: verifyComponent canonicalDemosAgentPublicKey.
  assert.equal(many.validation, one.validation, `validation read ${one.validation} times for 1 signature and ${many.validation} times for 600`);
  assert.equal(many.presentation, one.presentation, `presentation read ${one.presentation} times for 1 signature and ${many.presentation} times for 600`);
  assert.ok(one.validation >= 1 && one.validation <= 5, `validation read ${one.validation} times`);
  // Phase 0 presentation check budget: once for the entries and once for the key.
  assert.ok(one.presentation >= 1 && one.presentation <= 2, `presentation read ${one.presentation} times`);
  assert.ok(one.validation + one.presentation <= 7, `read ${one.validation + one.presentation} times`);
});

test('a presentation check judges the captured copy even if the caller mutates the bundle after hashing', () => {
  const otherSeed = new Uint8Array(32).fill(19), otherKey = privateKeyFromSeed(otherSeed);
  const otherClaim = `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(otherSeed))).toString('hex')}`;
  const validBundle = listingWith(value => { value.presentedBy = QUALIFIED; }, wallet.claim, 0).seller.identity;
  const hash = identityBundleHash(validBundle);
  const otherSig = Buffer.from(ed25519Sign(signedBytes('dacs-bundle-presentation:v1:', hash), otherKey)).toString('base64url');

  const mutateAfterHash = (mutate, run) => {
    const original = TextEncoder.prototype.encode;
    let mutated = false;
    TextEncoder.prototype.encode = function (text) {
      const bytes = original.call(this, text);
      if (!mutated && text === `dacs-bundle-presentation:v1:${hash}`) {
        mutated = true;
        mutate();
      }
      return bytes;
    };
    try { return { result: run(), mutated }; } finally { TextEncoder.prototype.encode = original; }
  };

  const swappedPresenter = structuredClone(validBundle);
  swappedPresenter.presentation = { kind: 'per-claim', signatures: [{ ref: otherClaim, signature: otherSig }] };
  assert.deepEqual(
    mutateAfterHash(() => { swappedPresenter.presentedBy = otherClaim; }, () => identityPresentationValid(swappedPresenter, hash)),
    { result: false, mutated: true },
  );

  const swappedPresentation = structuredClone(validBundle);
  swappedPresentation.presentation = { kind: 'per-claim', signatures: [{ ref: 'x:a', signature: 's' }] };
  assert.deepEqual(
    mutateAfterHash(() => { swappedPresentation.presentation = structuredClone(validBundle.presentation); }, () => identityPresentationValid(swappedPresentation, hash)),
    { result: false, mutated: true },
  );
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
  assert.ok(times < OTHERS, `read ${times} times`);
});
