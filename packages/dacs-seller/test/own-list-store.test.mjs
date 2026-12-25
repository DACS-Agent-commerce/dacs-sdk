import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { OWN_LIST_TABLE, createOwnListStore } from '../src/dacs/own-list-store.mjs';

const KEY_1 = 'a'.repeat(64);
const KEY_2 = 'b'.repeat(64);
const PARTY_1 = `did:demos:agent:${KEY_1}`;
const PARTY_1_PARAM = `${PARTY_1}?note=alpha`;
const PARTY_2 = `did:demos:agent:${KEY_2}`;
const NOW = 1_700_000_000_000;

function openMemoryDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(OWN_LIST_TABLE);
  db.exec(OWN_LIST_TABLE);
  return db;
}

function privateDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-seller-own-list-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('fresh seller store starts empty and exposes only frozen read, add, and remove', (t) => {
  const db = openMemoryDb(t);
  const store = createOwnListStore({ db });
  assert.equal(Object.isFrozen(store), true);
  assert.deepEqual(Object.keys(store).sort(), ['add', 'read', 'remove']);
  assert.deepEqual(store.read(), []);
  assert.throws(() => store.read('unexpected'), TypeError);
});

test('add writes canonical parameter-free identity with the module pin and replaces earlier entries', (t) => {
  const expectedPin = {
    base: DACS_STANDARD_PIN,
    revision: PHASE1_PROFILE_REVISION,
    modules: PHASE1_MODULE_VERSIONS,
  };
  const olderPin = {
    base: '0'.repeat(40),
    revision: 'OLDER-REVISION',
    modules: Object.fromEntries(Object.keys(PHASE1_MODULE_VERSIONS).map((name) => [name, '0.0'])),
  };
  const db = openMemoryDb(t);
  const store = createOwnListStore({ db });
  store.add(PARTY_1_PARAM, NOW);
  const first = store.read();
  assert.equal(first.length, 1);
  assert.equal(first[0].party, PARTY_1);
  assert.equal(first[0].addedAt, NOW);
  assert.deepEqual(first[0].pin, expectedPin);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
  assert.equal(Object.isFrozen(first[0].pin), true);
  assert.equal(Object.isFrozen(first[0].pin.modules), true);

  db.prepare('UPDATE own_list SET pin = ?, added_at = ? WHERE party = ?').run(
    canonicalize(olderPin),
    NOW - 1000,
    PARTY_1,
  );
  assert.deepEqual(store.read()[0].pin, olderPin);

  store.add(PARTY_1, NOW + 5000);
  const second = store.read();
  assert.equal(second.length, 1);
  assert.equal(second[0].party, PARTY_1);
  assert.equal(second[0].addedAt, NOW + 5000);
  assert.deepEqual(second[0].pin, expectedPin);
});

test('duplicate identity row inserted directly is preserved by read and removed together by remove', (t) => {
  const db = openMemoryDb(t);
  const store = createOwnListStore({ db });
  store.add(PARTY_1, NOW);
  store.add(PARTY_2, NOW + 1);
  const pinJson = db.prepare('SELECT pin FROM own_list WHERE party = ?').get(PARTY_1).pin;
  db.prepare('INSERT INTO own_list (party, pin, added_at) VALUES (?, ?, ?)').run(PARTY_1_PARAM, pinJson, NOW + 2);
  assert.equal(store.read().length, 3);

  store.remove(`${PARTY_1}?other=1`);
  const remaining = store.read();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].party, PARTY_2);
});

test('missing table, dropped table, throwing db, and locked file return undefined instead of an empty list', (t) => {
  const emptyDb = new Database(':memory:');
  t.after(() => emptyDb.close());
  assert.equal(createOwnListStore({ db: emptyDb }).read(), undefined);

  const droppedDb = openMemoryDb(t);
  const droppedStore = createOwnListStore({ db: droppedDb });
  assert.deepEqual(droppedStore.read(), []);
  droppedDb.exec('DROP TABLE own_list');
  assert.equal(droppedStore.read(), undefined);

  const throwingStore = createOwnListStore({ db: { prepare: () => { throw new Error('boom'); } } });
  assert.equal(throwingStore.read(), undefined);

  const file = join(privateDir(t), 'own-list.sqlite');
  const writer = new Database(file);
  const reader = new Database(file, { timeout: 0 });
  t.after(() => {
    reader.close();
    writer.close();
  });
  writer.exec('PRAGMA journal_mode = DELETE');
  writer.exec(OWN_LIST_TABLE);
  const store = createOwnListStore({ db: reader });
  assert.deepEqual(store.read(), []);
  writer.exec('BEGIN EXCLUSIVE');
  assert.equal(store.read(), undefined);
  writer.exec('ROLLBACK');
  assert.deepEqual(store.read(), []);
});

