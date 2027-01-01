// Both identity checks of one purchase with real signatures: the buyer's own module on its purchase database and the seller's own
// ledger and answer functions on its store. No network is between them; each side is given the other's message directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorld } from '../../packages/dacs-client/test/helpers/buyer-presentation-world.mjs';
import { admittedSession } from '../../packages/dacs-seller/test/helpers/challenge-api.mjs';
import { createSellerTransportStore } from '../../packages/dacs-seller/test/helpers/bound-transport-store.mjs';
import { FIXTURE_PROFILE } from '../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs';

const { canonicalize, expectedEvaluations, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { attachIdentityPresentation } = await import('../../packages/dacs-client/src/dacs/listing.mjs');
const { attemptBuyerAnswer, buyerBundleMayLeave, challengeOfRow, checkAnswer, prepareSellerAnswer } = await import('../../packages/dacs-seller/src/dacs/seller-presentation.mjs');

const PIN = { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) };
const REQUIREMENT = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
const PROVED = 'control proved';

async function openBoth(t) {
  const directory = mkdtempSync(join(tmpdir(), 'mutual-signed-'));
  const time = { now: Date.now(), uncertainty: 0 }, now = () => time.now, path = join(directory, 'transport.sqlite');
  const both = { time, buyer: await openWorld({ path: join(directory, 'purchases.sqlite'), time }).present(), store: createSellerTransportStore({ path, now }) };
  t.after(() => { both.buyer.close(); both.store.close(); rmSync(directory, { recursive: true, force: true }); });
  both.restart = async () => {
    both.store.close();
    both.buyer = await both.buyer.restart();
    both.store = createSellerTransportStore({ path, now });
  };
  return both;
}
/** What the seller computes for itself from the purchase's session. */
const sellerEvaluations = ({ buyer: { parties } }, jobId) => expectedEvaluations({ job: jobId, parties: { buyer: parties.buyer.claim, seller: parties.seller.claim } },
  { buyerAboutSeller: REQUIREMENT, sellerAboutBuyer: REQUIREMENT }).evaluations;

