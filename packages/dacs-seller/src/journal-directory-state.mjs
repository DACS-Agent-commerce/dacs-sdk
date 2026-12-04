// Whether the wire request journal's directory is still the one the journal opened, read synchronously so the host's
// readiness can ask it inside a store transaction. It compares only the directory's identity; the journal keeps its own checks.
import { lstatSync } from 'node:fs';

const USABLE = Object.freeze({ usable: true, cause: null });
const unusable = (cause) => Object.freeze({ usable: false, cause });
const MISSING = unusable('journal_directory_missing');
const REPLACED = unusable('journal_directory_replaced');
const UNREADABLE = unusable('journal_directory_unreadable');

const observe = (directory) => lstatSync(directory, { bigint: true, throwIfNoEntry: false });
// A real directory (not a link) with the same device and inode as `identity`.
const sameDirectory = (stat, identity) => stat !== undefined && stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino;

/**
 * Opens the wire journal through `open()` between two identity reads of `directory` (lstat, no await between them) and returns a
 * frozen `{ journal, current() }`: `journal` is what `open()` returned, and a throw from `open()` passes through unchanged. The
 * directory's identity is kept only when both reads found the same real directory. `current()` reads the path again on each call and
 * returns a frozen `{ usable, cause }`: `journal_directory_missing` when nothing is there, `journal_directory_replaced` for a link, a
 * non-directory, another directory, or any directory when the two reads at the open disagreed, and `journal_directory_unreadable`
 * when the read fails; otherwise `{ usable: true, cause: null }`. `current()` never throws and writes nothing.
 */
export function wireJournalState(directory, open) {
  const before = observe(directory);
  const journal = open();
  const after = observe(directory);
  const identity = before !== undefined && before.isDirectory() && sameDirectory(after, before) ? before : null;
  return Object.freeze({
    journal,
    current() {
      let stat;
      try { stat = observe(directory); } catch { return UNREADABLE; }
      if (stat === undefined) return MISSING;
      return identity !== null && sameDirectory(stat, identity) ? USABLE : REPLACED;
    },
  });
}
