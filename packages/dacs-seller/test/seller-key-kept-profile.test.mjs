// The seller key answers an order under the profile kept for that order, also after the seller moved to a newer one.
// It signs under no profile that the policy does not know. This process runs the Phase 1 form with one kept profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const dist = path => new URL('../../../dist/' + path, import.meta.url).href;
const EARLIER = 'TEST-earlier';
registerHooks({ load(url, context, next) {
  if (url === dist('wire/revision.js')) return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
  const loaded = next(url, context);
  if (url !== dist('ingress/v1/profile/policy.js')) return loaded;
  return { ...loaded, source: `
    import * as base from '${url}?base';
    export * from '${url}?base';
    import { TP1_APPROVED_CHAIN_IDENTITY as chainIdentity } from '${dist('wire/node-endpoint.js')}';
    const kept = { ...base.PHASE1_POLICY.active, revision: '${EARLIER}', chainIdentity, pinVersion: 'dacs-demos-testnet-identity/2026-10-21' };
    export const PHASE1_POLICY = { ...base.PHASE1_POLICY, kept: [kept] };
    export const isKnownProfile = (value, own) => base.isKnownProfile(value, own, PHASE1_POLICY);
  ` };
} });

const { LOCAL, SELLER, T0, cryptoCalls, discoveryPayload, importSellerKey, keyFixture, openOptions, refusalOf, requestPayload, responsePayload, verifiesUnder, wire } =
  await import('./helpers/seller-key-fixture.mjs');
const { openSellerKey } = await importSellerKey();
const { setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');
const BODY = '{"status":"signed"}', PATH = wire.DACS_SELLER_HTTP_PATHS.state;

// `orderProfile` is the profile both parties of the order are admitted under.
async function seller(t, orderProfile) {
  const record = wire.TP1_APPROVED_IDENTITY_RECORD;
  const own = binding => orderProfile?.(binding) ?? binding;
  let current;
  const binding = await wire.bindTp1Profile({ record, local: LOCAL, readAuthority: async scope => ({
    local: { ...scope.local }, chainIdentity: record.chainIdentity, provenance: 'test-only-independent-authority/v1', sessionId: scope.sessionId,
    participants: scope.participants.map(claim => { const profile = own(current); return { claim, profile, modules: profile.modules ?? wire.TESTNET_PROFILE_TP1.tuple }; }),
  }) });
  current = binding.profile;
  setKitOperationGuardForTest('testnet-tp1');
  const key = await openSellerKey(openOptions(keyFixture(t)));
  t.after(() => key.close());
  const role = (purpose, extra) => key.readOnlyAnswerSigner({ purpose, binding, local: LOCAL, ...extra });
  return { binding, current, role };
}
const earlier = profile => ({ ...profile, revision: EARLIER });
const ordinary = ({ id, base, chainIdentity, pinVersion }) => ({ id, revision: 'TP-1', base, chainIdentity, pinVersion });

test('an order saved as ordinary gets its signed answer under its own profile, and discovery never names that profile', async t => {
  const { binding, current, role } = await seller(t, ordinary), kept = ordinary(current);
  const request = { ...requestPayload(binding, PATH), profile: kept };
  const signer = await role('read-answer', { body: BODY });
  const header = await wire.signWireResponse(request, 200, BODY, { signer, binding, local: LOCAL, now: T0, purchaseProfile: kept });
  const signed = JSON.parse(Buffer.from(header, 'base64url').toString());
  assert.deepEqual(signed.payload.profile, kept);
  assert.ok(verifiesUnder(SELLER, wire.wireEnvelopeSigningBytes(signed.payload), Buffer.from(signed.signature, 'base64url')));
  const before = cryptoCalls.signs, unreadable = await role('read-answer', { body: BODY });
  const answer = { ...responsePayload(request, 200, BODY), profile: { ...kept, pinVersion: 'another-pin' } };
  assert.equal((await refusalOf(() => unreadable.sign(wire.wireEnvelopeSigningBytes(answer))))?.details, 'wrong-binding-or-seller');
  const discovery = await role('discovery');
  assert.equal((await refusalOf(() => discovery.sign(wire.discoverySigningBytes(discoveryPayload(binding, { profile: kept })))))?.details, 'wrong-binding-or-seller');
  assert.equal(cryptoCalls.signs, before);
});

test('an order kept under an earlier known profile gets its signed answer under that profile', async t => {
  const { binding, current, role } = await seller(t, earlier), kept = earlier(current);
  assert.notEqual(current.revision, EARLIER);
  const request = { ...requestPayload(binding, PATH), profile: kept };
  const context = async purchaseProfile => ({ signer: await role('read-answer', { body: BODY }), binding, local: LOCAL, now: T0, purchaseProfile });
  const header = await wire.signWireResponse(request, 200, BODY, await context(kept));
  const signed = JSON.parse(Buffer.from(header, 'base64url').toString());
  assert.deepEqual(signed.payload.profile, kept);
  assert.ok(verifiesUnder(SELLER, wire.wireEnvelopeSigningBytes(signed.payload), Buffer.from(signed.signature, 'base64url')));
  // The same request for an order kept under the current profile gets none.
  const before = cryptoCalls.signs;
  await assert.rejects(async () => wire.signWireResponse(request, 200, BODY, await context(current)), { code: 'tp1_profile_mismatch' });
  assert.equal(cryptoCalls.signs, before);
});

test('an unknown profile, another chain and an earlier discovery document are never signed', async t => {
  const { binding, current, role } = await seller(t);
  const answer = profile => wire.wireEnvelopeSigningBytes({ ...responsePayload(requestPayload(binding, PATH), 200, BODY), profile });
  const before = cryptoCalls.signs;
  for (const profile of [
    { ...current, revision: 'TEST-unknown' },
    { ...earlier(current), pinVersion: 'another-pin' },
    { ...earlier(current), modules: { ...current.modules, CORE: '9.9' } },
    { ...earlier(current), chainIdentity: 'e'.repeat(64) },
  ]) {
    const signer = await role('read-answer', { body: BODY });
    const refused = await refusalOf(() => signer.sign(answer(profile)));
    assert.deepEqual([refused?.code, refused?.details], ['seller_key_role_refused', 'wrong-binding-or-seller']);
  }
  const discovery = await role('discovery');
  const refused = await refusalOf(() => discovery.sign(wire.discoverySigningBytes(discoveryPayload(binding, { profile: earlier(current) }))));
  assert.deepEqual([refused?.code, refused?.details], ['seller_key_role_refused', 'wrong-binding-or-seller']);
  assert.equal(cryptoCalls.signs, before);
});
