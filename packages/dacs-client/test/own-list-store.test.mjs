import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { OWN_LIST_TABLE, createOwnListStore } from '../src/host/own-list-store.mjs';

const ACCOUNT_A = 'acct-a';
const ACCOUNT_B = 'acct-b';
const KEY_1 = 'a'.repeat(64);
const KEY_2 = 'b'.repeat(64);
const PARTY_1 = `did:demos:agent:${KEY_1}`;
const PARTY_1_PARAM = `${PARTY_1}?note=alpha`;
const PARTY_2 = `did:demos:agent:${KEY_2}`;
const NOW = 1_700_000_000_000;

function openMemoryDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(OWN_LIST_TABLE);
  db.exec(OWN_LIST_TABLE);
  return db;
}

function privateDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-own-list-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('fresh buyer store starts empty and exposes only frozen read, add, and remove', (t) => {
  const db = openMemoryDb(t);
  const store = createOwnListStore({ db, accountId: ACCOUNT_A });
  assert.equal(Object.isFrozen(store), true);
  assert.deepEqual(Object.keys(store).sort(), ['add', 'read', 'remove']);
  assert.deepEqual(store.read(ACCOUNT_A), []);
});

test('the README example adds a seller only after a yes and a second read of the same Listing', async (t) => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const code = /```javascript\n(export async function addSellerAfterYes[\s\S]*?)```/.exec(readme)?.[1];
  assert.ok(code, 'the README has the example');
  const { addSellerAfterYes } = await import('data:text/javascript,' + encodeURIComponent(code));
  const ownList = createOwnListStore({ db: openMemoryDb(t), accountId: ACCOUNT_A }), listing = { title: 'TEST' };
  const run = async (answer, hashes) => {
    const steps = [];
    const listings = { verify: async (request) => {
      steps.push(['read', request]);
      return { seller: request.seller, listing, contentHash: hashes.shift() };
    } };
    const ask = async (shown) => { steps.push(['ask', shown, ownList.read(ACCOUNT_A).length]); return answer; };
    const call = addSellerAfterYes({ listings, ownList, ask, seller: PARTY_1, listingId: 'TEST-listing', version: 2, now: () => NOW });
    return { steps, result: await call.catch((error) => error.message) };
  };
  const read = ['read', { listingId: 'TEST-listing', version: 2, seller: PARTY_1, fresh: true }], asked = ['ask', { seller: PARTY_1, listing }, 0];
  for (const answer of [false, undefined, 'yes']) assert.deepEqual(await run(answer, ['a', 'a']), { steps: [read, asked], result: false });
  assert.deepEqual(await run(true, ['a', 'b']), { steps: [read, asked, read], result: 'The Listing changed. Show it again.' });
  assert.deepEqual(ownList.read(ACCOUNT_A), []);
  assert.deepEqual(await run(true, ['a', 'a']), { steps: [read, asked, read], result: true });
  assert.deepEqual(ownList.read(ACCOUNT_A).map(({ party, addedAt }) => [party, addedAt]), [[PARTY_1, NOW]]);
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
  const store = createOwnListStore({ db, accountId: ACCOUNT_A });
  store.add(PARTY_1_PARAM, NOW);
  const first = store.read(ACCOUNT_A);
  assert.equal(first.length, 1);
  assert.equal(first[0].party, PARTY_1);
  assert.equal(first[0].addedAt, NOW);
  assert.deepEqual(first[0].pin, expectedPin);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
  assert.equal(Object.isFrozen(first[0].pin), true);
  assert.equal(Object.isFrozen(first[0].pin.modules), true);

  db.prepare('UPDATE own_list SET pin = ?, added_at = ? WHERE account_id = ? AND party = ?').run(
    canonicalize(olderPin),
    NOW - 1000,
    ACCOUNT_A,
    PARTY_1,
  );
  assert.deepEqual(store.read(ACCOUNT_A)[0].pin, olderPin);

  store.add(PARTY_1, NOW + 5000);
  const second = store.read(ACCOUNT_A);
  assert.equal(second.length, 1);
  assert.equal(second[0].party, PARTY_1);
  assert.equal(second[0].addedAt, NOW + 5000);
  assert.deepEqual(second[0].pin, expectedPin);
});

