import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contentHash, createFixedPriceAgreementSigningPlan, encodeAddressSegment, evaluateRailAvailabilitySelection,
  identityBundleHash, isCompositeVerificationRecord, isFinalityCommitmentRecord, isIdentityBundle, isListing,
  isPayeeBoundAgreementDocument, isRailDefinitionWire, isRevocationMarker, isSettlementEvidence, signComponentArtifact, signedBytes,
} from '@kynesyslabs/dacs';
import { capture, signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { admitWireRequestBody, WireError } from '@kynesyslabs/dacs/wire';
import {
  attachIdentityPresentation, attachListingSignature, buildUnsignedIdentityBundle, identityPresentationInput, listingSigningMessage,
} from '../src/dacs/listing.mjs';
import { identityPresentationValid, listingRevocationProblem } from '../src/dacs/session-admission.mjs';
import { bundleAuthentic } from '../src/dacs/seller-context-route.mjs';
import { isNativeDeliveryEvidence } from '../src/dacs/delivery-evidence.mjs';
import { signedListingValid } from '../src/devnet-demo/listing.mjs';
import { buyer, seller, NOW } from './helpers/protocol-fixture.mjs';
import { agentSigning } from './helpers/agent-signing.mjs';
import { localAnchor } from './helpers/local-anchor-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { doubled, noVerification, signingRecords } from './helpers/signing-records.mjs';

const records = await signingRecords();
const kinds = {
  Listing: ['dacs-listing:v1:', isListing],
  RevocationMarker: ['dacs-revocation:v1:', isRevocationMarker],
  IdentityBundle: ['dacs-bundle-presentation:v1:', isIdentityBundle],
  CompositeVerificationRecord: ['dacs-composite:v1:', isCompositeVerificationRecord],
  RailDefinition: ['dacs-rail:v1:', isRailDefinitionWire],
  PayeeBoundAgreementDocument: ['dacs-payee-bound-agreement:v1:', isPayeeBoundAgreementDocument],
  FinalityCommitmentRecord: ['dacs-finality-commitment:v1:', isFinalityCommitmentRecord],
  SettlementEvidence: ['dacs-evidence:v1:', isSettlementEvidence],
};
const others = kind => Object.values(records).filter(value => value !== records[kind]);

function sameBytes(kind, record) {
  const [label, passes] = kinds[kind];
  const hash = kind === 'IdentityBundle' ? identityBundleHash(record) : contentHash(record);
  const input = signingBytesFor(record, kind, passes);
  assert.equal(input.ok, true, kind);
  assert.equal(input.value.recordHash, hash);
  assert.deepEqual(input.value.bytes, new TextEncoder().encode(label + hash));
  assert.deepEqual(Buffer.from(input.value.bytes), signedBytes(label, hash));
  return input.value.bytes;
}

for (const [kind, [, passes]] of Object.entries(kinds)) {
  test(`a signed ${kind} covers its label and record hash`, () => {
    sameBytes(kind, records[kind]);
  });

  test(`other records have no signed bytes as a ${kind}`, () => {
    for (const other of others(kind)) {
      const result = signingBytesFor(other, kind, passes);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SIGNING-RECORD-INVALID');
      assert.equal(result.error.next, 'stop');
    }
  });

  test(`the reader refuses a repeated member of a ${kind}`, () => {
    assert.equal(capture(Buffer.from(doubled(records[kind]))).error.code, 'DUPLICATE-MEMBER');
  });
}

test('only presentation bytes allow a value changed by canonical encoding', () => {
  for (const [kind, record] of Object.entries(records)) {
    for (const extra of [-0, undefined]) {
      const value = { ...record, extra };
      if (kind === 'IdentityBundle') sameBytes(kind, value);
      else assert.equal(signingBytesFor(value, kind, () => true).error.code, 'SIGNING-RECORD-INVALID');
    }
  }
});

test('a type outside the table stops before validation', () => {
  const result = signingBytesFor(records.Listing, 'EntitlementRecord', () => assert.fail('unexpected validation'));
  assert.equal(result.error.code, 'SIGNING-PAIR-NOT-LISTED');
});

test('a record exceeding the byte limit has no signing input', () => {
  const result = signingBytesFor({ extra: 'a'.repeat(1_048_577) }, 'Listing', () => true);
  assert.equal(result.error.code, 'BYTE-LIMIT-EXCEEDED');
});

test('only a Listing draft can be offered for a Listing signature', t => {
  const { signature, ...draft } = records.Listing;
  assert.equal(listingSigningMessage(draft), 'dacs-listing:v1:' + contentHash(draft));
  assert.deepEqual(attachListingSignature(draft, signature.value), records.Listing);
  assert.equal(signedListingValid(records.Listing, seller.claim), true);
  noVerification(t);
  for (const other of Object.values(records)) {
    assert.throws(() => listingSigningMessage(other), /listing draft cannot be signed \(SIGNING-RECORD-INVALID\)/);
    assert.throws(() => attachListingSignature(other, signature.value), /listing draft cannot be signed/);
  }
});

test('repeated wrong records leave the next valid Listing draft signable', () => {
  const draft = { ...records.Listing };
  delete draft.signature;
  const incomplete = structuredClone(draft);
  delete incomplete.offering;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const wrong of [...others('Listing'), incomplete, null]) assert.throws(() => listingSigningMessage(wrong));
    const value = seller.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url');
    const listing = attachListingSignature(draft, value);
    assert.equal(signedListingValid(listing, seller.claim), true);
    assert.equal(contentHash(listing), contentHash(records.Listing));
  }
});

