// For a test that drives many requests through a host in its own process: the two waits that are not the host's work are left out.
// Only for a test that stops no process and says nothing about a power loss. A child process keeps its own syncs and polls.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { APPROVAL_POLL_INTERVAL_MS } from '../../src/cli/approval-files.mjs';

const SYNCED_COMMITS = /\bsynchronous\s*=\s*FULL\b/gi;

/**
 * Until `t` ends, what this process writes goes to its files as always and in the same order, but no write waits until the disk has
 * it: databases opened from here on commit without a sync, and `fsyncSync` and `FileHandle.sync` return at once. One claim on a paid
 * order makes some 470 commits and 100 file syncs.
 */
export async function withoutDiskWaits(t) {
  const handle = await open(new URL(import.meta.url)), restore = [];
  await handle.close();
  // Plain replacements: a mock keeps a record of each of its many thousand calls.
  const replace = (target, name, replacement) => {
    const original = target[name];
    target[name] = replacement(original);
    restore.push(() => { target[name] = original; });
  };
  for (const { prototype } of [DatabaseSync, Database]) {
    replace(prototype, 'exec', (exec) => function execUnsynced(sql) { return Reflect.apply(exec, this, [sql.replace(SYNCED_COMMITS, 'synchronous = OFF')]); });
  }
  replace(Object.getPrototypeOf(handle), 'sync', () => async () => {});
  replace(fs, 'fsyncSync', () => () => {});
  syncBuiltinESMExports();
  t.after(() => { for (const undo of restore) undo(); syncBuiltinESMExports(); });
}

/** The host that `world` starts after this call reads an operator's decision when it has been written, not only at its next poll. */
export function pollOnDecision(t, world) {
  const polls = new Set(), every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (run, ms, ...rest) => {
    if (ms === APPROVAL_POLL_INTERVAL_MS) polls.add(run);
    return every(run, ms, ...rest);
  });
  world.manual.decided = () => { for (const poll of polls) poll(); };
}
