// Only the owner of the IMMEDIATE transaction uses these totals. Local writes
// update them in place. A rollback discards them. SQLite's data_version is
// comparable only on the same connection, and changes on a peer commit.
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const version = (db) => db.prepare('PRAGMA data_version').get().data_version;
const identity = (path) => {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}/${stat.ino}`;
};

function totals(db, meta, archived) {
  const history = { n: meta.historyRecords, bytes: meta.historyBytes };
  const native = { n: Number(meta.records) - history.n, bytes: Number(meta.total_bytes) - history.bytes };
  if (archived.size) {
    for (const row of db.prepare('SELECT key, bytes, digest FROM records').all()) {
      if (!archived.has(row.digest)) continue;
      const budget = row.key.startsWith('eb/') ? history : native;
      budget.n--;
      budget.bytes -= row.bytes;
    }
  }
  return { history, native };
}

export function createWriteBudget(db, readMeta, readArchive, siblingPath) {
  let saved, sibling, file;
  function reset() { saved = undefined; }
  function close() {
    reset();
    sibling?.close();
    sibling = undefined;
    file = undefined;
  }
  function read() {
    if (siblingPath) {
      const current = identity(siblingPath);
      if (current !== file) {
        close();
        if (current) {
          sibling = new DatabaseSync(siblingPath, { readOnly: true });
          file = current;
        }
      }
    }
    const local = version(db);
    if (sibling) sibling.exec('BEGIN');
    try {
      const peer = sibling && version(sibling);
      if (!saved || saved.local !== local || saved.peer !== peer) {
        const meta = readMeta();
        const archived = readArchive(sibling);
        saved = { local, peer, meta, archived, ...totals(db, meta, archived) };
      }
      if (sibling && identity(siblingPath) !== file) throw new Error('the journal archive changed during the read');
      return saved;
    } finally { if (sibling) sibling.exec('ROLLBACK'); }
  }
  return { read, reset, close };
}
