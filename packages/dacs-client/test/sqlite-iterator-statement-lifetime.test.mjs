// On the engine floors (Node 22.13.0 and 23.4.0) a native iterator keeps only a raw pointer to its statement. Newer
// versions keep the statement themselves, so this file gives iterators a shape that holds no statement before the
// statement guard installs: only the guard can then keep the statement alive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

const probe = new DatabaseSync(':memory:');
const statementPrototype = Object.getPrototypeOf(probe.prepare('SELECT 1'));
statementPrototype.iterate = () => Object.defineProperty(Object.create(Iterator.prototype), 'next',
  { value: () => ({ done: true, value: undefined }), writable: true, configurable: true, enumerable: true });
const { withSqliteStatementGuard } = await import('../src/util/sqlite-statement-boundary.mjs');
withSqliteStatementGuard(probe, () => {}, () => {});
probe.close();

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');
// A collection needs a new turn: a WeakRef keeps its target for the turn that made it.
const collected = async () => { for (let i = 0; i < 5; i++) { await new Promise(resolve => setImmediate(resolve)); collect(); } };

test('a statement stays alive as long as its guarded iterator, and no longer', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const open = () => { const statement = db.prepare('SELECT 1 AS one'); return { statement: new WeakRef(statement), iterator: statement.iterate() }; };
  const held = open();
  await collected();
  assert.notEqual(held.statement.deref(), undefined, 'the iterator keeps its statement');
  assert.equal(held.iterator.next().done, true);
  held.iterator = null;
  await collected();
  assert.equal(held.statement.deref(), undefined, 'the guard keeps no statement without its iterator');
});
