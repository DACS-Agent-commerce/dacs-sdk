// Only the owner of the IMMEDIATE transaction uses these totals. Local writes
// update them in place. A rollback discards them. SQLite's data_version is
// comparable only on the same connection, and changes on a peer commit.
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// A seller batch binds both journal ids and both lists. A missing or unreadable half charges the whole batch.
export function archiveLists(connection, journalId) {
  const rows = connection.prepare("SELECT key, value FROM meta WHERE key GLOB 'archive/*'").all();
  const batches = new Map(), valid = new Set();
  for (const { key, value } of rows) {
    const [, id, kind, batch, extra] = key.split('/');
    if (kind !== 'batch' || !batch || extra !== undefined) continue;
    if (!batches.has(batch)) batches.set(batch, []);
    batches.get(batch).push([id, value]);
  }
  for (const [batch, pair] of batches) {
    if (pair.length === 2 && pair[0][0] !== pair[1][0]
        && createHash('sha256').update(JSON.stringify(pair.sort())).digest('hex') === batch) valid.add(batch);
  }
  return rows.filter(({ key }) => {
    const [, id, kind, batch, extra] = key.split('/');
    return id === journalId && extra === undefined && (kind === 'batch' ? valid.has(batch) : batch === undefined);
  });
}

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