test('one account list is isolated from another and remove clears parameter variants only for that account', (t) => {
  const db = openMemoryDb(t);
  const storeA = createOwnListStore({ db, accountId: ACCOUNT_A });
  const storeB = createOwnListStore({ db, accountId: ACCOUNT_B });

  storeA.add(PARTY_1, NOW);
  assert.equal(storeA.read(ACCOUNT_A).length, 1);
  assert.deepEqual(storeB.read(ACCOUNT_B), []);

  storeB.add(PARTY_1, NOW + 1);
  const pinJson = db.prepare('SELECT pin FROM own_list WHERE account_id = ?').get(ACCOUNT_A).pin;
  db.prepare('INSERT INTO own_list (account_id, party, pin, added_at) VALUES (?, ?, ?, ?)').run(
    ACCOUNT_A,
    PARTY_1_PARAM,
    pinJson,
    NOW + 2,
  );
  // Duplicate identity inserted directly into SQLite is preserved, never merged.
  assert.equal(storeA.read(ACCOUNT_A).length, 2);

  storeA.remove(`${PARTY_1}?other=1`);
  assert.deepEqual(storeA.read(ACCOUNT_A), []);
  assert.equal(storeB.read(ACCOUNT_B).length, 1);
  assert.equal(storeB.read(ACCOUNT_B)[0].party, PARTY_1);
});

test('read requires the exact accountId the store was created for', (t) => {
  const db = openMemoryDb(t);
  const store = createOwnListStore({ db, accountId: ACCOUNT_A });
  assert.throws(() => store.read(), TypeError);
  assert.throws(() => store.read(undefined), TypeError);
  assert.throws(() => store.read(ACCOUNT_B), TypeError);
  assert.throws(() => store.read(123), TypeError);
  assert.throws(() => store.read(ACCOUNT_A, 'extra'), TypeError);
});

