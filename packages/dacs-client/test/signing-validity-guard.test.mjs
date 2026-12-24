// The signing validity guard of a discovery proof session: the guard right before a key call refuses a connection it cannot
// read as unchanged and a call that recorded no Listing decision. The tests drive a real discovery proof session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize } from '@kynesyslabs/dacs';
import { startWorld } from './helpers/wire-client-fixture.mjs';

const { obtainEndpointProof } = await import('../src/dacs/endpoint-proof.mjs');
const { createListingEligibilityReader } = await import('../src/dacs/listing-eligibility-reader.mjs');
const root = await import('../src/index.mjs');

const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const refusal = (expected) => (error) => [error, error?.cause].some((value) => value?.code === expected);

// A discovery proof session of the Start world's purchase, as the protocol service opens one.
async function sessionOf(s) {
  const operation = s.p.get();
  return obtainEndpointProof({ listing: { seller: operation.terms.seller.claim, publicEndpoint: operation.state.protocol.listing.seller.publicEndpoint, listingPin: operation.terms.listing },
    binding: s.w.binding, local: s.w.local, now: () => s.w.state.time, readListingEligibility: createListingEligibilityReader({ verifier: s.p.factory.listingVerifier, service: FIXED_TEXT }) });
}

// The guard options of a signing pass over the world's unchanged connection.
const unchangedConnection = (s) => ({ currentLocal: s.w.admission.currentLocal, localDigest: canonicalize(s.w.admission.currentLocal()) });

test('two concurrent signing calls on one proof each check the Listing decision their own call recorded, and a call that recorded none is refused', async (t) => {
  const s = await startWorld(t), session = await sessionOf(s), op = s.p.get(), guard = { newPurchase: true, ...unchangedConnection(s) };
  const scope = { seller: op.terms.seller.claim, publicEndpoint: op.state.protocol.listing.seller.publicEndpoint, listingPin: op.terms.listing };
  const signed = [], inner = { claim: 'TEST-inner', sign: (bytes) => { signed.push(bytes); return 'TEST-signature'; } };
  let releaseFirst;
  const firstRead = new Promise((resolve) => { releaseFirst = resolve; });
  // The first call records its decision, then waits while a second call that read nothing tries to sign.
  const first = session.runSign(async () => { await session.readListingEligibility({ ...scope, now: s.w.state.time }); await firstRead; return session.guardSigner(inner, guard).sign('first'); });
  const unread = session.runSign(async () => session.guardSigner(inner, guard).sign('unread'));
  await assert.rejects(unread, refusal('listing_unsupported'));
  const second = session.runSign(async () => { await session.readListingEligibility({ ...scope, now: s.w.state.time }); return session.guardSigner(inner, guard).sign('second'); });
  assert.equal(await second, 'TEST-signature');
  releaseFirst();
  assert.equal(await first, 'TEST-signature');
  assert.deepEqual(signed, ['second', 'first']);
  assert.throws(() => session.guardSigner(inner, guard).sign('outside'), refusal('listing_unsupported'), 'outside a signing pass no decision exists');
});

test('the proof guard refuses a connection it cannot read as a changed binding and keeps the read\'s error as its cause', async (t) => {
  const s = await startWorld(t), session = await sessionOf(s);
  let keyCalls = 0;
  const inner = { claim: 'TEST-inner', sign: () => { keyCalls++; return 'TEST-signature'; } };
  const unreadable = new Error('TEST the connection cannot be read');
  const guarded = session.guardSigner(inner, { newPurchase: false, currentLocal: () => { throw unreadable; }, localDigest: unchangedConnection(s).localDigest });
  assert.equal(guarded.claim, 'TEST-inner');
  assert.throws(() => guarded.sign('bytes'), (error) => error.code === 'tp1_local_binding_changed' && error.cause === unreadable);
  assert.equal(keyCalls, 0);
});

// Regression coverage: the guard and the proof selection have no public seam.
test('no exported entry or option supplies, replaces or disables the signing validity guard', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const target of Object.values(manifest.exports)) assert.doesNotMatch(target, /endpoint-proof|seller-wire-authentication|listing-eligibility-reader/);
  for (const name of ['obtainEndpointProof', 'createSellerWireAuthentication', 'createListingEligibilityReader', 'guardSigner', 'runSign', 'proofForRoute', 'prepareRoute']) {
    assert.equal(root[name], undefined, name);
  }
  const source = readFileSync(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dacsProtocol\??\.(?:endpointProof|proofForRoute|guard)/, 'the factory reads no proof or guard option');
});
