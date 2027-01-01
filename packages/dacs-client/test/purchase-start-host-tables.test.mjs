import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { inspectLaterBuyer, later } from './helpers/later-buyer-start.mjs';
import { extractSchemas, revision, schema } from './helpers/purchase-host-schemas.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { directory, edit, inspect, paths } from './helpers/purchase-start-files.mjs';

const current = { ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
const kept = [current.revision], refused = { code: 'previous_purchase_open' };
const named = name => ({ ...refused, message: new RegExp(name) });
const purchase = db => db.prepare("SELECT id FROM operations WHERE kind='purchase'").get().id;
const start = dir => inspectLaterBuyer(dir, kept); // Also compares file digests on success and refusal.
const change = (dir, action) => edit(paths(dir)[0], action);
const stores = {
  web: {
    table: 'agreement_create_deliveries',
    add(db, id) {
      db.prepare(`INSERT INTO agreement_create_deliveries
        (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
        VALUES ('delivery', ?, 'account', 'wallet', 'terms', 'create', X'01', 'request', '1', 'issued', 'now')`).run(id);
    },
  },
  desktop: {
    table: 'stdio_saved_purchases',
    add(db, id) { db.prepare("INSERT INTO stdio_saved_purchases VALUES (?, 1, '{}')").run(id); },
  },
};

async function store(t, host, stages = [], profile = current) {
  const dir = directory(t);
  await saveBuyer(dir, stages, profile);
  change(dir, db => db.exec(schema(host)));
  return dir;
}

test('the startup definitions match the generated store schemas at ' + revision, () => {
  // With the source checkout alongside the SDK, compare every statement again, including SDK-table triggers.
  const plugin = new URL('../../../../plugin/', import.meta.url);
  const original = existsSync(plugin) && extractSchemas(plugin);
  for (const host of Object.keys(stores)) {
    const sql = schema(host);
    if (original) assert.equal(sql, original[host]);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(PURCHASE_STATE_SCHEMA);
      db.exec(sql);
      db.exec('PRAGMA query_only=ON');
      later.checkBuyerStart(db, undefined, Date.now);
    } finally { db.close(); }
  }
});

for (const [fault, write, expected] of [
  ['a changed plugin table', db => db.exec('ALTER TABLE agreement_create_deliveries ADD COLUMN extra TEXT'), named(stores.web.table)],
  ['an orphan row', db => stores.web.add(db, 'missing'), refused],
]) {
  for (const journal of [true, false]) test(`TP-1 admits ${fault} ${journal ? 'with' : 'before'} the journal and a later revision refuses`, async t => {
    assert.equal(TP1_PROFILE_REVISION, 'TP-1');
    const dir = journal ? await store(t, 'web') : directory(t);
    if (!journal) change(dir, db => { db.exec(PURCHASE_STATE_SCHEMA); db.exec(schema('web')); });
    change(dir, write);
    // Exercise both the read-only snapshot and the writer's recheck with the switch off.
    const begin = inspect('buyer', dir, Date.now, kept);
    change(dir, begin);
    assert.throws(() => start(dir), expected);
  });
}

