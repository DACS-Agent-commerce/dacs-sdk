import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPresentation, identityBundleHash, presentationSignedBytes } from '@kynesyslabs/dacs';
import { MAX_INPUT_BYTES } from '@kynesyslabs/dacs/ingress/v1';
import { fixtureIdentityBundle, fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { buyer, NOW, seller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { checkAnswer, prepareSellerAnswer } from '../../packages/dacs-seller/src/dacs/seller-presentation.mjs';

test('the seller prepares only a checked bundle and both parties refuse an oversized presentation', () => {
  const job = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const evaluation = { evaluator: buyer.claim, subject: seller.claim, session: { job, parties: { buyer: buyer.claim, seller: seller.claim } } };
  const identity = fixtureIdentityBundle(seller, NOW);
  const issue = sessionNonce => ({ issuer: buyer.claim, jobId: job, seller: seller.claim, sessionNonce, expiresAt: NOW + 1000 });
  const challenge = nonce => ({ nonce, for: evaluation });
  const prepare = (bundle, nonce) => prepareSellerAnswer(issue(nonce), { evaluation, identity: bundle, now: NOW });
  const bad = { ...identity, claims: [] };
  assert.throws(() => prepare(bad, identity.sessionNonce), /SIGNING-RECORD-INVALID/);
  assert.throws(() => presentationSignedBytes(fixtureListing(seller, { now: NOW })), /SIGNING-RECORD-INVALID/);
  for (const nonce of [identity.sessionNonce, 'b'.repeat(64)]) {
    const large = { ...identity, sessionNonce: nonce, extra: 'x'.repeat(MAX_INPUT_BYTES) };
    assert.throws(() => prepare(large, nonce), /BYTE-LIMIT-EXCEEDED/);
    const rejected = checkPresentation(large, challenge(nonce));
    assert.deepEqual(rejected, { ok: false, refusal: 'malformed' });
    const prepared = prepare(identity, nonce);
    const expected = 'dacs-bundle-presentation:v1:' + identityBundleHash(prepared.bundle);
    assert.equal(Buffer.from(prepared.signedBytes).toString(), expected);
    const signature = seller.signBytes(Buffer.from(expected)).toString('base64url');
    const bundle = { ...prepared.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature }] } };
    assert.deepEqual(presentationSignedBytes(bundle), prepared.signedBytes);
    assert.equal(checkPresentation(bundle, challenge(nonce)).ok, true);
    assert.deepEqual(checkAnswer(bundle, prepared.challenge).presented.bundle, bundle);
  }
});
