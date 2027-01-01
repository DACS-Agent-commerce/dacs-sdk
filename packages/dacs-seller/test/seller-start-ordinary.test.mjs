import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { checkSellerStart, checkStoredOrders } from '../src/dacs/seller-start.mjs';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'ordinary-start-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, file: join(root, 'seller', 'seller-state.sqlite') };
}

test('the first start finds no marks and creates no seller database', t => {
  const { root, file } = directory(t);
  assert.deepEqual(checkSellerStart(root), new Set());
  assert.equal(existsSync(file), false);
});

test('the ordinary order saved by the phase 0 writer stays unmarked across starts', t => {
  const { root, file } = directory(t);
  mkdirSync(join(root, 'seller'), { mode: 0o700 });
  // Closed database from commitmentFixture.receiveProposal in orchestrator mode with PUBLIC_PROFILE.
  // The agent used seller-durable-state.mjs from p0-g3a (bbbddd8e0) to write the session.
  const bytes = gunzipSync(readFileSync(new URL('./helpers/phase0-ordinary.sqlite.gz', import.meta.url)));
  writeFileSync(file, bytes, { mode: 0o600 });
  const db = new Database(file, { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM seller_jobs WHERE job=?').get('01M5YKPJG048H248H248H248H2');
    const { session } = JSON.parse(row.value).payload.body;
    assert.equal(Object.hasOwn(session, 'twoSidedProfile'), false);
    assert.equal(Object.hasOwn(session, 'proofStart'), false);
  } finally { db.close(); }
  for (let turn = 0; turn < 2; turn++) assert.deepEqual(checkSellerStart(root), new Set());
  assert.deepEqual(readFileSync(file), bytes);
});

test('an ordinary seller goes on over a store that cannot be checked, unless a two-sided order is in it', t => {
  for (const [bytes, stops] of [['TEST not a database', false], ['TEST not a database "twoSidedProfile":', true]]) {
    const { root, file } = directory(t);
    mkdirSync(join(root, 'seller'), { mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
    assert.throws(() => checkSellerStart(root), { code: 'previous_purchase_open' });
    if (stops) assert.throws(() => checkStoredOrders(root), { code: 'previous_purchase_open' });
    else assert.deepEqual(checkStoredOrders(root), new Set());
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
});

test('a store file that cannot be read fails closed instead of reading as empty', t => {
  const { root, file } = directory(t);
  mkdirSync(file, { recursive: true, mode: 0o700 });
  assert.throws(() => checkStoredOrders(root), { code: 'previous_purchase_open' });
});

test('a database with no seller tables has no marks', t => {
  const { root, file } = directory(t);
  mkdirSync(join(root, 'seller'), { mode: 0o700 });
  const db = new Database(file);
  try { db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)'); } finally { db.close(); }
  const bytes = readFileSync(file);
  assert.deepEqual(checkSellerStart(root), new Set());
  assert.deepEqual(readFileSync(file), bytes);
});
