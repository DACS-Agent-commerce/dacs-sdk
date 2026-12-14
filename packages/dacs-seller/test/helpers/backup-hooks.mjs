// Test-only preload for a `dacs-seller backup` child, loaded with `node --import`. It serves this module in place of the
// `node:fs/promises`, `better-sqlite3` and state-lock imports of src/cli/backup.mjs alone, so every file, SQLite and lock call
// the backup makes passes through it. BACKUP_HOOKS_PLAN (JSON) tells it what to do:
// - `trace`: a file each completed call is appended to as one JSON line `{ op, path }`;
// - `rules`: `[{ op, when: 'before' | 'after', path?, suffix?, afterOp?, nth?, action, code?, target?, aside? }]`. A rule counts
//   the calls of `op` on `path` (or on a path ending in `suffix`), from the first call of `afterOp` when that is given, and acts
//   once, at call `nth` (1 by default). `action` is 'fail' (throw an error with `code`), 'kill' (SIGKILL this process), 'write'
//   or 'remove' (create or unlink the file `target`) or 'replace-directory' (move the directory `target` to `aside` and put a
//   copy of it in its place);
// - `umask`: the process umask; `pauseAtExit`: a file whose creation lets the exiting process end, after it wrote `paused` to fd 3.
// The calls are `mkdir`, `chmod`, `rename`, `opendir`, `open`, the handle's `read`, `write`, `writeFile`, `fchmod`, `sync` and
// `close`, `sqlite-backup`, `sqlite-close`, `lock-release` and `response` (the success line written to stdout).
import { appendFileSync, cpSync, existsSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { register } from 'node:module';
import RealDatabase from 'better-sqlite3';
import { acquireSellerStateLock as acquireRealLock } from '../../src/devnet-demo/seller-state-lock.mjs';

const plan = JSON.parse(process.env.BACKUP_HOOKS_PLAN ?? '{}');
const seen = new Set();
const PAUSE_POLL_MS = 10;

const RESOLVER = `let data; export function initialize(value) { data = value; }
export async function resolve(specifier, context, next) {
  if (context.parentURL === data.backup && data.specifiers.includes(specifier)) return { url: data.hooks, shortCircuit: true };
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(RESOLVER)}`, { data: { backup: new URL('../../src/cli/backup.mjs', import.meta.url).href,
  hooks: import.meta.url, specifiers: ['node:fs/promises', 'better-sqlite3', '../devnet-demo/seller-state-lock.mjs'] } });

// The trace file is made before the umask applies, so a restrictive umask cannot leave it unwritable.
if (plan.trace) appendFileSync(plan.trace, '');
if (plan.umask !== undefined) process.umask(plan.umask);

function apply(rule) {
  if (rule.action === 'kill') process.kill(process.pid, 'SIGKILL');
  if (rule.action === 'write') writeFileSync(rule.target, '');
  if (rule.action === 'remove') unlinkSync(rule.target);
  if (rule.action === 'replace-directory') { renameSync(rule.target, rule.aside); cpSync(rule.aside, rule.target, { recursive: true }); }
  if (rule.action === 'fail') throw Object.assign(new Error(`injected ${rule.code}`), { code: rule.code });
}

const calls = new Map();
function step(when, op, path) {
  for (const rule of plan.rules ?? []) {
    const onPath = rule.path === undefined ? rule.suffix === undefined || String(path).endsWith(rule.suffix) : rule.path === path;
    if (rule.op !== op || rule.when !== when || !onPath || (rule.afterOp !== undefined && !seen.has(rule.afterOp))) continue;
    calls.set(rule, (calls.get(rule) ?? 0) + 1);
    if (calls.get(rule) === (rule.nth ?? 1)) apply(rule);
  }
}

function completed(op, path) {
  seen.add(op);
  if (plan.trace) appendFileSync(plan.trace, `${JSON.stringify({ op, path })}\n`);
  step('after', op, path);
}

async function around(op, path, action) {
  step('before', op, path);
  const result = await action();
  completed(op, path);
  return result;
}

export const { constants, lstat, realpath } = fsp;
export const mkdir = (path, mode) => around('mkdir', path, () => fsp.mkdir(path, mode));
export const chmod = (path, mode) => around('chmod', path, () => fsp.chmod(path, mode));
export const rename = (from, to) => around('rename', to, () => fsp.rename(from, to));
export const opendir = (path) => around('opendir', path, () => fsp.opendir(path));

export async function open(path, ...rest) {
  const handle = await around('open', path, () => fsp.open(path, ...rest));
  return { stat: () => handle.stat(),
    read: (...args) => around('read', path, () => handle.read(...args)),
    write: (...args) => around('write', path, () => handle.write(...args)),
    writeFile: (data) => around('writeFile', path, () => handle.writeFile(data)),
    chmod: (mode) => around('fchmod', path, () => handle.chmod(mode)),
    sync: () => around('sync', path, () => handle.sync()),
    close: () => around('close', path, () => handle.close()) };
}

export default class Database {
  #database;
  #path;
  constructor(path, options) { this.#database = new RealDatabase(path, options); this.#path = path; }
  backup(destination) { return around('sqlite-backup', destination, () => this.#database.backup(destination)); }
  close() { step('before', 'sqlite-close', this.#path); this.#database.close(); completed('sqlite-close', this.#path); }
}

export async function acquireSellerStateLock(directory, options) {
  const lock = await acquireRealLock(directory, options);
  return Object.freeze({ path: lock.path, held: lock.held,
    release: () => { step('before', 'lock-release', lock.path); lock.release(); completed('lock-release', lock.path); } });
}

const writeStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  try { step('before', 'response', 'stdout'); } catch (error) {
    // A stream does not throw from write: it reports a failed write to the callback and then as an 'error' event.
    process.nextTick(() => { rest.find((argument) => typeof argument === 'function')?.(error); process.stdout.emit('error', error); });
    return false;
  }
  return writeStdout(chunk, ...rest);
};

if (plan.pauseAtExit) {
  process.on('exit', () => {
    writeSync(3, 'paused\n');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(plan.pauseAtExit)) Atomics.wait(wait, 0, 0, PAUSE_POLL_MS);
  });
}
