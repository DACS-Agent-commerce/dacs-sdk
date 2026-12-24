// The wire journal directory read behind the host's `journal_unavailable` readiness cause: the directory's identity is taken
// before and after the journal opens, kept only when both agree, and compared with the path on every later read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWireNonceKeys, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { wireJournalState } from '../src/journal-directory-state.mjs';

const JOURNAL_OPTIONS = Object.freeze({ leaseMs: 300_000, clock: () => 0 });

/** A private parent with an empty 0700 journal directory in it; both are removed when the test ends. */
function journalDirectory(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-journal-state-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, 'wire-journal');
  mkdirSync(directory, { mode: 0o700 });
  return { parent, directory };
}

const usable = Object.freeze({ usable: true, cause: null });
const answer = (cause) => ({ usable: false, cause });
/** `current()` with a check that it answered without throwing and froze its answer. */
function read(state) {
  let current;
  assert.doesNotThrow(() => { current = state.current(); });
  assert.equal(Object.isFrozen(current), true);
  return current;
}

test('the journal read answers usable for the opened directory and missing, replaced, linked or unreadable otherwise, and never throws', (t) => {
  const { parent, directory } = journalDirectory(t);
  const state = wireJournalState(directory, () => openWireRequestJournal(directory, JOURNAL_OPTIONS));
  assert.equal(Object.isFrozen(state), true);
  assert.deepEqual(state.journal, { directory }, 'the handle the opener returned is kept as the journal');
  assert.deepEqual(read(state), usable);
  assert.deepEqual(read(state), usable, 'a second read of the same directory is still usable');

  const aside = join(parent, 'wire-journal-aside');
  renameSync(directory, aside);
  assert.deepEqual(read(state), answer('journal_directory_missing'));

  mkdirSync(directory, { mode: 0o700 });
  assert.deepEqual(read(state), answer('journal_directory_replaced'), 'a fresh directory at the path');
  rmSync(directory, { recursive: true });

  symlinkSync(aside, directory);
  assert.deepEqual(read(state), answer('journal_directory_replaced'), 'a link to the opened directory itself');
  rmSync(directory);

  writeFileSync(directory, '');
  assert.deepEqual(read(state), answer('journal_directory_replaced'), 'a file at the path');
  rmSync(directory);

  renameSync(aside, directory);
  assert.deepEqual(read(state), usable, 'the opened directory moved back is the same directory');

  // A path under a file: lstat fails with ENOTDIR.
  const moved = `${parent}-moved`;
  renameSync(parent, moved);
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  writeFileSync(parent, '');
  assert.deepEqual(read(state), answer('journal_directory_unreadable'));
  rmSync(parent);
  renameSync(moved, parent);
  assert.deepEqual(read(state), usable);
});

test('a journal directory replaced while the journal opens, before or after the journal\'s own identity read, answers journal_directory_replaced from the first read', (t) => {
  const swap = (parent, directory) => { renameSync(directory, join(parent, `aside-${Math.random().toString(16).slice(2)}`)); mkdirSync(directory, { mode: 0o700 }); };

  // After the journal's own identity read: the journal itself refuses its next read too, so the two agree.
  const after = journalDirectory(t);
  const late = wireJournalState(after.directory, () => { const journal = openWireRequestJournal(after.directory, JOURNAL_OPTIONS); swap(after.parent, after.directory); return journal; });
  assert.deepEqual(read(late), answer('journal_directory_replaced'));
  assert.throws(() => listWireNonceKeys(late.journal), { code: 'seller_replay_guard_invalid' });

  // Before it: the journal opens the fresh directory, which the reads cannot tell apart from a later swap, so the read fails closed.
  const before = journalDirectory(t);
  const early = wireJournalState(before.directory, () => { swap(before.parent, before.directory); return openWireRequestJournal(before.directory, JOURNAL_OPTIONS); });
  assert.deepEqual(read(early), answer('journal_directory_replaced'));
  assert.deepEqual(read(early), answer('journal_directory_replaced'), 'every later read answers the same');

  // No swap: usable.
  const plain = journalDirectory(t);
  assert.deepEqual(read(wireJournalState(plain.directory, () => openWireRequestJournal(plain.directory, JOURNAL_OPTIONS))), usable);

  // An opener the wire refuses passes its error through unchanged.
  const refused = journalDirectory(t), failure = new Error('TEST the journal refused');
  assert.throws(() => wireJournalState(refused.directory, () => { throw failure; }), (error) => error === failure);
});