test('missing table, dropped table, throwing db, and locked file return undefined instead of an empty list', (t) => {
  const emptyDb = new DatabaseSync(':memory:');
  t.after(() => emptyDb.close());
  assert.equal(createOwnListStore({ db: emptyDb, accountId: ACCOUNT_A }).read(ACCOUNT_A), undefined);

  const droppedDb = openMemoryDb(t);
  const droppedStore = createOwnListStore({ db: droppedDb, accountId: ACCOUNT_A });
  assert.deepEqual(droppedStore.read(ACCOUNT_A), []);
  droppedDb.exec('DROP TABLE own_list');
  assert.equal(droppedStore.read(ACCOUNT_A), undefined);

  const throwingStore = createOwnListStore({
    db: { prepare: () => { throw new Error('boom'); } },
    accountId: ACCOUNT_A,
  });
  assert.equal(throwingStore.read(ACCOUNT_A), undefined);

  const file = join(privateDir(t), 'own-list.sqlite');
  const writer = new DatabaseSync(file);
  const reader = new DatabaseSync(file, { timeout: 0 });
  t.after(() => {
    reader.close();
    writer.close();
  });
  writer.exec('PRAGMA journal_mode = DELETE');
  writer.exec(OWN_LIST_TABLE);
  const store = createOwnListStore({ db: reader, accountId: ACCOUNT_A });
  assert.deepEqual(store.read(ACCOUNT_A), []);
  writer.exec('BEGIN EXCLUSIVE');
  assert.equal(store.read(ACCOUNT_A), undefined);
  writer.exec('ROLLBACK');
  assert.deepEqual(store.read(ACCOUNT_A), []);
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
    [ACCOUNT_A, PARTY_1, '{not-json', NOW],
    [ACCOUNT_A, PARTY_1, ` ${validPinJson}`, NOW],
    [ACCOUNT_A, PARTY_1, JSON.stringify({ revision: validPin.revision, base: validPin.base, modules: validPin.modules }), NOW],
    [ACCOUNT_A, PARTY_1, canonicalize(missingModulePin), NOW],
    [ACCOUNT_A, PARTY_1, 12345, NOW],
    [ACCOUNT_A, PARTY_1, new Uint8Array([1, 2, 3]), NOW],
    [ACCOUNT_A, PARTY_1, validPinJson, 'not-a-number'],
    [ACCOUNT_A, PARTY_1, validPinJson, 1.5],
    [ACCOUNT_A, PARTY_1, validPinJson, -1],
    [ACCOUNT_A, 'not-a-claim', validPinJson, NOW],
    [ACCOUNT_A, 42, validPinJson, NOW],
    [ACCOUNT_A, PARTY_2, '{broken', NOW],
  ];

  for (const row of badRows) {
    const db = openMemoryDb(t);
    const store = createOwnListStore({ db, accountId: ACCOUNT_A });
    store.add(PARTY_1, NOW);
    db.prepare('DELETE FROM own_list WHERE account_id = ? AND party = ?').run(row[0], row[1]);
    db.prepare('INSERT INTO own_list (account_id, party, pin, added_at) VALUES (?, ?, ?, ?)').run(...row);
    assert.equal(store.read(ACCOUNT_A), undefined, JSON.stringify(row));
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
    const store = createOwnListStore({ db, accountId: ACCOUNT_A });
    db.prepare('INSERT INTO own_list (account_id, party, pin, added_at) VALUES (?, ?, ?, ?)').run(
      ACCOUNT_A,
      party,
      pin,
      addedAt,
    );
    assert.equal(store.read(ACCOUNT_A), undefined, JSON.stringify([party, pin, addedAt]));
    store.remove(PARTY_1);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM own_list WHERE account_id = ?').get(ACCOUNT_A);
    if (removed) {
      assert.equal(count, 0);
      assert.deepEqual(store.read(ACCOUNT_A), []);
    } else {
      assert.equal(count, 1);
      assert.equal(store.read(ACCOUNT_A), undefined, JSON.stringify([party, pin, addedAt]));
    }
  }
});

test('read still succeeds when the caller opened node:sqlite with readBigInts enabled', (t) => {
  const db = new DatabaseSync(':memory:', { readBigInts: true });
  t.after(() => db.close());
  db.exec(OWN_LIST_TABLE);
  const store = createOwnListStore({ db, accountId: ACCOUNT_A });
  store.add(PARTY_1, NOW);
  assert.equal(store.read(ACCOUNT_A)[0].addedAt, NOW);
});

test('rejects externally supplied pins, extra arguments, and invalid inputs without echoing input', (t) => {
  const db = openMemoryDb(t);
  const forgedPin = { base: 'f'.repeat(40), revision: 'OTHER', modules: {} };
  assert.throws(() => createOwnListStore({ db, accountId: ACCOUNT_A, pin: forgedPin }), TypeError);
  assert.throws(() => createOwnListStore({ db, accountId: '' }), TypeError);
  assert.throws(() => createOwnListStore({ db: {}, accountId: ACCOUNT_A }), TypeError);

  const store = createOwnListStore({ db, accountId: ACCOUNT_A });
  assert.throws(() => store.add(PARTY_1, NOW, forgedPin), TypeError);
  assert.throws(() => store.add({ party: PARTY_1, pin: forgedPin }, NOW), TypeError);
  assert.throws(() => store.add(PARTY_1, -1), TypeError);
  assert.throws(() => store.remove(PARTY_1, 'extra'), TypeError);

  const marker = 'STRANGER-BUYER-MARKER-42';
  assert.throws(
    () => store.add(`DID:${marker}`, NOW),
    (error) => error instanceof TypeError && !error.message.includes(marker),
  );
  assert.deepEqual(store.read(ACCOUNT_A), []);
});
