import { join } from 'node:path';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createContextAdmissionTransaction } from '../../src/dacs/seller-admission-transaction.mjs';
import { SELLER_PROFILE } from '../../src/dacs/session-admission.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
import { buyer as defaultBuyer, seller as defaultSeller, day, time, jobId, pass } from './seller-checks-world.mjs';

export const policyDigest = 'c'.repeat(64);
export const listing = { listingId: 'seller-listing', listingVersion: 1, buyerRequirement: { requirementVersion: '1', required: [
  { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 2 * day / 1000, parameters: { verificationMethod: 'demos-gcr-domain' } },
  { scheme: 'lei', verificationRequired: true, recipeVersion: 1, maxAge: day / 1000, parameters: { verificationMethod: 'consensus-backed-proxy' } },
] } };
export const until = time + day / 2;
export const next = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const hash = value => sha256Hex(canonicalize(value));
export const mark = body => 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(body));
export const pin = item => ({ listingId: item.listingId, version: item.listingVersion, contentHash: contentHash(item) });

export function answerFor(id, bundleHash) {
  const credential = (claim, verifiedAt, controlled, reason, method) => ({
    claim, decision: 'pass', standing: 'checked', controlled, reason, method,
    readFor: id, verifiedAt, fetchedAt: controlled ? time : verifiedAt, validUntil: verifiedAt + 10 * day,
    countsUntil: verifiedAt + 10 * day, limitSec: 864000, rules: { source: 'in-code', version: 1, signedBy: policyDigest },
  });
  const credentials = [credential(pass.claim, time - day, true, 'authenticated', pass.method),
    credential('lei:5493001KJTIIGC8Y1R12', time - day / 2, false, 'current', 'consensus-backed-proxy')];
  return { read: { jobId: id, bundleHash, judgedAt: time, credentials, notGiven: [] },
    keep: [{ ...pass, readFor: id, validUntil: credentials[0].validUntil }], drop: [], reused: [] };
}

export function sellerWorld(directory, options = {}, {
  buyer = defaultBuyer, seller = defaultSeller, present, openingDigest = policyDigest,
} = {}) {
  const state = { now: time, paid: false, committed: false, ...options };
  const now = () => state.now;
  const store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now,
    wireOperationView: () => ({ state: 'none' }), readPaymentState: () => ({ started: state.committed, paid: state.paid }),
    retainsCommitmentWork: () => state.committed, holdsPayment: () => state.paid, retainsOrder: () => state.committed });
  const internals = sellerStoreInternals(store);
  const { db } = internals;
  const capacity = createPurchaseCapacity({ store, now, sessionState: internals.sessionState });
  const item = options.listing ?? structuredClone(listing);
  const listingPin = pin(item);
  const ports = { seller, listing: item, policyDigest: options.policyDigest ?? policyDigest,
    save: ({ keep }) => {
      if (!db.inTransaction) throw new Error('pass outside transaction');
      for (const p of keep) db.prepare('INSERT OR REPLACE INTO credential_passes VALUES (?, ?, ?, ?, ?)').run(p.checkedBy, p.claim, p.method, p.validUntil, JSON.stringify(p));
    } };
  db.exec('CREATE TABLE IF NOT EXISTS credential_passes (checked_by TEXT, claim TEXT, method TEXT, valid_until INTEGER, pass TEXT, PRIMARY KEY (checked_by, claim, method))');
  const wire = options.bind?.({ state, store, db, item, ports, now, admission: () => admission });
  const admission = createContextAdmissionTransaction({ store, capacity, now, ready: () => true, stopped: () => false,
    policy: { reserve: async () => null, release: async () => {} }, buyerCredentials: ports, ...wire?.admission,
    effectEvidence: async row => Object.values(row.vetAddresses).map(address => ({ address, kind: 'no-intent' })),
    inspectContextOutcome: () => ({ state: 'none' }), completeWire: () => {}, deadlines: { policyMs: 10000 } });
  const route = wire?.bind();
  if (options.reread) wire.admission.buyerCredentials.read = options.reread;
  admission.addAcceptanceHook(({ jobId }) => {
    const bytes = Buffer.from('opening ' + jobId);
    internals.keepPurchaseProfileWithin(jobId, FIXTURE_PROFILE, time, { bytes, hash: sha256Hex(bytes), policyDigest: openingDigest },
      wire ? wire.buyerAdmission.admitted(jobId, buyer, time) : null);
  });

  async function begin(id = jobId) {
    const challengeScopeHash = hash('challenge');
    const { sessionNonce: nonce } = store.challenges.issue({ jobId: id, buyer }, challengeScopeHash);
    const bundle = present ? present(id, nonce) : { bundleVersion: '1', presentedBy: buyer, presentedAt: time, sessionNonce: nonce,
      claims: [{ ref: buyer }, { ref: pass.claim }, { ref: 'lei:5493001KJTIIGC8Y1R12' }],
      presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature: 'A'.repeat(86) }] } };
    const buyerBundleText = canonicalize(bundle), bundleHash = identityBundleHash(bundle), presentationHash = hash(bundle);
    const { owner } = store.challenges.attempt({ nonce, jobId: id, buyer, challengeScopeHash, presentationHash, path: 'context' });
    const accepted = { buyerBundleText, buyerBundleHash: bundleHash, admission: {
      disposition: 'admitted', jobId: id, buyer, buyerBundleHash: bundleHash, listingPin,
      participants: [{ role: 'buyer', claim: buyer, ...SELLER_PROFILE }, { role: 'seller', claim: seller, ...SELLER_PROFILE }] },
      firstAdmission: { challengeExpiresAt: now() + 600000, generatedAt: now(), checkedAt: now() } };
    await admission.begin({ jobId: id, buyer, seller, listingPin, contextScopeHash: hash('context'), nonce, presentationHash,
      owner, accepted, sellerBundlePresentedBy: seller, delegationExpiresAt: null, purchaseProfile: FIXTURE_PROFILE });
    const body = { jobId: id, bundleHash, evaluatedParty: buyer, requirementHash: hash(item.buyerRequirement), overallDecision: 'pass', generatedAt: now() };
    return { body, checkedBy: seller, requirementHash: body.requirementHash, answer: answerFor(id, bundleHash) };
  }
  const save = check => admission.keepVetOperation(check.body.jobId, mark(check.body), check);
  const row = (id = jobId) => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId=?').get(id).record);
  const replace = value => db.prepare('UPDATE kit_context_admissions SET record=? WHERE jobId=?').run(JSON.stringify(value), value.jobId);
  const close = () => { wire?.stop(); store.close(); };
  return { admission, db, store, capacity, state, begin, save, row, replace, close, wire, route };
}
