import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { ordinaryStarts } from './helpers/ordinary-start.mjs';

test('cleanup reaches an expired two-sided begin behind 20 ordinary or damaged profiles', async t => {
  const w = await ordinaryStarts(t);
  const twoSided = canonicalize(FIXTURE_PROFILE);
  const protectedProfiles = [canonicalize(PUBLIC_PROFILE), '{', ' ' + twoSided];
  // Keep the eligible job last in both insertion order and the seller/requestId index.
  const kept = [];
  for (let i = 0; i < 20; i++) {
    const { body } = await w.begin(101 + i);
    w.saveProfile(body.scope.jobId, protectedProfiles[i % protectedProfiles.length]);
    kept.push(body);
  }
  const { body: expired } = await w.begin(121);
  w.saveProfile(expired.scope.jobId, twoSided);
  w.sessions().sweep();
  w.advance(10_800_000);
  await w.begin(122);

  const reports = new Set(w.sessions().reports().items.map(row => row.jobId));
  for (const { requestId, scope } of kept) {
    assert.equal(w.row(requestId)?.state, 'completed');
    assert.ok(w.sessions().state(scope.jobId));
    assert.ok(reports.has(scope.jobId));
  }
  assert.equal(w.row(expired.requestId)?.state, undefined);
  assert.equal(w.sessions().state(expired.scope.jobId), null);
  assert.equal(reports.has(expired.scope.jobId), false);
});