test('a presentation covers the validated bundle and the supplied hash', t => {
  const bundle = records.IdentityBundle, hash = identityBundleHash(bundle);
  assert.equal(bundleAuthentic(bundle), true);
  assert.equal(identityPresentationValid(bundle, hash), true);
  noVerification(t);
  assert.equal(identityPresentationValid(bundle, '0'.repeat(64)), false);
  assert.throws(() => attachIdentityPresentation({ bundle, bundleHash: '0'.repeat(64) }, bundle.presentation.signatures[0].signature), /signed scope/);
  for (const other of others('IdentityBundle')) {
    assert.equal(bundleAuthentic(other), false);
    assert.equal(identityPresentationValid(other, hash), false);
    assert.throws(() => identityPresentationInput(other), /identity bundle cannot be signed/);
  }
  assert.throws(() => admitWireRequestBody(Buffer.from(doubled(bundle))), WireError);
});

test('another record is neither a rail nor native delivery evidence', t => {
  const { jobId } = records.SettlementEvidence;
  const draft = { evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success',
    dacsSdkAuditSourceHash: 'b'.repeat(64), deliverableContentHash: 'c'.repeat(64), observedAt: NOW,
    deliverableAnchor: { kind: 'storage-program', locator: 'dacs4:deliverable:' + jobId } };
  const value = seller.signBytes(signedBytes('dacs-evidence:v1:', contentHash(draft))).toString('base64url');
  const evidence = { ...draft, signature: { algorithm: 'ed25519', signer: seller.claim, value } };
  assert.equal(isNativeDeliveryEvidence(evidence, seller.claim, 'dacs4:evidence:' + jobId), true);
  noVerification(t);
  for (const other of others('RailDefinition')) {
    assert.deepEqual(evaluateRailAvailabilitySelection(other, {}), { decision: 'error', reason: 'malformed-rail' });
  }
  for (const other of others('SettlementEvidence')) {
    assert.equal(isNativeDeliveryEvidence(other, seller.claim, 'dacs4:evidence:' + other.jobId), false);
  }
});

test('a complete Agreement draft supplies the hash for its signing plan', () => {
  const draft = { ...records.PayeeBoundAgreementDocument };
  delete draft.signatures;
  assert.equal(createFixedPriceAgreementSigningPlan(draft).agreementHash, contentHash(draft));
  const incomplete = { ...draft };
  delete incomplete.terms;
  for (const other of [...others('PayeeBoundAgreementDocument'), incomplete]) {
    assert.throws(() => createFixedPriceAgreementSigningPlan(other));
  }
});