for (const [host, { table, add }] of Object.entries(stores)) {
  test(host + ' starts empty, including before journal creation', async t => {
    start(await store(t, host));
    const dir = directory(t);
    change(dir, db => { db.exec(PURCHASE_STATE_SCHEMA); db.exec(schema(host)); });
    start(dir);
    change(dir, db => add(db, 'missing'));
    assert.throws(() => start(dir), refused);
  });
  test(host + ' continues open work for a kept purchase only', async t => {
    const dir = await store(t, host, ['uncertain']);
    change(dir, db => add(db, purchase(db)));
    start(dir);
    assert.throws(() => inspectLaterBuyer(dir), refused);
  });
  test(host + ' refuses open work even when the previous purchase alone proves unpaid', async t => {
    const dir = await store(t, host, ['unpaid'], PUBLIC_PROFILE);
    start(dir);
    change(dir, db => add(db, purchase(db)));
    assert.throws(() => start(dir), refused);
  });
  test(host + ' refuses an orphan alongside a different kept purchase', async t => {
    const dir = await store(t, host, ['uncertain']);
    change(dir, db => add(db, 'missing'));
    assert.throws(() => start(dir), refused);
  });
  test(host + ' checks the revision of the purchase named by each row in a mixed store', async t => {
    const dir = await store(t, host, ['unpaid', 'unpaid']);
    const old = change(dir, db => {
      const [one, two] = db.prepare('SELECT id, terms FROM operations ORDER BY rowid').all();
      const terms = JSON.parse(one.terms);
      terms.protocol.wireProfile = PUBLIC_PROFILE;
      db.prepare('UPDATE operations SET terms=?, terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), one.id);
      add(db, two.id);
      return one.id;
    });
    start(dir);
    change(dir, db => db.prepare(`UPDATE ${table} SET ${host === 'web' ? 'operation_id' : 'purchase_id'}=?`).run(old));
    assert.throws(() => start(dir), refused);
  });
  test(host + ' names a changed table, an extra trigger and an unknown table', async t => {
    for (const [sql, name] of [
      [`ALTER TABLE ${table} ADD COLUMN extra TEXT`, table],
      [`CREATE TRIGGER extra AFTER INSERT ON ${table} BEGIN SELECT 1; END`, table],
      ['CREATE TABLE other_work (job TEXT)', 'other_work'],
    ]) {
      const dir = await store(t, host);
      change(dir, db => db.exec(sql));
      assert.throws(() => start(dir), named(name));
    }
  });
}

test('store identity, an ended handoff, a process stop and terminal recovery have no open work', async t => {
  const desktop = await store(t, 'desktop', ['unpaid'], PUBLIC_PROFILE);
  change(desktop, db => db.exec(`INSERT INTO stdio_store_identity VALUES ('identity','test');
    INSERT INTO stdio_handoff_ended SELECT id FROM operations`));
  start(desktop);
  const web = await store(t, 'web', ['unpaid'], PUBLIC_PROFILE);
  change(web, db => db.exec(`INSERT INTO stop_suspensions VALUES ('*','now','stop','test');
    INSERT INTO purchase_session_recovery SELECT id,account_id,'wallet','generation','digest','delivery','start','terminal',1,'now','now' FROM operations`));
  start(web);
});

test('a missing trigger or changed partial index names its table', async t => {
  const dir = await store(t, 'web');
  change(dir, db => db.exec('DROP TRIGGER agreement_create_deliveries_no_delete'));
  assert.throws(() => start(dir), named('agreement_create_deliveries'));
  const other = await store(t, 'web');
  change(other, db => db.exec(`DROP INDEX signed_relay_one_signature;
    CREATE UNIQUE INDEX signed_relay_one_signature ON signed_relay_auth(capability_hash) WHERE phase='bind'`));
  assert.throws(() => start(other), named('signed_relay_auth'));
});

test('admissions and events need their parent even with a kept purchase', async t => {
  for (const sql of [
    "INSERT INTO signed_relay_auth VALUES ('auth','missing','request','bind',1)",
    "INSERT INTO agreement_create_events VALUES ('missing',1,'pass','{}','now')",
  ]) {
    const dir = await store(t, 'web', ['uncertain']);
    change(dir, db => db.exec('PRAGMA foreign_keys=OFF; ' + sql));
    assert.throws(() => start(dir), refused);
  }
});

test('a grant with an admission and a desktop charge follow their own purchase', async t => {
  for (const host of ['web', 'desktop']) {
    const dir = await store(t, host, ['unpaid']);
    change(dir, db => {
      const id = purchase(db);
      if (host === 'desktop') db.prepare("INSERT INTO stdio_purchase_charges VALUES (?, '1')").run(id);
      else {
        db.prepare(`INSERT INTO signed_relay_grants
          (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
          VALUES ('grant', ?, 'account','wallet','pay','approved','handoff',100,'signed','bind',1)`).run(id);
        db.exec("INSERT INTO signed_relay_auth VALUES ('auth','grant','request','bind',1)");
      }
    });
    start(dir);
    assert.throws(() => inspectLaterBuyer(dir), refused);
  }
});
