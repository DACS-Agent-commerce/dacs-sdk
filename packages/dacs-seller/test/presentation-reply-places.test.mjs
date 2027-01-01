import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize } from '@kynesyslabs/dacs';
import { createRefusedMessageLimit } from '../src/dacs/seller-presentation.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('a live reply capability passes a full connection only while it still belongs to this job', t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-places-')), path = join(dir, 'places.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let db, limit, time = 60_000;
  function open() {
    db?.close();
    db = new DatabaseSync(path);
    db.exec('CREATE TABLE IF NOT EXISTS kit_challenges(jobId, nonce, state); CREATE TABLE IF NOT EXISTS kit_purchase_profiles(job PRIMARY KEY, profile)');
    // Each job's own saved profile earns its places; an ordinary one earns none.
    for (const [job, profile] of [['first', FIXTURE_PROFILE], ['second', FIXTURE_PROFILE], ['ordinary', PUBLIC_PROFILE]]) {
      db.prepare('INSERT OR IGNORE INTO kit_purchase_profiles VALUES (?, ?)').run(job, canonicalize(profile));
    }
    limit = createRefusedMessageLimit({ db, now: () => time, transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    } });
  }
  open();
  t.after(() => db.close());
  const connection = '127.0.0.1';
  const full = { code: 'refused_message_limit', status: 503 };
  const enter = (jobId, opens) => limit.enter({ connection, jobId, opens });
  const held = source => db.prepare('SELECT count(*) AS n FROM kit_refused_messages WHERE source = ?').get(source).n;
  const live = id => id === 'first';
  for (let i = 0; i < 20; i++) enter('first', () => false).answered(409);
  assert.throws(() => enter('second', live), full);
  assert.throws(() => enter('ordinary', id => id === 'ordinary'), full);
  open();
  enter('first', live).answered(200);
  assert.equal(held('job first'), 0);
  assert.equal(held('connection ' + connection), 20);
  let observations = 0;
  assert.throws(() => enter('first', () => ++observations === 1), full);
  assert.equal(observations, 2);
  for (let i = 0; i < 20; i++) enter('first', live).answered(409);
  assert.throws(() => enter('first', live), full);
  enter('second', id => id === 'second').answered(200);
  assert.equal(held('job first'), 20);
  time += 60_000;
  enter('first', live).answered(200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM kit_refused_messages').get().n, 0);
});
