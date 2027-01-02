// Discovery in a build of the two-sided wire. Only this process turns on the wire's build constant, before the SDK is loaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/dist/wire/revision.js')) return result;
  const off = 'phaseOneWire = false', source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  assert.equal(source.split(off).length, 2, 'the product keeps the two-sided wire off');
  return { ...result, source: source.replace(off, 'phaseOneWire = true') };
} });
const { canonicalize } = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const { api, scriptedNode, T0 } = await import('./helpers/tp1-node-fixture.mjs');
const { queuedOwner } = await import('./helpers/queued-owner.mjs');
const { createAuthorityReader } = await import('../src/wallet/authority-reader.mjs');
const { addressForClaim } = await import('../src/signatures.mjs');

const record = wire.TP1_APPROVED_IDENTITY_RECORD, DISCOVERY = wire.DACS_SELLER_DISCOVERY_FORMAT, JOB = '01M5YKPJG0248H248H248H248H';
const publicEndpoint = 'https://seller.example.invalid', listingPin = { listingId: 'TEST-listing', version: 1, contentHash: 'b'.repeat(64) };
const mismatch = { code: 'tp1_participant_profile_mismatch' };

// The client's own reader on a scripted node. `asked` counts its enrollment questions, `signs` the buyer's signatures.
async function world(t) {
  const seller = createEphemeralWallet(), buyer = createEphemeralWallet(), registered = new Set([seller.claim]), seen = { asked: 0, signs: 0 };
  const owner = queuedOwner({ fetchImpl: scriptedNode().fetch }), local = owner.currentLocal();
  t.after(() => owner.close());
  const row = { status: 'payment_handoff', terms: { buyer: { accountId: 'TEST-buyer', wallet: addressForClaim(buyer.claim) }, seller: { claim: seller.claim }, protocol: { jobId: JOB } },
    state: { protocol: { listing: { seller: { identity: { presentedBy: seller.claim } } } } } };
  const readAuthority = createAuthorityReader({ authority: api.createNodeAuthorityCapability({ owner, claim: () => buyer.claim }), identityRecord: record, claim: () => buyer.claim,
    listings: { isRegistered: claim => registered.has(claim) }, purchases: { findByJobId: jobId => (jobId === JOB ? row : null) },
    participantImplementations: { entriesFor: () => { seen.asked++; return []; } } });
  const binding = await wire.bindTp1Profile({ record, local, readAuthority });
  // The seller signs whatever it names, also a profile that the SDK would not sign.
  const document = ({ profile = binding.profile, signer = seller } = {}) => {
    const payload = { format: DISCOVERY, profile, seller: seller.claim, publicEndpoint, transport: [wire.DACS_SELLER_HTTP_V1], listings: [listingPin],
      capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt: T0, expiresAt: T0 + 60_000 };
    return Buffer.from(canonicalize({ payload, signature: signer.signBytes(Buffer.from(wire.DACS_SELLER_HTTP_DOMAINS.discovery + canonicalize(payload))).toString('base64url') }));
  };
  // What a purchase does with the document: check it, then sign the first request with the proof.
  const order = async bytes => {
    const endpointProof = await wire.verifyEndpointProof(bytes, { listing: { seller: seller.claim, publicEndpoint, listingPin }, binding, local, now: T0,
      readListingEligibility: () => ({ seller: seller.claim, publicEndpoint, listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: 'commit-payee-bound-agreement',
        rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: 0, expiresAt: T0 + 100_000 }) });
    return wire.signWireRequest({ signer: { claim: buyer.claim, sign: bytes => { seen.signs++; return buyer.signBytes(bytes); } }, binding, local, now: T0, endpointProof, publicEndpoint,
      path: '/dacs/v1/commitments', jobId: JOB, text: JSON.stringify({ jobId: JOB }), seller: seller.claim, job: { listingPin, agreementHash: 'c'.repeat(64), profile: binding.profile } });
  };
  return { seller, registered, seen, binding, document, order, discover: claim => wire.assertTp1Authority(binding, local, [claim], DISCOVERY) };
}

test('a two-sided build takes its own profile for a registered seller and asks nobody about it', async t => {
  const w = await world(t), stranger = createEphemeralWallet();
  assert.notEqual(w.binding.profile.revision, 'TP-1');
  await w.discover(w.seller.claim);
  await assert.rejects(w.discover(stranger.claim), mismatch);
  w.registered.clear();
  await assert.rejects(w.discover(w.seller.claim), mismatch);
  assert.deepEqual(w.seen, { asked: 0, signs: 0 });
});

test('a discovery document with another profile, another signature or an unregistered seller stops before the buyer signs', async t => {
  const w = await world(t), { profile } = w.binding, { recordWrites, ...fields } = profile;
  assert.equal(typeof recordWrites, 'string');
  for (const other of [{ ...fields, revision: 'TP-1' }, { ...profile, base: 'e'.repeat(40) }, { ...profile, recordWrites: 'TEST-other' }]) {
    const document = w.document({ profile: other });
    await assert.rejects(w.order(document), error => { assert.match(error.code, /^tp1_profile_/, canonicalize(other)); return true; });
  }
  await assert.rejects(w.order(w.document({ signer: createEphemeralWallet() })), { code: 'discovery_signature_invalid' });
  w.registered.clear();
  await assert.rejects(w.order(w.document()), mismatch);
  assert.deepEqual(w.seen, { asked: 0, signs: 0 });
  w.registered.add(w.seller.claim);
  await w.order(w.document());
  assert.deepEqual(w.seen, { asked: 0, signs: 1 });
});
