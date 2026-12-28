// The read-only hint a signed Agreement state answer carries for the job's one withheld CREATE.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { resumeAllSuspended } from './helpers/effect-boundary-fixture.mjs';
import { PAST_LEASE_MS, assertWithheld, ownKeyWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';

const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');

test('a signed state answer carries resumeHint for exactly one withheld commitment CREATE of the authenticated job and none for no candidate, an earlier possible broadcast or another job; adding the hint preserves the same answer object\'s non-enumerable COSIGNATURE_ANSWER marker from the state read, so with and without a hint its send pass runs before the signed read answer is sent, while a stopped seller withholds that co-signature; the hint grants nothing', { timeout: 300_000 }, async (t) => {
  const r = await ownKeyWorld(t, { deployment: windowDeployment(t) });
  const jobId = resumeJob(31), otherJob = resumeJob(32);
  assert.equal((await r.commit(otherJob)).status, 200, 'another job commits');
  const plain = await r.state(otherJob);
  assert.deepEqual([plain.status, plain.signed, Object.hasOwn(plain.body, 'resumeHint')], [200, true, false], 'no candidate: no hint');
  assert.equal(typeof plain.body.contribution?.signature?.value, 'string', 'the state answer carries the co-signature');

  await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  const before = r.effects();
  const hinted = await r.state(jobId);
  assert.deepEqual([hinted.status, hinted.signed], [200, true]);
  assert.deepEqual(hinted.body.resumeHint, { path: PATHS.commitments, ...(await r.scope(jobId)) }, 'the hint names the one withheld commitment CREATE');
  assert.equal(typeof hinted.body.contribution?.signature?.value, 'string', 'the hinted answer still carries the co-signature');
  assert.equal(Object.hasOwn((await r.state(otherJob)).body, 'resumeHint'), false, 'another job\'s state answer has no hint');
  assert.deepEqual(r.effects(), before, 'the hint grants nothing: nothing was confirmed or broadcast');
  assert.equal(await r.eligibility(jobId), 'never-transmitted');

  // Each answer's co-signature goes out only in the send pass the marker hands to the handler, and that pass reads the stop: a
  // stopped seller refuses both answers there, before either is sent.
  const kill = join(r.files.dataDirectory, 'KILL');
  writeFileSync(kill, '');
  const stoppedHinted = await r.state(jobId), stoppedPlain = await r.state(otherJob);
  rmSync(kill);
  for (const [label, stopped] of [['the hinted answer', stoppedHinted], ['the answer without a hint', stoppedPlain]]) {
    assert.deepEqual([stopped.status, stopped.body.error, Object.hasOwn(stopped.body, 'contribution')], [503, 'seller_stopped', false],
      `a stopped seller withholds ${label}: ${JSON.stringify(stopped.body)}`);
  }
  // Each refused answer suspended its co-signature: removing KILL clears nothing, and only an explicit resume sends it again.
  const suspended = await r.state(jobId);
  assert.deepEqual([suspended.status, suspended.body.error], [503, 'seller_stopped'], 'once KILL is removed the suspended answer stays refused');
  assert.equal((await resumeAllSuspended(r.files.dataDirectory)).length, 2, 'the hinted and the plain answer were each suspended');
  assert.equal((await r.state(jobId)).body.resumeHint.hash, hinted.body.resumeHint.hash, 'after an explicit resume the hinted answer is sent again');

  // An earlier possible broadcast: the resume's broadcast answer is lost, so the CREATE is no longer proven withheld.
  r.clock.advance(2 * PAST_LEASE_MS);
  const lose = r.world.addReply((row) => (row.body?.params?.[0]?.extra === 'broadcastTx' ? Promise.reject(new Error('TEST the broadcast answer was lost')) : undefined));
  await r.commit(jobId, { resume: true });
  lose();
  assert.equal(await r.eligibility(jobId), 'earlier-possible');
  const after = await r.state(jobId);
  assert.deepEqual([after.status, Object.hasOwn(after.body, 'resumeHint')], [200, false], 'an earlier possible broadcast has no hint');
});

test('an anchor-held Deliverable alone gives no resume hint', { timeout: 300_000 }, async (t) => {
  const r = await ownKeyWorld(t), jobId = resumeJob(34), deliverable = deliverableAddress(jobId);
  await assertWithheld(r, jobId, await r.pay(jobId, { withhold: deliverable }), deliverable);
  const answer = await r.state(jobId);
  assert.deepEqual([answer.status, Object.hasOwn(answer.body, 'resumeHint')], [200, false],
    'a payment\'s Deliverable CREATE is resumed from the Deliverable journal, and the anchor never keeps that CREATE');
});
