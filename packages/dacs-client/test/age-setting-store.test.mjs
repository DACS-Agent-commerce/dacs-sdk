import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readAgeSetting } from '@kynesyslabs/dacs';
import { AGE_SETTING_TABLE, createAgeSettingStore } from '../src/host/age-setting-store.mjs';

const DAY_SEC = 86_400;
const NOW = 1_900_000_000_000;

function openDb(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec(AGE_SETTING_TABLE);
  return db;
}

test('saved setting belongs to one account, refuses bad values without writing, and persists across reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-age-setting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'state.db');

  const db1 = openDb(t, dbPath);
  const first = createAgeSettingStore({ db: db1, accountId: 'acct-1' });
  const second = createAgeSettingStore({ db: db1, accountId: 'acct-2' });

  assert.equal(first.read(), undefined);
  assert.equal(second.read(), undefined);

  const saved7 = first.save({ all: 7 }, NOW);
  assert.deepEqual(saved7, { ok: true, value: { all: 7, domain: null, lei: null } });

  const refused2 = first.save({ all: 2 }, NOW + 1_000);
  assert.equal(refused2.ok, false);
  assert.equal(refused2.error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
  assert.equal(
    refused2.error.reason,
    "2 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
  );

  // Refused write left acct-1 at 7 days and acct-2 untouched.
  const row1 = db1.prepare('SELECT setting, changed_at FROM credential_ages WHERE account_id = ?').get('acct-1');
  assert.equal(row1.changed_at, NOW);
  assert.deepEqual(readAgeSetting(first.read()), {
    ok: true,
    value: { all: 7, domain: null, lei: null },
  });
  assert.equal(second.read(), undefined);
  assert.deepEqual(readAgeSetting(second.read()), {
    ok: true,
    value: { all: 90, domain: null, lei: null },
  });
  db1.close();

  const db2 = openDb(t, dbPath);
  const firstReopened = createAgeSettingStore({ db: db2, accountId: 'acct-1' });
  const secondReopened = createAgeSettingStore({ db: db2, accountId: 'acct-2' });
  const firstJudged = readAgeSetting(firstReopened.read());
  const secondJudged = readAgeSetting(secondReopened.read());
  assert.equal(firstJudged.ok, true);
  assert.equal(secondJudged.ok, true);
  assert.equal(firstJudged.value.all * DAY_SEC, 604_800);
  assert.equal(secondJudged.value.all * DAY_SEC, 7_776_000);
});

test('a damaged or disallowed saved row is handed on unjudged and never becomes the default', (t) => {
  const db = openDb(t);
  const store = createAgeSettingStore({ db, accountId: 'acct-1' });
  const insert = db.prepare(
    'INSERT OR REPLACE INTO credential_ages (account_id, setting, changed_at) VALUES (?, ?, ?)',
  );

  insert.run('acct-1', '{"all":', NOW);
  assert.equal(store.read(), '{"all":');
  const truncatedJudged = readAgeSetting(store.read());
  assert.equal(truncatedJudged.ok, false);
  assert.equal(truncatedJudged.error.code, 'REQUIREMENT-AGE-NOT-OFFERED');

  insert.run('acct-1', '{"all":31}', NOW + 1);
  assert.deepEqual(store.read(), { all: 31 });
  const disallowedJudged = readAgeSetting(store.read());
  assert.equal(disallowedJudged.ok, false);
  assert.equal(disallowedJudged.error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
  assert.equal(
    disallowedJudged.error.reason,
    "31 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
  );
});

test('enforces table size constraint and rejects invalid constructor or timestamp arguments', (t) => {
  const db = openDb(t);
  assert.throws(() => createAgeSettingStore({ db: null, accountId: 'acct-1' }), TypeError);
  assert.throws(() => createAgeSettingStore({ db, accountId: '' }), TypeError);

  const store = createAgeSettingStore({ db, accountId: 'acct-1' });
  assert.throws(() => store.save({ all: 7 }, -1), TypeError);
  assert.throws(() => store.save({ all: 7 }, 1.5), TypeError);
  assert.equal(store.read(), undefined);

  assert.throws(() => {
    db.prepare('INSERT INTO credential_ages (account_id, setting, changed_at) VALUES (?, ?, ?)')
      .run('acct-big', 'x'.repeat(257), NOW);
  }, /CHECK constraint/);
});
