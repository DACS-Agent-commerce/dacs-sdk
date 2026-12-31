import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('a held allocation keeps its session while startup and both cleanup passes release later orders', async t => {
  const timers = [], every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    const timer = every(callback, ms, ...args);
    if (ms === 60_000) { timers.push(callback); clearInterval(timer); }
    return timer;
  });
  const [held, startup, local, afterCheck, next] = [41, 42, 43, 44, 45].map(resumeJob);
  const observed = [], ends = new Map();
  const r = await resumeHostWorld(t, { contextSessionState: ({ jobId }) => {
    observed.push(jobId);
    return observed.filter(id => id === jobId).length >= ends.get(jobId) ? 'settle-failed' : null;
  } });
  const admit = async jobId => assert.equal((await r.firstContext(jobId)).answer.status, 200);
  const read = (file, sql, id) => {
    const db = new Database(join(r.files.dataDirectory, file), { readonly: true });
    try { return db.prepare(sql).get(id); } finally { db.close(); }
  };
  const allocation = id => read('transport/transport.sqlite', 'SELECT * FROM kit_allocations WHERE jobId = ?', id);
  const snapshot = () => [allocation(held), read('seller/seller-state.sqlite', 'SELECT * FROM seller_jobs WHERE job = ?', held)];
  await r.agree(held);
  for (const id of [startup, local, afterCheck]) await admit(id);
  // A signed mark whose original tuple was displaced by an ordinary profile.
  await r.world.replaceSignedJobRevision(held, session => { session.twoSidedProfile = sha256Hex(canonicalize(FIXTURE_PROFILE)); });
  const original = snapshot();
  assert.equal(original[0].state, 'live');
  observed.length = 0;
  ends.set(startup, 1);
  await r.restart();
  assert.equal(allocation(startup).state, 'released');
  assert.equal(observed.includes(held), false);
  observed.length = 0;
  ends.set(local, 1);
  ends.set(afterCheck, 2);
  await timers.at(-1)();
  // A terminal observation is reused in its release transaction. The
  // nonterminal first observation of afterCheck still needs a second pass.
  assert.deepEqual(observed, [local, afterCheck, afterCheck]);
  for (const id of [local, afterCheck]) assert.equal(allocation(id).state, 'released');
  await timers.at(-1)();
  assert.deepEqual(snapshot(), original);
  await r.restart();
  await admit(next);
  assert.equal(allocation(next).state, 'live');
  assert.deepEqual(snapshot(), original);
  assert.equal(observed.includes(held), false);
});
