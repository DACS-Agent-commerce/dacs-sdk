import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import './test-loader.mjs';
import { identityBundleHash } from '@kynesyslabs/dacs';
import { buyer, seller, JOB } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { time } from '../../packages/dacs-seller/test/helpers/seller-checks-world.mjs';
import { sellerWorld, next } from '../../packages/dacs-seller/test/helpers/buyer-credential-world.mjs';
import { buyerReadOptions } from '../../packages/dacs-seller/src/dacs/buyer-credential-read.mjs';
import { attachIdentityPresentation } from '../../packages/dacs-client/src/dacs/listing.mjs';
import { earlyRelease } from './early-chain.mjs';
import { signedListing } from './dated-listing.mjs';
import { domainProof, prepareBuyerAnswer, readCredentials } from './dated-domain.mjs';

test('a different domain signer or an earlier job cannot supply a deadline on the next admission', async t => {
  t.mock.method(Date, 'now', () => time);
  const directory = mkdtempSync(join(tmpdir(), 'dated-binding-'));
  const listing = signedListing(seller, time), account = buyer.address.slice(2);
  const { approvedPolicyDigest: policyDigest } = earlyRelease();
  let bundle, w;
  t.after(() => { w?.close(); rmSync(directory, { recursive: true, force: true }); });
  function reopen() {
    w?.close();
    w = sellerWorld(directory, { listing, policyDigest }, {
      seller: seller.claim, buyer: buyer.claim, openingDigest: policyDigest,
      present(job, nonce) {
        const challenge = { sessionNonce: nonce, expiresAt: time + 60_000 };
        const prepared = prepareBuyerAnswer({}, { job, issuer: seller.claim, address: buyer.address, claims: [],
          challenge, evaluation: { evaluator: seller.claim, session: { job } }, time: { now: time, uncertainty: 17 } });
        bundle = attachIdentityPresentation(prepared.patch.identity, buyer.signBytes(Buffer.from(prepared.message)).toString('hex'));
        return bundle;
      },
    });
  }
  const register = signer => domainProof(account, signer.signBytes(Buffer.from('dacs-domain:v1:buyer.example.com:' + account)).toString('hex'));
  const read = jobId => readCredentials({ jobId, bundle, signedBy: account, checkedBy: seller.claim,
    ...buyerReadOptions(listing.buyerRequirement), earlier: null, evaluatedAt: time, acceptInCode: false },
  { savedPass: () => null, listedLinks: assert.fail });
  reopen();
  register(buyer);
  const first = await w.begin(JOB);
  const prior = await read(JOB);
  assert.equal(prior.read.credentials[0].decision, 'pass');
  w.save({ ...first, answer: prior });
  const saved = w.admission.credentialRead(JOB);
  assert.equal(saved.countsUntil, time + 60_000);
  reopen();
  register(seller);
  const second = await w.begin(next);
  const bad = await read(next);
  assert.notEqual(identityBundleHash(bundle), saved.bundleHash);
  assert.notEqual(bad.read.credentials[0].decision, 'pass');
  assert.deepEqual(bad.keep, []);
  for (const answer of [bad, prior, prior]) {
    assert.throws(() => w.save({ ...second, answer }), { code: 'PROFILE-JOB-HELD' });
    assert.equal(w.row(next).vetOperationId, null);
    assert.equal(w.admission.credentialRead(next), null);
    assert.deepEqual(w.admission.credentialRead(JOB), saved);
  }
  register(buyer);
  const current = await read(next);
  w.save({ ...second, answer: current });
  reopen();
  assert.deepEqual(w.admission.credentialRead(next), { jobId: next, bundleHash: identityBundleHash(bundle), countsUntil: time + 60_000 });
  assert.deepEqual(w.admission.credentialRead(JOB), saved);
});