test('only an authentic revocation marker establishes revocation', async t => {
  const { Listing: listing, RevocationMarker: marker } = records;
  const { listingId, listingVersion, listingContentHash } = marker;
  const binding = { sellerPrimaryClaim: seller.claim, listingId, listingVersion, listingContentHash,
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${listingId}:v${listingVersion}`,
    markerAnchor: { kind: 'storage-program', locator: 'TEST-marker' }, markerContentHash: contentHash(marker) };
  const problem = value => listingRevocationProblem({
    readRevocationSurfaces: async () => [{ kind: 'well-known', status: 'revoked', integrity: 'verified', binding }],
    readRevocationMarker: async () => value,
  }, { listing, listingPin: { listingId, version: listingVersion, contentHash: listingContentHash }, jobId: records.SettlementEvidence.jobId, now: () => NOW });
  assert.equal((await problem(marker)).status, 409);
  noVerification(t);
  for (const other of [...others('RevocationMarker'), Buffer.from(doubled(marker))]) assert.equal((await problem(other)).status, 503);
});

test('payment evidence passes the validated bytes directly to the effect signer', async t => {
  const { createSellerAgent } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], source => source
    .replace('signEvidence = async (jobId, unsigned)', 'signEvidence = async (jobId, unsigned, sign, signingBytesFor)')
    .replace('  return api;', '  return { ...api, signEvidence };'));
  const now = () => NOW;
  const profiles = new Map([[records.SettlementEvidence.jobId, FIXTURE_PROFILE]]);
  const agent = await createSellerAgent({ ...agentSigning({ claim: seller.claim, sign: assert.fail }),
    listing: records.Listing, purchaseProfile: jobId => profiles.get(jobId),
    anchors: localAnchor({ now }), simulatedFixture: true, now });
  t.after(() => agent.close());
  const draft = { ...records.SettlementEvidence };
  delete draft.signature;
  const result = new Uint8Array(64).fill(37);
  let validated;
  function captureInput(...args) {
    const input = signingBytesFor(...args);
    validated = input.value.bytes;
    return input;
  }
  for (let i = 0; i < 1_000; i++) {
    const unsigned = { ...draft, observedAt: NOW + i };
    let expected;
    const artifact = await signComponentArtifact(unsigned, 'dacs-evidence:v1:', {
      algorithm: 'ed25519', signer: seller.claim, sign(bytes) { expected = bytes; return result; },
    });
    const actual = await agent.signEvidence(draft.jobId, unsigned, (bytes, options) => {
      assert.strictEqual(bytes, validated);
      assert.deepEqual(bytes, expected);
      assert.deepEqual(options, { jobId: draft.jobId, resumesAfterStop: true });
      return result;
    }, captureInput);
    assert.deepEqual(actual, artifact);
  }
  await assert.rejects(agent.signEvidence(draft.jobId, {}, assert.fail, signingBytesFor), { code: 'evidence_invalid', status: 500 });
  const failure = new Error('signing unavailable');
  await assert.rejects(agent.signEvidence(draft.jobId, draft, () => { throw failure; }, signingBytesFor), error => error === failure);
  // An order with an unreadable profile is held before its evidence is signed. An ordinary order signs the same bytes as before.
  profiles.set(draft.jobId, {});
  await assert.rejects(agent.signEvidence(draft.jobId, draft, assert.fail, assert.fail), { code: 'PROFILE-JOB-HELD', status: 503 });
  profiles.delete(draft.jobId);
  const ordinary = await agent.signEvidence(draft.jobId, draft, bytes => seller.signBytes(bytes), assert.fail);
  assert.deepEqual(ordinary, records.SettlementEvidence);
});

test('seeded seller records keep the exact signing bytes', () => {
  let seed = 0x7ab18365;
  for (let i = 0; i < 2_000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const tag = seed.toString(16).padStart(8, '0');
    const listing = { ...records.Listing, listingId: 'item-' + tag };
    const draft = { ...listing };
    delete draft.signature;
    assert.equal(listingSigningMessage(draft), Buffer.from(sameBytes('Listing', listing)).toString());
    const built = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: NOW + i, sessionSeed: tag });
    const presented = { ...built.bundle, presentation: records.IdentityBundle.presentation };
    assert.deepEqual(identityPresentationInput(built.bundle).bytes, sameBytes('IdentityBundle', presented));
    assert.equal(built.message, 'dacs-bundle-presentation:v1:' + identityBundleHash(presented));
    sameBytes('CompositeVerificationRecord', { ...records.CompositeVerificationRecord, bundleHash: built.bundleHash });
    sameBytes('FinalityCommitmentRecord', { ...records.FinalityCommitmentRecord, createdAt: NOW + seed });
    sameBytes('SettlementEvidence', { ...records.SettlementEvidence, observedAt: NOW + seed });
  }
});

test('attachIdentityPresentation reads presentedBy once from the caller object', () => {
  const unsigned = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: NOW, sessionSeed: 'test-copy' });
  const signature = buyer.signBytes(Buffer.from(unsigned.message)).toString('base64url');
  let reads = 0;
  const bundle = { ...unsigned.bundle };
  Object.defineProperty(bundle, 'presentedBy', {
    enumerable: true,
    get() { return ++reads === 1 ? buyer.claim : seller.claim; },
  });
  const signed = attachIdentityPresentation({ bundle, bundleHash: unsigned.bundleHash }, signature);
  assert.equal(reads, 1);
  assert.equal(signed.presentedBy, buyer.claim);
  assert.equal(signed.presentation.signatures[0].ref, buyer.claim);
});
