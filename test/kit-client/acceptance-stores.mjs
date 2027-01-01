import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const TABLES = {
  buyer: [
    'operations', 'challenges', 'own_list', 'credential_ages', 'directed_vet_rows',
    'identity_challenges', 'identity_refusals', 'credential_reads', 'credential_passes', 'checked_blocks',
  ],
  seller: [
    'own_list', 'kit_saved_requests', 'kit_challenges', 'kit_job_bindings', 'kit_accepted_challenges',
    'kit_refused_messages', 'credential_passes', 'checked_blocks',
  ],
};

function snapshot(db, side, table, observer) {
  const surface = `${side}:${table}`;
  if (!db) return { surface, status: 'not observed' };
  try {
    const entry = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table);
    if (!entry) return { surface, status: 'not observed' };
    if (!/^CREATE TABLE /i.test(entry.sql)) return { surface, status: 'unreadable' };
    const rows = db.prepare(`SELECT * FROM main."${table}"`).all();
    if (table === 'credential_reads') {
      if (rows.some((row) => typeof row.job_id !== 'string' || !row.job_id)) return { surface, status: 'unreadable' };
      for (const row of rows) observer.markReadingSaved(row.job_id, side);
    }
    // Keep private values out of the serializable coverage summary.
    return {
      surface, status: 'observed', rows: rows.length,
      forEachText(visit) {
        for (const row of rows) {
          for (const [column, value] of Object.entries(row)) {
            if (value instanceof Uint8Array) {
              const bytes = Buffer.from(value);
              visit(`${bytes.toString('utf8')}|${bytes.toString('hex')}`);
            } else if (value !== null) visit(String(value), column);
          }
        }
      },
    };
  } catch {
    return { surface, status: 'unreadable' };
  }
}

/** Take one snapshot per side at a commit or restart. Supply the result as artifacts.stores. */
export function readPurchaseStores({ buyer, seller }, observer) {
  return Object.entries({ buyer, seller }).flatMap(([side, path]) => {
    let db;
    try {
      if (path && lstatSync(path, { throwIfNoEntry: false })) {
        db = new DatabaseSync(path, { readOnly: true });
        db.exec('BEGIN');
      }
      return TABLES[side].map((table) => snapshot(db, side, table, observer));
    } catch {
      return TABLES[side].map((table) => ({ surface: `${side}:${table}`, status: 'unreadable' }));
    } finally {
      db?.close();
    }
  });
}

/** Count the call even when the reader can answer entirely from kept passes. */
export function watchCredentialReader(observer, by, credentials) {
  return function read(input) {
    observer.recordEvent({ event: 'credential call', by, job: input.jobId, happened: 'yes' });
    return credentials.read(input);
  };
}
