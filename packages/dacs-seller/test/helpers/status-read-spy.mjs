// Unshipped test helper for the status tests: a snapshot of a directory tree and a spy on what this process opens, reads, lists
// and changes on disk. Load modules that use better-sqlite3 or node:sqlite with a later `await import`, so both constructors are
// counted. A static import of node:sqlite in the same graph binds the uncounted one first, for every later ESM import too.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { databaseOpens } from './count-database-opens.mjs';

// Install once, before a consumer saves the constructor or an ESM import binds it. This keeps counting
// independent of whether a resolve hook sees require('node:sqlite'). Each spy reads its own slice of the log.
const sqlite = createRequire(import.meta.url)('node:sqlite');
sqlite.DatabaseSync = class DatabaseSync extends sqlite.DatabaseSync {
  #entry;

  constructor(...args) {
    super(...args);
    this.#entry = { path: String(args[0]), readonly: args[1]?.readOnly === true };
    if (this.isOpen) databaseOpens.push(this.#entry);
  }

  open(...args) {
    const result = super.open(...args);
    databaseOpens.push(this.#entry);
    return result;
  }
};

// The calls that create, change or remove an entry, on node:fs and node:fs/promises.
const CHANGES = ['appendFile', 'copyFile', 'link', 'mkdir', 'mkdtemp', 'rename', 'rm', 'rmdir', 'symlink', 'truncate', 'unlink', 'writeFile'];
const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC;
// The FileHandle prototype, from a handle on this module's own file.
const FILE_HANDLE_PROTOTYPE = await (async () => {
  const handle = await fsp.open(new URL(import.meta.url), 'r');
  try { return Object.getPrototypeOf(handle); } finally { await handle.close(); }
})();

/** Every entry under `directory` (links not followed), sorted, as `[name, kind, size, mode, ino, mtimeMs]`; null when it is missing. */
export function snapshotTree(directory) {
  if (!fs.existsSync(directory)) return null;
  return fs.readdirSync(directory, { recursive: true }).sort().map((name) => {
    const stat = fs.lstatSync(join(directory, name));
    const kind = stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'other';
    return [name, kind, stat.size, stat.mode, stat.ino, stat.mtimeMs];
  });
}

/** Whether numeric or string open `flags` ask for anything but reading. */
export const writesWith = (flags) => (typeof flags === 'number' ? (flags & WRITE_FLAGS) !== 0 : flags !== 'r' && flags !== 'rs');

/**
 * Records, until `restore()`, every file open (`{ path, flags }`), every read's byte count (`{ requested, read }` for a handle
 * read, `{ read }` for a whole-file read), every directory listing through `opendir` (`{ path, entries }`, the entries handed
 * out), every call that changes an entry (`{ call, path }`) and SQLite opens (`sqliteOpens()`, `{ path, readonly }`).
 * Counts better-sqlite3 constructor calls and successful node:sqlite opens through the counting constructor, including deferred opens.
 * Returns those records and `restore()`.
 */
export function installStatusReadSpy() {
  const records = { opens: [], reads: [], listings: [], changes: [] };
  const sqliteFrom = databaseOpens.length, saved = [];
  let sqliteTo;
  const replace = (target, name, wrapper) => { saved.push([target, name, target[name]]); target[name] = wrapper(target[name]); };
  const opened = (path, flags) => records.opens.push({ path: String(path), flags: flags ?? 'r' });
  for (const name of CHANGES) {
    for (const [target, key] of [[fs, name], [fs, `${name}Sync`], [fsp, name]]) {
      replace(target, key, (real) => function (path, ...rest) { records.changes.push({ call: key, path: String(path) }); return real.call(this, path, ...rest); });
    }
  }
  replace(fs, 'openSync', (real) => (path, flags, ...rest) => { opened(path, flags); return real(path, flags, ...rest); });
  replace(fs, 'open', (real) => (path, flags, ...rest) => { opened(path, typeof flags === 'function' ? 'r' : flags); return real(path, flags, ...rest); });
  replace(fsp, 'open', (real) => (path, flags, ...rest) => { opened(path, flags); return real(path, flags, ...rest); });
  replace(fs, 'readFileSync', (real) => (...args) => { const result = real(...args); records.reads.push({ read: result.length }); return result; });
  replace(fsp, 'readFile', (real) => async (...args) => { const result = await real(...args); records.reads.push({ read: result.length }); return result; });
  replace(fsp, 'opendir', (real) => async (path, ...rest) => {
    const directory = await real(path, ...rest), listing = { path: String(path), entries: 0 };
    records.listings.push(listing);
    return { path: directory.path, close: () => directory.close(), async *[Symbol.asyncIterator]() { for await (const entry of directory) { listing.entries += 1; yield entry; } } };
  });
  replace(FILE_HANDLE_PROTOTYPE, 'read', (real) => async function (buffer, offset, length, position) {
    const result = await real.call(this, buffer, offset, length, position);
    records.reads.push({ requested: length ?? buffer?.length ?? 0, read: result.bytesRead });
    return result;
  });
  syncBuiltinESMExports();
  return Object.freeze({ ...records, sqliteOpens: () => databaseOpens.slice(sqliteFrom, sqliteTo), restore() {
    sqliteTo ??= databaseOpens.length;
    for (const [target, name, real] of saved.reverse()) target[name] = real;
    saved.length = 0;
    syncBuiltinESMExports();
  } });
}
