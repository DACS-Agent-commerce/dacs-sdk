import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorld, presentationOf } from './helpers/buyer-presentation-world.mjs';

async function purchaseStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-close-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'orders.sqlite');
  const w = await openWorld({ path }).present();
  t.after(() => w.close());
  return Object.assign(w, { path });
}

const closed = { status: 409, code: 'context_job_closed' };

test('an expired purchase and an answered purchase cannot issue another challenge', async t => {
  const w = await purchaseStore(t);
  const completed = await w.opened();
  assert.equal((await w.answer(completed, completed.right)).refusal, null);
  const [accepted] = w.rows(completed);
  for (const changes of [{ idempotencyKey: accepted.request }, {}]) {
    assert.deepEqual(await w.ask(completed, changes), { refusal: 'already-answered', reply: closed });
  }
  assert.deepEqual(w.rows(completed), [accepted]);
  const expired = await w.open();
  w.time.now = expired.deadline;
  assert.deepEqual(await w.ask(expired), { refusal: 'job-deadline-passed', reply: closed });
  assert.deepEqual(w.rows(expired), []);
});

test('the seller answering a replaced challenge after clock rollback leaves the newer one live across restart', async t => {
  const w = await purchaseStore(t);
  const p = await w.opened();
  w.time.now = p.challenge.expiresAt;
  const { challenge } = await w.ask(p);
  const newer = w.rows(p)[1];
  w.time.now--;
  const late = { refusal: 'late', reply: { status: 409, code: 'context_challenge_expired' } };
  assert.deepEqual(await w.answer(p, p.right), late);
  const next = await w.restart();
  t.after(() => next.close());
  assert.deepEqual(await next.answer(p, p.right), late);
  assert.deepEqual(next.rows(p)[1], newer);
  next.time.now++;
  const right = presentationOf(next.parties.seller, challenge.sessionNonce);
  assert.equal((await next.answer(p, right)).refusal, null);
  assert.deepEqual(next.states(p), ['late', 'accepted']);
});

test('closing a purchase between attempt and result supersedes the check and frees its place', async t => {
  const w = await purchaseStore(t);
  const p = await w.opened();
  // Use another connection. The first is still unwinding its write lease.
  const closer = await openWorld({ path: w.path, time: w.time, parties: w.parties }).present();
  t.after(() => closer.close());
  w.hooks.afterCommit = () => {
    delete w.hooks.afterCommit;
    assert.deepEqual(w.states(p), ['attempted']);
    closer.transaction(() => {
      closer.jobs.end(p.id, 'TEST-cancelled');
      closer.closeChallenges(p.jobId);
    });
  };
  assert.deepEqual(await w.answer(p, p.right), {
    refusal: 'check-superseded', reply: { status: 409, code: 'context_challenge_failed' },
  });
  closer.close();
  const next = await w.restart();
  t.after(() => next.close());
  assert.deepEqual(next.states(p), ['job-stopped']);
  assert.equal(next.accepted(p.jobId), null);
  assert.deepEqual(await next.answer(p, p.right), { refusal: 'job-closed', reply: closed });
  const other = await next.opened();
  assert.equal((await next.answer(other, other.right)).refusal, null);
});
