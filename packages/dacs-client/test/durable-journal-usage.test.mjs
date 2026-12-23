// What the rows of a wallet journal take: `usage(describe)` of an open journal, and the reader of a journal file that opens nothing.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDurableWalletJournal, readDurableWalletJournalUsage } from '../src/wallet/durable-journal.mjs';

const nameOf = (key, value) => value.name;
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

function journalFile(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-journal-usage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, path: join(directory, 'wallet.sqlite') };
}

test('usage names every row with its bytes, its namespace and what the caller asked of it, and follows each write', async (t) => {
  const { path } = journalFile(t), journal = openDurableWalletJournal({ path, mode: 'create', maxRecords: 7 });
  t.after(() => journal.close());
  await journal.put('native', { name: 'a' });
  await journal.put('eb/lane/1', { name: 'b', more: 'x'.repeat(20) });
  const first = journal.usage(nameOf);
  assert.deepEqual(first, { maxRecords: 7, maxValueBytes: 256 * 1024, maxTotalBytes: 32 * 1024 * 1024, rows: [
    { key: 'native', bytes: bytesOf({ name: 'a' }), history: false, facts: 'a' },
    { key: 'eb/lane/1', bytes: bytesOf({ name: 'b', more: 'x'.repeat(20) }), history: true, facts: 'b' }] });
  assert.ok([first, first.rows, ...first.rows].every(Object.isFrozen));
  assert.equal(journal.usage(nameOf), first, 'an unchanged journal answers the same usage again');

  await journal.put('native', { name: 'changed' });
  assert.deepEqual(journal.usage(nameOf).rows.map(({ facts }) => facts), ['changed', 'b'], 'after a write of its own');
  assert.deepEqual(journal.usage((key) => key).rows.map(({ facts }) => facts), ['native', 'eb/lane/1'], 'for another question');
  const second = openDurableWalletJournal({ path, mode: 'open' });
  try { await second.put('other', { name: 'c' }); } finally { second.close(); }
  assert.deepEqual(journal.usage(nameOf).rows.map(({ facts }) => facts), ['changed', 'b', 'c'], 'after another handle wrote');
});

test('usage refuses a journal with a changed row', async (t) => {
  const { path } = journalFile(t), journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => journal.close());
  await journal.put('native', { name: 'a' });
  const db = new DatabaseSync(path);
  try { db.prepare("UPDATE records SET value = '{\"name\":\"b\"}'").run(); } finally { db.close(); }
  assert.throws(() => journal.usage(nameOf), { code: 'journal-integrity' });
  assert.throws(() => readDurableWalletJournalUsage({ path, describe: nameOf }), { code: 'journal-integrity' });
});

test('a journal file is read while it is open and after it closed, and the reader writes nothing beside it', async (t) => {
  const { directory, path } = journalFile(t), journal = openDurableWalletJournal({ path, mode: 'create' });
  await journal.put('native', { name: 'a' });
  await journal.put('eb/lane/1', { name: 'b' });
  const usage = journal.usage(nameOf), read = () => readDurableWalletJournalUsage({ path, describe: nameOf });
  assert.deepEqual(read(), usage, 'while it is open');
  journal.close();
  const files = () => readdirSync(directory).map((name) => [name, name.startsWith('wallet.sqlite') ? readFileSync(join(directory, name)).toString('base64') : null]);
  const before = files();
  assert.deepEqual(read(), usage, 'after it closed');
  assert.deepEqual(files(), before);
});

test('the reader refuses a missing file and one that is not a journal', (t) => {
  const { directory, path } = journalFile(t);
  assert.throws(() => readDurableWalletJournalUsage({ path, describe: nameOf }), { code: 'journal-absent' });
  writeFileSync(path, 'TEST not a database');
  assert.throws(() => readDurableWalletJournalUsage({ path, describe: nameOf }), { code: 'journal-integrity' });
  assert.deepEqual(readdirSync(directory), ['wallet.sqlite']);
});
