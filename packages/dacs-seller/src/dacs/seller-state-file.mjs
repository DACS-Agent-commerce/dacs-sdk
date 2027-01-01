// Reads of the seller's state file and directory that only explain a refusal. Nothing here writes or takes a lease.
import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import DatabaseSync from 'better-sqlite3';
import { cutText } from '../util/text.mjs';
import { fail } from './seller-state-holder.mjs';

// Names the first few entries of a directory that holds no seller database, each quoted and cut. No entry has an
// empty name, so an empty cut is a name whose first character alone is over the limit.
const MAX_NAMED_ENTRIES = 3, MAX_ENTRY_NAME = 64;
export const namedEntries = (names) => names.slice(0, MAX_NAMED_ENTRIES).map(name => JSON.stringify(cutText(name, MAX_ENTRY_NAME) || '(name too long to show)')).join(', ')
  + (names.length > MAX_NAMED_ENTRIES ? ` and ${names.length - MAX_NAMED_ENTRIES} more` : '');

// A refused start must not hide a corrupt state file from the direct store
// caller. Diagnose only a private, regular file, without taking a write lease.
export function checkStateFileAfterRefusal(dir, path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) || realpathSync(dir) !== dir) return;
  if (file.size === 0) fail('seller_state_corrupt');
  // Leave any database with a SQLite header and its side files to the start check.
  const header = Buffer.alloc(16), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { readSync(fd, header); } finally { closeSync(fd); }
  if (header.toString('latin1') === 'SQLite format 3\0') return;
  let db;
  try {
    db = new DatabaseSync(path, { readonly: true, fileMustExist: true, timeout: 0 });
    db.pragma('schema_version');
  } catch (error) {
    if (error.code === 'SQLITE_NOTADB') fail('seller_state_corrupt', error);
  } finally { db?.close(); }
}
