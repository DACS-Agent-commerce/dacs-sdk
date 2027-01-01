import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, generateCanonicalJobId, presentationSignedBytes, sha256Hex } from '@kynesyslabs/dacs';
import { attemptBuyerAnswer, challengeOfRow, checkAnswer } from '../src/dacs/seller-presentation.mjs';
import { bundleAuthentic } from '../src/dacs/seller-context-route.mjs';
import { challengeWorld, JOB, JOB2 } from './helpers/challenge-route-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('only the challenged job can require a saved two-sided evaluation', async t => {
  const w = await challengeWorld(t, { challengeOnly: true });
  const buyer = w.buyer.claim, seller = w.seller.claim;
  function issue(jobId, profile) {
    const challengeScopeHash = sha256Hex(jobId);
    const evaluationInputs = canonicalize({ jobId, buyer, challengeScopeHash, profile });
    const { sessionNonce: nonce } = w.store.challenges.issue({ jobId, buyer }, challengeScopeHash,
      { assertStillLive() {}, evaluationInputs });
    return { jobId, buyer, challengeScopeHash, nonce, path: 'context', presentationHash: sha256Hex(nonce) };
  }
  const ordinary = issue(JOB, PUBLIC_PROFILE);
  const directed = issue(JOB2, FIXTURE_PROFILE);
  const reads = [];
  const attempt = input => attemptBuyerAnswer(w.store.challenges, input, { sessionNonce: input.nonce },
    { seller, savedEvaluation(jobId) { reads.push(jobId); return null; } });

  assert.throws(() => attempt(directed), { code: 'session_admission_unavailable', status: 503 });
  assert.equal(w.store.challenges.retained(directed.nonce).state, 'issued');
  const { owner, twoSided } = attempt(ordinary);
  assert.equal(twoSided, false);
  assert.deepEqual(reads, [JOB2]);
  w.store.challenges.recordFailed(owner, ordinary.nonce, 'buyer_bundle_unauthenticated', 409);
  const replay = () => assert.throws(() => attempt(ordinary), { code: 'context_challenge_failed' });
  replay();
  w.restart();
  replay();
  assert.throws(() => attempt(directed), { code: 'session_admission_unavailable', status: 503 });
  assert.equal(w.store.challenges.retained(directed.nonce).state, 'issued');
  const next = issue(generateCanonicalJobId(), PUBLIC_PROFILE);
  assert.equal(attempt(next).kind, 'validate');
  assert.deepEqual(reads, [JOB2, JOB2]);

  const evaluation = { session: { job: JOB2, parties: { buyer, seller } }, evaluator: seller, subject: buyer,
    requirement: sha256Hex('requirement') };
  const body = { bundleVersion: '1', presentedBy: buyer, presentedAt: w.state.time, sessionNonce: directed.nonce,
    claims: [{ ref: buyer }, { ref: w.other.claim }] };
  const signature = w.buyer.signBytes(Buffer.from(presentationSignedBytes(body))).toString('base64url');
  const bundle = { ...body, presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature }] } };
  const saved = attemptBuyerAnswer(w.store.challenges, { ...directed, presentationHash: sha256Hex(canonicalize(bundle)) },
    bundle, { seller, savedEvaluation: () => evaluation });
  assert.equal(saved.twoSided, true);
  assert.deepEqual(saved.evaluation, evaluation);
  assert.equal(bundleAuthentic(bundle), false);
  const challenge = challengeOfRow(w.store.challenges.retained(directed.nonce), saved.evaluation);
  assert.deepEqual(checkAnswer(bundle, challenge).claims.map(claim => claim.standing), ['control proved', 'present']);
});
