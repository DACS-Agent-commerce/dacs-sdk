// P13b1b test 19 runs here because the kit's operation guard is admitted only by the kit-client runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { storedWorld, PATHS, nonce, sameBodies } from '../../packages/dacs-client/test/helpers/stored-request-fixture.mjs';
import { JOB } from './fixtures.mjs';

test("a replay after a lost response re-signs the stored bytes with a fresh nonce and expiry, accepts the seller's completed answer, and the seller performs one effect", async (t) => {
  const s = await storedWorld(t);
  let effects = 0, lost = true;
  const performed = new Set();
  const respond = async (init) => {
    // The seller's effect boundary: one effect per job, however many requests carry it.
    const { jobId } = nonce(init);
    if (!performed.has(jobId)) { performed.add(jobId); effects++; }
    if (lost) { lost = false; throw new Error('TEST-lost-answer'); }
    return s.reply(init);
  };
  await assert.rejects(s.client({ respond }).propose({ jobId: JOB }), (error) => error.answerClass === 'unknown');
  s.advance(1000);
  await s.client({ respond, readbackReplay: true }).propose({ jobId: JOB });
  sameBodies(s.fetches);
  assert.equal(s.fetches.length, 2);
  assert.equal(effects, 1);
  assert.ok(nonce(s.fetches[1]).expiresAt > nonce(s.fetches[0]).expiresAt);
  assert.equal(s.record(PATHS.proposals).lastClass, 'result');
});
