import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createOwnListStore } from '../src/index.mjs';
import { OWN_LIST_TABLE, createOwnListStore as directCreateOwnListStore } from '../src/host/own-list-store.mjs';

const ACCOUNT_A = 'acct-a';
const ACCOUNT_B = 'acct-b';
const PARTY = `did:demos:agent:${'a'.repeat(64)}`;
const NOW = 1_700_000_000_000;

test('client root exports createOwnListStore with the defining identity and per-account contract', () => {
  assert.equal(typeof createOwnListStore, 'function');
  assert.equal(createOwnListStore, directCreateOwnListStore);

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(OWN_LIST_TABLE);
    const storeA = createOwnListStore({ db, accountId: ACCOUNT_A });
    const storeB = createOwnListStore({ db, accountId: ACCOUNT_B });

    assert.deepEqual(storeA.read(ACCOUNT_A), []);
    assert.throws(() => storeA.read(), TypeError);
    assert.throws(() => storeA.read(ACCOUNT_B), TypeError);

    storeA.add(PARTY, NOW);
    assert.equal(storeA.read(ACCOUNT_A).length, 1);
    assert.equal(storeA.read(ACCOUNT_A)[0].party, PARTY);
    assert.deepEqual(storeB.read(ACCOUNT_B), []);

    storeA.remove(PARTY);
    assert.deepEqual(storeA.read(ACCOUNT_A), []);
  } finally {
    db.close();
  }
});
