// SQLite may create shared memory and a WAL even for a read-only connection.
// Diagnostic reads of a stopped WAL database use a private copy. Capacity and
// filing decisions always use SQLite on the journals themselves.
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const present = (path) => statSync(path, { throwIfNoEntry: false }) !== undefined;
const active = (path) => present(`${path}-wal`) || present(`${path}-journal`);
function inspect(path, read) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    return read(db);
  } finally { db.close(); }
}

export function inspectJournal(path, read) {
  if (active(path)) return inspect(path, read);
  const directory = mkdtempSync(join(tmpdir(), 'journal-inspect-'));
  try {
    const copy = join(directory, 'snapshot.sqlite');
    const before = statSync(path, { bigint: true });
    if (active(path)) return inspect(path, read);
    copyFileSync(path, copy);
    const after = statSync(path, { bigint: true });
    if (active(path) || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some((key) => before[key] !== after[key])) {
      throw new Error('the journal changed during inspection');
    }
    return inspect(copy, (db) => db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal' ? read(db) : inspect(path, read));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
