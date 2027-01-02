// The bounds of the operator's read-only reports, and the bounded file and directory readers they share. Each bound is checked
// before a caller parses a byte. The readers open nothing for writing and create nothing.
import { constants, lstat, open, opendir } from 'node:fs/promises';

/** The most rows one status section prints. */
export const STATUS_ROW_LIMIT = 20;
/** The most entries read from one directory. */
export const REPORT_DIRECTORY_MAX_ENTRIES = 4096;
/** The most bytes read from one file before it is parsed. */
export const REPORT_FILE_MAX_BYTES = 65_536;
/** The most bytes of one approval ask summary, decision or abort request file; under REPORT_FILE_MAX_BYTES. */
export const APPROVAL_SUMMARY_MAX_BYTES = 4_096;
/** The most bytes of the approval ledger that `approvals list` reads and parses (64 MiB). */
export const REPORT_LEDGER_MAX_BYTES = 67_108_864;

// A link is ELOOP and a FIFO never blocks the open.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Filesystem causes worth naming to the operator; anything else is reported generically.
const NAMED_FILESYSTEM_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EIO']);

const MISSING = Object.freeze({ state: 'missing' });
const OVER_BOUND = Object.freeze({ state: 'incomplete', cause: 'report_limit_exceeded' });
const unreadable = (cause) => Object.freeze({ state: 'unreadable', cause });
const failed = (error) => (error?.code === 'ENOENT' ? MISSING : unreadable(filesystemCause(error)));

/** The error's `code` when it is ENOENT, ENOTDIR, EACCES, EPERM, ELOOP, ENAMETOOLONG or EIO, else `'filesystem-error'`. Never throws. */
export function filesystemCause(error) {
  return NAMED_FILESYSTEM_CODES.has(error?.code) ? error.code : 'filesystem-error';
}

// Reads the open regular file to its end, at most REPORT_FILE_MAX_BYTES + 1 bytes in all: one read may return fewer bytes than
// asked before the end, so only a read of 0 bytes ends it. A file that grew past the bound is over it.
async function readToEnd(handle) {
  const buffer = Buffer.alloc(REPORT_FILE_MAX_BYTES + 1);
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
    if (bytesRead === 0) return Object.freeze({ state: 'ok', bytes: buffer.subarray(0, total) });
    total += bytesRead;
    if (total > REPORT_FILE_MAX_BYTES) return OVER_BOUND;
  }
}

/**
 * Reads the regular file at `path`, never following a link. Resolves a frozen `{ state: 'ok', bytes }` (at most
 * REPORT_FILE_MAX_BYTES bytes), `{ state: 'missing' }`, `{ state: 'incomplete', cause: 'report_limit_exceeded' }` for a larger
 * file, or `{ state: 'unreadable', cause }` with filesystemCause's code, or `'not-file'` for anything but a regular file.
 * Never rejects; creates and writes nothing.
 */
export async function readBoundedFile(path) {
  let handle;
  try {
    handle = await open(path, READ_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile()) return unreadable('not-file');
    return stat.size > REPORT_FILE_MAX_BYTES ? OVER_BOUND : await readToEnd(handle);
  } catch (error) {
    return failed(error);
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Lists the directory at `path` (never a link) without loading more than REPORT_DIRECTORY_MAX_ENTRIES + 1 entries. Resolves a
 * frozen `{ state: 'ok', entries }` of frozen `{ name, kind: 'file' | 'other' }` sorted by name (`kind` from the entry itself,
 * never a link's target), `{ state: 'missing' }`, `{ state: 'incomplete', cause: 'report_limit_exceeded' }` past the bound, or
 * `{ state: 'unreadable', cause }` with filesystemCause's code, or `'not-directory'`. Never rejects; creates and writes nothing.
 */
export async function readBoundedDirectory(path) {
  try {
    if (!(await lstat(path)).isDirectory()) return unreadable('not-directory');
    const entries = [];
    for await (const entry of await opendir(path)) {
      if (entries.length === REPORT_DIRECTORY_MAX_ENTRIES) return OVER_BOUND;
      entries.push(Object.freeze({ name: entry.name, kind: entry.isFile() ? 'file' : 'other' }));
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    return Object.freeze({ state: 'ok', entries: Object.freeze(entries) });
  } catch (error) {
    return failed(error);
  }
}

const rawControl = (code) => (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
export const escapeRawControls = (json) => [...json].map((character) => {
  const code = character.charCodeAt(0);
  return rawControl(code) ? `\\u${code.toString(16).padStart(4, '0')}` : character;
}).join('');
