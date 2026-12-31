// With the Phase 1 switch on, each place of the seller that asks for an order's kind reads it from the profile saved for that order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// This process alone runs with the switch on.
registerHooks({ load: (url, context, next) => (url === new URL('../../../dist/wire/revision.js', import.meta.url).href
  ? { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true } : next(url, context)) });
const { accountingFixture, JOB, JOB2 } = await import('./helpers/reservation-accounting-fixture.mjs');
const { ORDINARY_PROFILE, PUBLIC_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createSellerAuthorityReader } = await import('../src/dacs/authority-reader.mjs');
const { createClosedBootstrapGate } = await import('../src/dacs/closed-bootstrap-gate.mjs');
const { SELLER_PROFILE, sessionAdmissionProblem, twoSidedProfile } = await import('../src/dacs/session-admission.mjs');
const { paymentAssignments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
const { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');

const BUYER = `did:demos:agent:${'a'.repeat(64)}`, SELLER = `did:demos:agent:${'b'.repeat(64)}`, PIN = { listingId: 'TEST', version: 1, contentHash: 'c'.repeat(64) };
const OTHER_PIN = { ...ORDINARY_PROFILE, pinVersion: 'another-pin' };

test('the saved profile of an order decides its kind, and one that fits neither kind is refused', () => {
  assert.notEqual(PUBLIC_PROFILE.revision, 'TP-1');
  assert.equal(twoSidedProfile(ORDINARY_PROFILE), false);
  assert.equal(twoSidedProfile(PUBLIC_PROFILE), true);
  assert.throws(() => twoSidedProfile(OTHER_PIN), /invalid saved purchase profile/);
  const saved = new Map([[JOB, ORDINARY_PROFILE], [JOB2, OTHER_PIN]]);
  const gate = createClosedBootstrapGate({ admission: () => ({ state: 'settled', contextOutcome: 'success' }), purchaseProfile: (jobId) => saved.get(jobId) ?? null, profile: PUBLIC_PROFILE });
  assert.equal(gate({ route: DACS_SELLER_HTTP_PATHS.payments, jobId: JOB }), null);
  assert.equal(gate({ route: DACS_SELLER_HTTP_PATHS.payments, jobId: JOB2 }).code, 'tp1_purchase_profile_mismatch');
  const query = { jobId: JOB, buyer: BUYER, buyerBundleHash: 'd'.repeat(64), seller: SELLER, listingPin: PIN };
  const party = (role, claim) => ({ role, claim, standardRevision: SELLER_PROFILE.standardRevision, documentVersions: SELLER_PROFILE.documentVersions });
  const answer = { disposition: 'admitted', jobId: JOB, buyer: BUYER, buyerBundleHash: query.buyerBundleHash, listingPin: PIN, participants: [party('buyer', BUYER), party('seller', SELLER)] };
  assert.equal(sessionAdmissionProblem(answer, { ...query, purchaseProfile: ORDINARY_PROFILE }), null);
  assert.equal(sessionAdmissionProblem(answer, { ...query, purchaseProfile: OTHER_PIN }), 'the purchase profile is not active or kept here');
});

test('the authority reader names the seller under the profile saved for the order, and under the build for a new order and discovery', async () => {
  const read = createSellerAuthorityReader({ connectionAuthority: async () => ({ ok: true }), identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim: SELLER, listingPin: PIN,
    bootstrap: { current: () => ({ buyer: BUYER, seller: SELLER, listingPin: PIN }) }, retainedJob: () => null, savedProfile: (jobId) => (jobId === JOB ? ORDINARY_PROFILE : null),
    participantImplementations: { entriesFor: () => [{ claim: BUYER, revoked: false, evidence: 'TEST', profile: ORDINARY_PROFILE, modules: SELLER_PROFILE.documentVersions }] } });
  const own = async (sessionId, participants) => (await read({ local: {}, sessionId, participants })).participants.find(({ claim }) => claim === SELLER).profile;
  assert.deepEqual(await own(JOB, [BUYER, SELLER]), ORDINARY_PROFILE);
  assert.equal((await own(JOB2, [BUYER, SELLER])).revision, PUBLIC_PROFILE.revision);
  assert.equal((await own(DACS_SELLER_DISCOVERY_FORMAT, [SELLER])).revision, PUBLIC_PROFILE.revision);
});

test('an open ordinary order and one of no readable kind do not close the seller, and the unpaid check compares under the saved profile', async (t) => {
  const f = await accountingFixture(t), { db, transaction, keepPurchaseProfileWithin, countProfileHolds } = sellerStoreInternals(f.store());
  const count = () => countProfileHolds({}, { verify: () => ({ ok: false }) }, SELLER, { profile: PUBLIC_PROFILE });
  transaction(() => keepPurchaseProfileWithin(JOB, ORDINARY_PROFILE));
  assert.equal(count(), 0);
  transaction(() => keepPurchaseProfileWithin(JOB2, PUBLIC_PROFILE));
  assert.equal(count(), 1, 'a two-sided order that fails its own check still counts');
  const { profileOf } = paymentAssignments({ agent: {}, db, seller: SELLER, profile: PUBLIC_PROFILE, inspectOperation: () => null });
  assert.deepEqual([profileOf(JOB), profileOf(JOB2)], [ORDINARY_PROFILE, PUBLIC_PROFILE]);
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run('{', JOB2);
  assert.equal(count(), 0);
  assert.deepEqual(profileOf(JOB2), PUBLIC_PROFILE);
});
