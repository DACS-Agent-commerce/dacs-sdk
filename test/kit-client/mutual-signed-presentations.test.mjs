import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openWorld } from '../../packages/dacs-client/test/helpers/buyer-presentation-world.mjs';
import { canonicalize, expectedEvaluations, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { attachIdentityPresentation } from '../../packages/dacs-client/src/dacs/listing.mjs';
import { buyerNonceIsUsedUp } from '../../packages/dacs-client/src/dacs/buyer-presentation.mjs';
import { attemptBuyerAnswer, buyerBundleMayLeave, challengeOfRow, checkAnswer, prepareSellerAnswer } from '../../packages/dacs-seller/src/dacs/seller-presentation.mjs';
import { fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { testWallet } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { admittedSession } from '../../packages/dacs-seller/test/helpers/challenge-api.mjs';
import { createSellerTransportStore } from '../../packages/dacs-seller/test/helpers/bound-transport-store.mjs';
import { listingPin } from '../../packages/dacs-seller/src/dacs/purchase-protocol.mjs';
import { FIXTURE_PROFILE } from '../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs';

// Exercise both presentation stores and signed bundles separately from the relay's simulated roles.
test('the same signed presentations survive a lost answer, a restart and a second purchase', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-mutual-signed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The approval window checks the wall clock even with a fixed presentation clock.
  const T0 = Date.now();
  const parties = { buyer: testWallet(1), seller: testWallet(2), stranger: testWallet(3) };
  const listing = fixtureListing(parties.seller, { now: T0 });
  const open = () => createSellerTransportStore({ path: join(directory, 'seller.sqlite'), now: () => T0 });
  let store = open();
  t.after(() => store.close());
  let client = await openWorld({ path: join(directory, 'buyer.sqlite'), parties, time: { now: T0, uncertainty: 0 } }).present();
  t.after(() => client.close());
  const nonces = new Set();
  for (let i = 0; i < 2; i++) {
    const order = await client.open();
    const { jobId } = order;
    assert.equal(client.jobs.read(jobId).standing, 'unpaid');
    const { session, requirements } = client.jobs.read(jobId);
    const { evaluations } = expectedEvaluations(session, requirements);
    const party = { jobId, buyer: parties.buyer.claim }, challengeScopeHash = sha256Hex(jobId);
    const evaluationInputs = canonicalize({ ...party, challengeScopeHash, profile: FIXTURE_PROFILE });
    const { sessionNonce: c2, expiresAt } = store.challenges.issue(party, challengeScopeHash, { evaluationInputs, assertStillLive() {} });
    assert.equal(buyerBundleMayLeave(store.challenges, c2), false);
    const { message } = client.prepareAnswer(order, { sessionNonce: c2 });
    assert.equal(typeof message, 'string');
    client = await client.restart();
    assert.deepEqual(client.prepareAnswer(order, { sessionNonce: c2 }), { refusal: 'already-asked' });
    const protocol = client.protocol(order);
    const p2 = attachIdentityPresentation(protocol.identity, parties.buyer.signBytes(Buffer.from(message)).toString('base64url'));
    assert.equal(buyerNonceIsUsedUp({ ...protocol, buyerBundle: p2 }), false);
    const buyerBundleText = canonicalize(p2), buyerBundleHash = identityBundleHash(p2);
    const input = { ...party, challengeScopeHash, path: 'context', nonce: c2, presentationHash: sha256Hex(buyerBundleText) };
    const seller = parties.seller.claim;
    const take = () => attemptBuyerAnswer(store.challenges, input, p2, { seller, savedEvaluation: () => evaluations.sellerAboutBuyer });
    const attempt = take();
    assert.equal(attempt.kind, 'validate');
    assert.equal(buyerBundleMayLeave(store.challenges, c2), true);
    const checked = checkAnswer(p2, challengeOfRow(store.challenges.retained(c2), attempt.evaluation));
    assert.deepEqual(checked.presented.bundle, p2);
    const admission = admittedSession({ jobId, bundle: p2, bundleHash: buyerBundleHash, seller, listingPin: listingPin(listing) });
    assert.equal(store.challenges.accept(attempt.owner, c2, { buyerBundleText, buyerBundleHash, admittedAt: T0, admission,
      firstAdmission: { challengeExpiresAt: expiresAt, checkedAt: T0, generatedAt: T0 } }), true);
    store.close();
    store = open();
    assert.equal(take().accepted.buyerBundleText, buyerBundleText);
    assert.equal(buyerBundleMayLeave(store.challenges, c2), true);

    const key = randomUUID();
    const issued = await client.ask(order, { idempotencyKey: key });
    assert.equal(issued.refusal, null);
    const { challenge } = issued;
    const evaluation = evaluations.buyerAboutSeller;
    const { bundle, signedBytes } = prepareSellerAnswer(challenge, { evaluation, identity: listing.seller.identity, now: T0 });
    const signature = parties.seller.signBytes(signedBytes).toString('base64url');
    const p1 = { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: parties.seller.claim, signature }] } };
    const c1 = challenge.sessionNonce;
    assert.equal(client.nonceStanding(jobId, c1), 'open');
    const child = client.start({ steps: [{ call: 'receive', claim: parties.seller.claim, message: { jobId, identityBundle: p1 } }] });
    const [accepted] = await child.finished;
    assert.equal(accepted.refusal, null);
    client = await client.restart();
    assert.equal(client.nonceStanding(jobId, c1), 'used-up');
    assert.deepEqual(client.accepted(jobId).presented.bundle, p1);
    assert.equal((await client.answer(order, p1)).refusal, 'already-used');
    assert.deepEqual(client.states(order), ['accepted']);
    nonces.add(c1);
    nonces.add(c2);
  }
  assert.equal(nonces.size, 4);
});