test('damaged rows, non-canonical JSON, and wrong column types return undefined', (t) => {
  const validPin = {
    base: DACS_STANDARD_PIN,
    revision: PHASE1_PROFILE_REVISION,
    modules: PHASE1_MODULE_VERSIONS,
  };
  const validPinJson = canonicalize(validPin);
  const missingModulePin = { ...validPin, modules: { CORE: '0.3' } };
  const badRows = [
    [PARTY_1, '{not-json', NOW],
    [PARTY_1, ` ${validPinJson}`, NOW],
    [PARTY_1, JSON.stringify({ revision: validPin.revision, base: validPin.base, modules: validPin.modules }), NOW],
    [PARTY_1, canonicalize(missingModulePin), NOW],
    [PARTY_1, 12345, NOW],
    [PARTY_1, Buffer.from([1, 2, 3]), NOW],
    [PARTY_1, validPinJson, 'not-a-number'],
    [PARTY_1, validPinJson, 1.5],
    [PARTY_1, validPinJson, -1],
    ['not-a-claim', validPinJson, NOW],
    [42, validPinJson, NOW],
    [PARTY_2, '{broken', NOW],
  ];

  for (const row of badRows) {
    const db = openMemoryDb(t);
    const store = createOwnListStore({ db });
    store.add(PARTY_1, NOW);
    db.prepare('DELETE FROM own_list WHERE party = ?').run(row[0]);
    db.prepare('INSERT INTO own_list (party, pin, added_at) VALUES (?, ?, ?)').run(...row);
    assert.equal(store.read(), undefined, JSON.stringify(row));
  }
});

test('rows containing a NUL byte are unreadable and not matched by remove', (t) => {
  const validPinJson = canonicalize({
    base: DACS_STANDARD_PIN,
    revision: PHASE1_PROFILE_REVISION,
    modules: PHASE1_MODULE_VERSIONS,
  });
  const nulRows = [
    { party: `${PARTY_1}\0x`, pin: validPinJson, addedAt: NOW, removed: false },
    { party: PARTY_1, pin: `${validPinJson}\0x`, addedAt: NOW, removed: true },
    { party: `${PARTY_1_PARAM}\0x`, pin: validPinJson, addedAt: NOW, removed: false },
  ];

  for (const { party, pin, addedAt, removed } of nulRows) {
    const db = openMemoryDb(t);
    const store = createOwnListStore({ db });
    db.prepare('INSERT INTO own_list (party, pin, added_at) VALUES (?, ?, ?)').run(party, pin, addedAt);
    assert.equal(store.read(), undefined, JSON.stringify([party, pin, addedAt]));
    store.remove(PARTY_1);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM own_list').get();
    if (removed) {
      assert.equal(count, 0);
      assert.deepEqual(store.read(), []);
    } else {
      assert.equal(count, 1);
      assert.equal(store.read(), undefined, JSON.stringify([party, pin, addedAt]));
    }
  }
});

test('read still succeeds when the caller set defaultSafeIntegers(true)', (t) => {
  const db = openMemoryDb(t);
  db.defaultSafeIntegers(true);
  const store = createOwnListStore({ db });
  store.add(PARTY_1, NOW);
  assert.equal(store.read()[0].addedAt, NOW);
});

test('rejects externally supplied pins, extra arguments, and invalid inputs without echoing input', (t) => {
  const db = openMemoryDb(t);
  const forgedPin = { base: 'f'.repeat(40), revision: 'OTHER', modules: {} };
  assert.throws(() => createOwnListStore({ db, pin: forgedPin }), TypeError);
  assert.throws(() => createOwnListStore({ db: {} }), TypeError);

  const store = createOwnListStore({ db });
  assert.throws(() => store.add(PARTY_1, NOW, forgedPin), TypeError);
  assert.throws(() => store.add({ party: PARTY_1, pin: forgedPin }, NOW), TypeError);
  assert.throws(() => store.add(PARTY_1, -1), TypeError);
  assert.throws(() => store.remove(PARTY_1, 'extra'), TypeError);

  const marker = 'STRANGER-SELLER-MARKER-42';
  assert.throws(
    () => store.add(`DID:${marker}`, NOW),
    (error) => error instanceof TypeError && !error.message.includes(marker),
  );
  assert.deepEqual(store.read(), []);
});
