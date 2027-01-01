// The deployment fixture installs its host hook before the host world loads.
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownKeyWorld, resumeJob, assertWithheld } from './helpers/seller-resume-host-world.mjs';

test('ordinary recovery resumes one withheld commitment CREATE across stop, repeat and next purchase', { timeout: 300_000 }, async t => {
  const r = await ownKeyWorld(t, { deployment: lostDeployment(t) });
  const job = resumeJob(31);
  const bytes = await assertWithheld(r, job, await r.commit(job, { withhold: true }));
  assert.equal((await r.signatures(job)).resumed, 1);
  const confirmed = r.confirms(job).length;
  await r.restart();
  r.clock.advance(600_001);
  const before = await r.signatures(job);
  const resumed = await r.commit(job, { resume: true });
  assert.deepEqual([resumed.status, resumed.body.status], [200, 'committed'], JSON.stringify(resumed.body));
  assert.equal(r.ledgerHas(resumed.proof), true);
  assert.deepEqual(r.broadcasts(job), [bytes]);
  const repeat = await r.commit(job, { resume: true });
  assert.equal(r.ledgerHas(repeat.proof), false);
  assert.deepEqual(repeat.body, resumed.body);
  assert.deepEqual(await r.signatures(job), before);
  assert.equal(r.confirms(job).length, confirmed);
  assert.deepEqual(r.broadcasts(job), [bytes]);
  const next = resumeJob(32);
  const agreement = await r.agree(next);
  assert.ok(agreement.agreementHash);
  const other = await r.commit(next);
  // At this clock the Phase 0 node fixture does not establish finality for the next job.
  assert.deepEqual([other.status, other.body.error], [503, 'operation_uncertain'], JSON.stringify(other.body));
  assert.equal(r.confirms(next).length, 1);
  assert.equal(r.broadcasts(next).length, 1);
  assert.equal((await r.signatures(job)).resumed, before.resumed);
  assert.deepEqual(r.broadcasts(job), [bytes]);
});