/** The seller answers the buyer's challenge with its own signature. */
function sellerAnswer(both, purchase, challenge) {
  const { seller } = both.buyer.parties;
  const { bundle, signedBytes } = prepareSellerAnswer(challenge, { evaluation: sellerEvaluations(both, purchase.jobId).buyerAboutSeller,
    identity: { bundleVersion: '1', presentedBy: seller.claim, claims: [{ ref: seller.claim }] }, now: both.time.now });
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature: seller.sign(signedBytes) }] } };
}
/** The seller takes the buyer's signed bundle: one attempt, one check and, for a first answer, the saved acceptance. */
function takeBuyerAnswer(both, purchase, bundle) {
  const { store, time, buyer: { parties } } = both, nonce = bundle.sessionNonce, scope = sha256Hex(purchase.jobId);
  const result = attemptBuyerAnswer(store.challenges, { path: 'context', nonce, jobId: purchase.jobId, buyer: parties.buyer.claim, challengeScopeHash: scope,
    presentationHash: sha256Hex(canonicalize(bundle)) }, bundle, { seller: parties.seller.claim, savedEvaluation: (jobId) => sellerEvaluations(both, jobId).sellerAboutBuyer });
  if (result.kind !== 'validate') return { kind: result.kind, bundle: JSON.parse(result.accepted.buyerBundleText) };
  const row = store.challenges.retained(nonce), { claims } = checkAnswer(bundle, challengeOfRow(row, result.evaluation));
  const bundleHash = identityBundleHash(bundle);
  assert.equal(store.challenges.accept(result.owner, nonce, { buyerBundleText: canonicalize(bundle), buyerBundleHash: bundleHash,
    admission: admittedSession({ jobId: purchase.jobId, bundle, bundleHash, seller: parties.seller.claim, listingPin: PIN }), admittedAt: time.now,
    firstAdmission: { challengeExpiresAt: row.expiresAt, generatedAt: time.now, checkedAt: time.now } }), true);
  return { kind: result.kind, claims };
}
/** Both checks of a new purchase up to the two signed bundles; nothing is accepted yet. */
async function signedBothWays(both) {
  const { buyer, store } = both, purchase = await buyer.open();
  const { refusal, challenge } = await buyer.ask(purchase);
  assert.equal(refusal, null);
  const sellerBundle = sellerAnswer(both, purchase, challenge);
  // The saved inputs mark the challenge as one of a two-sided order; without them the ledger takes it for an ordinary one.
  const party = { jobId: purchase.jobId, buyer: buyer.parties.buyer.claim }, challengeScopeHash = sha256Hex(purchase.jobId);
  const evaluationInputs = canonicalize({ ...party, challengeScopeHash, profile: FIXTURE_PROFILE });
  const { sessionNonce } = store.challenges.issue(party, challengeScopeHash, { evaluationInputs, assertStillLive() {} });
  const { message } = buyer.prepareAnswer(purchase, { sessionNonce });
  const buyerBundle = attachIdentityPresentation(buyer.protocol(purchase).identity, buyer.parties.buyer.sign(message));
  assert.notEqual(challenge.sessionNonce, sessionNonce, 'each side asks with its own nonce');
  return { purchase, sellerBundle, buyerBundle };
}
async function accepted(both, { purchase, sellerBundle, buyerBundle }) {
  assert.equal(buyerBundleMayLeave(both.store.challenges, buyerBundle.sessionNonce), false);
  assert.deepEqual(takeBuyerAnswer(both, purchase, buyerBundle), { kind: 'validate', claims: [{ ref: both.buyer.parties.buyer.claim, standing: PROVED }] });
  assert.equal(buyerBundleMayLeave(both.store.challenges, buyerBundle.sessionNonce), true);
  const answer = await both.buyer.answer(purchase, sellerBundle);
  assert.equal(answer.refusal, null);
  assert.deepEqual(answer.accepted.claims, [{ ref: both.buyer.parties.seller.claim, standing: PROVED }]);
}
/** Both sides after a lost reply: the same bytes again change nothing and the saved acceptance is still there. */
async function repeated(both, { purchase, sellerBundle, buyerBundle }) {
  const again = takeBuyerAnswer(both, purchase, buyerBundle);
  assert.deepEqual(again, { kind: 'continuation', bundle: buyerBundle });
  assert.equal((await both.buyer.answer(purchase, sellerBundle)).refusal, 'already-used');
  assert.deepEqual(both.buyer.accepted(purchase.jobId).presented.bundle, sellerBundle);
  assert.deepEqual([both.buyer.states(purchase), both.store.challenges.retained(buyerBundle.sessionNonce).state], [['accepted'], 'accepted']);
}

test('both signed identities are accepted once and stand after a lost reply, a restart and a second purchase', async (t) => {
  const both = await openBoth(t), first = await signedBothWays(both);
  await accepted(both, first);
  await repeated(both, first);
  await both.restart();
  await repeated(both, first);
  const second = await signedBothWays(both);
  await both.restart();
  await accepted(both, second);
  await repeated(both, second);
  await repeated(both, first);
});

test('a signed identity of one direction or one purchase is not taken in the other', async (t) => {
  const both = await openBoth(t), one = await signedBothWays(both), two = await signedBothWays(both);
  assert.equal((await both.buyer.answer(one.purchase, one.buyerBundle)).refusal, 'no-issued-nonce');
  assert.equal((await both.buyer.answer(one.purchase, two.sellerBundle)).refusal, 'no-issued-nonce');
  assert.throws(() => takeBuyerAnswer(both, one.purchase, one.sellerBundle), { code: 'context_challenge_mismatch' });
  assert.throws(() => takeBuyerAnswer(both, one.purchase, two.buyerBundle), { code: 'context_challenge_mismatch' });
  await accepted(both, one);
  await accepted(both, two);
});
