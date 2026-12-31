import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { directedVetMark, directedVetRows, DIRECTED_VET_MARK, DIRECTED_VET_TABLE } from '../src/dacs/buyer-directed-vet.mjs';
import { DatabaseSync } from 'node:sqlite';
import { PURCHASE_STATE_SCHEMA, TWO_SIDED_PURCHASE_SCHEMA } from '../src/purchase-state-schema.mjs';

function stateFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.db');
}

function schema(t, sql = TWO_SIDED_PURCHASE_SCHEMA, file = ':memory:') {
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(sql);
  db.exec(sql);
  db.exec("INSERT INTO accounts VALUES ('buyer','TEST','buyer',NULL,'TEST-time')");
  return db;
}
function bothSchemas(name, check) {
  test('ordinary schema - ' + name, t => check(schema(t, PURCHASE_STATE_SCHEMA), t, false));
  test('two-sided schema - ' + name, t => check(schema(t, TWO_SIDED_PURCHASE_SCHEMA), t, true));
}
function operation(db, id, { account = 'buyer', key = id, handoff = id } = {}) {
  db.prepare(`INSERT INTO operations(id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at)
    VALUES (?,?,'purchase',?,'TEST-request','prepared','{}','TEST-terms',?,'TEST-expiry','TEST-time','TEST-time')`).run(id, account, key, handoff);
}
function assertOperationDefaults(db) {
  operation(db, 'TEST-op');
  assert.equal(db.prepare('SELECT state FROM operations').get().state, '{}');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
}
test('an ordinary purchase database is created with the exact Phase 0 text and holds no two-sided table or column', t => {
  assert.equal(sha256Hex(PURCHASE_STATE_SCHEMA), '8352f0129a1aa78fcfcd665bdc2456b06bfde8556fcc9c356141dc1ad411e383');
  const db = schema(t, PURCHASE_STATE_SCHEMA);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name),
    ['accounts', 'approvals', 'challenges', 'operation_events', 'operations', 'wallet_nonce_consumptions', 'write_coordinates']);
  assert.equal(db.prepare('PRAGMA table_info(operations)').all().at(-1).name, 'withdrawn_at');
  assertOperationDefaults(db);
});
test('the two-sided schema is idempotent, creates buyer tables and preserves operation defaults', t => {
  const db = schema(t, TWO_SIDED_PURCHASE_SCHEMA, stateFile(t));
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name),
    ['accounts', 'approvals', 'challenges', 'checked_blocks', 'credential_ages', 'credential_passes', 'credential_reads',
      'directed_vet_rows', 'identity_challenges', 'identity_refusals', 'operation_events', 'operations', 'own_list',
      'wallet_nonce_consumptions', 'write_coordinates']);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'identity_%' ORDER BY name").all().map(row => row.name),
    ['identity_challenges_one_answer', 'identity_refusals_source']);
  assert.deepEqual(db.prepare('PRAGMA index_info(identity_refusals_source)').all().map(row => row.name), ['source', 'at']);
  assert.deepEqual(db.prepare('PRAGMA table_info(operations)').all().slice(-2).map(row => row.name), ['withdrawn_at', 'vet_operation_id']);
  assertOperationDefaults(db);
});
bothSchemas('accounts and challenges retain identity and one-use nonce constraints', db => {
  assert.throws(() => db.exec("INSERT INTO accounts VALUES ('other','TEST','buyer',NULL,'TEST-time')"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO accounts(id,auth_subject,created_at) VALUES ('other','TEST','TEST-time')"), /NOT NULL/);
  db.exec("INSERT INTO challenges(id,nonce,purpose,binding,message,issued_at,expires_at) VALUES ('TEST-c1','TEST-nonce','TEST','{}','TEST','TEST-time','TEST-expiry')");
  assert.throws(() => db.exec("INSERT INTO challenges(id,nonce,purpose,binding,message,issued_at,expires_at) VALUES ('TEST-c2','TEST-nonce','TEST','{}','TEST','TEST-time','TEST-expiry')"), /UNIQUE/);
});
bothSchemas('operation idempotency is scoped by account and kind; handoffs stay unique', db => {
  operation(db, 'TEST-first', { key: 'TEST-key' });
  assert.throws(() => operation(db, 'TEST-repeat', { key: 'TEST-key' }), /UNIQUE/);
  assert.throws(() => operation(db, 'TEST-handoff', { handoff: 'TEST-first' }), /UNIQUE/);
  assert.throws(() => operation(db, 'TEST-orphan', { account: 'missing' }), /FOREIGN KEY/);
  db.exec("INSERT INTO accounts VALUES ('other','TEST','other',NULL,'TEST-time')");
  operation(db, 'TEST-other', { account: 'other', key: 'TEST-key' });
});
bothSchemas('event sequence and approval operation/challenge constraints are enforced', db => {
  operation(db, 'TEST-one'); operation(db, 'TEST-two');
  const event = db.prepare("INSERT INTO operation_events VALUES (?,1,'TEST-time','TEST','{}')");
  event.run('TEST-one');
  assert.throws(() => event.run('TEST-one'), /UNIQUE/);
  assert.throws(() => event.run('missing'), /FOREIGN KEY/);
  for (const id of ['TEST-c1','TEST-c2']) db.prepare("INSERT INTO challenges(id,nonce,purpose,binding,message,issued_at,expires_at) VALUES (?,?,'TEST','{}','TEST','TEST-time','TEST-expiry')").run(id,id);
  const approve = db.prepare("INSERT INTO approvals VALUES (?,?,?,'TEST-signer','TEST-terms','TEST-signature','TEST-time')");
  approve.run('TEST-a1','TEST-one','TEST-c1');
  assert.throws(() => approve.run('TEST-a2','TEST-one','TEST-c2'), /UNIQUE/);
  assert.throws(() => approve.run('TEST-a3','TEST-two','TEST-c1'), /UNIQUE/);
  assert.throws(() => approve.run('TEST-a4','missing','TEST-c2'), /FOREIGN KEY/);
  assert.throws(() => approve.run('TEST-a5','TEST-two','missing'), /FOREIGN KEY/);
});
bothSchemas('only verified transaction pointers are unique and coordinates default to one handoff', db => {
  for (const id of ['TEST-one','TEST-two']) {
    operation(db,id);
    db.prepare(`INSERT INTO write_coordinates(operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,payload,payload_hash,saved_at,reported_tx_hash)
      VALUES (?,'dem-transfer','TEST','TEST-payer',1,2,'TEST-payee','{}','TEST-payload','TEST-time','TEST-shared-tx')`).run(id);
  }
  assert.equal(db.prepare('SELECT min(handoffs) n FROM write_coordinates').get().n, 1);
  db.exec("UPDATE write_coordinates SET verified_at='TEST-time' WHERE operation_id='TEST-one'");
  assert.throws(() => db.exec("UPDATE write_coordinates SET verified_at='TEST-time' WHERE operation_id='TEST-two'"), /UNIQUE/);
  assert.throws(() => db.exec("UPDATE write_coordinates SET operation_id='missing' WHERE operation_id='TEST-two'"), /FOREIGN KEY/);
});
bothSchemas('nonce-consumption evidence retains its composite uniqueness and operation foreign key', db => {
  operation(db,'TEST-one');
  const consume = db.prepare("INSERT INTO wallet_nonce_consumptions VALUES ('TEST-payer','TEST',2,'TEST-tx',?,'TEST-time')");
  consume.run('TEST-one');
  assert.throws(() => consume.run('TEST-one'), /UNIQUE/);
  assert.throws(() => consume.run('missing'), /FOREIGN KEY/);
});

bothSchemas('a new operation has no withdrawal time', db => {
  const column = db.prepare('PRAGMA table_info(operations)').all().find(row => row.name === 'withdrawn_at');
  assert.deepEqual([column?.type, column?.notnull, column?.dflt_value], ['TEXT', 0, null]);
  operation(db, 'TEST-new');
  assert.equal(db.prepare('SELECT withdrawn_at FROM operations').get().withdrawn_at, null);
});

bothSchemas('fixture and package share operation columns including nullable handoff expiry', async (db, t, twoSided) => {
  const {openDatabase}=await import('./helpers/purchase-integrity-database.mjs');
  const fixture=openDatabase(':memory:',{twoSided}), ordinary=openDatabase(':memory:');
  t.after(()=>{fixture.close();ordinary.close();});
  const info=db.prepare('PRAGMA table_info(operations)').all();
  assert.deepEqual(fixture.prepare('PRAGMA table_info(operations)').all(),info);
  const names=rows=>rows.map(row=>row.name);
  assert.deepEqual(names(ordinary.prepare('PRAGMA table_info(operations)').all()),names(info).filter(name=>name!=='vet_operation_id'));
  assert.equal(info.find(row=>row.name==='handoff_expires_at')?.type,'TEXT');
  assert.equal(info.find(row=>row.name==='handoff_expires_at')?.notnull,0);
  operation(db,'TEST-expiry');
  assert.equal(db.prepare('SELECT handoff_expires_at FROM operations').get().handoff_expires_at,null);
  db.prepare('UPDATE operations SET handoff_expires_at=?').run('2030-01-01T00:00:00.000Z');
  assert.equal(db.prepare('SELECT handoff_expires_at FROM operations').get().handoff_expires_at,'2030-01-01T00:00:00.000Z');
});

test('one attempted or accepted answer reserves a purchase while a refusal permits another question', t => {
  const db = schema(t);
  operation(db, 'buy');
  const save = db.prepare(`INSERT INTO identity_challenges
    (nonce, operation_id, position, request, digest, challenge, issued_at, state, owner, why, answer)
    VALUES (?1, 'buy', ?2, ?1, ?1, '{}', 'time', ?3, ?4, ?5, ?6)`);
  const row = (n, state, owner = null, why = null, answer = null) =>
    save.run({ 1: String(n), 2: n, 3: state, 4: owner, 5: why, 6: answer });
  row(1, 'failed', null, 'unsupported-kind');
  row(2, 'issued');
  assert.throws(() => row(3, 'attempted'), /CHECK/);
  assert.throws(() => row(3, 'failed'), /CHECK/);
  assert.throws(() => row(3, 'accepted'), /CHECK/);
  row(3, 'attempted', 'owner');
  assert.throws(() => row(4, 'accepted', null, null, '{}'), /UNIQUE/);
  db.exec("UPDATE identity_challenges SET state='accepted', owner=NULL, answer='{}' WHERE position=3");
  assert.throws(() => row(4, 'attempted', 'owner'), /UNIQUE/);
});

test('credential storage limits count bytes and a pass belongs to its checker, claim and method', t => {
  const db = schema(t);
  const read = db.prepare("INSERT INTO credential_reads VALUES (?, 'bundle', 'requirement', 1, ?)");
  const pass = db.prepare("INSERT INTO credential_passes VALUES (?, 'claim', ?, 2, ?)");
  const answer = 'é'.repeat(32768), proof = 'é'.repeat(8192);
  read.run('job', answer);
  assert.throws(() => read.run('other', answer + 'x'), /CHECK/);
  pass.run('alice', 'one', proof);
  assert.throws(() => pass.run('bob', 'one', proof + 'x'), /CHECK/);
  pass.run('bob', 'one', proof);
  pass.run('alice', 'two', proof);
  assert.throws(() => pass.run('alice', 'one', proof), /UNIQUE/);
});

function commitAndStop(file, sql) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { readFileSync } from 'node:fs';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;');
    db.exec(readFileSync(0, 'utf8'));
    db.exec('COMMIT');
    process.kill(process.pid, 'SIGKILL');
  `, file], { input: sql, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('a paid purchase stays readable across the column and table updates and restarts', async t => {
  const { compositionWorld, NOW } = await import('./helpers/public-composition-world.mjs');
  const file = stateFile(t), job = '01K0000000000000000000000A', hash = 'a'.repeat(64);
  const old = TWO_SIDED_PURCHASE_SCHEMA.split(DIRECTED_VET_TABLE)[0].replace(`${DIRECTED_VET_MARK},`, '');
  commitAndStop(file, old);
  const world = await compositionWorld(t, { passiveOnly: true, shippedAdapters: true, openState() {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=EXTRA');
    return db;
  } });
  const token = world.ops.handoffTokenFor('buy');
  const digest = sha256Hex(`dacs-handoff-hash:${token}`);
  const expiry = new Date(Math.max(Date.now(), NOW) + 86400000).toISOString(), created = new Date(NOW).toISOString();
  commitAndStop(file, `
    INSERT INTO accounts VALUES ('buyer','TEST','buyer',NULL,'time');
    INSERT INTO operations(id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,state,
      handoff_token_hash,handoff_expires_at,expires_at,created_at,updated_at,job_id)
    VALUES ('buy','buyer','purchase','once','request','settled_verified','{"buyer":{"wallet":"from"},"protocol":{"jobId":"${job}"}}',
      'terms','{"protocol":{"stage":"payment-observed"}}','${digest}','${expiry}','2030-01-01','${created}','${created}','${job}');
    INSERT INTO write_coordinates(operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,
      payload,payload_hash,saved_at,reported_tx_hash,reported_at,verified_at)
    VALUES ('buy','native-dem-transfer','testnet','from',1,7,'to','2500000000','{}','payload','time','${hash}','time','time');`);
  const { db, rows, store } = world, saved = rows();
  const status = service => service.status('buyer', 'buy', token);
  const before = status(world.service);
  assert.equal(before.operation.status, 'settled_verified');
  assert.equal(before.coordinates.reportedTxHash, hash);
  assert.equal(before.coordinates.amountOs, '2500000000');
  assert.equal(before.protocol.jobId, job);
  const mark = directedVetMark(db), records = directedVetRows(db, store);
  assert.throws(() => mark.read(job), /no such column: vet_operation_id/);
  assert.throws(() => records.read('key'), /no such table: directed_vet_rows/);
  assert.equal(rows(), saved);
  for (const sql of [`ALTER TABLE operations ADD COLUMN ${DIRECTED_VET_MARK}`, TWO_SIDED_PURCHASE_SCHEMA]) {
    commitAndStop(file, sql);
    assert.deepEqual(status(world.rebuild().service), before);
    assert.equal(mark.read(job), null);
  }
  assert.equal(records.read('key'), null);
  const columns = connection => connection.prepare('PRAGMA table_info(operations)').all();
  assert.deepEqual(columns(db), columns(schema(t)));
  assert.equal(db.prepare('SELECT count(*) n FROM operations').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM write_coordinates').get().n, 1);
});

test('a two-sided purchase service refuses a database without vet_operation_id until ALTER TABLE adds it', async t => {
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const { bindHostStop } = await import('../src/host-stop.mjs');
  const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
  const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
  const db = schema(t);
  db.exec(`ALTER TABLE operations DROP COLUMN ${DIRECTED_VET_MARK.split(' ')[0]}`);
  db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  const store = createSqlitePurchaseStore();
  const stopped = () => false;
  const ops = createPurchaseOperations({ db, store, handoffSecret: 's'.repeat(32), handoffTtlMs: 60_000 });
  const base = { db, ops, store, config: {}, purposes: { APPROVE_PURCHASE: 'approve-purchase' }, stopped };
  const ordinary = createPurchaseService(base, () => false, true);
  assert.ok(ordinary);
  const protocol = bindHostStop({ vetStep: async () => ({}) }, stopped);
  assert.throws(() => createPurchaseService({ ...base, protocol }, () => false, true),
    { code: 'schema_migration_required', message: /vet_operation_id/ });
  db.exec(`ALTER TABLE operations ADD COLUMN ${DIRECTED_VET_MARK}`);
  const twoSided = createPurchaseService({ ...base, protocol }, () => false, true);
  assert.ok(twoSided);
});
