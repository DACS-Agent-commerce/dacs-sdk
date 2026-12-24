import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { withSqliteStatementGuard } from '../src/util/sqlite-statement-boundary.mjs';

// Records each text without SQL that reaches Node's prepare. The guard keeps the method it finds at its first use, so this comes first.
// Older Node versions return a statement whose sourceSQL cannot be read; newer ones throw at prepare.
const empty = [], kept = [], nativePrepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  let statement;
  try { statement = Reflect.apply(nativePrepare, this, [sql, ...rest]); }
  catch (error) { if (error.code === 'ERR_INVALID_ARG_VALUE') empty.push(sql); throw error; }
  let source;
  try { source = statement.sourceSQL; } catch { source = ''; }
  // Such a statement must outlive its database, so it is kept until the process ends.
  if (!source) { empty.push(sql); kept.push(statement); }
  return statement;
};

function world(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(id INTEGER)');
  t.after(() => db.close());
  return db;
}
const ids = db => db.prepare('SELECT id FROM records ORDER BY rowid').all().map(row => row.id);

test('this Node either refuses text without SQL at prepare or returns a statement without SQL', t => {
  const db = world(t), before = empty.length;
  try { db.prepare('-- no SQL'); }
  catch (error) { assert.equal(error.code, 'ERR_INVALID_ARG_VALUE'); }
  assert.equal(empty.length, before + 1);
});

for (const [name, sql] of [
  ['a final newline', 'INSERT INTO records VALUES (1);\n'],
  ['a final line comment', 'INSERT INTO records VALUES (1); -- tail'],
  ['a final block comment', 'INSERT INTO records VALUES (1); /* tail */ '],
  ['an unfinished block comment', 'INSERT INTO records VALUES (1); /* tail'],
  ['a byte order mark at both ends', '﻿INSERT INTO records VALUES (1);﻿'],
  ['a vertical tab after a space', 'INSERT INTO records VALUES (1); \v'],
  ['a vertical tab after a statement', 'INSERT INTO records VALUES (1);\v'],
  ['text after NUL', 'INSERT INTO records VALUES (1);\0 INSERT INTO records VALUES (2)'],
  ['a semicolon first', '; INSERT INTO records VALUES (1)'],
  ['two semicolons', 'INSERT INTO records VALUES (1);; INSERT INTO records VALUES (2)'],
  ['a comment between statements', 'INSERT INTO records VALUES (1); -- next; one\n/* ; */ INSERT INTO records VALUES (2);'],
  ['only a comment', '/* nothing */'],
]) {
  test(`guarded exec does what native exec does with ${name}`, t => {
    const native = world(t), guarded = world(t), before = empty.length;
    native.exec(sql);
    withSqliteStatementGuard(guarded, () => {}, () => { guarded.exec(sql); });
    assert.deepEqual(ids(guarded), ids(native));
    assert.deepEqual(empty.slice(before), []);
  });
}

test('guarded exec still refuses what native exec refuses after text without SQL', t => {
  const db = world(t);
  for (const sql of [';  ', '\v', '-- first\n/*', ';; nonsense']) {
    assert.throws(() => db.exec(sql), { code: 'ERR_SQLITE_ERROR' });
    withSqliteStatementGuard(db, () => {}, () => { assert.throws(() => db.exec(sql), { code: 'ERR_SQLITE_ERROR' }); });
  }
});

test('guarded exec checks liveness for text without SQL', t => {
  const db = world(t);
  let live = true;
  withSqliteStatementGuard(db, () => { if (!live) throw new Error('TEST-ended'); }, () => {
    live = false;
    for (const sql of ['-- nothing', ' ', '\0 SELECT 1']) assert.throws(() => db.exec(sql), /TEST-ended/);
    live = true;
  });
});

test('guarded prepare refuses text without SQL and keeps native errors', t => {
  const db = world(t), before = empty.length;
  withSqliteStatementGuard(db, () => {}, () => {
    for (const sql of ['', ' \n', '-- nothing', ';', '\ufeff', '\0 SELECT 1']) assert.throws(() => db.prepare(sql), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.throws(() => db.prepare('/*'), { code: 'ERR_SQLITE_ERROR' });
    assert.throws(() => db.prepare(1), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.equal(db.prepare('/* one */ SELECT 1 AS one').get().one, 1);
  });
  assert.deepEqual(empty.slice(before), []);
});

test('a purchase transaction accepts host SQL that ends in a newline', t => {
  const db = world(t), before = empty.length;
  createSqlitePurchaseStore().transaction(db, () => { db.exec('INSERT INTO records VALUES (1);\n'); });
  assert.deepEqual(ids(db), [1]);
  assert.deepEqual(empty.slice(before), []);
});

test('closing a database after collection ends normally when guarded SQL had a final newline', () => {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { withSqliteStatementGuard } from ${JSON.stringify(new URL('../src/util/sqlite-statement-boundary.mjs', import.meta.url).href)};
    for (let round = 0; round < 10; round++) {
      const db = new DatabaseSync(':memory:'), other = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE records(id INTEGER)');
      withSqliteStatementGuard(db, () => {}, () => { for (let i = 0; i < 200; i++) db.exec('INSERT INTO records VALUES (1);\\n'); });
      gc(); await new Promise(setImmediate); gc();
      const live = Array.from({ length: 500 }, () => other.prepare('SELECT 1 AS one'));
      db.close();
      for (const statement of live) if (statement.get().one !== 1) throw new Error('another database lost a statement');
      other.close();
    }
    console.log('closed');`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 60_000 });
  assert.deepEqual({ status: child.status, signal: child.signal, stdout: child.stdout }, { status: 0, signal: null, stdout: 'closed\n' }, child.stderr);
});
