import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { attemptBuyerAnswer } from '../src/dacs/seller-presentation.mjs';
import { bundleAuthentic } from '../src/dacs/seller-context-route.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { custodyWorld, buyer, seller, jobOf } from './helpers/delegated-custody-fixture.mjs';
import { presentationFor } from './helpers/context-wire-world.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('only a saved two-sided challenge requires a directed evaluation in the attempt transaction', async t => {
  let world = await custodyWorld(t);
  const scope = sha256Hex('terms');
  const issue = (n, profile) => {
    const party = { buyer: buyer.claim, jobId: jobOf(n) };
    const evaluationInputs = canonicalize({ ...party, seller: seller.claim, profile, challengeScopeHash: scope });
    const { sessionNonce: nonce } = world.store.challenges.issue(party, scope, { evaluationInputs, assertStillLive() {} });
    const bundle = presentationFor(buyer, nonce, world.clock.time);
    assert.ok(bundleAuthentic(bundle));
    return { bundle, input: { ...party, nonce, path: 'context', challengeScopeHash: scope, presentationHash: sha256Hex(canonicalize(bundle)) } };
  };
  const ordinary = issue(1, PUBLIC_PROFILE), directed = issue(2, FIXTURE_PROFILE);
  let reads = 0;
  const attempt = ({ input, bundle }) => attemptBuyerAnswer(world.store.challenges, input, bundle, {
    seller: seller.claim, savedEvaluation() { reads++; return null; },
  });
  assert.throws(() => attempt(directed), { code: 'session_admission_unavailable' });
  assert.equal(world.store.challenges.retained(directed.input.nonce).state, 'issued');
  const first = attempt(ordinary);
  assert.equal(first.kind, 'validate');
  assert.equal(first.evaluation, undefined);
  assert.equal(reads, 1);
  assert.throws(() => attempt(ordinary), { code: 'context_attempt_pending' });
  const { dataDirectory } = world;
  world.close();
  world = await custodyWorld(t, { dataDirectory });
  assert.throws(() => attempt(directed), { code: 'session_admission_unavailable' });
  const db = sellerStoreInternals(world.store).db;
  db.prepare("UPDATE kit_challenges SET evaluationInputs = '{' WHERE nonce = ?").run(directed.input.nonce);
  assert.throws(() => attempt(directed), { code: 'session_admission_unavailable' });
  assert.equal(world.store.challenges.retained(directed.input.nonce).state, 'issued');
  assert.equal(attempt(issue(3, PUBLIC_PROFILE)).kind, 'validate');
  assert.equal(reads, 2);
});
