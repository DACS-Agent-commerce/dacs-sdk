// An ordinary order goes on as before the two-sided purchase existed. A two-sided order keeps its stricter rules.
import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, identityBundleHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { SELLER_PROFILE, ordinaryOrder } from '../src/dacs/session-admission.mjs';
import { createAcceptedContinuation } from '../src/dacs/seller-context-continuation.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { buyerAdmission, saveBuyerAdmission } from './helpers/two-sided-order.mjs';
import { keepPurchaseProfileIfMissing } from './helpers/bound-transport-store.mjs';
import { BUYER, JOB, PIN, SELLER } from './helpers/reservation-accounting-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const TIME = 1790000000000;
const directoryOf = t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-ordinary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

test('an order is ordinary only while neither its saved session nor its kept profile names a two-sided purchase', () => {
  assert.equal(ordinaryOrder({}, () => undefined), true);
  assert.equal(ordinaryOrder({}, () => PUBLIC_PROFILE), true);
  for (const session of [null, undefined, { twoSidedProfile: FIXTURE_PROFILE }, { proofStart: null }]) assert.equal(ordinaryOrder(session, () => undefined), false);
  for (const read of [() => FIXTURE_PROFILE, () => null, () => { throw new Error('TEST unreadable'); }]) assert.equal(ordinaryOrder({}, read), false);
});

test('an accepted ordinary order without a kept profile continues; a two-sided one is refused', async t => {
  const bundle = { presentedBy: BUYER.claim, sessionNonce: 'a'.repeat(64), presentation: { proof: 'TEST-fixture' } }, buyerBundleHash = identityBundleHash(bundle);
  const admission = { disposition: 'admitted', jobId: JOB, buyer: BUYER.claim, buyerBundleHash, listingPin: PIN,
    participants: [{ role: 'buyer', claim: BUYER.claim, ...SELLER_PROFILE }, { role: 'seller', claim: SELLER.claim, ...SELLER_PROFILE }] };
  const accepted = { buyerBundleText: canonicalize(bundle), buyerBundleHash, admission };
  const journal = openWireRequestJournal(realpathSync(directoryOf(t)), { leaseMs: 300_000, clock: () => TIME });
  const continueAccepted = createAcceptedContinuation({ wire: { journal, tuple: () => null }, seller: SELLER.claim, pin: PIN, checkPolicy: async () => {},
    admissionRecord: () => ({ state: 'running' }), revalidate: async () => {}, assertLive() {} });
  const request = { jobId: JOB }, input = { body: { buyerIdentityBundle: bundle }, delegationExpiresAt: TIME };
  assert.equal(await continueAccepted(request, input, { accepted, twoSided: false }), null);
  await assert.rejects(continueAccepted(request, input, { accepted, twoSided: true }), { code: 'session_admission_unavailable', status: 503 });
});

test('only a two-sided order is closed by its own delivery proof, whichever kind the seller now starts', t => {
  for (const twoSided of [false, true]) {
    const now = () => TIME, payload = { jobId: JOB, buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN, path: PATHS.proposals };
    const store = createSellerTransportStore({ path: join(directoryOf(t), 'transport.sqlite'), now, buyerAdmission: twoSided ? buyerAdmission : null,
      wireOperationView: () => ({ state: 'completed', delivered: true }) });
    t.after(() => store.close());
    const internals = sellerStoreInternals(store);
    const capacity = createPurchaseCapacity({ store, now, sessionState: internals.sessionState, finishedOrder: () => true });
    internals.transaction(() => {
      if (twoSided) saveBuyerAdmission(store, payload, TIME); else keepPurchaseProfileIfMissing(store, JOB, PUBLIC_PROFILE, TIME);
      capacity.allocateWithin(payload);
    });
    capacity.releaseTerminalAllocations();
    assert.equal(capacity.capacityReport().allocations[0].state, twoSided ? 'released' : 'live');
  }
});
