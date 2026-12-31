// When the buyer gives out no further challenge, and what a replaced or closed challenge still does. Real database file, real signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { holdLock, openWorld, presentationOf } from './helpers/buyer-presentation-world.mjs';

const { BUYER_CHALLENGE_LIFETIME_MS } = await import('../src/dacs/buyer-presentation.mjs');
const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await import('../src/purchase-state-schema.mjs');

const CLOSED = { status: 409, code: 'context_job_closed' };
const EXPIRED = { status: 409, code: 'context_challenge_expired' };
const FAILED = { status: 409, code: 'context_challenge_failed' };
const isAccepted = ({ refusal, accepted }) => refusal === null && accepted.claims[0].standing === 'control proved';

async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-presentation-close-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchases.sqlite'), w = await openWorld({ path, ...options }).present();
  t.after(() => w.close());
  return Object.assign(w, { path });
}
async function restarted(t, w) {
  const next = Object.assign(await w.restart(), { path: w.path });
  t.after(() => next.close());
  return next;
}
const end = (w, p) => w.transaction(() => { w.jobs.end(p.id, 'TEST-cancelled'); w.closeChallenges(p.jobId); });

test('an answered, ended, possibly paid or expired purchase gets no further challenge, also after a restart', async (t) => {
  let w = await setup(t);
  const answered = await w.opened(), ended = await w.open(), paid = await w.open(), waiting = await w.open();
  assert.ok(isAccepted(await w.answer(answered, answered.right)));
  end(w, ended);
  w.startPayment(paid.id);
  const all = [answered, ended, paid, waiting], rows = () => all.map((p) => w.rows(p)), before = rows();
  const refused = async (p, refusal) => assert.deepEqual(await w.ask(p), { refusal, reply: CLOSED });
  for (const reopen of [false, true]) {
    if (reopen) w = await restarted(t, w);
    await refused(answered, 'already-answered');
    await refused(ended, 'job-closed');
    await refused(paid, 'job-closed');
  }
  w.time.now = waiting.deadline - BUYER_CHALLENGE_LIFETIME_MS + 1;
  await refused(waiting, 'ends-after-job');
  w.time.now = waiting.deadline;
  await refused(waiting, 'job-deadline-passed');
  assert.deepEqual(rows(), before, 'no request saved a challenge or changed one');
});

test('the seller\'s answer to a replaced challenge is late after the clock was set back, and the newer challenge stays open', async (t) => {
  let w = await setup(t);
  const p = await w.opened(), start = w.time.now;
  w.time.now = p.challenge.expiresAt;
  const { challenge } = await w.ask(p);
  w.time.now = start;
  assert.deepEqual(await w.answer(p, p.right), { refusal: 'late', reply: EXPIRED });
  assert.deepEqual([w.states(p), w.status(p)], [['late', 'issued'], 'agreement_pending']);
  w = await restarted(t, w);
  assert.deepEqual(await w.answer(p, p.right), { refusal: 'late', reply: EXPIRED });
  assert.ok(isAccepted(await w.answer(p, presentationOf(w.parties.seller, challenge.sessionNonce))));
  assert.deepEqual([w.states(p), w.status(p)], [['late', 'accepted'], 'agreement_pending']);
});

test('a purchase that is closed while the answer is being checked accepts nothing and frees the wallet for the next one', async (t) => {
  let w = await setup(t, { limits: { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 1000 } });
  const p = await w.opened();
  let held = null, during = null;
  // The lock is held from the commit of the attempt, so the result waits; the purchase is closed during that wait.
  w.hooks.afterCommit = () => { w.hooks.afterCommit = null; held = holdLock(w.path); };
  w.hooks.onPause = async () => { held.release(); during = w.states(p); end(w, p); };
  assert.deepEqual(await w.answer(p, p.right), { refusal: 'check-superseded', reply: FAILED });
  assert.deepEqual(during, ['attempted']);
  for (const reopen of [false, true]) {
    if (reopen) w = await restarted(t, w);
    assert.deepEqual([w.states(p), w.status(p), w.accepted(p.jobId)], [['job-stopped'], 'cancelled', null]);
  }
  const next = await w.opened();
  assert.ok(isAccepted(await w.answer(next, next.right)));
});

test('the package\'s own purchase schema has the buyer\'s challenge table with one answer for each purchase', async (t) => {
  const w = await setup(t);
  const columns = (db) => db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY name').all('identity_challenges').map(({ name }) => name);
  const own = new DatabaseSync(':memory:');
  t.after(() => own.close());
  own.exec(PURCHASE_STATE_SCHEMA);
  assert.deepEqual(columns(own), columns(w.db));
  assert.ok(own.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'identity_challenges_one_answer'").get());
});
