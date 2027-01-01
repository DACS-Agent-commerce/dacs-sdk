import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { custodyWorld, buyer, jobOf } from './helpers/delegated-custody-fixture.mjs';
import { CHALLENGE_LIFETIME_MS } from './helpers/challenge-route-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('a short two-sided deadline cannot insert or run the issue callback through the store, including after restart', async t => {
  let world = await custodyWorld(t);
  const scope = sha256Hex('terms'), calls = [];
  const issue = (job, deadline, profile = FIXTURE_PROFILE) => {
    const party = { buyer: buyer.claim, jobId: jobOf(job) };
    const evaluationInputs = canonicalize({ ...party, profile, challengeScopeHash: scope });
    return world.store.challenges.issue(party, scope, { evaluationInputs, assertStillLive() {} }, (answer, db) => {
      assert.equal(db.inTransaction, true);
      calls.push(answer.sessionNonce);
    }, deadline);
  };
  const count = () => sellerStoreInternals(world.store).db.prepare('SELECT count(*) AS n FROM kit_challenges WHERE jobId = ?').get(jobOf(1)).n;
  const until = () => world.clock.time + CHALLENGE_LIFETIME_MS;
  const refuse = () => {
    assert.throws(() => issue(1, until() - 1), { code: 'context_challenge_ends_after_job', status: 409 });
    assert.equal(count(), 0);
    assert.deepEqual(calls, []);
  };
  refuse();
  refuse();
  const { dataDirectory } = world;
  world.close();
  world = await custodyWorld(t, { dataDirectory });
  refuse();
  const live = issue(1, until());
  assert.equal(live.expiresAt, until());
  assert.deepEqual(issue(1, until() - 1), live);
  assert.equal(count(), 1);
  assert.deepEqual(calls, [live.sessionNonce, live.sessionNonce]);
  assert.equal(issue(2, null).expiresAt, until());
  assert.equal(issue(3, until() - 1, PUBLIC_PROFILE).expiresAt, until());
  assert.equal(new Set(calls).size, 3);
});
